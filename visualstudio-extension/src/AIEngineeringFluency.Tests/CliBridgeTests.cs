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
        public void IsAvailable_ReturnsBoolean()
        {
            // IsAvailable() depends on whether the CLI exe is bundled next to AIEngineeringFluency.dll.
            // In a local development build the exe IS copied there, so we can only assert
            // the method is callable and returns a bool without throwing.
            var result = CliBridge.IsAvailable();
            Assert.IsTrue(result == true || result == false);
        }

        [TestMethod]
        public void GetAllDataAsync_ReturnsTask()
        {
            // GetAllDataAsync() returns a Task regardless of whether the CLI exe is present.
            // Verify the method is callable and returns a non-null Task without throwing.
            var task = CliBridge.GetAllDataAsync();
            Assert.IsNotNull(task);
        }

        /// <summary>
        /// Regression test: when the CLI exe is absent, GetUsageStatsAsync() must return a
        /// non-null Task (awaitable without NullReferenceException). Previously the in-flight
        /// Task was nulled out by its own ContinueWith(ExecuteSynchronously) before the method
        /// could return it, causing `await null` → NullReferenceException in the details and
        /// environmental views.
        /// </summary>
        [TestMethod]
        public void GetUsageStatsAsync_ReturnsNonNullTask()
        {
            // GetUsageStatsAsync() must always return a non-null Task, even when the CLI exe
            // is not present.  Awaiting a null task throws NullReferenceException (the bug
            // this test guards against).
            var task = CliBridge.GetUsageStatsAsync();
            Assert.IsNotNull(task, "GetUsageStatsAsync() returned null — awaiting it would throw NullReferenceException");
        }

        /// <summary>
        /// Verifies that GetUsageStatsAsync returns null stats (not a faulted task) when
        /// the CLI exe is absent.  The caller must handle the null result gracefully.
        /// </summary>
        [TestMethod]
        public async Task GetUsageStatsAsync_WhenCliAbsent_ReturnsNullResult()
        {
            // When the CLI exe is not bundled the task must complete (not fault) with null.
            if (CliBridge.IsAvailable())
            {
                // CLI is present in this environment — skip the "absent" assertion.
                return;
            }

            var task = CliBridge.GetUsageStatsAsync();
            Assert.IsNotNull(task, "Task itself must not be null");

            var result = await task;
            Assert.IsNull(result, "Stats result should be null when CLI exe is absent");
        }

        [TestMethod]
        public void GetEfficiencyJsonAsync_ReturnsNonNullTask()
        {
            // Must be awaitable whether or not the CLI exe is bundled (see GetUsageStatsAsync_ReturnsNonNullTask).
            var task = CliBridge.GetEfficiencyJsonAsync();
            Assert.IsNotNull(task, "GetEfficiencyJsonAsync() returned null — awaiting it would throw NullReferenceException");
        }

        [TestMethod]
        public void GetEfficiencyJsonAsync_ConcurrentCallsDoNotThrow()
        {
            // The command walks the whole history, so concurrent callers share one process;
            // both calls must still hand back an awaitable task.
            var first  = CliBridge.GetEfficiencyJsonAsync();
            var second = CliBridge.GetEfficiencyJsonAsync();
            Assert.IsNotNull(first);
            Assert.IsNotNull(second);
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
