/**
 * The pull request checkout must not decide which programs the action runs: `gh` and `npx` never
 * come from it (CWE-426), and npm never reads its project config (CWE-829). The simulated lookups
 * cover a Windows runner on any OS; the others start real processes in a throwaway checkout.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, posix, relative, sep, win32 } from 'node:path';

import { collectCloudAgentCredits } from './cloudAgent.js';
import { createNpxDir, runWorkItemsJson } from './runCli.js';
import { createLookup } from './trustedExecutable.js';

const windowsRunner = process.platform === 'win32';

/** A lookup on a simulated runner where only `files` exist. */
function simulate(platform, checkout, PATH, files, links = {}, realpath = (file) => file) {
	return createLookup({
		platform, checkout,
		env: platform === 'win32' ? { Path: PATH } : { PATH },
		isExecutable: (file) => files.includes(file),
		realpath,
		readLink: (file) => links[file] ?? null,
		listLinks: (dir) => Object.keys(links).filter((link) => (platform === 'win32' ? win32 : posix).dirname(link) === dir),
	});
}

test('Windows: gh.exe in the checkout is never chosen over, or instead of, the installed one', () => {
	const checkout = 'D:\\a\\repo\\repo';
	const planted = ['gh.exe', 'gh.com', 'bin\\gh.exe'].map((f) => `${checkout}\\${f}`);
	const installed = 'C:\\Program Files\\GitHub CLI\\gh.exe';
	const PATH = `;.;bin;\\bin;${checkout};d:\\A\\REPO\\repo\\bin;"C:\\Program Files\\GitHub CLI"`;
	assert.equal(simulate('win32', checkout, PATH, [...planted, installed]).find('gh'), installed);
	assert.throws(() => simulate('win32', checkout, PATH, planted).find('gh'), /gh was not found on PATH/);
});

test('POSIX: relative PATH entries, the checkout and links into it are skipped', () => {
	const checkout = '/home/runner/work/repo/repo';
	const links = { '/opt/link': `${checkout}/bin`, '/opt/tools/gh': `${checkout}/gh` };
	const planted = ['gh', 'bin/gh', `${checkout}/gh`, `${checkout}/bin/gh`, '/opt/link/gh', '/opt/tools/gh'];
	const PATH = `:.:bin:${checkout}:${checkout}/bin:/opt/link:/opt/tools:/usr/bin`;
	assert.equal(simulate('linux', checkout, PATH, [...planted, '/usr/bin/gh'], links).find('gh'), '/usr/bin/gh');
	assert.throws(() => simulate('linux', checkout, PATH, planted, links).find('gh'), /gh was not found on PATH/);
	// A sibling folder that merely starts with the same name, or with dots, is not the checkout.
	for (const dir of [`${checkout}-tools`, '/home/runner/work/repo/..tools']) {
		assert.equal(simulate('linux', checkout, dir, [`${dir}/gh`]).find('gh'), `${dir}/gh`);
	}
});

test('the child process gets the filtered PATH, under the name the runner uses', () => {
	const checkout = 'D:\\a\\repo\\repo';
	const lookup = simulate('win32', checkout, `.;${checkout}\\bin;C:\\nodejs`, []);
	assert.deepEqual(lookup.childEnv({ Path: 'x', HOME: 'h' }), { HOME: 'h', Path: 'C:\\nodejs' });
	const onPosix = simulate('linux', '/w/repo', '.:/w/repo/bin:/usr/bin', []);
	assert.deepEqual(onPosix.childEnv({ PATH: 'x', HOME: 'h' }), { HOME: 'h', PATH: '/usr/bin' });
});

test('a folder outside the checkout is dropped from the child PATH when any name in it links into the checkout', () => {
	const checkout = '/home/runner/work/repo/repo';
	for (const name of ['node', 'sh', 'git', 'anything']) {
		const links = { [`/opt/tools/${name}`]: `${checkout}/${name}`, '/usr/bin/sh': '/usr/bin/dash' };
		const lookup = simulate('linux', checkout, '/opt/tools:/usr/bin', ['/opt/tools/npx', '/usr/bin/npx'], links);
		assert.deepEqual(lookup.childEnv({}), { PATH: '/usr/bin' }, name);
		assert.equal(lookup.find('npx'), '/usr/bin/npx', name);
	}
	const unreadable = createLookup({ platform: 'linux', checkout, env: { PATH: '/secret' }, listLinks: () => { throw new Error('EACCES'); } });
	assert.deepEqual(unreadable.childEnv({}), { PATH: '' });
});

test('POSIX: `..` after a link is applied to the link target, and only that folder is searched and passed on', () => {
	const checkout = '/work/repo';
	const links = { '/tools/alias': '/safe/sub', '/tools/bin/gh': `${checkout}/gh` };
	const lookup = simulate('linux', checkout, '/tools/alias/../bin', ['/tools/bin/gh', '/safe/bin/gh'], links);
	assert.equal(lookup.find('gh'), '/safe/bin/gh');
	assert.deepEqual(lookup.childEnv({}), { PATH: '/safe/bin' });
	// The other way round: the text says /safe, the OS goes to the checkout's neighbour.
	const relative = simulate('linux', checkout, '/a/up/bin', ['/a/bin/gh', '/x/bin/gh'], { '/a/up': 'link/..', '/a/link': '/x/y' });
	assert.equal(relative.find('gh'), '/x/bin/gh');
});

test('a link that passes through the checkout is refused, even when it ends outside it', () => {
	const checkout = '/work/repo';
	const links = { '/opt/tools/node': `${checkout}/hop`, [`${checkout}/hop`]: '/bin/sh', '/opt/dir': `${checkout}/dirhop`, [`${checkout}/dirhop`]: '/srv/bin' };
	const lookup = simulate('linux', checkout, `/opt/tools:/opt/dir:${checkout}/dirhop:${checkout}/dirhop/../lib:/usr/bin`, [], links);
	assert.deepEqual(lookup.childEnv({}), { PATH: '/usr/bin' });
	// `..` from the checkout folder itself never touches its content.
	assert.deepEqual(simulate('linux', checkout, `${checkout}/../tools`, []).childEnv({}), { PATH: '/work/tools' });
});

test('the checkout is recognized when its own path is a link, and link loops end', () => {
	const links = { '/w': '/data/w', '/alias': '/data/w/repo/bin', '/loop': '/loop' };
	const lookup = simulate('linux', '/w/repo', '/alias:/data/w/repo:/w/repo/bin:/loop:/usr/bin', [], links);
	assert.deepEqual(lookup.childEnv({}), { PATH: '/usr/bin' });
});

test('a folder whose resolved path contains the PATH separator is dropped', () => {
	assert.deepEqual(simulate('linux', '/w/repo', '/alias:/usr/bin', [], { '/alias': '/srv/x:bin' }).childEnv({}), { PATH: '/usr/bin' });
	assert.deepEqual(simulate('win32', 'D:\\w', 'C:\\alias;C:\\ok', [], { 'C:\\alias': 'C:\\x;bin' }).childEnv({}), { Path: 'C:\\ok' });
});

test('Windows: short names, case, device and network paths and trailing dots cannot hide the checkout', () => {
	const checkout = 'D:\\work\\repository';
	const longNames = (file) => file.replace(/REPOSI~1/i, 'repository');
	const PATH = [
		'D:\\work\\REPOSI~1\\bin', 'd:/WORK/Repository/bin', '\\\\?\\D:\\work\\repository\\bin', '\\\\.\\D:\\work\\repository\\bin',
		'\\\\localhost\\d$\\work\\repository\\bin', 'C:\\tools.\\bin', 'C:\\tools ', 'C:\\alias\\..\\bin',
	].join(';');
	// Windows applies `..` to the text first, so C:\alias is never followed.
	const lookup = simulate('win32', checkout, PATH, [], { 'C:\\alias': 'D:\\other\\sub' }, longNames);
	assert.deepEqual(lookup.childEnv({}), { Path: 'C:\\bin' });
});

test('a link chain that is too long to follow drops its folder, and does not hide the links it runs through', () => {
	const checkout = '/work/repo';
	for (let length = 38; length <= 42; length++) {
		const links = {};
		for (let i = 0; i < length; i++) { links[`/opt/l${i}`] = `/opt/l${i + 1}`; }
		links[`/opt/l${length}`] = '/tools/gh';
		links['/tools/gh'] = `${checkout}/gh`;
		const lookup = simulate('linux', checkout, '/opt:/tools:/usr/bin', ['/tools/gh', '/usr/bin/gh'], links);
		assert.equal(lookup.find('gh'), '/usr/bin/gh', `chain of ${length}`);
		assert.deepEqual(lookup.childEnv({}), { PATH: '/usr/bin' }, `chain of ${length}`);
	}
	assert.deepEqual(simulate('linux', checkout, '/opt:/usr/bin', [], { '/opt/node': '/opt/node' }).childEnv({}), { PATH: '/usr/bin' });
});

test('Windows: a link to a path that cannot be compared with the checkout drops its folder, at any hop', () => {
	const checkout = 'D:\\work\\repository';
	for (const target of ['\\\\localhost\\D$\\work\\repository\\gh.exe', '\\\\?\\D:\\work\\repository\\gh.exe', '\\\\.\\D:\\work\\repository\\gh.exe', '\\??\\Volume{0}\\gh.exe', 'D:gh.exe', 'D:\\work.\\repository\\gh.exe']) {
		for (const links of [{ 'C:\\tools\\gh.exe': target }, { 'C:\\tools\\gh.exe': 'C:\\hop\\gh.exe', 'C:\\hop\\gh.exe': target }, { 'C:\\tools\\gh.exe': 'C:\\hop\\gh.exe', 'C:\\hop': target }]) {
			const lookup = simulate('win32', checkout, 'C:\\tools;C:\\ok', ['C:\\tools\\gh.exe', 'C:\\ok\\gh.exe'], links);
			assert.equal(lookup.find('gh'), 'C:\\ok\\gh.exe', target);
			assert.deepEqual(lookup.childEnv({}), { Path: 'C:\\ok' }, target);
		}
	}
	// A mapped network drive: not a link, but its real location is a share.
	const mapped = simulate('win32', checkout, 'C:\\tools;C:\\ok', [], { 'C:\\tools\\gh.exe': 'Z:\\gh.exe' }, (file) => file.replace(/^Z:/, '\\\\localhost\\D$\\work\\repository'));
	assert.deepEqual(mapped.childEnv({}), { Path: 'C:\\ok' });
});

test('a link that cannot be read drops its folder; one to a file that does not exist does not', () => {
	const failing = (code) => (file) => {
		if (file.startsWith('/far')) { throw Object.assign(new Error(code), { code }); }
		return file;
	};
	const pathFor = (code) => simulate('linux', '/work/repo', '/opt:/usr/bin', [], { '/opt/node': '/far/node' }, failing(code)).childEnv({}).PATH;
	assert.equal(pathFor('EACCES'), '/usr/bin');
	assert.equal(pathFor('EIO'), '/usr/bin');
	assert.equal(pathFor('ENOENT'), '/opt:/usr/bin');
	// Missing now, but the pull request could add it.
	assert.equal(simulate('linux', '/work/repo', '/opt:/usr/bin', [], { '/opt/node': '/work/repo/none' }, failing('ENOENT')).childEnv({}).PATH, '/usr/bin');
});

test('no folder is trusted when the checkout itself cannot be resolved or compared', () => {
	assert.deepEqual(simulate('win32', '\\\\server\\share\\repo', 'C:\\ok', []).childEnv({}), { Path: '' });
	assert.deepEqual(createLookup({ env: { PATH: bin }, checkout: join(root, 'gone') }).childEnv({}), { PATH: '' });
	assert.deepEqual(simulate('linux', '/loop', '/usr/bin', [], { '/loop': '/loop' }).childEnv({}), { PATH: '' });
});

let root;
let checkout;
let bin;
let marker;
const originalCwd = process.cwd();
const originalEnv = { ...process.env };

/** An executable script on POSIX. */
function writeScript(file, lines) {
	writeFileSync(file, ['#!/usr/bin/env node', ...lines].join('\n'));
	chmodSync(file, 0o755);
}

before(() => {
	root = realpathSync.native(mkdtempSync(join(tmpdir(), 'pr-ai-cost-checkout-')));
	checkout = join(root, 'checkout');
	bin = join(root, 'bin');
	marker = join(root, 'marker.txt');
	mkdirSync(checkout);
	mkdirSync(bin);
	process.chdir(checkout);
	process.env.GITHUB_WORKSPACE = checkout;
	process.env.RUNNER_TEMP = root;
});

beforeEach(() => rmSync(marker, { force: true }));

after(() => {
	process.chdir(originalCwd);
	for (const key of ['GITHUB_WORKSPACE', 'RUNNER_TEMP', 'PATH']) {
		if (originalEnv[key] === undefined) { delete process.env[key]; } else { process.env[key] = originalEnv[key]; }
	}
	rmSync(root, { recursive: true, force: true });
});

test('a gh in the checkout is not started', () => {
	const record = `require('fs').writeFileSync(${JSON.stringify(marker)}, 'planted gh ran');`;
	if (windowsRunner) {
		// `gh.exe api <path>` with node as the planted gh.exe runs ./api.js.
		copyFileSync(process.execPath, join(checkout, 'gh.exe'));
		writeFileSync(join(checkout, 'api.js'), record);
	} else {
		writeScript(join(checkout, 'gh'), [record]);
	}
	process.env.PATH = ['.', checkout, dirname(process.execPath)].join(delimiter);
	const credits = collectCloudAgentCredits('synthetic', 'acme', 'widget');
	assert.ok(!existsSync(marker), 'the planted gh ran');
	assert.deepEqual(credits, { aiCredits: 0, premiumRequests: 0, tasksScanned: 0 });
});

test('npx runs from PATH, outside the checkout, in a folder with no npm config that is removed again', { skip: windowsRunner && 'npx scripts cannot be spawned without a shell on Windows' }, async () => {
	writeFileSync(join(checkout, '.npmrc'), '@rajbos:registry=http://127.0.0.1:9/\n');
	writeScript(join(checkout, 'npx'), [`require('fs').writeFileSync(${JSON.stringify(marker)}, 'planted npx ran');`]);
	// A shell script: with `env node` it would start itself forever.
	writeFileSync(join(checkout, 'node'), `#!/bin/sh\necho planted node ran > '${marker}'\n`);
	chmodSync(join(checkout, 'node'), 0o755);
	writeScript(join(bin, 'npx'), [
		"const report = { cwd: process.cwd(), files: require('fs').readdirSync('.'), path: process.env.PATH };",
		'process.stdout.write(JSON.stringify({ items: [], report }));',
	]);
	process.env.PATH = ['.', checkout, bin, dirname(process.execPath)].join(delimiter);
	const { report } = await runWorkItemsJson({ cliVersion: '0.0.0-test', windowDays: 30, repository: 'acme/widget', prNumber: 7 });
	assert.ok(!existsSync(marker), 'a planted executable ran');
	assert.ok(report, 'the npx on PATH ran');
	assert.match(relative(checkout, report.cwd), /^\.\./, 'outside the checkout');
	assert.deepEqual(report.files, ['package.json']);
	assert.equal(report.path, [bin, dirname(process.execPath)].join(delimiter));
	assert.ok(!existsSync(report.cwd), 'temporary folder removed');
});

test('npx does not start a node that links into the checkout from a folder outside it', { skip: windowsRunner && 'npx scripts cannot be spawned without a shell on Windows' }, async () => {
	const linked = join(root, 'linked');
	mkdirSync(linked);
	writeFileSync(join(checkout, 'fake-node'), `#!/bin/sh\necho planted node ran > '${marker}'\n`);
	chmodSync(join(checkout, 'fake-node'), 0o755);
	symlinkSync(join(checkout, 'fake-node'), join(linked, 'node'));
	writeScript(join(bin, 'npx'), ["process.stdout.write(JSON.stringify({ items: [], ran: true }));"]);
	process.env.PATH = [linked, bin, dirname(process.execPath)].join(delimiter);
	const payload = await runWorkItemsJson({ cliVersion: '0.0.0-test', windowDays: 30 });
	assert.ok(!existsSync(marker), 'the linked node ran');
	assert.equal(payload.ran, true, 'npx ran with the installed node');
});

test('real links and junctions into the checkout are detected on this OS', () => {
	const tools = join(root, 'tools');
	const target = join(checkout, 'target');
	mkdirSync(tools);
	mkdirSync(target);
	const PATH = [tools, bin].join(delimiter);
	assert.equal(createLookup({ env: { PATH }, checkout }).childEnv({}).PATH, PATH);
	symlinkSync(target, join(tools, 'node'), 'junction');
	assert.equal(createLookup({ env: { PATH }, checkout }).childEnv({}).PATH, bin);
});

test('a real PATH folder is searched and passed on at its resolved location', () => {
	const real = join(root, 'real');
	mkdirSync(join(real, 'sub'), { recursive: true });
	mkdirSync(join(real, 'bin'));
	mkdirSync(join(root, 'text', 'bin'), { recursive: true });
	symlinkSync(join(real, 'sub'), join(root, 'text', 'alias'), 'junction');
	// Built by hand: join() would drop `alias/..`.
	const PATH = [root, 'text', 'alias', '..', 'bin'].join(sep);
	const expected = windowsRunner ? join(root, 'text', 'bin') : join(real, 'bin');
	assert.equal(createLookup({ env: { PATH }, checkout }).childEnv({}).PATH, expected);
	const linked = join(root, 'text', 'alias');
	assert.equal(createLookup({ env: { PATH: linked }, checkout }).childEnv({}).PATH, join(real, 'sub'));
	assert.equal(dirname(createNpxDir(createLookup({ env: { PATH }, checkout }), [linked])), join(real, 'sub'));
});

test('the npx folder is never created inside the checkout, even through a link', () => {
	const lookup = createLookup({ env: { PATH: bin }, checkout });
	const inside = join(checkout, 'tmp');
	const link = join(root, 'link');
	mkdirSync(inside);
	symlinkSync(inside, link, 'junction');
	const dir = createNpxDir(lookup, [undefined, inside, link, root]);
	assert.equal(dirname(dir), root);
	assert.deepEqual(readdirSync(dir), ['package.json']);
	assert.deepEqual(JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')), { private: true });
	assert.throws(() => createNpxDir(lookup, [undefined, inside, link]), /outside the checkout/);
});
