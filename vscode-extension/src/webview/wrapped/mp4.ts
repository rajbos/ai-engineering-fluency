// A minimal MP4 writer for one silent, constant-frame-rate video track, just enough to turn the
// chunks a WebCodecs VideoEncoder produces into a file other apps open. DOM-free.

export interface Mp4Sample {
	data: Uint8Array;
	key: boolean;
}

export interface Mp4Track {
	codec: 'avc' | 'vp9';
	width: number;
	height: number;
	/** Frames per second; every sample lasts exactly one frame. */
	fps: number;
	/** The encoder's `decoderConfig.description` (the avcC record); required for `avc`. */
	description?: Uint8Array;
	/** In presentation order, the first one a key frame. */
	samples: readonly Mp4Sample[];
}

type Part = Uint8Array | number[];

const u16 = (value: number): number[] => [(value >>> 8) & 255, value & 255];
const u32 = (value: number): number[] => [(value >>> 24) & 255, (value >>> 16) & 255, (value >>> 8) & 255, value & 255];
const text = (value: string): number[] => Array.from(value, char => char.charCodeAt(0));
const zeros = (count: number): number[] => new Array<number>(count).fill(0);
const MATRIX = [0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000].flatMap(u32);

function concat(parts: readonly Part[]): Uint8Array<ArrayBuffer> {
	const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
	let at = 0;
	for (const part of parts) { out.set(part, at); at += part.length; }
	return out;
}

function box(type: string, ...parts: Part[]): Uint8Array {
	const size = 8 + parts.reduce((sum, part) => sum + part.length, 0);
	return concat([u32(size), text(type), ...parts]);
}

function fullBox(type: string, version: number, flags: number, ...parts: Part[]): Uint8Array {
	return box(type, u32(((version << 24) | flags) >>> 0), ...parts);
}

function sampleEntry(track: Mp4Track): Uint8Array {
	const visual = [...zeros(6), ...u16(1), ...zeros(16), ...u16(track.width), ...u16(track.height), ...u32(0x480000), ...u32(0x480000), ...zeros(4), ...u16(1), ...zeros(32), ...u16(24), 255, 255];
	if (track.codec === 'vp9') {
		// Profile 0, level 4.0, 8-bit 4:2:0, BT.709.
		return box('vp09', visual, fullBox('vpcC', 1, 0, [0, 40, (8 << 4) | (1 << 1), 1, 1, 1, 0, 0]));
	}
	if (!track.description) { throw new Error('H.264 needs the decoder description'); }
	return box('avc1', visual, box('avcC', track.description));
}

function sampleTable(track: Mp4Track, dataOffset: number): Uint8Array {
	const { samples } = track;
	const keys = samples.flatMap((sample, index) => (sample.key ? [index + 1] : []));
	return box('stbl',
		fullBox('stsd', 0, 0, u32(1), sampleEntry(track)),
		fullBox('stts', 0, 0, u32(1), u32(samples.length), u32(1)),
		fullBox('stss', 0, 0, u32(keys.length), keys.flatMap(u32)),
		// Every sample sits in one chunk.
		fullBox('stsc', 0, 0, u32(1), u32(1), u32(samples.length), u32(1)),
		fullBox('stsz', 0, 0, u32(0), u32(samples.length), samples.flatMap(sample => u32(sample.data.length))),
		fullBox('stco', 0, 0, u32(1), u32(dataOffset)));
}

function movie(track: Mp4Track, dataOffset: number): Uint8Array {
	const duration = u32(track.samples.length);
	const timescale = u32(track.fps);
	const media = box('mdia',
		fullBox('mdhd', 0, 0, zeros(8), timescale, duration, u16(0x55c4), u16(0)),
		fullBox('hdlr', 0, 0, zeros(4), text('vide'), zeros(12), text('Video'), [0]),
		box('minf',
			fullBox('vmhd', 0, 1, zeros(8)),
			box('dinf', fullBox('dref', 0, 0, u32(1), fullBox('url ', 0, 1))),
			sampleTable(track, dataOffset)));
	return box('moov',
		fullBox('mvhd', 0, 0, zeros(8), timescale, duration, u32(0x10000), u16(0x100), zeros(10), MATRIX, zeros(24), u32(2)),
		box('trak',
			fullBox('tkhd', 0, 3, zeros(8), u32(1), zeros(4), duration, zeros(16), MATRIX, u32(track.width * 65536), u32(track.height * 65536)),
			media));
}

/** The whole file, index first so it starts playing before it is fully downloaded. */
export function writeMp4(track: Mp4Track): Uint8Array<ArrayBuffer> {
	if (track.samples.length === 0 || !track.samples[0].key) { throw new Error('A video starts with a key frame'); }
	const head = box('ftyp', text('isom'), u32(512), text('isomiso2mp41'));
	// The index's size does not depend on the offset it holds, so a first pass measures it.
	const dataOffset = head.length + movie(track, 0).length + 8;
	const dataSize = track.samples.reduce((sum, sample) => sum + sample.data.length, 0);
	return concat([head, movie(track, dataOffset), u32(8 + dataSize), text('mdat'), ...track.samples.map(sample => sample.data)]);
}
