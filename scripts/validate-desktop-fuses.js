#!/usr/bin/env node

/**
 * Desktop Electron fuse and ASAR integrity check (security check DK-06)
 *
 * Electron fuses are bits in the Electron executable, flipped at package time, that
 * turn off runtime features an attacker on the machine could otherwise use to run
 * code inside our signed-looking process: ELECTRON_RUN_AS_NODE, NODE_OPTIONS,
 * --inspect, loading the app from a loose `resources/app` folder, and an unchecked
 * app.asar. desktop/package.json `build.electronFuses` asks electron-builder to flip
 * them and to embed the app.asar header hash in the exe.
 *
 * Two modes:
 *   --config-only   checks desktop/package.json asks for the hardened fuses (no build).
 *   [appDir]        checks a packaged app (default desktop/release/win-unpacked, the
 *                   output of `pnpm run pack` / `pnpm run dist`): the fuse wire in the
 *                   exe, that the app ships only as resources/app.asar, and that the
 *                   exe's embedded ASAR integrity hash matches app.asar's header.
 *
 * `pnpm run pack` and `pnpm run dist` in desktop/ run the packaged mode, so the
 * installer PR job and the release workflow fail on a build that lost a fuse.
 * Reads files only; it never launches the app.
 */

'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const DESKTOP_DIR = path.join(__dirname, '..', 'desktop');

/** The fuse wire sentinel @electron/fuses searches for in the Electron binary. */
const SENTINEL = 'dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX';
const FUSE_DISABLED = 0x30; // '0'
const FUSE_ENABLED = 0x31; // '1'

/**
 * Every V1 fuse, in wire order, with the value the shipped app must have.
 * `why` is printed when a fuse is wrong, so the failure explains itself.
 */
const REQUIRED_FUSES = [
  { key: 'runAsNode', value: false, why: 'ELECTRON_RUN_AS_NODE would turn the app exe into a plain Node.js runtime. The app uses utilityProcess, not child_process.fork, so it does not need it.' },
  { key: 'enableCookieEncryption', value: true, why: 'cookies on disk are encrypted with the OS key store.' },
  { key: 'enableNodeOptionsEnvironmentVariable', value: false, why: 'NODE_OPTIONS (e.g. --require) would inject code into the main process.' },
  { key: 'enableNodeCliInspectArguments', value: false, why: '--inspect / SIGUSR1 would open a debugger on the main process.' },
  { key: 'enableEmbeddedAsarIntegrityValidation', value: true, why: 'app.asar is checked against the hash embedded in the exe, so it cannot be swapped.' },
  { key: 'onlyLoadAppFromAsar', value: true, why: 'a loose resources/app folder (which no integrity check covers) is never loaded.' },
  { key: 'loadBrowserProcessSpecificV8Snapshot', value: false, why: 'the app ships no browser-process V8 snapshot.' },
  { key: 'grantFileProtocolExtraPrivileges', value: false, why: 'the app serves pages from app:// and data:, never file://, so file:// needs no extra privileges.' },
];

/** Checks the electron-builder `build` config asks for the hardened fuses. Returns error strings. */
function checkBuildConfig(build) {
  const errors = [];
  if (!build || typeof build !== 'object') return ['package.json has no `build` (electron-builder) config.'];
  if (build.asar === false) errors.push('build.asar is false: the app must ship as app.asar for integrity validation.');
  if (build.asarUnpack != null) {
    errors.push('build.asarUnpack is set: unpacked files sit outside app.asar, where the integrity check does not cover them.');
  }
  const fuses = build.electronFuses;
  if (!fuses || typeof fuses !== 'object') {
    errors.push('build.electronFuses is missing: electron-builder would ship Electron with its default (unhardened) fuses.');
    return errors;
  }
  for (const fuse of REQUIRED_FUSES) {
    if (fuses[fuse.key] !== fuse.value) {
      errors.push(`build.electronFuses.${fuse.key} must be ${fuse.value} (is ${JSON.stringify(fuses[fuse.key])}): ${fuse.why}`);
    }
  }
  return errors;
}

/** Reads the V1 fuse wire from an Electron binary: an array of state bytes, one per fuse. */
function readFuseWire(buf) {
  const at = buf.indexOf(SENTINEL, 0, 'latin1');
  if (at === -1) throw new Error('No Electron fuse sentinel in the executable');
  const wire = at + SENTINEL.length;
  const version = buf[wire];
  if (version !== 1) throw new Error(`Unsupported fuse wire version ${version}`);
  const length = buf[wire + 1];
  return Array.from(buf.subarray(wire + 2, wire + 2 + length));
}

/** Compares a fuse wire with REQUIRED_FUSES. Returns error strings. */
function checkFuseWire(wire) {
  const errors = [];
  REQUIRED_FUSES.forEach((fuse, i) => {
    const expected = fuse.value ? FUSE_ENABLED : FUSE_DISABLED;
    if (i >= wire.length) {
      errors.push(`Fuse ${fuse.key} is not in this Electron's fuse wire (length ${wire.length}).`);
    } else if (wire[i] !== expected) {
      const actual = wire[i] === FUSE_ENABLED ? 'enabled' : wire[i] === FUSE_DISABLED ? 'disabled' : `state 0x${wire[i].toString(16)}`;
      errors.push(`Fuse ${fuse.key} is ${actual} in the packaged exe, expected ${fuse.value ? 'enabled' : 'disabled'}: ${fuse.why}`);
    }
  });
  return errors;
}

/** SHA-256 of an asar archive's JSON header, the value Electron's integrity check compares. */
function asarHeaderHash(buf) {
  // Size pickle (payload length 4, header pickle size), then the header pickle:
  // payload length, string length, the JSON header string.
  if (buf.length < 16 || buf.readUInt32LE(0) !== 4) throw new Error('Not an asar archive');
  const length = buf.readUInt32LE(12);
  if (16 + length > buf.length) throw new Error('Truncated asar header');
  return crypto.createHash('sha256').update(buf.subarray(16, 16 + length)).digest('hex');
}

/** Paths of files in an asar archive's header that carry no per-file block integrity. */
function filesWithoutIntegrity(buf) {
  const header = JSON.parse(buf.subarray(16, 16 + buf.readUInt32LE(12)).toString('utf8'));
  const missing = [];
  const walk = (dir, prefix) => {
    for (const [name, node] of Object.entries(dir.files || {})) {
      const p = prefix ? `${prefix}/${name}` : name;
      if (node.files) walk(node, p);
      else if (!node.link && !(node.integrity && Array.isArray(node.integrity.blocks))) missing.push(p);
    }
  };
  walk(header, '');
  return missing;
}

/**
 * Returns the data of a PE resource whose type and name are given as strings
 * (electron-builder writes the integrity list as type "INTEGRITY", name "ELECTRONASAR"),
 * or null when there is none.
 */
function readNamedPeResource(buf, typeName, entryName) {
  const pe = buf.readUInt32LE(0x3c);
  if (buf.toString('latin1', pe, pe + 4) !== 'PE\0\0') throw new Error('Not a PE file');
  const sectionCount = buf.readUInt16LE(pe + 6);
  const optionalHeaderSize = buf.readUInt16LE(pe + 20);
  const optional = pe + 24;
  const isPE32Plus = buf.readUInt16LE(optional) === 0x20b;
  // Data directory 2 is the resource table.
  const resourceRva = buf.readUInt32LE(optional + (isPE32Plus ? 112 : 96) + 2 * 8);
  if (!resourceRva) return null;

  const sections = [];
  for (let i = 0; i < sectionCount; i++) {
    const s = optional + optionalHeaderSize + i * 40;
    sections.push({ va: buf.readUInt32LE(s + 12), size: Math.max(buf.readUInt32LE(s + 8), buf.readUInt32LE(s + 16)), raw: buf.readUInt32LE(s + 20) });
  }
  const rvaToOffset = (rva) => {
    const s = sections.find((x) => rva >= x.va && rva < x.va + x.size);
    if (!s) throw new Error(`RVA 0x${rva.toString(16)} is outside every section`);
    return rva - s.va + s.raw;
  };
  const root = rvaToOffset(resourceRva);

  // Directory: 16-byte header, then (named + id) 8-byte entries. A named entry's
  // first field points (high bit set) at a length-prefixed UTF-16LE string.
  const entries = (dirOffset) => {
    const count = buf.readUInt16LE(dirOffset + 12) + buf.readUInt16LE(dirOffset + 14);
    return Array.from({ length: count }, (_, i) => {
      const e = dirOffset + 16 + i * 8;
      const nameField = buf.readUInt32LE(e);
      const target = buf.readUInt32LE(e + 4);
      let name = null;
      if (nameField & 0x80000000) {
        const s = root + (nameField & 0x7fffffff);
        name = buf.toString('utf16le', s + 2, s + 2 + buf.readUInt16LE(s) * 2);
      }
      return { name, isDir: (target & 0x80000000) !== 0, offset: root + (target & 0x7fffffff) };
    });
  };
  const type = entries(root).find((e) => e.isDir && e.name === typeName);
  if (!type) return null;
  const named = entries(type.offset).find((e) => e.name === entryName);
  if (!named) return null;
  let leaf = named;
  while (leaf.isDir) leaf = entries(leaf.offset)[0]; // language level
  const dataOffset = rvaToOffset(buf.readUInt32LE(leaf.offset));
  return buf.subarray(dataOffset, dataOffset + buf.readUInt32LE(leaf.offset + 4));
}

/** Checks a packaged (unpacked-dir) Windows app. Returns error strings. */
function checkPackagedApp(appDir, exeName) {
  const errors = [];
  const exePath = path.join(appDir, exeName);
  if (!fs.existsSync(exePath)) return [`No ${exeName} in ${appDir}. Run \`pnpm run pack\` in desktop/ first.`];
  const exe = fs.readFileSync(exePath);
  errors.push(...checkFuseWire(readFuseWire(exe)));

  const resources = path.join(appDir, 'resources');
  const asarPath = path.join(resources, 'app.asar');
  if (fs.existsSync(path.join(resources, 'app'))) errors.push('resources/app exists: the app code must ship only inside app.asar.');
  if (fs.existsSync(path.join(resources, 'app.asar.unpacked'))) errors.push('resources/app.asar.unpacked exists: unpacked files are outside the integrity check.');
  if (!fs.existsSync(asarPath)) {
    errors.push('resources/app.asar is missing.');
    return errors;
  }

  const integrity = readNamedPeResource(exe, 'INTEGRITY', 'ELECTRONASAR');
  if (!integrity) {
    errors.push(`${exeName} has no embedded ASAR integrity resource, so the integrity fuse would refuse to start the app.`);
    return errors;
  }
  let list;
  try {
    list = JSON.parse(integrity.toString('utf8'));
  } catch {
    errors.push(`${exeName}'s ASAR integrity resource is not valid JSON.`);
    return errors;
  }
  const entry = Array.isArray(list) ? list.find((e) => e && path.win32.normalize(String(e.file)).toLowerCase() === 'resources\\app.asar') : undefined;
  if (!entry) {
    errors.push(`${exeName}'s ASAR integrity resource has no entry for resources\\app.asar.`);
    return errors;
  }
  const archive = fs.readFileSync(asarPath);
  const missing = filesWithoutIntegrity(archive);
  if (missing.length) {
    errors.push(`${missing.length} file(s) in app.asar have no block integrity, which the integrity fuse refuses to read: ${missing.slice(0, 5).join(', ')}`);
  }
  const actual = asarHeaderHash(archive);
  if (String(entry.alg).toUpperCase() !== 'SHA256' || String(entry.value).toLowerCase() !== actual) {
    errors.push(`resources/app.asar header hash ${actual} does not match the ${entry.alg} ${entry.value} embedded in ${exeName}.`);
  }
  return errors;
}

function report(errors, okMessage) {
  if (errors.length) {
    console.error('Desktop Electron hardening check (DK-06) failed:');
    for (const e of errors) console.error(`  - ${e}`);
    process.exit(1);
  }
  console.log(okMessage);
}

function main() {
  const pkg = JSON.parse(fs.readFileSync(path.join(DESKTOP_DIR, 'package.json'), 'utf8'));
  const configErrors = checkBuildConfig(pkg.build);
  if (process.argv[2] === '--config-only') {
    report(configErrors, `desktop/package.json requests all ${REQUIRED_FUSES.length} hardened Electron fuses.`);
    return;
  }
  const appDir = process.argv[2] ? path.resolve(process.argv[2]) : path.join(DESKTOP_DIR, 'release', 'win-unpacked');
  const exeName = `${pkg.build.productName}.exe`;
  report([...configErrors, ...checkPackagedApp(appDir, exeName)],
    `${exeName}: all ${REQUIRED_FUSES.length} fuses set as required, app ships only as app.asar, and its embedded integrity hash matches.`);
}

if (require.main === module) main();

module.exports = { REQUIRED_FUSES, SENTINEL, checkBuildConfig, readFuseWire, checkFuseWire, asarHeaderHash, filesWithoutIntegrity, readNamedPeResource, checkPackagedApp };
