using AIEngineeringFluency.Utilities;
using Microsoft.VisualStudio.TestTools.UnitTesting;

namespace AIEngineeringFluency.Tests
{
    /// <summary>WV-04: only http(s) links may leave the webview for the OS shell.</summary>
    [TestClass]
    public class ExternalLinkPolicyTests
    {
        [DataTestMethod]
        [DataRow("https://github.com/rajbos/ai-engineering-fluency")]
        [DataRow("http://example.invalid/path?q=1")]
        [DataRow("HTTPS://EXAMPLE.INVALID/")]
        [DataRow("  https://example.invalid/  ")]
        public void HttpAndHttps_AreAllowed(string url)
        {
            Assert.IsTrue(ExternalLinkPolicy.IsAllowed(url));
        }

        [DataTestMethod]
        [DataRow(null)]
        [DataRow("")]
        [DataRow("   ")]
        [DataRow("file:///C:/Windows/System32/calc.exe")]
        [DataRow("command:workbench.action.terminal.new")]
        [DataRow("vscode://settings")]
        [DataRow("javascript:alert(1)")]
        [DataRow("data:text/html,<script>alert(1)</script>")]
        [DataRow("ms-msdt:/id PCWDiagnostic")]
        [DataRow("mailto:someone@example.invalid")]
        [DataRow("/relative/path")]
        [DataRow("not a url")]
        public void OtherSchemesAndInvalidInput_AreRefused(string? url)
        {
            Assert.IsFalse(ExternalLinkPolicy.IsAllowed(url));
        }
    }
}
