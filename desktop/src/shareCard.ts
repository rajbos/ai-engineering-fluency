/**
 * Sharing the Fluency Score card from the desktop app. The page renders the card to a PNG and
 * posts it with the platform to share on; this module decides what the app does with that, so
 * nothing the page supplies picks an address or a file name. Free of `electron` imports so it is
 * unit-testable: main.ts passes in the folder and does the opening.
 */

import * as fs from 'fs';
import * as path from 'path';

/** The platforms the desktop app shares to. Mastodon is left out: it needs the user's own instance. */
export type DesktopSharePlatform = 'linkedin' | 'bluesky';

/** The extension's marketplace page, what a LinkedIn share links to. */
const MARKETPLACE_URL = 'https://marketplace.visualstudio.com/items?itemName=RobBos.ai-engineering-fluency';

/** The caption copied to the clipboard; the user pastes it next to the image they attach. Same text as the extension's `shareText`. */
export const SHARE_TEXT = 'I am tracking my AI usage through this great tracker: AI Engineering Fluency! Track your usage as well #AIEngineeringFluency';

/** Largest decoded card the app writes. The page renders a 1200x630 card, a few hundred KB at most. */
export const MAX_SHARE_CARD_BYTES = 8 * 1024 * 1024;

/** How many saved cards are kept; older ones are removed on the next share. */
export const SHARE_CARDS_KEPT = 10;

/** The fixed address to open for `platform`, or undefined for any other value. */
export function shareUrlFor(platform: unknown): string | undefined {
    switch (platform) {
        case 'linkedin': return `https://www.linkedin.com/sharing/share-offsite/?url=${encodeURIComponent(MARKETPLACE_URL)}`;
        case 'bluesky': return 'https://bsky.app/intent/compose';
        default: return undefined;
    }
}

/** The PNG bytes of a `data:image/png;base64,…` URL within the size limit; undefined for anything else. */
export function parsePngDataUrl(dataUrl: unknown): Buffer | undefined {
    if (typeof dataUrl !== 'string') { return undefined; }
    const match = /^data:image\/png;base64,([A-Za-z0-9+/]+={0,2})$/.exec(dataUrl.length > MAX_SHARE_CARD_BYTES * 2 ? '' : dataUrl);
    if (!match) { return undefined; }
    const bytes = Buffer.from(match[1], 'base64');
    // A PNG starts with its 8-byte signature; anything else is not an image this app should save.
    const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    if (bytes.length > MAX_SHARE_CARD_BYTES || bytes.length < signature.length || !signature.every((b, i) => bytes[i] === b)) { return undefined; }
    return bytes;
}

const CARD_FILE_PATTERN = /^ai-engineering-fluency-share-\d+\.png$/;

/**
 * Writes the card into `dir` under a name the app picks and removes all but the newest
 * {@link SHARE_CARDS_KEPT} cards. Returns the saved file's path.
 */
export function saveShareCard(dir: string, png: Buffer, now: number = Date.now()): string {
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `ai-engineering-fluency-share-${now}.png`);
    fs.writeFileSync(file, png);
    const cards = fs.readdirSync(dir).filter(name => CARD_FILE_PATTERN.test(name)).sort();
    for (const stale of cards.slice(0, Math.max(0, cards.length - SHARE_CARDS_KEPT))) {
        try { fs.unlinkSync(path.join(dir, stale)); } catch { /* best effort: a card still open elsewhere stays */ }
    }
    return file;
}
