/**
 * Sanitizes free text (session titles) before it is interpolated into the PR comment.
 *
 * Session titles are user-written text, so they are treated like any other untrusted input
 * (same threat model as .github/workflows/validate-input.sh): strip bidirectional-override and
 * other control characters, and ALL angle brackets, collapse every whitespace run (including
 * line breaks) to one space, then truncate. Removing every `<`/`>` — not just matching comment
 * syntax — means no tag or comment opener/closer (including the HTML5 `--!>` end-tag form) can
 * survive into the comment. GitHub's Markdown renderer sanitizes raw HTML in comments, and the
 * bot marker makes the comment's origin visible — this is defense in depth, not the only layer.
 */

// eslint-disable-next-line no-control-regex
const CONTROL_AND_INVISIBLE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF\u{E0000}-\u{E007F}]/gu;

/** A safe, bounded, single-line string for comment interpolation. */
export function sanitizeText(text, maxLength = 80) {
	if (typeof text !== 'string') { return ''; }
	return text
		.replace(CONTROL_AND_INVISIBLE, '')
		.replace(/[<>]/g, '')
		.replace(/\s+/g, ' ')
		.trim()
		.slice(0, maxLength);
}

/** A zero-width space as an HTML entity: renders as nothing but breaks GitHub's autolinkers. */
const ZWSP = '&#8203;';

/**
 * Neutralize Markdown in a single line of (already sanitized) untrusted text, so it renders as
 * the literal characters and cannot add links, images, emphasis, tables or code spans to the
 * bot comment, nor ping people or cross-reference issues:
 * - `&` becomes `&amp;`, so the text cannot smuggle in its own HTML entities;
 * - Markdown punctuation is backslash-escaped;
 * - `@` (user/team mentions), `#` (issue references) and `://` / `www.` (bare-URL autolinks) get
 *   a zero-width space entity, the same trick bots such as Renovate use.
 */
export function escapeMarkdown(text) {
	if (typeof text !== 'string') { return ''; }
	return text
		.replace(/&/g, '&amp;')
		.replace(/[\\`*_{}[\]()!|~]/g, '\\$&')
		.replace(/[@#]/g, `$&${ZWSP}`)
		.replace(/:\/\//g, `:${ZWSP}//`)
		.replace(/www\./gi, (m) => `${m.slice(0, 3)}${ZWSP}.`);
}

/** sanitizeText then escapeMarkdown: the form every free-text comment value must take. */
export function commentText(text, maxLength = 80) {
	return escapeMarkdown(sanitizeText(text, maxLength));
}

/**
 * Collapse text that may echo untrusted content (CLI stderr, API error bodies) to one line
 * before it is logged. The runner treats a log line that starts with `::` as a workflow
 * command, so a multi-line value could otherwise inject `::error::`, `::add-mask::` or
 * `::stop-commands::` lines into the job; on one line it stays behind our `[pr-ai-cost]` prefix.
 */
export function toLogLine(text, maxLength = 500) {
	return String(text ?? '').replace(/[\r\n\u2028\u2029]+/g, ' ').slice(0, maxLength);
}

/**
 * A `cli-version` input must be an exact npm version or a dist-tag (`latest`, `next`,
 * `0.8.1`, `1.0.0-beta.2`). It becomes part of the `npx` package spec and is echoed into the
 * comment and the sharing-server report, so anything else (a URL, a path, `foo@git+https://…`,
 * whitespace) is rejected instead of being handed to npm.
 */
export function isValidCliVersion(version) {
	return typeof version === 'string' && /^[0-9A-Za-z][0-9A-Za-z.+-]{0,63}$/.test(version);
}
