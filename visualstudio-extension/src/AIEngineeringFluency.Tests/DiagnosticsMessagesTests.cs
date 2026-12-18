using System;
using System.IO;
using AIEngineeringFluency.Data;
using Microsoft.VisualStudio.TestTools.UnitTesting;

namespace AIEngineeringFluency.Tests
{
    [TestClass]
    public class DiagnosticsMessagesTests
    {
        private string _tempDir = string.Empty;

        [TestInitialize]
        public void CreateTempDir()
        {
            _tempDir = Path.Combine(Path.GetTempPath(), "aief-diag-tests-" + Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(_tempDir);
        }

        [TestCleanup]
        public void DeleteTempDir()
        {
            try { Directory.Delete(_tempDir, recursive: true); } catch (IOException) { /* best effort */ }
        }

        // ── ReadReport ─────────────────────────────────────────────────────

        [TestMethod]
        public void ReadReport_ReturnsTheReportText()
        {
            var json = "{\"report\":\"Line one\\nSession files found: 12\",\"sessionFiles\":[]}";
            Assert.AreEqual("Line one\nSession files found: 12", DiagnosticsMessages.ReadReport(json));
        }

        [DataTestMethod]
        [DataRow(null)]
        [DataRow("")]
        [DataRow("null")]
        [DataRow("not json")]
        [DataRow("[]")]
        [DataRow("{}")]
        [DataRow("{\"report\":42}")]
        [DataRow("{\"report\":null}")]
        public void ReadReport_WithoutAReport_ReturnsNull(string? json)
        {
            Assert.IsNull(DiagnosticsMessages.ReadReport(json));
        }

        // ── ResolveRevealTarget ────────────────────────────────────────────

        [TestMethod]
        public void ResolveRevealTarget_ExistingFolder_IsReturned()
        {
            Assert.AreEqual(Path.GetFullPath(_tempDir), DiagnosticsMessages.ResolveRevealTarget(_tempDir));
        }

        [TestMethod]
        public void ResolveRevealTarget_ExistingFile_IsReturned()
        {
            var file = Path.Combine(_tempDir, "session.jsonl");
            File.WriteAllText(file, "{}");
            Assert.AreEqual(Path.GetFullPath(file), DiagnosticsMessages.ResolveRevealTarget(file));
        }

        [TestMethod]
        public void ResolveRevealTarget_ForwardSlashes_AreNormalised()
        {
            var file = Path.Combine(_tempDir, "session.jsonl");
            File.WriteAllText(file, "{}");
            Assert.AreEqual(Path.GetFullPath(file), DiagnosticsMessages.ResolveRevealTarget(file.Replace('\\', '/')));
        }

        [TestMethod]
        public void ResolveRevealTarget_VirtualDatabaseSession_ResolvesToTheDatabaseFile()
        {
            var db = Path.Combine(_tempDir, "opencode.db");
            File.WriteAllText(db, string.Empty);
            Assert.AreEqual(Path.GetFullPath(db), DiagnosticsMessages.ResolveRevealTarget(db + "#ses_123"));
        }

        [TestMethod]
        public void ResolveRevealTarget_MissingPath_IsRefused()
        {
            Assert.IsNull(DiagnosticsMessages.ResolveRevealTarget(Path.Combine(_tempDir, "nope.jsonl")));
            Assert.IsNull(DiagnosticsMessages.ResolveRevealTarget(Path.Combine(_tempDir, "nope.db#ses_1")));
        }

        [DataTestMethod]
        [DataRow(null)]
        [DataRow("")]
        [DataRow("   ")]
        [DataRow("relative\\path")]
        [DataRow("..\\..\\Windows")]
        [DataRow("\\\\attacker.example\\share\\file")]
        [DataRow("//attacker.example/share/file")]
        [DataRow("\\\\?\\C:\\Windows")]
        [DataRow("\\\\.\\pipe\\name")]
        [DataRow("file:///C:/Windows")]
        [DataRow("https://example.com/")]
        [DataRow("C:")]
        [DataRow("C:Windows")]
        public void ResolveRevealTarget_NonLocalOrMalformedPath_IsRefused(string? requested)
        {
            Assert.IsNull(DiagnosticsMessages.ResolveRevealTarget(requested));
        }

        [TestMethod]
        public void ResolveRevealTarget_PathWithQuote_IsRefused()
        {
            // A quote would break out of the quoted Explorer argument.
            Assert.IsNull(DiagnosticsMessages.ResolveRevealTarget(_tempDir + "\" /e,C:\\Windows\\System32\\calc.exe \""));
        }
    }
}
