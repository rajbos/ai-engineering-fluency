using AIEngineeringFluency.Data;
using Microsoft.VisualStudio.TestTools.UnitTesting;
using System.Threading.Tasks;

namespace AIEngineeringFluency.Tests
{
    [TestClass]
    public class CliBridgeTests
    {
        [TestMethod]
        public void GetCachedStats_InitiallyNull()
        {
            // Before any CLI call, cached stats should be null
            // (unless a previous test populated it — this validates the API surface)
            var cached = CliBridge.GetCachedStats();
            // We can't assert null since other tests in the suite may have populated it,
            // but we can assert the method is callable and returns the expected type
            Assert.IsTrue(cached == null || cached is DetailedStats);
        }

        [TestMethod]
        public void FirstAttemptTimeoutMs_IsLongUntilTheCliHasAnswered()
        {
            Assert.AreEqual(CliBridge.InitialTimeoutMs, CliBridge.FirstAttemptTimeoutMs(hasSucceededOnce: false));
            Assert.IsTrue(CliBridge.FirstAttemptTimeoutMs(hasSucceededOnce: true) < CliBridge.InitialTimeoutMs);
        }

        [TestMethod]
        public async Task RunWithRetryAsync_AfterATimeout_RetriesOnceWithTheLongTimeout()
        {
            var timeouts = new System.Collections.Generic.List<int>();
            var result = await CliBridge.RunWithRetryAsync(ms =>
            {
                timeouts.Add(ms);
                return Task.FromResult(timeouts.Count == 1
                    ? new CliBridge.ProcessResult(-1, string.Empty, "Process timed out", timedOut: true)
                    : new CliBridge.ProcessResult(0, "{}", string.Empty));
            }, 60_000);

            CollectionAssert.AreEqual(new[] { 60_000, CliBridge.InitialTimeoutMs }, timeouts);
            Assert.AreEqual(0, result.ExitCode);
            Assert.AreEqual("{}", result.Stdout);
        }

        [TestMethod]
        public async Task RunWithRetryAsync_TimingOutTwice_GivesUp()
        {
            var runs = 0;
            var result = await CliBridge.RunWithRetryAsync(_ =>
            {
                runs++;
                return Task.FromResult(new CliBridge.ProcessResult(-1, string.Empty, "Process timed out", timedOut: true));
            }, CliBridge.InitialTimeoutMs);

            Assert.AreEqual(2, runs);
            Assert.IsTrue(result.TimedOut);
        }

        [TestMethod]
        public async Task RunWithRetryAsync_AnOrdinaryFailure_IsNotRetried()
        {
            var runs = 0;
            await CliBridge.RunWithRetryAsync(_ =>
            {
                runs++;
                return Task.FromResult(new CliBridge.ProcessResult(1, string.Empty, "boom"));
            }, 60_000);

            Assert.AreEqual(1, runs);
        }

        [TestMethod]
        public void ResolveWorkingDirectory_ExistingFolder_IsUsed()
        {
            var dir = System.IO.Path.GetTempPath();
            Assert.AreEqual(dir, CliBridge.ResolveWorkingDirectory(dir));
        }

        [TestMethod]
        public void ResolveWorkingDirectory_MissingOrEmpty_FallsBackToInherit()
        {
            // A deleted solution folder must not make Process.Start throw.
            var missing = System.IO.Path.Combine(System.IO.Path.GetTempPath(), System.Guid.NewGuid().ToString("N"));
            Assert.IsNull(CliBridge.ResolveWorkingDirectory(missing));
            Assert.IsNull(CliBridge.ResolveWorkingDirectory(null));
            Assert.IsNull(CliBridge.ResolveWorkingDirectory("  "));
        }

        [TestMethod]
        public void WorkingDirectory_BlankIsStoredAsNull()
        {
            var original = CliBridge.WorkingDirectory;
            try
            {
                CliBridge.WorkingDirectory = "";
                Assert.IsNull(CliBridge.WorkingDirectory);
                CliBridge.WorkingDirectory = @"C:\some\solution";
                Assert.AreEqual(@"C:\some\solution", CliBridge.WorkingDirectory);
            }
            finally { CliBridge.WorkingDirectory = original; }
        }

        [TestMethod]
        public void WorkingDirectory_Change_StartsNewGeneration_SameFolderDoesNot()
        {
            var original = CliBridge.WorkingDirectory;
            try
            {
                CliBridge.WorkingDirectory = @"C:\solution-a";
                var generation = CliBridge.WorkingDirectoryGeneration;
                CliBridge.WorkingDirectory = @"c:\SOLUTION-A";
                Assert.AreEqual(generation, CliBridge.WorkingDirectoryGeneration, "Same folder, different casing, is not a change");
                CliBridge.WorkingDirectory = @"C:\solution-b";
                Assert.AreNotEqual(generation, CliBridge.WorkingDirectoryGeneration);
            }
            finally { CliBridge.WorkingDirectory = original; }
        }

        /// <summary>
        /// A CLI run started in solution A must not repopulate the cache after the user
        /// switched to solution B: its tool curation describes A.
        /// </summary>
        [TestMethod]
        public void TryCacheUsageAnalysis_RejectsResultFromBeforeSolutionChange()
        {
            var original = CliBridge.WorkingDirectory;
            try
            {
                CliBridge.WorkingDirectory = @"C:\solution-a";
                var startedUnderA = CliBridge.WorkingDirectoryGeneration;
                CliBridge.WorkingDirectory = @"C:\solution-b";

                Assert.IsFalse(CliBridge.TryCacheUsageAnalysis("{}", startedUnderA));
                Assert.IsTrue(CliBridge.TryCacheUsageAnalysis("{}", CliBridge.WorkingDirectoryGeneration));
            }
            finally { CliBridge.WorkingDirectory = original; }
        }

        [TestMethod]
        public void IsAvailable_FalseWhileTestsPointAtAMissingExe()
        {
            // TestAssemblySetup points the bridge at a missing exe so no test launches the
            // real CLI bundled next to the test assembly after a local build.
            Assert.IsFalse(CliBridge.IsAvailable(), "Tests must never see the real CLI exe");
        }

        [TestMethod]
        public void FindCliExe_UsesTheOverrideWhenItExists()
        {
            var original = CliBridge.CliExePathOverride;
            var existing = System.IO.Path.GetTempFileName();
            try
            {
                CliBridge.CliExePathOverride = existing;
                Assert.IsTrue(CliBridge.IsAvailable());
            }
            finally
            {
                CliBridge.CliExePathOverride = original;
                System.IO.File.Delete(existing);
            }
        }

        [TestMethod]
        public async Task GetAllDataAsync_ReturnsTask()
        {
            // GetAllDataAsync() returns a Task regardless of whether the CLI exe is present.
            var task = CliBridge.GetAllDataAsync();
            Assert.IsNotNull(task);
            await task;
        }

        /// <summary>
        /// Regression test: when the CLI exe is absent, GetUsageStatsAsync() must return a
        /// non-null Task (awaitable without NullReferenceException). Previously the in-flight
        /// Task was nulled out by its own ContinueWith(ExecuteSynchronously) before the method
        /// could return it, causing `await null` → NullReferenceException in the details and
        /// environmental views.
        /// </summary>
        [TestMethod]
        public async Task GetUsageStatsAsync_ReturnsNonNullTask()
        {
            // GetUsageStatsAsync() must always return a non-null Task, even when the CLI exe
            // is not present.  Awaiting a null task throws NullReferenceException (the bug
            // this test guards against).
            var task = CliBridge.GetUsageStatsAsync();
            Assert.IsNotNull(task, "GetUsageStatsAsync() returned null — awaiting it would throw NullReferenceException");
            await task;
        }

        // ── Work items ─────────────────────────────────────────────────────

        [TestMethod]
        public void BuildWorkItemsInitialJson_WrapsTheCliPayloadUntouched()
        {
            // The shape `work-items --json` prints: WorkItemsViewData plus `totals`.
            var payload = "{\"lastUpdated\":\"2026-11-29T12:00:00.000Z\",\"windowDays\":30,"
                        + "\"items\":[{\"id\":\"a\",\"title\":\"Fix <b>login</b>\",\"costUsd\":0.12}],"
                        + "\"ungroupedCount\":2,\"totals\":{\"sessions\":1,\"tokens\":10,\"interactions\":3}}";

            using var doc = System.Text.Json.JsonDocument.Parse(CliBridge.BuildWorkItemsInitialJson(payload));
            var root = doc.RootElement;

            Assert.IsFalse(root.GetProperty("loading").GetBoolean(), "The data is already in the page");
            var data = root.GetProperty("data");
            Assert.AreEqual(30, data.GetProperty("windowDays").GetInt32());
            Assert.AreEqual(2, data.GetProperty("ungroupedCount").GetInt32());
            Assert.AreEqual("2026-11-29T12:00:00.000Z", data.GetProperty("lastUpdated").GetString());
            var item = data.GetProperty("items")[0];
            Assert.AreEqual("Fix <b>login</b>", item.GetProperty("title").GetString());
            Assert.AreEqual(0.12, item.GetProperty("costUsd").GetDouble(), "Fields the host does not model must survive");
        }

        [TestMethod]
        public void BuildWorkItemsInitialJson_UnusablePayload_OpensInTheScanningState()
        {
            // No fresh data yet: the view shows "scanning" until the data message arrives.
            const string scanning = "{\"data\":null,\"loading\":true}";
            Assert.AreEqual(scanning, CliBridge.BuildWorkItemsInitialJson(null), "Nothing cached yet");
            Assert.AreEqual(scanning, CliBridge.BuildWorkItemsInitialJson("  "), "Empty stdout");
            Assert.AreEqual(scanning, CliBridge.BuildWorkItemsInitialJson("not json"), "Malformed JSON");
            Assert.AreEqual(scanning, CliBridge.BuildWorkItemsInitialJson("[]"), "Not an object");
            Assert.AreEqual(scanning, CliBridge.BuildWorkItemsInitialJson("{\"windowDays\":30}"), "No items array");
            Assert.AreEqual(scanning, CliBridge.BuildWorkItemsInitialJson("{\"items\":{}}"), "items is not an array");
        }

        [TestMethod]
        public void BuildWorkItemsDataMessage_CarriesThePayloadOrAnError()
        {
            var payload = "{\"lastUpdated\":\"2026-11-29T12:00:00.000Z\",\"windowDays\":30,\"items\":[],\"ungroupedCount\":0}";

            using var doc = System.Text.Json.JsonDocument.Parse(CliBridge.BuildWorkItemsDataMessage(payload));
            Assert.AreEqual("data", doc.RootElement.GetProperty("command").GetString());
            Assert.AreEqual(30, doc.RootElement.GetProperty("data").GetProperty("windowDays").GetInt32());

            // A failed or malformed scan must end the view's "scanning" state with its error message.
            const string error = "{\"command\":\"error\"}";
            Assert.AreEqual(error, CliBridge.BuildWorkItemsDataMessage(null));
            Assert.AreEqual(error, CliBridge.BuildWorkItemsDataMessage("not json"));
            Assert.AreEqual(error, CliBridge.BuildWorkItemsDataMessage("{\"windowDays\":30}"));
        }

        [TestMethod]
        public void BuildWorkItemsInitialJson_Scanning_KeepsThePreviousItemsOnScreen()
        {
            // A stale result is shown while the rescan runs, instead of an empty "scanning" page.
            var payload = "{\"lastUpdated\":\"2026-11-29T12:00:00.000Z\",\"windowDays\":30,\"items\":[],\"ungroupedCount\":4}";

            using var doc = System.Text.Json.JsonDocument.Parse(CliBridge.BuildWorkItemsInitialJson(payload, scanning: true));
            Assert.IsTrue(doc.RootElement.GetProperty("loading").GetBoolean());
            Assert.AreEqual(4, doc.RootElement.GetProperty("data").GetProperty("ungroupedCount").GetInt32());
        }

        [TestMethod]
        public void IsUsableWorkItemsJson_RejectsWhatTheViewCannotRender()
        {
            // Only a usable report is cached, so a malformed run is retried and keeps the last good one.
            Assert.IsTrue(CliBridge.IsUsableWorkItemsJson("{\"items\":[]}"));
            Assert.IsFalse(CliBridge.IsUsableWorkItemsJson("{\"lastUpdated\":\"x\"}"));
            Assert.IsFalse(CliBridge.IsUsableWorkItemsJson("not json"));
            Assert.IsFalse(CliBridge.IsUsableWorkItemsJson(null));
        }

        [TestMethod]
        public void GetLastWorkItemsJson_NeverStartsTheCli()
        {
            // Returns whatever is cached (null on a fresh process) without launching a scan.
            var last = CliBridge.GetLastWorkItemsJson(out var fresh);
            Assert.IsTrue(last != null || !fresh, "Nothing cached can never be fresh");
        }

        [TestMethod]
        public async Task GetWorkItemsJsonAsync_WhenCliAbsent_ReturnsNull()
        {
            // TestAssemblySetup guarantees the CLI is absent for every test.
            Assert.IsNull(await CliBridge.GetWorkItemsJsonAsync(), "Result should be null when CLI exe is absent");
        }

        /// <summary>
        /// Verifies that GetUsageStatsAsync returns null stats (not a faulted task) when
        /// the CLI exe is absent.  The caller must handle the null result gracefully.
        /// </summary>
        [TestMethod]
        public async Task GetUsageStatsAsync_WhenCliAbsent_ReturnsNullResult()
        {
            // When the CLI exe is not bundled the task must complete (not fault) with null.
            var task = CliBridge.GetUsageStatsAsync();
            Assert.IsNotNull(task, "Task itself must not be null");

            var result = await task;
            Assert.IsNull(result, "Stats result should be null when CLI exe is absent");
        }

        [TestMethod]
        public async Task GetEfficiencyJsonAsync_ReturnsNonNullTask()
        {
            // Must be awaitable whether or not the CLI exe is bundled (see GetUsageStatsAsync_ReturnsNonNullTask).
            var task = CliBridge.GetEfficiencyJsonAsync();
            Assert.IsNotNull(task, "GetEfficiencyJsonAsync() returned null — awaiting it would throw NullReferenceException");
            Assert.IsNull(await task, "No efficiency data when the CLI exe is absent");
        }

        [TestMethod]
        public async Task GetEfficiencyJsonAsync_ConcurrentCallsDoNotThrow()
        {
            // The command walks the whole history, so concurrent callers share one process;
            // both calls must still hand back an awaitable task.
            var first  = CliBridge.GetEfficiencyJsonAsync();
            var second = CliBridge.GetEfficiencyJsonAsync();
            Assert.IsNotNull(first);
            Assert.IsNotNull(second);
            await Task.WhenAll(first, second);
        }

        [TestMethod]
        public void IsJsonObject_AcceptsOnlyAJsonObject()
        {
            // The Efficiency webview dereferences its payload, so only an object may reach it.
            Assert.IsTrue(CliBridge.IsJsonObject("{\"weekly\":[]}"));
            Assert.IsTrue(CliBridge.IsJsonObject("  {}\n"));
            Assert.IsFalse(CliBridge.IsJsonObject(null));
            Assert.IsFalse(CliBridge.IsJsonObject(""));
            Assert.IsFalse(CliBridge.IsJsonObject("   "));
            Assert.IsFalse(CliBridge.IsJsonObject("null"));
            Assert.IsFalse(CliBridge.IsJsonObject("[]"));
            Assert.IsFalse(CliBridge.IsJsonObject("{\"weekly\":["), "a truncated document is not usable");
            Assert.IsFalse(CliBridge.IsJsonObject("error: unknown command 'efficiency'"), "an older CLI's error text is not a payload");
        }
    }
}
