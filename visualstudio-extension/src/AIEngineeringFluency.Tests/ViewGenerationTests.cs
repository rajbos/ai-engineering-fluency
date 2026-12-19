using AIEngineeringFluency.Utilities;
using Microsoft.VisualStudio.TestTools.UnitTesting;

namespace AIEngineeringFluency.Tests
{
    [TestClass]
    public class ViewGenerationTests
    {
        [TestMethod]
        public void TokenStaysCurrent_WhileTheUserStaysOnTheView()
        {
            var generation = new ViewGeneration();
            var token = generation.Current;

            // A refresh of the open view: nothing navigated while it waited on the CLI.
            Assert.IsTrue(generation.IsCurrent(token));
        }

        [TestMethod]
        public void TokenIsOutdated_OnceTheUserNavigates()
        {
            var generation = new ViewGeneration();
            var token = generation.Current;

            // Efficiency is refreshing; the user opens Details meanwhile.
            generation.Advance();

            Assert.IsFalse(generation.IsCurrent(token));
        }

        [TestMethod]
        public void TokenStaysOutdated_WhenTheUserReturnsToTheSameView()
        {
            var generation = new ViewGeneration();
            var token = generation.Current;

            // Details -> Chart -> Details: the view name matches again, the token must not.
            generation.Advance();
            generation.Advance();

            Assert.IsFalse(generation.IsCurrent(token));
        }

        [TestMethod]
        public void LoadStartedAfterANavigation_IsCurrent()
        {
            var generation = new ViewGeneration();
            var stale = generation.Current;
            generation.Advance();
            var fresh = generation.Current;

            Assert.IsFalse(generation.IsCurrent(stale));
            Assert.IsTrue(generation.IsCurrent(fresh));
        }
    }
}
