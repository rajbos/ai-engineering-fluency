import test from 'node:test';
import * as assert from 'node:assert/strict';
import type { SessionFileCache } from '../../../src/types';
import { buildWrappedData } from '../../../src/wrappedBuilder';
import type { WrappedPeriodData } from '../../../src/wrappedData';
import { readMp4 } from '../../src/wrappedPanel';
import { writeMp4 } from '../../src/webview/wrapped/mp4';
import { buildSlides, slideSeconds } from '../../src/webview/wrapped/slides';
import { PROJECT_URL, videoPeriod, videoShoutout, videoSlides, videoSlideSeconds } from '../../src/webview/wrapped/videoPlan';

const NOW = new Date(2026, 11, 9, 12, 0, 0);
const ranked = (name: string) => [{ name, value: 10, share: 1 }];

/** A period with a sentinel name in every field that can carry a private one. */
function privatePeriod(): WrappedPeriodData {
	const day = '2026-03-02';
	const usage = { 'claude-opus-4.5': { inputTokens: 500, outputTokens: 500, sessions: 1 } };
	const session: SessionFileCache = {
		tokens: 1000, interactions: 2, modelUsage: usage, mtime: NOW.getTime(),
		dailyRollups: { [day]: { tokens: 1000, actualTokens: 0, thinkingTokens: 0, interactions: 2, modelUsage: usage } },
	};
	const period = buildWrappedData([{ editor: 'VS Code', session, sessionFile: '/a' }], { now: NOW, modelPricing: {}, toolNameMap: {} }).periods.year;
	return {
		...period,
		repositories: ranked('SECRET-repo'),
		repositoryCount: 7,
		habits: { ...period.habits, analyzedSessions: 1, toolCalls: 10, tools: ranked('Bash'), skills: ranked('SECRET-skill'), mcpServers: ranked('SECRET-server') },
	};
}

test('wrapped video: no slide holds a repository, skill or MCP server name', () => {
	const period = privatePeriod();
	const panel = buildSlides(period).map(slide => slide.html).join('');
	for (const name of ['SECRET-repo', 'SECRET-skill', 'SECRET-server']) { assert.ok(panel.includes(name), `the panel does show ${name}, so the check below means something`); }
	assert.ok(!JSON.stringify(videoSlides(period)).includes('SECRET'));
	assert.ok(!JSON.stringify(videoPeriod(period)).includes('SECRET'), 'nor does the data the scene and the summary card are drawn from');
});

test('wrapped video: keeps the story and the repository count, and leaves the panel\'s data alone', () => {
	const period = privatePeriod();
	const slides = videoSlides(period);
	assert.equal(slides[0].id, 'intro');
	assert.equal(slides.at(-1)?.id, 'summary');
	const places = slides.find(slide => slide.id === 'places');
	assert.ok(places?.html.includes('7 repositories'), places?.html);
	assert.equal(period.repositories[0].name, 'SECRET-repo');
	assert.equal(period.habits.skills?.length, 1);
});

test('wrapped video: slides stay up as long as autoplay keeps them in the panel', () => {
	for (const id of ['intro', 'models', 'moments', 'summary'] as const) {
		assert.equal(videoSlideSeconds(id), slideSeconds(id));
	}
	assert.equal(videoSlideSeconds('intro'), 8);
	assert.equal(videoSlideSeconds('moments'), 18);
});

test('wrapped video: the shoutout before the summary says where to get the extension', () => {
	const { title, line } = videoShoutout();
	assert.equal(title, 'Get your own');
	assert.equal(line, `Go to ${PROJECT_URL} to download the extension`);
	assert.equal(PROJECT_URL, 'github.com/rajbos/ai-engineering-fluency');
});

/** The payload of the first box of a type, searched through the boxes that contain others. */
function findBox(bytes: Buffer, type: string): Buffer | undefined {
	const containers = ['moov', 'trak', 'mdia', 'minf', 'stbl'];
	for (let at = 0; at < bytes.length;) {
		const size = bytes.readUInt32BE(at);
		assert.ok(size >= 8 && at + size <= bytes.length, `box at ${at} stays inside its parent`);
		const name = bytes.toString('latin1', at + 4, at + 8);
		const body = bytes.subarray(at + 8, at + size);
		if (name === type) { return body; }
		const inner = containers.includes(name) ? findBox(body, type) : undefined;
		if (inner) { return inner; }
		at += size;
	}
	return undefined;
}

const SAMPLES = [{ data: new Uint8Array([1, 2, 3]), key: true }, { data: new Uint8Array([4]), key: false }, { data: new Uint8Array([5, 6]), key: true }];

test('writeMp4: the index points at the frames, in order', () => {
	const file = Buffer.from(writeMp4({ codec: 'avc', width: 1920, height: 1080, fps: 30, description: new Uint8Array([9, 9]), samples: SAMPLES }));
	assert.equal(file.toString('latin1', 4, 8), 'ftyp');
	const offset = findBox(file, 'stco')?.readUInt32BE(8) ?? 0;
	assert.deepEqual([...file.subarray(offset)], [1, 2, 3, 4, 5, 6]);
	const sizes = findBox(file, 'stsz');
	assert.deepEqual([8, 12, 16, 20].map(at => sizes?.readUInt32BE(at)), [3, 3, 1, 2]);
	const keys = findBox(file, 'stss');
	assert.deepEqual([4, 8, 12].map(at => keys?.readUInt32BE(at)), [2, 1, 3]);
	const header = findBox(file, 'mdhd');
	assert.deepEqual([header?.readUInt32BE(12), header?.readUInt32BE(16)], [30, 3], 'three frames at 30 per second');
	assert.ok(findBox(file, 'stsd')?.includes('avc1'));
});

test('writeMp4: VP9 needs no description, H.264 does, and a video starts with a key frame', () => {
	const track = { codec: 'vp9' as const, width: 2, height: 2, fps: 30, samples: SAMPLES };
	assert.ok(findBox(Buffer.from(writeMp4(track)), 'stsd')?.includes('vp09'));
	assert.throws(() => writeMp4({ ...track, codec: 'avc' }), /description/);
	assert.throws(() => writeMp4({ ...track, samples: [] }), /key frame/);
	assert.throws(() => writeMp4({ ...track, samples: SAMPLES.slice(1) }), /key frame/);
});

test('readMp4: takes an MP4 as an ArrayBuffer or a Uint8Array, and nothing else', () => {
	const video = writeMp4({ codec: 'vp9', width: 2, height: 2, fps: 30, samples: SAMPLES });
	assert.equal(readMp4(video)?.length, video.length);
	assert.equal(readMp4(video.buffer)?.length, video.length);
	for (const bad of [undefined, 'ftyp', {}, new Uint8Array(4), new Uint8Array(64)]) { assert.equal(readMp4(bad), undefined); }
});
