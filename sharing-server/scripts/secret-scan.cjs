'use strict';
/**
 * SS-16 secret scanner (docs/SECURITY-TESTING.md): the OAuth client secret, SESSION_SECRET,
 * GITHUB_ORG_CHECK_TOKEN, the digest webhook URL and the database must never be baked into
 * config docs or the published image.
 *
 * Used two ways:
 *  - src/test/secretScan.test.ts imports findSecrets() to scan config docs and dist/ per PR.
 *  - .github/workflows/sharing-server-image-scan.yml runs the CLI weekly on the filesystem
 *    of the published image (docker export) plus its config (docker inspect) and history:
 *
 *      node scripts/secret-scan.cjs <rootfs-dir> [<image-config-or-history-file> ...]
 *
 * In the rootfs it checks every file name for secret or database files (.env, *.db, SSH
 * keys, .git-credentials), and scans the content of the directories this image adds or
 * could leak into (/app, /data, /home, /root, /tmp). The base image's own files are not
 * content-scanned: they are upstream's and full of documentation examples. Extra files are
 * content-scanned and also fail when they name a secret variable at all, since the image
 * must never set one (secrets arrive at runtime from the container platform).
 *
 * Findings name the file and the kind of secret, never the matched value. Exit code 1 when
 * anything is found, 2 on a usage error. Dependency-free: runs on a bare runner's Node.
 */
const fs = require('node:fs');
const path = require('node:path');

const SECRET_VARS = ['GITHUB_CLIENT_SECRET', 'SESSION_SECRET', 'GITHUB_ORG_CHECK_TOKEN', 'DIGEST_WEBHOOK_URL'];

/** @type {Array<[string, RegExp]>} */
const SECRET_PATTERNS = [
	// `.`, `_` and `-` cover stateless installation tokens (ghs_<APPID>_<JWT>); same set as src/tokenFormat.ts.
	['GitHub token', /\b(?:gh[pousr]_[A-Za-z0-9._-]{36,}|github_pat_[A-Za-z0-9_]{60,})\b/],
	['private key', /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----/],
	['Azure storage key', /AccountKey=[A-Za-z0-9+/]{40,}={0,2}/],
];

/** Image directories whose content is scanned; the rest of the rootfs is name-checked only. */
const CONTENT_DIRS = ['app', 'data', 'home', 'root', 'tmp'];
/** Pseudo-filesystems that are empty or meaningless in an exported container. */
const SKIP_DIRS = new Set(['proc', 'sys', 'dev']);
const MAX_CONTENT_BYTES = 20 * 1024 * 1024;

/** @type {Array<[string, (name: string) => boolean]>} */
const FORBIDDEN_FILES = [
	['.env file', (n) => /^\.env(?:\..+)?$/.test(n) && n !== '.env.example'],
	['database file', (n) => /\.(?:db|sqlite3?)(?:-wal|-shm|-journal)?$/i.test(n)],
	['git credentials', (n) => n === '.git-credentials'],
	['SSH private key', (n) => /^id_(?:rsa|dsa|ecdsa|ed25519)$/.test(n)],
];

/** A value is a placeholder when it is empty, a variable/command reference or obviously fake. */
function isPlaceholder(value) {
	const v = value.replace(/^["']|["']$/g, '');
	return v === '' || v.startsWith('$') || v.startsWith('<') || /your_|example|xxx|changeme|placeholder|\.\.\./i.test(v);
}

/** Every finding in `text`: secret-shaped strings plus literal values assigned to secret vars. */
function findSecrets(text) {
	const findings = [];
	for (const [name, pattern] of SECRET_PATTERNS) {
		if (pattern.test(text)) { findings.push(name); }
	}
	// Webhook URLs: parse each URL and compare the host exactly, then match the path shape.
	for (const m of text.matchAll(/https:\/\/[^\s'"`<>)\]]+/g)) {
		let parsed;
		try { parsed = new URL(m[0]); } catch { continue; }
		if (parsed.hostname === 'hooks.slack.com' && /^\/services\/T[A-Z0-9]{8,}\/B[A-Z0-9]{8,}\/[A-Za-z0-9]{20,}/.test(parsed.pathname)) {
			findings.push('Slack webhook URL');
		}
		if (parsed.hostname.endsWith('.webhook.office.com') && /^\/webhookb2\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}@/i.test(parsed.pathname)) {
			findings.push('Teams webhook URL');
		}
	}
	const assignment = new RegExp(`^[ \\t>*-]*(${SECRET_VARS.join('|')})[ \\t]*[=:][ \\t]*(\\S*)`, 'gm');
	for (const m of text.matchAll(assignment)) {
		if (!isPlaceholder(m[2])) { findings.push(`literal ${m[1]} value`); }
	}
	return findings;
}

/** Image config and history must not set a secret variable at all, placeholder or not. */
function findBakedSecretVars(text) {
	const baked = new RegExp(`\\b(${SECRET_VARS.join('|')})=`, 'g');
	return [...new Set([...text.matchAll(baked)].map((m) => `image sets ${m[1]}`))];
}

function readText(file) {
	// One handle for the check and the read, so the file cannot be swapped in between.
	// O_NOFOLLOW refuses a symlink where the platform supports it (the CI runner does).
	let fd;
	try { fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0)); } catch { return null; }
	try {
		const stat = fs.fstatSync(fd);
		if (!stat.isFile() || stat.size > MAX_CONTENT_BYTES) { return null; }
		const buf = fs.readFileSync(fd);
		if (buf.subarray(0, 8192).includes(0)) { return null; } // binary
		return buf.toString('utf-8');
	} finally {
		fs.closeSync(fd);
	}
}

/**
 * Walks an exported image filesystem. Never follows symlinks, so a link to the host or
 * to /proc cannot widen the scan. Returns findings as { file, finding } with the file
 * relative to the root, plus how many files were checked.
 */
function scanRootfs(root) {
	const findings = [];
	let files = 0;
	const walk = (dir, contentScan) => {
		let entries;
		try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
		for (const entry of entries) {
			const full = path.join(dir, entry.name);
			const rel = path.relative(root, full).split(path.sep).join('/');
			if (entry.isDirectory()) {
				if (dir === root && SKIP_DIRS.has(entry.name)) { continue; }
				walk(full, contentScan || (dir === root && CONTENT_DIRS.includes(entry.name)));
				continue;
			}
			if (!entry.isFile()) { continue; }
			files++;
			for (const [finding, matches] of FORBIDDEN_FILES) {
				if (matches(entry.name)) { findings.push({ file: rel, finding }); }
			}
			if (contentScan) {
				let text = null;
				try { text = readText(full); } catch { /* unreadable: name check only */ }
				if (text !== null) {
					for (const finding of findSecrets(text)) { findings.push({ file: rel, finding }); }
				}
			}
		}
	};
	walk(root, false);
	return { findings, files };
}

/** Scans the image config (docker inspect) or history text. */
function scanImageMetadata(file) {
	const text = fs.readFileSync(file, 'utf-8');
	return [...findSecrets(text), ...findBakedSecretVars(text)]
		.map((finding) => ({ file: path.basename(file), finding }));
}

function main(argv) {
	const [root, ...extra] = argv;
	if (!root || !fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
		console.error('Usage: node scripts/secret-scan.cjs <rootfs-dir> [<image-config-or-history-file> ...]');
		return 2;
	}
	const { findings, files } = scanRootfs(root);
	for (const file of extra) { findings.push(...scanImageMetadata(file)); }

	const lines = findings.map((f) => `- \`${f.file}\`: ${f.finding}`);
	const summary = findings.length === 0
		? `Secret scan: no secrets found in ${files} files and ${extra.length} metadata file(s).`
		: `Secret scan: ${findings.length} finding(s) in ${files} files and ${extra.length} metadata file(s):\n${lines.join('\n')}`;
	console.log(summary);
	for (const f of findings) {
		console.log(`::error title=Secret in image::${f.file}: ${f.finding}`);
	}
	if (process.env.GITHUB_STEP_SUMMARY) {
		fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);
	}
	return findings.length === 0 ? 0 : 1;
}

module.exports = { findSecrets, findBakedSecretVars, scanRootfs, scanImageMetadata, main };

if (require.main === module) {
	process.exitCode = main(process.argv.slice(2));
}
