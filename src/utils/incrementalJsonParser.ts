/** Longest stretch of parsing before the event loop gets a turn. */
const DEFAULT_SLICE_MS = 8;

export interface IncrementalJsonParseOptions {
	/** Parse at most this long before yielding to the event loop. Default 8 ms. */
	sliceMs?: number;
	/** Clock, injectable for tests. */
	now?: () => number;
	/** How to yield to the event loop. Default `setImmediate`. */
	yieldToEventLoop?: () => Promise<void>;
}

const defaultYield = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

const QUOTE = 0x22, BACKSLASH = 0x5c, COMMA = 0x2c, COLON = 0x3a;
const OPEN_BRACE = 0x7b, CLOSE_BRACE = 0x7d, OPEN_BRACKET = 0x5b, CLOSE_BRACKET = 0x5d;

/**
 * `JSON.parse(bytes.toString('utf8'))` for a JSON object whose top-level `field` holds a large
 * object (a cache snapshot's `entries`), without blocking the event loop for the whole document.
 * One `JSON.parse` of a snapshot of tens of megabytes froze the extension host for several hundred
 * milliseconds at startup. Here the members of `field` are located with a small scanner and parsed
 * one at a time, and the event loop gets a turn at least every `sliceMs`. Every other part of the
 * document is parsed whole, so the scanner only ever has to find where a value ends.
 *
 * It works on the raw UTF-8 bytes and decodes one value at a time: decoding the whole file into a
 * single string, and V8's first access to a string that size, each took tens of milliseconds in one
 * go. Scanning bytes is safe because every character the scanner looks for (quote, backslash,
 * braces, brackets, comma, colon, whitespace) is ASCII, and in UTF-8 no byte of a multi-byte
 * character is ever in the ASCII range.
 *
 * Returns what `JSON.parse` of the decoded text would return. Rejects with a `SyntaxError` where
 * `JSON.parse` would throw, including on trailing content; a document that is not an object, or
 * whose `field` is not an object, is simply handed to `JSON.parse`.
 */
export async function parseJsonIncrementally(bytes: Uint8Array, field: string, options: IncrementalJsonParseOptions = {}): Promise<unknown> {
	const text = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const sliceMs = options.sliceMs ?? DEFAULT_SLICE_MS;
	const now = options.now ?? Date.now;
	const yieldToEventLoop = options.yieldToEventLoop ?? defaultYield;
	const start = skipWhitespace(text, 0);
	if (text[start] !== OPEN_BRACE) { return JSON.parse(text.toString('utf8')); }
	let sliceStart = now();
	const result: Record<string, unknown> = {};
	const end = await forEachMember(text, start, async (key, valueStart) => {
		if (key !== field || byteAt(text, valueStart) !== OPEN_BRACE) {
			const valueEnd = scanValue(text, valueStart);
			setOwn(result, key, JSON.parse(text.toString('utf8', valueStart, valueEnd)));
			return valueEnd;
		}
		// The big one: its end is found by walking its members (which yields), never by scanning
		// ahead over the whole object in one go.
		const members: Record<string, unknown> = {};
		const membersEnd = await forEachMember(text, valueStart, async (memberKey, memberStart) => {
			const memberEnd = scanValue(text, memberStart);
			setOwn(members, memberKey, JSON.parse(text.toString('utf8', memberStart, memberEnd)));
			if (now() - sliceStart >= sliceMs) { await yieldToEventLoop(); sliceStart = now(); }
			return memberEnd;
		});
		setOwn(result, key, members);
		return membersEnd;
	});
	if (skipWhitespace(text, end) !== text.length) { throw syntaxError('Unexpected content after the JSON document', end); }
	return result;
}

/**
 * Walk the members of the object starting at `open` (its `{`), calling `visit` with each key and
 * where its raw value starts; `visit` consumes the value and resolves with the index just past it.
 * Resolves with the index just past the object's closing `}`.
 */
async function forEachMember(
	text: Buffer,
	open: number,
	visit: (key: string, valueStart: number) => Promise<number>,
): Promise<number> {
	let i = skipWhitespace(text, open + 1);
	if (byteAt(text, i) === CLOSE_BRACE) { return i + 1; }
	for (;;) {
		if (byteAt(text, i) !== QUOTE) { throw syntaxError('Expected a property name', i); }
		const keyEnd = scanString(text, i);
		const key = JSON.parse(text.toString('utf8', i, keyEnd)) as string;
		i = skipWhitespace(text, keyEnd);
		if (byteAt(text, i) !== COLON) { throw syntaxError('Expected ":" after a property name', i); }
		i = skipWhitespace(text, await visit(key, skipWhitespace(text, i + 1)));
		const c = byteAt(text, i);
		if (c === CLOSE_BRACE) { return i + 1; }
		if (c !== COMMA) { throw syntaxError('Expected "," or "}" after a property value', i); }
		i = skipWhitespace(text, i + 1);
	}
}

/**
 * Index just past the value starting at `start`. Only finds the end: strings are skipped
 * escape-aware and containers by bracket depth; `JSON.parse` of the slice does the validating.
 */
function scanValue(text: Buffer, start: number): number {
	const first = byteAt(text, start);
	if (first === QUOTE) { return scanString(text, start); }
	if (first === OPEN_BRACE || first === OPEN_BRACKET) { return scanContainer(text, start); }
	return scanLiteral(text, start);
}

/** Index just past the object or array opening at `start`, by bracket depth, skipping strings. */
function scanContainer(text: Buffer, start: number): number {
	let depth = 0;
	for (let i = start; i < text.length; i++) {
		const c = byteAt(text, i);
		if (c === QUOTE) { i = scanString(text, i) - 1; continue; }
		if (c === OPEN_BRACE || c === OPEN_BRACKET) { depth++; continue; }
		if ((c === CLOSE_BRACE || c === CLOSE_BRACKET) && --depth === 0) { return i + 1; }
	}
	throw syntaxError('Unterminated object or array', start);
}

/** A number, true, false or null: runs to the next delimiter. */
function scanLiteral(text: Buffer, start: number): number {
	let i = start;
	while (i < text.length) {
		const c = byteAt(text, i);
		if (c === COMMA || c === CLOSE_BRACE || c === CLOSE_BRACKET || isWhitespace(c)) { break; }
		i++;
	}
	if (i === start) { throw syntaxError('Expected a value', start); }
	return i;
}

/** Index just past the string whose opening quote is at `start`. */
function scanString(text: Buffer, start: number): number {
	for (let i = start + 1; i < text.length; i++) {
		const c = byteAt(text, i);
		if (c === BACKSLASH) { i++; continue; }
		if (c === QUOTE) { return i + 1; }
	}
	throw syntaxError('Unterminated string', start);
}

function skipWhitespace(text: Buffer, i: number): number {
	while (i < text.length && isWhitespace(byteAt(text, i))) { i++; }
	return i;
}

function isWhitespace(c: number): boolean {
	return c === 0x20 || c === 0x0a || c === 0x0d || c === 0x09;
}

/** Plain assignment, except that a `__proto__` key becomes an own property as `JSON.parse` makes it. */
function setOwn(target: Record<string, unknown>, key: string, value: unknown): void {
	if (key === '__proto__') {
		Object.defineProperty(target, key, { value, writable: true, enumerable: true, configurable: true });
	} else {
		target[key] = value;
	}
}

/** The byte at `i`, or NaN past the end (as `charCodeAt` returns), so a truncated document fails every check. */
function byteAt(text: Buffer, i: number): number {
	return i < text.length ? text[i] : NaN;
}

function syntaxError(message: string, position: number): SyntaxError {
	return new SyntaxError(`${message} in JSON at position ${position}`);
}
