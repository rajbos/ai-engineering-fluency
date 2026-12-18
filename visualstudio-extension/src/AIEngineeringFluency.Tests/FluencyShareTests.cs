using System;
using AIEngineeringFluency.Utilities;
using Microsoft.VisualStudio.TestTools.UnitTesting;

namespace AIEngineeringFluency.Tests
{
    /// <summary>
    /// The Fluency Score share buttons: the platform allow-list, the fixed destinations and
    /// the PNG data-URL validation behind the bundle's <c>shareToSocial</c> / <c>copyText</c> messages.
    /// </summary>
    [TestClass]
    public class FluencyShareTests
    {
        private static readonly byte[] PngSignature = { 0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A };

        private static string PngDataUrl(params byte[] extra)
        {
            var bytes = new byte[PngSignature.Length + extra.Length];
            PngSignature.CopyTo(bytes, 0);
            extra.CopyTo(bytes, PngSignature.Length);
            return "data:image/png;base64," + Convert.ToBase64String(bytes);
        }

        [DataTestMethod]
        [DataRow("linkedin", "LinkedIn", "https://www.linkedin.com/sharing/share-offsite/?url=https%3A%2F%2Fmarketplace.visualstudio.com%2Fitems%3FitemName%3DRobBos.ai-engineering-fluency")]
        [DataRow("bluesky", "Bluesky", "https://bsky.app/intent/compose")]
        [DataRow("mastodon", "Mastodon", "https://mastodon.social/share")]
        public void TryGetTarget_KnownPlatform_ReturnsFixedUrl(string platform, string expectedName, string expectedUrl)
        {
            Assert.IsTrue(FluencyShare.TryGetTarget(platform, out var name, out var url));
            Assert.AreEqual(expectedName, name);
            Assert.AreEqual(expectedUrl, url);
            Assert.IsTrue(ExternalLinkPolicy.IsAllowed(url), "Share targets must pass the external-link policy");
        }

        [DataTestMethod]
        [DataRow(null)]
        [DataRow("")]
        [DataRow("LinkedIn")]
        [DataRow("twitter")]
        [DataRow("https://evil.example.invalid/share")]
        [DataRow("mastodon.social")]
        [DataRow(" bluesky")]
        public void TryGetTarget_AnythingElse_IsRefused(string? platform)
        {
            Assert.IsFalse(FluencyShare.TryGetTarget(platform, out var name, out var url));
            Assert.AreEqual(string.Empty, name);
            Assert.AreEqual(string.Empty, url);
        }

        [TestMethod]
        public void TryDecodePngDataUrl_ValidPng_ReturnsBytes()
        {
            Assert.IsTrue(FluencyShare.TryDecodePngDataUrl(PngDataUrl(1, 2, 3), out var bytes));
            Assert.AreEqual(PngSignature.Length + 3, bytes.Length);
            Assert.AreEqual(0x89, bytes[0]);
            Assert.AreEqual(3, bytes[bytes.Length - 1]);
        }

        [DataTestMethod]
        [DataRow(null)]
        [DataRow("")]
        [DataRow("data:image/png;base64,")]
        [DataRow("data:image/png;base64,not base64!!")]
        [DataRow("data:image/jpeg;base64,iVBORw0KGgo=")]
        [DataRow("data:text/html;base64,iVBORw0KGgo=")]
        [DataRow("DATA:IMAGE/PNG;BASE64,iVBORw0KGgo=")]
        [DataRow("https://example.invalid/card.png")]
        [DataRow("file:///C:/Windows/win.ini")]
        // Valid base64, but the bytes are not a PNG ("hello world").
        [DataRow("data:image/png;base64,aGVsbG8gd29ybGQ=")]
        // Shorter than the 8-byte PNG signature.
        [DataRow("data:image/png;base64,iVBORw==")]
        public void TryDecodePngDataUrl_Invalid_IsRefused(string? dataUrl)
        {
            Assert.IsFalse(FluencyShare.TryDecodePngDataUrl(dataUrl, out var bytes));
            Assert.AreEqual(0, bytes.Length);
        }

        [TestMethod]
        public void TryDecodePngDataUrl_OverSizeCap_IsRefusedBeforeDecoding()
        {
            // Not valid base64 on purpose: the length check must reject it without decoding.
            var oversized = "data:image/png;base64," + new string('A', FluencyShare.MaxImageBytes / 3 * 4 + 8);
            Assert.IsFalse(FluencyShare.TryDecodePngDataUrl(oversized, out var bytes));
            Assert.AreEqual(0, bytes.Length);
        }

        [TestMethod]
        public void IsCopyTextAllowed_BoundsTheText()
        {
            Assert.IsTrue(FluencyShare.IsCopyTextAllowed("My fluency score"));
            Assert.IsTrue(FluencyShare.IsCopyTextAllowed(new string('x', FluencyShare.MaxCopyTextLength)));
            Assert.IsFalse(FluencyShare.IsCopyTextAllowed(new string('x', FluencyShare.MaxCopyTextLength + 1)));
            Assert.IsFalse(FluencyShare.IsCopyTextAllowed(""));
            Assert.IsFalse(FluencyShare.IsCopyTextAllowed(null));
        }
    }
}
