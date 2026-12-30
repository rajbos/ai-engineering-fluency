/**
 * Single source of truth for editor display-name → emoji icon mappings.
 *
 * Imported by both the extension host (extension.ts) and the webview bundles
 * (webview/shared/formatUtils.ts, webview/diagnostics/main.ts) so there is
 * exactly one place to add or change an icon.
 */

export const EDITOR_ICON_MAP: Record<string, string> = {
	'Antigravity': '🚀',
	'Claude Code': '🟠',
	'Claude Code CLI': '🟠',
	'Claude Code (VS Code)': '🟠',
	'Claude Desktop': '🟠',
	'Claude Desktop Cowork': '🟠',
	'Cline': '🤖',
	'Codex CLI': '🌀',
	'Continue': '▶️',
	'Copilot CLI': '🤖',
	'Copilot App': '🤖',
	'Copilot CLI (App)': '🤖', // pre-rename label of 'Copilot App'
	'Crush': '🦾',
	'Cursor': '🖱️', // pre-rename label of 'Grok Build' (kept for stored data)
	'Grok Build': '🖱️',
	'Devin': '🧠',
	'Devin CLI': '🧠',
	'Eclipse': '🌑',
	'Gemini CLI': '💎',
	'Hermes': '🪽',
	'JetBrains': '🧩',
	'Kilo Code': '🟣',
	'Kiro': '👻',
	'Kiro CLI': '👻',
	'Mistral Vibe': '🔥',
	'Mistral Vibe Desktop': '🖥️',
	'MS Scout (Copilot CLI)': '🔭',
	'OpenCode': '🟢',
	'Pi': 'π',
	'SSMS': '🗄️',
	'Unknown': '❓',
	'Visual Studio': '🪟',
	'VS Code': '💙',
	'VS Code Exploration': '🧪',
	'VS Code Insiders': '💚',
	'VS Code Server': '☁️',
	'VS Code Server (Insiders)': '☁️',
	'VSCodium': '🔷',
	'Windsurf': '🏄',
};

/** Returns the emoji icon for a known editor display name. Falls back to '📝'. */
export function getEditorIconByName(editor: string): string {
	return EDITOR_ICON_MAP[editor] ?? '📝';
}

/**
 * The kind of harness an editor display name is: a terminal agent, an IDE/editor
 * plugin, or a standalone desktop app. Lives next to the editor names so every host
 * (extension, CLI, desktop) groups editors the same way; an editor missing here is
 * `other` rather than guessed.
 */
export type HarnessKind = 'cli' | 'ide' | 'desktop' | 'other';

export const HARNESS_KIND_MAP: Record<string, HarnessKind> = {
	'Claude Code': 'cli',
	'Claude Code CLI': 'cli',
	'Codex CLI': 'cli',
	'Copilot CLI': 'cli',
	'Crush': 'cli',
	'Devin CLI': 'cli',
	'Gemini CLI': 'cli',
	'Hermes': 'cli',
	'Kiro CLI': 'cli',
	'Mistral Vibe': 'cli',
	'MS Scout (Copilot CLI)': 'cli',
	'OpenCode': 'cli',
	'Pi': 'cli',
	'Antigravity': 'ide',
	'Claude Code (VS Code)': 'ide',
	'Cline': 'ide',
	'Continue': 'ide',
	'Cursor': 'ide', // pre-rename label of 'Grok Build'
	'Grok Build': 'ide',
	'Eclipse': 'ide',
	'JetBrains': 'ide',
	'Kilo Code': 'ide',
	'Kiro': 'ide',
	'SSMS': 'ide',
	'Visual Studio': 'ide',
	'VS Code': 'ide',
	'VS Code Exploration': 'ide',
	'VS Code Insiders': 'ide',
	'VS Code Server': 'ide',
	'VS Code Server (Insiders)': 'ide',
	'VSCodium': 'ide',
	'Windsurf': 'ide',
	'Claude Desktop': 'desktop',
	'Claude Desktop Cowork': 'desktop',
	'Copilot App': 'desktop',
	'Copilot CLI (App)': 'desktop', // pre-rename label of 'Copilot App'
	'Mistral Vibe Desktop': 'desktop',
};

/** The harness kind for an editor display name; `other` when the name is not mapped. */
export function getHarnessKind(editor: string): HarnessKind {
	return Object.hasOwn(HARNESS_KIND_MAP, editor) ? HARNESS_KIND_MAP[editor] : 'other';
}
