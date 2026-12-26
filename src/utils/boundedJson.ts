/**
 * Pretty-prints decoded, untrusted binary-format data (MessagePack) as JSON of a bounded size.
 *
 * `JSON.stringify` has no output limit: it lists binary values byte by byte (a dozen or more characters
 * per input byte), escapes control characters to six characters each, and repeats the indentation
 * on every line of a nested value. Here binary values become a short preview, and the output
 * stops at `maxChars` with a marker saying what was left out, so it stays valid JSON.
 */

/** Bytes shown of a binary value. */
const BINARY_PREVIEW_BYTES = 32;
/** Deeper containers are replaced by a marker; it also bounds the recursion. */
const MAX_DEPTH = 100;
/** `\u0000`: the longest escape JSON.stringify writes for one character. */
const MAX_ESCAPED_LENGTH = 6;

function describeBinary(value: Uint8Array): string {
	const hex = Buffer.from(value.buffer, value.byteOffset, Math.min(value.byteLength, BINARY_PREVIEW_BYTES)).toString('hex');
	return `[binary, ${value.byteLength} bytes] ${hex}${value.byteLength > BINARY_PREVIEW_BYTES ? '…' : ''}`;
}

class BoundedJsonWriter {
	private readonly parts: string[] = [];
	constructor(private remaining: number) {}

	toString(): string { return this.parts.join(''); }

	write(value: unknown, depth: number): void {
		if (value instanceof Uint8Array) {
			this.emit(JSON.stringify(describeBinary(value)));
		} else if (typeof value === 'string') {
			this.writeString(value);
		} else if (typeof value === 'object' && value !== null && !(value instanceof Date)) {
			this.writeContainer(value, depth);
		} else {
			this.emit(JSON.stringify(value) ?? 'null');
		}
	}

	private emit(text: string): void {
		this.parts.push(text);
		this.remaining -= text.length;
	}

	private writeString(value: string): void {
		const room = Math.max(0, this.remaining);
		if (value.length <= room) {
			const json = JSON.stringify(value);
			if (json.length <= room) { this.emit(json); return; }
		}
		const kept = value.slice(0, Math.floor(room / MAX_ESCAPED_LENGTH));
		this.emit(JSON.stringify(`${kept}… [truncated: ${value.length - kept.length} more characters]`));
		this.remaining = 0;
	}

	private writeContainer(value: object, depth: number): void {
		if (Array.isArray(value)) {
			this.writeEntries('[]', value.length, depth, i => this.write(value[i], depth + 1), left => `"[truncated: ${left} more items]"`);
			return;
		}
		const entries = value as Record<string, unknown>;
		const keys = Object.keys(value);
		this.writeEntries('{}', keys.length, depth, i => {
			this.writeString(keys[i]);
			this.emit(': ');
			this.write(entries[keys[i]], depth + 1);
		}, left => `"[truncated]": "${left} more properties"`);
	}

	private writeEntries(brackets: string, count: number, depth: number, writeEntry: (i: number) => void, truncated: (left: number) => string): void {
		if (count === 0) { this.emit(brackets); return; }
		if (depth >= MAX_DEPTH) { this.emit(JSON.stringify(`[nested deeper than ${MAX_DEPTH} levels]`)); return; }
		const newline = `\n${'  '.repeat(depth + 1)}`;
		this.emit(brackets[0]);
		for (let i = 0; i < count; i++) {
			this.emit(i === 0 ? newline : `,${newline}`);
			if (this.remaining <= 0) { this.emit(truncated(count - i)); break; }
			writeEntry(i);
		}
		this.emit(`\n${'  '.repeat(depth)}${brackets[1]}`);
	}
}

/**
 * `JSON.stringify(value, null, 2)` for decoded data, limited to about `maxChars` characters (the
 * markers and closing brackets of a truncated document come on top).
 */
export function stringifyBounded(value: unknown, maxChars: number): string {
	const writer = new BoundedJsonWriter(maxChars);
	writer.write(value, 0);
	return writer.toString();
}
