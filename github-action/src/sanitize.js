/**
 * Sanitizes free text (session titles) before it is interpolated into the PR comment.
 *
 * Session titles are user-written text, so they are treated like any other untrusted input
 * (same threat model as .github/workflows/validate-input.sh): strip bidirectional-override and
 * other control characters, zero-width and tag characters, and HTML comment blocks, then
 * truncate. GitHub's Markdown renderer sanitizes raw HTML in comments, and the bot marker makes
 * the comment's origin visible — this is defense in depth, not the only layer.
 */

// eslint-disable-next-line no-control-regex
const CONTROL_AND_INVISIBLE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF\u{E0000}-\u{E007F}]/gu;
const HTML_COMMENT = /<!--[\s\S]*?-->/g;

/** A safe, bounded string for comment interpolation. */
export function sanitizeText(text, maxLength = 80) {
	if (typeof text !== 'string') { return ''; }
	return text
		.replace(HTML_COMMENT, '')
		// Strip leftover comment markers too: an unclosed `<!--` (or stray `-->`) must not
		// reach the comment, or it could open an HTML comment that swallows following markup.
		.replace(/<!--/g, '')
		.replace(/-->/g, '')
		.replace(CONTROL_AND_INVISIBLE, '')
		.trim()
		.slice(0, maxLength);
}
