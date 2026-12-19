using AIEngineeringFluency.Data;
using Microsoft.VisualStudio.TestTools.UnitTesting;

namespace AIEngineeringFluency.Tests
{
    /// <summary>
    /// Keeps the test run hermetic: no test may launch the bundled CLI. After a local
    /// build the real <c>cli-bundle/copilot-token-tracker.exe</c> sits next to the test
    /// assembly; starting it scans the developer's session data for minutes, outlives
    /// the test host and locks the exe so the next build fails with MSB3027.
    /// </summary>
    [TestClass]
    public static class TestAssemblySetup
    {
        [AssemblyInitialize]
        public static void Initialize(TestContext _)
        {
            CliBridge.CliExePathOverride = System.IO.Path.Combine(
                System.IO.Path.GetTempPath(),
                "ai-fluency-tests-" + System.Guid.NewGuid().ToString("N"),
                "missing-copilot-token-tracker.exe");
        }

        [AssemblyCleanup]
        public static void Cleanup() => CliBridge.CliExePathOverride = null;
    }
}
