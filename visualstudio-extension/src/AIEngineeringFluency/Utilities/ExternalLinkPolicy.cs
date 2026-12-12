using System;

namespace AIEngineeringFluency.Utilities
{
    /// <summary>
    /// Link-scheme allowlist for URLs the webview asks the host to open (security check
    /// WV-04 in docs/SECURITY-TESTING.md). Only absolute <c>http</c> and <c>https</c> URLs
    /// may be handed to the OS shell; <c>file:</c>, <c>command:</c>, <c>javascript:</c> and
    /// OS protocol handlers (for example <c>ms-msdt:</c>) are refused. Mirrors
    /// <c>ALLOWED_EXTERNAL_LINK_SCHEMES</c> in <c>src/externalLinks.ts</c>.
    /// </summary>
    public static class ExternalLinkPolicy
    {
        /// <summary>Returns true when <paramref name="url"/> may be opened in the system browser.</summary>
        public static bool IsAllowed(string? url)
        {
            if (string.IsNullOrWhiteSpace(url)) { return false; }
            if (!Uri.TryCreate(url!.Trim(), UriKind.Absolute, out var uri)) { return false; }
            return string.Equals(uri.Scheme, Uri.UriSchemeHttp, StringComparison.OrdinalIgnoreCase)
                || string.Equals(uri.Scheme, Uri.UriSchemeHttps, StringComparison.OrdinalIgnoreCase);
        }
    }
}
