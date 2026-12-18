import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { MAX_SHARE_CARD_BYTES, SHARE_CARDS_KEPT, SHARE_TEXT, parsePngDataUrl, saveShareCard, shareUrlFor } from '../shareCard';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const pngDataUrl = (body: Buffer = Buffer.from('card')) => `data:image/png;base64,${Buffer.concat([PNG_SIGNATURE, body]).toString('base64')}`;

test('LinkedIn and Bluesky open their fixed share address; nothing else resolves to one', () => {
    assert.match(shareUrlFor('linkedin') ?? '', /^https:\/\/www\.linkedin\.com\/sharing\/share-offsite\/\?url=https%3A%2F%2Fmarketplace\.visualstudio\.com%2F/);
    assert.equal(shareUrlFor('bluesky'), 'https://bsky.app/intent/compose');
    for (const other of ['mastodon', 'twitter', 'https://evil.example/', '', undefined, null, 5, {}, ['linkedin']]) {
        assert.equal(shareUrlFor(other), undefined, String(other));
    }
});

test('the caption is the extension\'s share text, with the hashtag', () => {
    assert.match(SHARE_TEXT, /#AIEngineeringFluency$/);
});

test('a PNG data URL decodes to its bytes', () => {
    const bytes = parsePngDataUrl(pngDataUrl(Buffer.from('hello')));
    assert.ok(bytes);
    assert.deepEqual([...bytes.subarray(0, 8)], [...PNG_SIGNATURE]);
    assert.equal(bytes.subarray(8).toString(), 'hello');
});

test('anything that is not a base64 PNG is refused', () => {
    assert.equal(parsePngDataUrl(undefined), undefined);
    assert.equal(parsePngDataUrl(42), undefined);
    assert.equal(parsePngDataUrl('data:image/jpeg;base64,/9j/4AAQ'), undefined, 'another image type');
    assert.equal(parsePngDataUrl('data:image/png;base64,not base64!'), undefined, 'not base64');
    assert.equal(parsePngDataUrl('https://example.com/card.png'), undefined, 'a URL, not data');
    assert.equal(parsePngDataUrl('data:image/svg+xml;base64,PHN2Zz48L3N2Zz4='), undefined, 'a script-capable image');
    assert.equal(parsePngDataUrl(`data:image/png;base64,${Buffer.from('<script>alert(1)</script>').toString('base64')}`), undefined, 'right type, wrong bytes');
});

test('a card larger than the limit is refused', () => {
    assert.ok(parsePngDataUrl(pngDataUrl(Buffer.alloc(1000))));
    assert.equal(parsePngDataUrl(pngDataUrl(Buffer.alloc(MAX_SHARE_CARD_BYTES + 1))), undefined);
});

test('saving writes the card under an app-chosen name and keeps only the newest few', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'share-cards-'));
    try {
        const target = path.join(dir, 'share-cards');
        for (let i = 0; i < SHARE_CARDS_KEPT + 3; i++) { saveShareCard(target, Buffer.from(`card-${i}`), 1_000_000 + i); }
        const file = saveShareCard(target, Buffer.from('latest'), 2_000_000);
        assert.equal(path.dirname(file), target);
        assert.equal(path.basename(file), 'ai-engineering-fluency-share-2000000.png');
        assert.equal(fs.readFileSync(file, 'utf8'), 'latest');
        const left = fs.readdirSync(target).sort();
        assert.equal(left.length, SHARE_CARDS_KEPT);
        assert.equal(left[left.length - 1], 'ai-engineering-fluency-share-2000000.png');
        assert.ok(!left.includes('ai-engineering-fluency-share-1000000.png'), 'the oldest card was removed');
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('saving never removes files that are not share cards', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'share-cards-'));
    try {
        fs.writeFileSync(path.join(dir, 'notes.txt'), 'keep me');
        for (let i = 0; i < SHARE_CARDS_KEPT + 2; i++) { saveShareCard(dir, Buffer.from('x'), 1_000 + i); }
        assert.equal(fs.readFileSync(path.join(dir, 'notes.txt'), 'utf8'), 'keep me');
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
