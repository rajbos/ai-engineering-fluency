using System.Text.Json.Nodes;
using AIEngineeringFluency.Data;
using Microsoft.VisualStudio.TestTools.UnitTesting;

namespace AIEngineeringFluency.Tests
{
    [TestClass]
    public class StatsBuilderTests
    {
        [TestMethod]
        public void MapEnvironmentalPeriod_CopiesAllFields()
        {
            var period = new PeriodStats
            {
                Tokens = 500_000,
                Co2 = 0.125,
                TreesEquivalent = 0.008,
                WaterUsage = 2.5,
            };

            var result = StatsBuilder.MapEnvironmentalPeriod(period);

            Assert.AreEqual(500_000, result.Tokens);
            Assert.AreEqual(0.125, result.Co2, 0.0001);
            Assert.AreEqual(0.008, result.TreesEquivalent, 0.00001);
            Assert.AreEqual(2.5, result.WaterUsage, 0.01);
        }

        [TestMethod]
        public void MapEnvironmentalPeriod_ZeroValues()
        {
            var period = new PeriodStats();

            var result = StatsBuilder.MapEnvironmentalPeriod(period);

            Assert.AreEqual(0, result.Tokens);
            Assert.AreEqual(0.0, result.Co2);
            Assert.AreEqual(0.0, result.TreesEquivalent);
            Assert.AreEqual(0.0, result.WaterUsage);
        }

        [TestMethod]
        public void MapEnvironmentalPeriod_LargeValues()
        {
            var period = new PeriodStats
            {
                Tokens = 100_000_000,
                Co2 = 25.5,
                TreesEquivalent = 1.75,
                WaterUsage = 500.3,
            };

            var result = StatsBuilder.MapEnvironmentalPeriod(period);

            Assert.AreEqual(100_000_000, result.Tokens);
            Assert.AreEqual(25.5, result.Co2, 0.01);
            Assert.AreEqual(1.75, result.TreesEquivalent, 0.001);
            Assert.AreEqual(500.3, result.WaterUsage, 0.01);
        }

        [TestMethod]
        public void MapEnvironmentalPeriod_DoesNotCopyNonEnvironmentalFields()
        {
            var period = new PeriodStats
            {
                Tokens = 50_000,
                Sessions = 10,
                EstimatedCost = 5.00,
                ThinkingTokens = 3000,
                Co2 = 0.01,
            };

            var result = StatsBuilder.MapEnvironmentalPeriod(period);

            // Only Tokens, Co2, TreesEquivalent, WaterUsage should be mapped
            Assert.AreEqual(50_000, result.Tokens);
            Assert.AreEqual(0.01, result.Co2, 0.001);
        }

        // ── BuildDetailsJson ───────────────────────────────────────────────

        /// <summary>
        /// A <c>usage --json</c> shaped payload carrying fields the typed
        /// <see cref="DetailedStats"/> model does not declare.
        /// </summary>
        private const string CliDetailsJson = @"{
  ""today"": {
    ""tokens"": 1200, ""sessions"": 3,
    ""cachedTokens"": 800,
    ""billingGroupCosts"": { ""GitHub Copilot"": 1.25, ""Anthropic"": 0.5 },
    ""editorModelUsage"": { ""Visual Studio"": { ""gpt-5"": { ""inputTokens"": 700, ""outputTokens"": 500 } } },
    ""estimatedTokensWithActual"": 1100,
    ""subAgentSessions"": 2
  },
  ""month"": { ""tokens"": 5000, ""cloudAgentCostUsd"": 3.5 },
  ""lastMonth"": {}, ""last30Days"": {},
  ""lastUpdated"": ""2026-12-18T10:00:00.000Z"",
  ""backendConfigured"": false,
  ""budget"": { ""status"": ""ok"", ""monthlyBudgetUsd"": 50 }
}";

        [TestMethod]
        public void BuildDetailsJson_KeepsFieldsTheTypedModelDoesNotDeclare()
        {
            var result = JsonNode.Parse(StatsBuilder.BuildDetailsJson(CliDetailsJson, compactNumbers: true))!.AsObject();
            var today = result["today"]!.AsObject();

            Assert.AreEqual(800, (int)today["cachedTokens"]!);
            Assert.AreEqual(1.25, (double)today["billingGroupCosts"]!["GitHub Copilot"]!, 0.0001);
            Assert.AreEqual(700, (int)today["editorModelUsage"]!["Visual Studio"]!["gpt-5"]!["inputTokens"]!);
            Assert.AreEqual(1100, (int)today["estimatedTokensWithActual"]!);
            Assert.AreEqual(2, (int)today["subAgentSessions"]!);
            Assert.AreEqual(3.5, (double)result["month"]!["cloudAgentCostUsd"]!, 0.0001);
            Assert.AreEqual(50, (int)result["budget"]!["monthlyBudgetUsd"]!);
            // And the ones it does declare are untouched.
            Assert.AreEqual(1200, (int)today["tokens"]!);
            Assert.AreEqual("2026-12-18T10:00:00.000Z", (string)result["lastUpdated"]!);
        }

        [TestMethod]
        public void BuildDetailsJson_TypedRoundTripWouldDropThoseFields()
        {
            // Guards the reason BuildDetailsJson exists: if this ever starts passing fields
            // through, the typed model has grown and the passthrough test above still holds.
            var roundTripped = System.Text.Json.JsonSerializer.Serialize(
                System.Text.Json.JsonSerializer.Deserialize<DetailedStats>(CliDetailsJson));
            Assert.IsFalse(roundTripped.Contains("billingGroupCosts"));
            Assert.IsTrue(StatsBuilder.BuildDetailsJson(CliDetailsJson, true).Contains("billingGroupCosts"));
        }

        [DataTestMethod]
        [DataRow(true)]
        [DataRow(false)]
        public void BuildDetailsJson_SetsCompactNumbersFromTheHostSetting(bool compact)
        {
            var result = JsonNode.Parse(StatsBuilder.BuildDetailsJson(CliDetailsJson, compact))!.AsObject();
            Assert.AreEqual(compact, (bool)result["compactNumbers"]!);
        }

        [TestMethod]
        public void BuildDetailsJson_OverridesACompactNumbersValueFromTheCli()
        {
            var result = JsonNode.Parse(StatsBuilder.BuildDetailsJson("{\"compactNumbers\":true,\"today\":{}}", false))!.AsObject();
            Assert.IsFalse((bool)result["compactNumbers"]!);
        }

        [DataTestMethod]
        [DataRow(null)]
        [DataRow("")]
        [DataRow("   ")]
        [DataRow("not json")]
        [DataRow("[1,2,3]")]
        [DataRow("null")]
        public void BuildDetailsJson_WithoutUsableCliOutput_ReturnsEmptyWellFormedPayload(string? raw)
        {
            var result = JsonNode.Parse(StatsBuilder.BuildDetailsJson(raw, compactNumbers: false))!.AsObject();

            foreach (var period in new[] { "today", "month", "lastMonth", "last30Days" })
            {
                Assert.AreEqual(0, (int)result[period]!["tokens"]!, period);
                Assert.IsNotNull(result[period]!["modelUsage"], period);
                Assert.IsNotNull(result[period]!["editorUsage"], period);
            }
            Assert.IsFalse((bool)result["compactNumbers"]!);
            Assert.IsFalse(string.IsNullOrEmpty((string)result["lastUpdated"]!));
        }
    }
}
