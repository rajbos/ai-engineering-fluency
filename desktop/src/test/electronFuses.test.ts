/**
 * DK-06: the Electron fuse / ASAR integrity check in scripts/validate-desktop-fuses.js.
 * Uses synthetic fixtures only (a fake fuse wire, a hand-built asar and a minimal PE
 * file); the real packaged exe is checked by `pnpm run pack` / `pnpm run dist`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const fuses = require('../../../scripts/validate-desktop-fuses.js');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const pkg = require('../../package.json');

const HARDENED_WIRE = fuses.REQUIRED_FUSES.map((f: { value: boolean }) => (f.value ? 0x31 : 0x30));

function electronBinary(wire: number[]): Buffer {
    return Buffer.concat([Buffer.alloc(64, 0xcc), Buffer.from(fuses.SENTINEL, 'latin1'), Buffer.from([1, wire.length, ...wire]), Buffer.alloc(64, 0xcc)]);
}

function asar(header: string): Buffer {
    const json = Buffer.from(header, 'utf8');
    const out = Buffer.alloc(16 + json.length);
    out.writeUInt32LE(4, 0);
    out.writeUInt32LE(8 + json.length, 4);
    out.writeUInt32LE(4 + json.length, 8);
    out.writeUInt32LE(json.length, 12);
    json.copy(out, 16);
    return out;
}

/** A minimal PE32+ file whose only resource is <type>/<name>/<lang 1033> = data, plus a fuse wire. */
function peWithResource(type: string, name: string, data: Buffer, wire: number[]): Buffer {
    const peOffset = 0x40;
    const optionalSize = 240;
    const sectionHeader = peOffset + 24 + optionalSize;
    const rawStart = 0x200;
    const rva = 0x1000;
    // Resource section layout: root dir, type dir, name dir, data entry, strings, data.
    const rootDir = 0, typeDir = 24, nameDir = 48, dataEntry = 72, strings = 88;
    const str = (s: string) => { const b = Buffer.alloc(2 + s.length * 2); b.writeUInt16LE(s.length, 0); b.write(s, 2, 'utf16le'); return b; };
    const typeStr = str(type), nameStr = str(name);
    const dataAt = strings + typeStr.length + nameStr.length;
    const rsrc = Buffer.alloc(dataAt + data.length);
    const dir = (at: number, named: number, ids: number) => { rsrc.writeUInt16LE(named, at + 12); rsrc.writeUInt16LE(ids, at + 14); };
    dir(rootDir, 1, 0);
    rsrc.writeUInt32LE((0x80000000 | strings) >>> 0, rootDir + 16);
    rsrc.writeUInt32LE((0x80000000 | typeDir) >>> 0, rootDir + 20);
    dir(typeDir, 1, 0);
    rsrc.writeUInt32LE((0x80000000 | (strings + typeStr.length)) >>> 0, typeDir + 16);
    rsrc.writeUInt32LE((0x80000000 | nameDir) >>> 0, typeDir + 20);
    dir(nameDir, 0, 1);
    rsrc.writeUInt32LE(1033, nameDir + 16);
    rsrc.writeUInt32LE(dataEntry, nameDir + 20);
    rsrc.writeUInt32LE(rva + dataAt, dataEntry);
    rsrc.writeUInt32LE(data.length, dataEntry + 4);
    typeStr.copy(rsrc, strings);
    nameStr.copy(rsrc, strings + typeStr.length);
    data.copy(rsrc, dataAt);

    const head = Buffer.alloc(rawStart);
    head.write('MZ', 0, 'latin1');
    head.writeUInt32LE(peOffset, 0x3c);
    head.write('PE\0\0', peOffset, 'latin1');
    head.writeUInt16LE(1, peOffset + 6);
    head.writeUInt16LE(optionalSize, peOffset + 20);
    head.writeUInt16LE(0x20b, peOffset + 24);
    head.writeUInt32LE(rva, peOffset + 24 + 112 + 16);
    head.writeUInt32LE(rsrc.length, peOffset + 24 + 112 + 20);
    head.writeUInt32LE(rsrc.length, sectionHeader + 8);
    head.writeUInt32LE(rva, sectionHeader + 12);
    head.writeUInt32LE(rsrc.length, sectionHeader + 16);
    head.writeUInt32LE(rawStart, sectionHeader + 20);
    return Buffer.concat([head, rsrc, electronBinary(wire)]);
}

function packagedApp(opts: { wire?: number[]; header?: string; hash?: string; loose?: boolean; noResource?: boolean; noBlocks?: boolean } = {}): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dk06-'));
    const header = '{"files":{"main.js":{"size":1,"offset":"0","integrity":{"algorithm":"SHA256","hash":"x","blockSize":4194304,"blocks":["x"]}}}}';
    const used = opts.header ?? (opts.noBlocks ? '{"files":{"main.js":{"size":1,"offset":"0"}}}' : header);
    const archive = asar(used);
    // The exe always embeds the hash of the untampered header.
    const hash = opts.hash ?? crypto.createHash('sha256').update(header).digest('hex');
    const integrity = Buffer.from(JSON.stringify([{ file: 'resources\\app.asar', alg: 'SHA256', value: hash }]));
    const exe = opts.noResource
        ? peWithResource('OTHER', 'THING', Buffer.from('x'), opts.wire ?? HARDENED_WIRE)
        : peWithResource('INTEGRITY', 'ELECTRONASAR', integrity, opts.wire ?? HARDENED_WIRE);
    fs.mkdirSync(path.join(dir, 'resources'));
    fs.writeFileSync(path.join(dir, 'App.exe'), exe);
    fs.writeFileSync(path.join(dir, 'resources', 'app.asar'), archive);
    if (opts.loose) fs.mkdirSync(path.join(dir, 'resources', 'app'));
    return dir;
}

test('desktop/package.json requests every hardened fuse', () => {
    assert.deepEqual(fuses.checkBuildConfig(pkg.build), []);
});

test('the pack and dist scripts verify the packaged exe', () => {
    assert.match(pkg.scripts.pack, /check:fuses:packaged/);
    assert.match(pkg.scripts.dist, /check:fuses:packaged/);
});

test('checkBuildConfig names each weakened fuse and asar setting', () => {
    const build = { ...pkg.build, electronFuses: { ...pkg.build.electronFuses, runAsNode: true, enableNodeCliInspectArguments: undefined } };
    const errors = fuses.checkBuildConfig(build);
    assert.equal(errors.length, 2);
    assert.match(errors[0], /runAsNode must be false/);
    assert.match(errors[1], /enableNodeCliInspectArguments must be false/);
    assert.match(fuses.checkBuildConfig({ ...pkg.build, electronFuses: undefined })[0], /electronFuses is missing/);
    assert.match(fuses.checkBuildConfig({ ...pkg.build, asar: false })[0], /asar is false/);
    assert.match(fuses.checkBuildConfig({ ...pkg.build, asarUnpack: ['**/*.node'] })[0], /asarUnpack/);
});

test('readFuseWire and checkFuseWire read the wire after the sentinel', () => {
    assert.deepEqual(fuses.readFuseWire(electronBinary(HARDENED_WIRE)), HARDENED_WIRE);
    assert.deepEqual(fuses.checkFuseWire(HARDENED_WIRE), []);
    const weak = [...HARDENED_WIRE];
    weak[0] = 0x31; // RunAsNode enabled (Electron's default)
    weak[5] = 0x30; // OnlyLoadAppFromAsar disabled
    const errors = fuses.checkFuseWire(weak);
    assert.equal(errors.length, 2);
    assert.match(errors[0], /runAsNode is enabled/);
    assert.match(errors[1], /onlyLoadAppFromAsar is disabled/);
    assert.match(fuses.checkFuseWire(HARDENED_WIRE.slice(0, 6)).join('\n'), /loadBrowserProcessSpecificV8Snapshot is not in/);
    assert.throws(() => fuses.readFuseWire(Buffer.alloc(100)), /No Electron fuse sentinel/);
});

test('asarHeaderHash hashes the JSON header string, not the file', () => {
    const header = '{"files":{}}';
    assert.equal(fuses.asarHeaderHash(asar(header)), crypto.createHash('sha256').update(header).digest('hex'));
    assert.throws(() => fuses.asarHeaderHash(Buffer.from('not an asar')), /Not an asar/);
});

test('readNamedPeResource finds a string-named resource', () => {
    const exe = peWithResource('INTEGRITY', 'ELECTRONASAR', Buffer.from('[1]'), HARDENED_WIRE);
    assert.equal(fuses.readNamedPeResource(exe, 'INTEGRITY', 'ELECTRONASAR').toString(), '[1]');
    assert.equal(fuses.readNamedPeResource(exe, 'INTEGRITY', 'OTHER'), null);
    assert.equal(fuses.readNamedPeResource(exe, 'OTHER', 'ELECTRONASAR'), null);
});

test('checkPackagedApp passes a hardened app and fails each tampering', () => {
    const dirs: string[] = [];
    const run = (opts?: Parameters<typeof packagedApp>[0]) => { const d = packagedApp(opts); dirs.push(d); return fuses.checkPackagedApp(d, 'App.exe').join('\n'); };
    try {
        assert.equal(run(), '');
        assert.match(run({ header: '{"files":{"evil.js":{"size":1,"offset":"0","integrity":{"blocks":[]}}}}' }), /does not match/);
        assert.match(run({ noBlocks: true }), /no block integrity.*main\.js/);
        assert.match(run({ hash: '0'.repeat(64) }), /does not match/);
        assert.match(run({ loose: true }), /resources\/app exists/);
        assert.match(run({ noResource: true }), /no embedded ASAR integrity resource/);
        assert.match(run({ wire: HARDENED_WIRE.map(() => 0x31) }), /runAsNode is enabled/);
        assert.match(fuses.checkPackagedApp(os.tmpdir(), 'missing-dk06.exe').join('\n'), /pnpm run pack/);
    } finally {
        for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
    }
});
