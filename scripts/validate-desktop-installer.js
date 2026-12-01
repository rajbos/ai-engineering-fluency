#!/usr/bin/env node

/**
 * Desktop installer manifest check
 *
 * electron-builder's NSIS templates do not mark the installer DPI-aware, so on a
 * scaled (HiDPI) display Windows bitmap-stretches it and it looks blurry.
 * desktop/build/installer.nsh fixes that with `ManifestDPIAware true`, which only
 * shows up in the built exe. This check reads the RT_MANIFEST resource from the
 * PE file and requires `<dpiAware>true</dpiAware>` in it, so a later
 * electron-builder upgrade or include change that drops it fails here instead
 * of shipping a blurry installer.
 *
 * Usage: node scripts/validate-desktop-installer.js [installer.exe]
 * With no argument it checks the only AI-Engineering-Fluency-Setup-*.exe in
 * desktop/release/ (the output of `pnpm run dist`).
 */

'use strict';

const fs = require('fs');
const path = require('path');

const RT_MANIFEST = 24;

function findInstaller() {
  const releaseDir = path.join(__dirname, '..', 'desktop', 'release');
  const found = fs.existsSync(releaseDir)
    ? fs.readdirSync(releaseDir).filter((f) => /^AI-Engineering-Fluency-Setup-.*\.exe$/.test(f))
    : [];
  if (found.length !== 1) {
    throw new Error(`Expected one installer in ${releaseDir}, found ${found.length}. Run \`pnpm run dist\` in desktop/ first.`);
  }
  return path.join(releaseDir, found[0]);
}

/** Returns the text of the first RT_MANIFEST resource in a PE file. */
function readManifest(buf) {
  const pe = buf.readUInt32LE(0x3c);
  if (buf.toString('latin1', pe, pe + 4) !== 'PE\0\0') throw new Error('Not a PE file');
  const sectionCount = buf.readUInt16LE(pe + 6);
  const optionalHeaderSize = buf.readUInt16LE(pe + 20);
  const optional = pe + 24;
  const isPE32Plus = buf.readUInt16LE(optional) === 0x20b;
  // Data directory 2 is the resource table.
  const resourceDirEntry = optional + (isPE32Plus ? 112 : 96) + 2 * 8;
  const resourceRva = buf.readUInt32LE(resourceDirEntry);
  if (!resourceRva) throw new Error('No resource table');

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

  // Resource directory: 16-byte header, then (named + id) 8-byte entries.
  const entries = (dirOffset) => {
    const count = buf.readUInt16LE(dirOffset + 12) + buf.readUInt16LE(dirOffset + 14);
    return Array.from({ length: count }, (_, i) => {
      const e = dirOffset + 16 + i * 8;
      const target = buf.readUInt32LE(e + 4);
      return { id: buf.readUInt32LE(e), isDir: (target & 0x80000000) !== 0, offset: root + (target & 0x7fffffff) };
    });
  };
  const firstLeaf = (entry) => (entry.isDir ? firstLeaf(entries(entry.offset)[0]) : entry);

  const type = entries(root).find((e) => e.id === RT_MANIFEST);
  if (!type) throw new Error('No RT_MANIFEST resource');
  const leaf = firstLeaf(type);
  const dataOffset = rvaToOffset(buf.readUInt32LE(leaf.offset));
  const size = buf.readUInt32LE(leaf.offset + 4);
  return buf.toString('utf8', dataOffset, dataOffset + size);
}

function main() {
  const installer = process.argv[2] ? path.resolve(process.argv[2]) : findInstaller();
  const manifest = readManifest(fs.readFileSync(installer));
  if (!/<dpiAware[^>]*>\s*true\s*<\/dpiAware>/i.test(manifest)) {
    console.error(`${path.basename(installer)} is not DPI-aware: its manifest has no <dpiAware>true</dpiAware>.`);
    console.error('Check that desktop/build/installer.nsh still sets `ManifestDPIAware true`.');
    console.error(manifest);
    process.exit(1);
  }
  console.log(`${path.basename(installer)}: manifest declares <dpiAware>true</dpiAware>.`);
}

if (require.main === module) main();

module.exports = { readManifest };
