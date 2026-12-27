/**
 * Escaping for text from session logs, local files or servers that is placed inside Markdown,
 * such as a status bar tooltip (CWE-94). Such text must show up literally: it may not add links,
 * images, HTML, code spans, headings, list items or table cells.
 */
import { sanitizeForDisplay } from './terminalSanitize';

/**
 * `value` as one line of literal Markdown text. Line breaks and control characters become spaces,
 * and every ASCII punctuation character gets a backslash, which CommonMark renders as the
 * character itself. Escaping all of them also covers entities (`&`), table pipes and the bare
 * URLs and e-mail addresses that GitHub-flavoured Markdown turns into links.
 */
export function escapeMarkdownText(value: string): string {
	return sanitizeForDisplay(value).replace(/[!-/:-@[-`{-~]/g, '\\$&');
}

/** Like {@link escapeMarkdownText}, but keeps blank lines as paragraph breaks. */
export function escapeMarkdownParagraphs(value: string): string {
	return value.split(/(?:\r?\n){2,}/).map(escapeMarkdownText).filter(p => p !== '').join('\n\n');
}
