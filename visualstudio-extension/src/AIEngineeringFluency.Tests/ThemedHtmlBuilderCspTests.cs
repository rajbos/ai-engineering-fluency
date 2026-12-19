using System.Linq;
using System.Text.RegularExpressions;
using AIEngineeringFluency.WebBridge;
using Microsoft.VisualStudio.TestTools.UnitTesting;

namespace AIEngineeringFluency.Tests
{
    /// <summary>
    /// WV-03 (docs/SECURITY-TESTING.md): the WebView2 panel serves a nonce-based CSP,
    /// and every script it emits (shim, payload, localization, JSON globals, bundle,
    /// hide scripts, error relay) carries that nonce, so injected markup cannot run.
    /// </summary>
    [TestClass]
    public class ThemedHtmlBuilderCspTests
    {
        private static readonly string[] Views =
            { "details", "chart", "usage", "diagnostics", "environmental", "maturity", "fluency-level-viewer", "work-items" };

        private static string Csp(string html)
        {
            var match = Regex.Match(html, "http-equiv=\"Content-Security-Policy\"\\s+content=\"([^\"]*)\"");
            Assert.IsTrue(match.Success, "page has no CSP meta tag");
            return Regex.Replace(match.Groups[1].Value, "\\s+", " ").Trim();
        }

        private static string ScriptSrc(string policy)
        {
            var match = Regex.Match(policy, "script-src ([^;]*);");
            Assert.IsTrue(match.Success, "CSP has no script-src: " + policy);
            return match.Groups[1].Value.Trim();
        }

        private static string NonceOf(string policy)
        {
            var match = Regex.Match(ScriptSrc(policy), "^'nonce-([^']+)'$");
            Assert.IsTrue(match.Success, "script-src must allow only a nonce: " + policy);
            return match.Groups[1].Value;
        }

        [TestMethod]
        public void Build_EveryView_ServesANonceOnlyScriptPolicy()
        {
            foreach (var view in Views)
            {
                var policy = Csp(ThemedHtmlBuilder.Build(view, "{}"));
                StringAssert.StartsWith(policy, "default-src 'none';", view);
                Assert.IsFalse(ScriptSrc(policy).Contains("unsafe-inline"), view + ": " + policy);
                NonceOf(policy);
            }
        }

        [TestMethod]
        public void Build_EveryScriptTag_CarriesThePageNonce()
        {
            foreach (var view in Views)
            {
                var html = ThemedHtmlBuilder.Build(view, "{}");
                var nonce = NonceOf(Csp(html));
                var tags = Regex.Matches(html, "<script\\b[^>]*>").Cast<Match>().Select(m => m.Value).ToList();
                Assert.IsTrue(tags.Count >= 4, view + ": expected shim, payload, bundle and error-relay scripts");
                foreach (var tag in tags)
                {
                    StringAssert.Contains(tag, "nonce=\"" + nonce + "\"", view + ": script tag without the page nonce");
                }
            }
        }

        [TestMethod]
        public void Build_BundleIsLoadedWithTheNonce()
        {
            var html = ThemedHtmlBuilder.Build("chart", "{}");
            var nonce = NonceOf(Csp(html));
            StringAssert.Contains(html, "<script nonce=\"" + nonce + "\" src=\"https://copilot-tracker.local/chart.js\"></script>");
        }

        [TestMethod]
        public void Build_EachPageGetsAFreshNonce()
        {
            Assert.AreNotEqual(
                NonceOf(Csp(ThemedHtmlBuilder.Build("details", "{}"))),
                NonceOf(Csp(ThemedHtmlBuilder.Build("details", "{}"))));
        }

        [TestMethod]
        public void LoadingAndErrorPages_ForbidScript()
        {
            foreach (var html in new[] { ThemedHtmlBuilder.BuildLoadingHtml("details"), ThemedHtmlBuilder.BuildErrorHtml("<script>x</script>") })
            {
                Assert.AreEqual("default-src 'none'; style-src 'unsafe-inline';", Csp(html));
                Assert.IsFalse(html.Contains("<script"));
            }
        }
    }
}
