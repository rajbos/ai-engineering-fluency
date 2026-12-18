using System;
using System.IO;
using System.Text.Json;

namespace AIEngineeringFluency.Data
{
    /// <summary>
    /// Host-side handling for the messages the shared Diagnostics webview posts.
    /// Kept free of WPF and Visual Studio types so it can be unit tested.
    /// </summary>
    internal static class DiagnosticsMessages
    {
        /// <summary>
        /// Reads the plain-text report out of a Diagnostics view payload
        /// (<c>diagnostics --json</c>). Returns <c>null</c> when the payload is missing,
        /// malformed or carries no report.
        /// </summary>
        public static string? ReadReport(string? diagnosticsJson)
        {
            if (string.IsNullOrWhiteSpace(diagnosticsJson)) { return null; }
            try
            {
                using var doc = JsonDocument.Parse(diagnosticsJson!);
                if (doc.RootElement.ValueKind == JsonValueKind.Object &&
                    doc.RootElement.TryGetProperty("report", out var report) &&
                    report.ValueKind == JsonValueKind.String)
                {
                    return report.GetString();
                }
            }
            catch (JsonException)
            {
                // Malformed payload: there is no report to copy.
            }
            return null;
        }

        /// <summary>
        /// Resolves a path the webview asked to reveal to an existing local file or folder,
        /// or <c>null</c> when it must be refused.
        /// </summary>
        /// <remarks>
        /// The path comes from the page, so only a drive-letter path is accepted: a UNC or
        /// device path would make Explorer (and the existence check itself) contact another
        /// machine. Sessions of database-backed editors are virtual paths
        /// (<c>…\opencode.db#&lt;id&gt;</c>); those resolve to the database file.
        /// </remarks>
        public static string? ResolveRevealTarget(string? requested)
        {
            if (string.IsNullOrWhiteSpace(requested)) { return null; }
            var candidate = requested!.Trim();

            // A quote cannot be part of a Windows path and would break out of the
            // quoted Explorer argument.
            if (candidate.IndexOf('"') >= 0) { return null; }
            if (!IsDriveLetterPath(candidate)) { return null; }

            try
            {
                var full = Path.GetFullPath(candidate);
                if (!IsDriveLetterPath(full)) { return null; }
                if (File.Exists(full) || Directory.Exists(full)) { return full; }

                var hash = full.IndexOf('#');
                if (hash > 0)
                {
                    var backing = full.Substring(0, hash);
                    if (File.Exists(backing)) { return backing; }
                }
            }
            catch (Exception ex) when (ex is ArgumentException || ex is NotSupportedException || ex is PathTooLongException || ex is System.Security.SecurityException)
            {
                // Not a usable path.
            }
            return null;
        }

        /// <summary>True for <c>C:\…</c> or <c>C:/…</c>; false for UNC, device and relative paths.</summary>
        private static bool IsDriveLetterPath(string path)
        {
            return path.Length >= 3
                && ((path[0] >= 'A' && path[0] <= 'Z') || (path[0] >= 'a' && path[0] <= 'z'))
                && path[1] == ':'
                && (path[2] == '\\' || path[2] == '/');
        }
    }
}
