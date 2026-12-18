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

        /// <summary>The signature plus an IHDR chunk header declaring the given size: all the validation reads.</summary>
        private static byte[] PngHeader(uint width, uint height)
        {
            var bytes = new byte[PngSignature.Length + 16];
            PngSignature.CopyTo(bytes, 0);
            var o = PngSignature.Length;
            bytes[o + 3] = 13; // IHDR data length, big-endian
            bytes[o + 4] = (byte)'I'; bytes[o + 5] = (byte)'H'; bytes[o + 6] = (byte)'D'; bytes[o + 7] = (byte)'R';
            for (var i = 0; i < 4; i++)
            {
                bytes[o + 8 + i]  = (byte)(width  >> (24 - 8 * i));
                bytes[o + 12 + i] = (byte)(height >> (24 - 8 * i));
            }
            return bytes;
        }

        private static string PngDataUrl(uint width, uint height)
            => "data:image/png;base64," + Convert.ToBase64String(PngHeader(width, height));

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
            // The real share card: 1200x630 rendered at scale 2.
            Assert.IsTrue(FluencyShare.TryDecodePngDataUrl(PngDataUrl(2400, 1260), out var bytes));
            CollectionAssert.AreEqual(PngHeader(2400, 1260), bytes);
        }

        [DataTestMethod]
        // A few hundred bytes of PNG can declare a bitmap of hundreds of megabytes.
        [DataRow(8192u, 8192u)]
        [DataRow(uint.MaxValue, uint.MaxValue)]
        [DataRow(1u, 12_000_001u)]
        [DataRow(0u, 630u)]
        [DataRow(1200u, 0u)]
        public void TryDecodePngDataUrl_DeclaredSizeOutsidePixelBudget_IsRefused(uint width, uint height)
        {
            Assert.IsFalse(FluencyShare.TryDecodePngDataUrl(PngDataUrl(width, height), out var bytes));
            Assert.AreEqual(0, bytes.Length);
        }

        [TestMethod]
        public void TryDecodePngDataUrl_PixelBudgetBoundary_IsAllowed()
        {
            Assert.IsTrue(FluencyShare.TryDecodePngDataUrl(PngDataUrl(4000, 3000), out _), "exactly MaxImagePixels");
        }

        [TestMethod]
        public void TryDecodePngDataUrl_FirstChunkNotIhdr_IsRefused()
        {
            var png = PngHeader(2400, 1260);
            png[PngSignature.Length + 4] = (byte)'I'; png[PngSignature.Length + 5] = (byte)'D'; png[PngSignature.Length + 6] = (byte)'A'; png[PngSignature.Length + 7] = (byte)'T';
            Assert.IsFalse(FluencyShare.TryDecodePngDataUrl("data:image/png;base64," + Convert.ToBase64String(png), out _));

            // The signature alone, with no chunk to read the size from.
            Assert.IsFalse(FluencyShare.TryDecodePngDataUrl("data:image/png;base64," + Convert.ToBase64String(PngSignature), out _));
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
