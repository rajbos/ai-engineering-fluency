/**
 * Keep credentials out of log lines and error messages (CL-02, docs/SECURITY-TESTING.md).
 *
 * The runner masks values that come from `secrets.*`, but not a token computed in an earlier
 * step or passed some other way, and error messages here quote HTTP response bodies, which a
 * proxy or misbehaving server can fill with the request's own Authorization header.
 */

/** Replace every occurrence of each non-empty secret in `text` with `[REDACTED]`. */
export function redactSecrets(text, secrets) {
	let out = String(text);
	for (const secret of secrets) {
		if (typeof secret === 'string' && secret.length > 0) { out = out.split(secret).join('[REDACTED]'); }
	}
	return out;
}

/**
 * The start of a failed response's body for an error message: redacted before it is cut, so
 * the cut cannot leave part of a token that the redaction would no longer match.
 */
export async function errorDetail(response, token, maxLength) {
	const body = await response.text().catch(() => '');
	return redactSecrets(body, [token]).slice(0, maxLength);
}

/**
 * Parse a success response as JSON without quoting it on failure: JSON.parse puts the start
 * of the body in its message, and a cut-off quote can hold part of a reflected token.
 */
export async function parseJsonBody(response, what) {
	const text = await response.text();
	try {
		return JSON.parse(text);
	} catch {
		throw new Error(`${what} returned a body that is not JSON`);
	}
}
