using System;

namespace AIEngineeringFluency.Utilities
{
    /// <summary>
    /// Allow-lists and decoding for the Fluency Score "share" buttons of the maturity view.
    ///
    /// The bundle posts <c>shareToSocial { platform, dataUrl }</c> (a rendered PNG card) and
    /// <c>copyText { text }</c>. As in the VS Code host (<c>MaturityPanel</c>), the platform is
    /// checked against a fixed list and the destination is looked up here, so nothing the
    /// webview sends can become a URL. Pure functions, so they are unit-tested without an IDE.
    /// </summary>
    public static class FluencyShare
    {
        /// <summary>What the LinkedIn share links to.</summary>
        public const string MarketplaceUrl = "https://marketplace.visualstudio.com/items?itemName=RobBos.ai-engineering-fluency";

        /// <summary>Upper bound for a decoded card image, so a hostile or broken message cannot exhaust memory.</summary>
        public const int MaxImageBytes = 16 * 1024 * 1024;

        /// <summary>
        /// Most pixels a card may declare. The compressed size says nothing about the decoded
        /// bitmap (a few hundred KB of PNG can declare hundreds of megabytes of pixels), and the
        /// bitmap is decoded on the UI thread. The real card is 2400x1260 (about 3 million
        /// pixels); this allows four times that, about 48 MiB decoded.
        /// </summary>
        public const long MaxImagePixels = 12_000_000;

        /// <summary>Longest text <c>copyText</c> writes to the clipboard (matches the desktop app's bound).</summary>
        public const int MaxCopyTextLength = 1_000_000;

        private const string PngDataUrlPrefix = "data:image/png;base64,";
        private static readonly byte[] PngSignature = { 0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A };

        /// <summary>
        /// The compose/share page for <paramref name="platform"/> (<c>linkedin</c>, <c>bluesky</c>,
        /// <c>mastodon</c>; exact, case-sensitive ids as the bundle posts them). False for anything else.
        /// </summary>
        public static bool TryGetTarget(string? platform, out string platformName, out string url)
        {
            switch (platform)
            {
                case "linkedin":
                    platformName = "LinkedIn";
                    url = "https://www.linkedin.com/sharing/share-offsite/?url=" + Uri.EscapeDataString(MarketplaceUrl);
                    return true;
                case "bluesky":
                    platformName = "Bluesky";
                    url = "https://bsky.app/intent/compose";
                    return true;
                case "mastodon":
                    platformName = "Mastodon";
                    url = "https://mastodon.social/share";
                    return true;
                default:
                    platformName = string.Empty;
                    url = string.Empty;
                    return false;
            }
        }

        /// <summary>
        /// Decodes a <c>data:image/png;base64,...</c> URL to the PNG's bytes. False when it is not
        /// a PNG data URL, is not valid base64, exceeds <see cref="MaxImageBytes"/>, or the decoded
        /// bytes do not start with the PNG signature followed by an IHDR chunk whose dimensions
        /// are non-zero and within <see cref="MaxImagePixels"/>.
        /// </summary>
        public static bool TryDecodePngDataUrl(string? dataUrl, out byte[] pngBytes)
        {
            pngBytes = Array.Empty<byte>();
            if (dataUrl == null || !dataUrl.StartsWith(PngDataUrlPrefix, StringComparison.Ordinal)) { return false; }

            // Base64 inflates by 4/3; refuse before decoding rather than after.
            var encodedLength = dataUrl.Length - PngDataUrlPrefix.Length;
            if (encodedLength == 0 || (long)encodedLength / 4 * 3 > MaxImageBytes) { return false; }

            byte[] bytes;
            try { bytes = Convert.FromBase64String(dataUrl.Substring(PngDataUrlPrefix.Length)); }
            catch (FormatException) { return false; }

            if (bytes.Length < PngSignature.Length) { return false; }
            for (var i = 0; i < PngSignature.Length; i++)
            {
                if (bytes[i] != PngSignature[i]) { return false; }
            }
            if (!TryReadPngDimensions(bytes, out var width, out var height)) { return false; }
            // Bound each side first: two 32-bit maxima multiply past a signed 64-bit value and
            // would wrap to a negative product that passes the budget check.
            if (width == 0 || height == 0 || width > MaxImagePixels || height > MaxImagePixels) { return false; }
            if ((long)width * height > MaxImagePixels) { return false; }

            pngBytes = bytes;
            return true;
        }

        /// <summary>
        /// Reads the declared width and height from the IHDR chunk, which the PNG format requires
        /// to come first: 4-byte length (13), the type "IHDR", then big-endian width and height.
        /// </summary>
        private static bool TryReadPngDimensions(byte[] png, out uint width, out uint height)
        {
            width = 0;
            height = 0;
            const int ihdr = 8; // right after the signature
            if (png.Length < ihdr + 16) { return false; }
            if (ReadUInt32BigEndian(png, ihdr) != 13) { return false; }
            if (png[ihdr + 4] != (byte)'I' || png[ihdr + 5] != (byte)'H' || png[ihdr + 6] != (byte)'D' || png[ihdr + 7] != (byte)'R') { return false; }
            width  = ReadUInt32BigEndian(png, ihdr + 8);
            height = ReadUInt32BigEndian(png, ihdr + 12);
            return true;
        }

        private static uint ReadUInt32BigEndian(byte[] bytes, int offset)
            => ((uint)bytes[offset] << 24) | ((uint)bytes[offset + 1] << 16) | ((uint)bytes[offset + 2] << 8) | bytes[offset + 3];

        /// <summary>True when <paramref name="text"/> is non-empty and within <see cref="MaxCopyTextLength"/>.</summary>
        public static bool IsCopyTextAllowed(string? text)
            => !string.IsNullOrEmpty(text) && text!.Length <= MaxCopyTextLength;
    }
}
