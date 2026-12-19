/**
 * The `lang` attribute every webview document declares.
 */
import { resolvedLocale } from './l10n';

/**
 * The document language for a webview's `<html lang>`.
 *
 * Every view in this file renders localized text — a localized `<title>`, localized headings, or a
 * `localization` payload the view bundle renders from — so a hardcoded `lang="en"` tells assistive
 * technology to announce translated text with English pronunciation rules.
 *
 * Derived from the bundle that actually serves those strings, not from `vscode.env.language`:
 * `l10n.t()` falls back to the English bundle for every language without a
 * `package.nls.<locale>.json`, so on a French or Brazilian-Portuguese install the rendered text is
 * English and `lang="fr"` would be the same mismatch pointing the other way. `resolvedLocale()`
 * returns a LOCALE_BUNDLES id or `en`, a closed set of compile-time constants, so the value is
 * safe to interpolate into the quoted attribute.
 */
export function webviewDocumentLanguage(vscodeLanguage: string | undefined): string {
	return resolvedLocale((vscodeLanguage ?? '').trim());
}
