/** Text formatting shared by the Diagnostics tabs. */
import { escapeHtml } from "../shared/formatUtils";

export function formatDate(isoString: string | null): string {
  if (!isoString) {
    return "N/A";
  }
  try {
    return escapeHtml(new Date(isoString).toLocaleString());
  } catch {
    return escapeHtml(isoString);
  }
}

export function sanitizeNumber(value: number | undefined | null): string {
  if (value === undefined || value === null) {
    return "0";
  }
  const n = Number(value);
  if (!Number.isFinite(n)) {
    return "0";
  }
  return Math.floor(n).toString();
}

export function formatTokenCount(value: number | undefined | null): string {
  const n = Number(value ?? 0);
  if (!Number.isFinite(n) || n === 0) { return "0"; }
  if (n >= 1_000_000_000) { return `${(n / 1_000_000_000).toFixed(1)}B`; }
  if (n >= 1_000_000) { return `${(n / 1_000_000).toFixed(1)}M`; }
  if (n >= 1_000) { return `${(n / 1_000).toFixed(1)}K`; }
  return Math.floor(n).toString();
}

export function getFileName(filePath: string): string {
  const parts = filePath.split(/[/\\]/);
  return parts[parts.length - 1];
}

/**
 * Extract a friendly display name from a repository URL.
 * Supports HTTPS, SSH, and git:// URLs.
 * @param repoUrl The full repository URL
 * @returns A shortened display name like "owner/repo"
 */
export function getRepoDisplayName(repoUrl: string): string {
  if (!repoUrl) {
    return "";
  }

  // Remove .git suffix if present
  const url = repoUrl.replace(/\.git$/, "");

  // Handle SSH URLs like git@github.com:owner/repo
  if (url.includes("@") && url.includes(":")) {
    const colonIndex = url.lastIndexOf(":");
    const atIndex = url.lastIndexOf("@");
    if (colonIndex > atIndex) {
      return url.substring(colonIndex + 1);
    }
  }

  // Handle HTTPS/git URLs - extract path after the host
  try {
    // Handle URLs with explicit protocol
    if (url.includes("://")) {
      const urlObj = new URL(url);
      const pathParts = urlObj.pathname.split("/").filter((p) => p);
      if (pathParts.length >= 2) {
        return `${pathParts[pathParts.length - 2]}/${pathParts[pathParts.length - 1]}`;
      }
      return urlObj.pathname.replace(/^\//, "");
    }
  } catch {
    // URL parsing failed, return as-is
  }

  // Fallback: return the last part of the path
  const parts = url.split("/").filter((p) => p);
  if (parts.length >= 2) {
    return `${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
  }
  return url;
}

export function getEditorBadgeClass(editor: string): string {
  const lower = editor.toLowerCase();
  // MS Scout must be checked before generic 'copilot' to avoid misclassification.
  if (lower.includes("ms scout") || lower.includes("microsoft scout")) {
    return "editor-badge editor-badge-ms-scout";
  }
  if (lower.includes("visual studio")) {
    return "editor-badge editor-badge-vs";
  }
  if (lower.includes("jetbrains")) {
    return "editor-badge editor-badge-jetbrains";
  }
  if (lower.includes("mistral")) {
    return "editor-badge editor-badge-mistral-vibe";
  }
  // Antigravity must be checked before gemini (both contain 'gemini' in their path)
  if (lower.includes("antigravity")) {
    return "editor-badge editor-badge-antigravity";
  }
  if (lower.includes("gemini")) {
    return "editor-badge editor-badge-gemini-cli";
  }
  if (lower.includes("crush")) {
    return "editor-badge editor-badge-crush";
  }
  if (lower.includes("cursor")) {
    return "editor-badge editor-badge-cursor";
  }
  // Exact match required: 'copilot' contains the substring 'pi' and would false-positive.
  if (lower === 'pi') {
    return "editor-badge editor-badge-pi";
  }
  return "editor-badge";
}

export function safeText(value: unknown): string {
  if (value === null || value === undefined) {
    return "";
  }
  // Always convert to string and escape HTML to avoid XSS when inserting into innerHTML.
  return escapeHtml(String(value));
}
