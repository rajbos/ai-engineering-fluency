/**
 * Bounds for decoding untrusted MessagePack.
 *
 * `@msgpack/msgpack` has no limit on the number of values it creates, and it allocates an array at
 * the length its header claims before reading any element. A byte cap alone is therefore not enough:
 * one input byte can become an object of a hundred bytes or more, and a five-byte header can claim
 * billions of elements. {@link decodeMsgpackBounded} walks the headers first, allocating nothing,
 * and stops at the first header that breaks the budget, so nothing is materialized for such input.
 */
import { decodeMulti } from '@msgpack/msgpack';

export interface MsgpackBudget {
	/** Every value counts as one: scalars, map keys, map values, and the containers themselves. */
	maxValues: number;
	/** Concatenated top-level objects in the stream. */
	maxObjects: number;
}

/** Values decoded so far, for payloads that share one budget (a stream and the MessagePack nested in it). */
export interface MsgpackTally { values: number }

/** `malformed`: truncated, or not MessagePack; the decoder would throw on it. */
export type MsgpackCheck = 'ok' | 'over-budget' | 'malformed';

/** Thrown for data over its {@link MsgpackBudget}, before any of it is decoded. */
export class MsgpackBudgetError extends RangeError {}

/** Payload bytes after the type byte, for the fixed-size types 0xc0-0xdf. */
const FIXED_PAYLOAD: Readonly<Record<number, number>> = {
	0xc0: 0, 0xc2: 0, 0xc3: 0,                      // nil, false, true
	0xca: 4, 0xcb: 8,                               // float 32/64
	0xcc: 1, 0xcd: 2, 0xce: 4, 0xcf: 8,             // uint 8-64
	0xd0: 1, 0xd1: 2, 0xd2: 4, 0xd3: 8,             // int 8-64
	0xd4: 2, 0xd5: 3, 0xd6: 5, 0xd7: 9, 0xd8: 17,   // fixext 1-16, with their type byte
};

/** Types with a length field: its width, plus fixed extra payload (`extra`) or values per entry (`children`). */
const SIZED: Readonly<Record<number, { width: 1 | 2 | 4; extra?: number; children?: 1 | 2 }>> = {
	0xc4: { width: 1 }, 0xc5: { width: 2 }, 0xc6: { width: 4 },                                  // bin
	0xc7: { width: 1, extra: 1 }, 0xc8: { width: 2, extra: 1 }, 0xc9: { width: 4, extra: 1 },    // ext
	0xd9: { width: 1 }, 0xda: { width: 2 }, 0xdb: { width: 4 },                                  // str
	0xdc: { width: 2, children: 1 }, 0xdd: { width: 4, children: 1 },                            // array
	0xde: { width: 2, children: 2 }, 0xdf: { width: 4, children: 2 },                            // map
};

interface Header {
	/** Offset of the next header. */
	next: number;
	/** Values this container claims to hold (0 for scalars). */
	children: number;
}

function readHeader(view: DataView, pos: number): Header | undefined {
	const type = view.getUint8(pos);
	const start = pos + 1;
	if (type < 0x80 || type >= 0xe0) { return { next: start, children: 0 }; }        // fixint
	if (type < 0x90) { return { next: start, children: (type - 0x80) * 2 }; }        // fixmap
	if (type < 0xa0) { return { next: start, children: type - 0x90 }; }              // fixarray
	if (type < 0xc0) { return { next: start + type - 0xa0, children: 0 }; }          // fixstr
	const fixed = FIXED_PAYLOAD[type];
	if (fixed !== undefined) { return { next: start + fixed, children: 0 }; }
	const sized = SIZED[type];
	if (!sized || start + sized.width > view.byteLength) { return undefined; }
	const length = sized.width === 1 ? view.getUint8(start) : sized.width === 2 ? view.getUint16(start) : view.getUint32(start);
	const body = start + sized.width;
	return sized.children
		? { next: body, children: length * sized.children }
		: { next: body + length + (sized.extra ?? 0), children: 0 };
}

/**
 * Checks a stream of concatenated MessagePack objects against `budget` without decoding it. The
 * values already in `tally` count towards the budget; those of a stream that passes are added to it.
 */
export function checkMsgpackBudget(bytes: Uint8Array, budget: MsgpackBudget, tally: MsgpackTally = { values: 0 }): MsgpackCheck {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	let pos = 0;
	let values = tally.values;
	let objects = 0;
	/** Values the open containers still have to deliver. */
	let pending = 0;
	while (pos < bytes.length) {
		if (pending === 0) {
			values++;
			if (++objects > budget.maxObjects) { return 'over-budget'; }
		} else {
			pending--;
		}
		const header = readHeader(view, pos);
		if (!header) { return 'malformed'; }
		pos = header.next;
		// Counted when claimed, not when read: the decoder allocates on the claim.
		values += header.children;
		pending += header.children;
		if (values > budget.maxValues) { return 'over-budget'; }
		// Every value takes at least one byte.
		if (pending > bytes.length - pos) { return 'malformed'; }
	}
	if (pos !== bytes.length || pending > 0) { return 'malformed'; }
	tally.values = values;
	return 'ok';
}

/**
 * Decodes a stream of concatenated MessagePack objects, or throws before materializing anything
 * when it is over `budget` or malformed. Pass one `tally` for all payloads that share the budget.
 */
export function decodeMsgpackBounded(bytes: Uint8Array, budget: MsgpackBudget, tally?: MsgpackTally): unknown[] {
	const check = checkMsgpackBudget(bytes, budget, tally);
	if (check === 'over-budget') {
		throw new MsgpackBudgetError(`MessagePack data exceeds the limit of ${budget.maxObjects} objects or ${budget.maxValues} values`);
	}
	if (check === 'malformed') { throw new RangeError('Malformed MessagePack data'); }
	return Array.from(decodeMulti(bytes));
}
