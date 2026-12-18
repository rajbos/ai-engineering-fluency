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
        /// bytes do not start with the PNG signature.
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

            pngBytes = bytes;
            return true;
        }

        /// <summary>True when <paramref name="text"/> is non-empty and within <see cref="MaxCopyTextLength"/>.</summary>
        public static bool IsCopyTextAllowed(string? text)
            => !string.IsNullOrEmpty(text) && text!.Length <= MaxCopyTextLength;
    }
}
