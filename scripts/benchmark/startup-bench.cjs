'use strict';
/*
 * Startup benchmark: starts two builds of the VS Code extension over thousands of generated sessions
 * and compares them. Guards against work that blocks the extension host once per session, which is
 * invisible with a handful of test sessions and freezes VS Code for a user with thousands.
 *
 *   node scripts/benchmark/startup-bench.cjs --head <vscode-extension-dir> [--base <vscode-extension-dir>]
 *        [--runs 5] [--out results.json]
 *
 * Both dirs must be built (`node esbuild.js`). Each build starts 3 times without a cache (cold) and
 * `runs` times with the cache the last of those saved (warm). Base and head take turns, so a slow moment on
 * the machine hits both. Without --base it only reports.
 *
 * Exit code 1 when head makes blocking calls per session that base does not (a count, so it does not
 * depend on machine speed), 2 when the benchmark could not run. Slower timings are only a warning.
 *
 * All session content is generated here; no real session data is read.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

/** A call site must grow by at least this many calls to fail: far below one call per session, above timing jitter. */
const MAX_NEW_BLOCKING_CALLS = 25;
const COLD_STARTS = 3;
const SLOWER_PERCENT = 25;
const SLOWER_MIN_MS = 250;

const TIMINGS = {
	'cold.busyMs': 'Host busy, no cache',
	'warm.busyMs': 'Host busy, cached',
	'warm.firstPaintMs': 'First numbers on screen, cached',
	'warm.worstStallMs': 'Longest freeze, cached',
};

// ── Generated sessions ─────────────────────────────────────────────────────

const DAY_MS = 86_400_000;
const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

/** Sessions per agent: `recent` ones are parsed, `old` ones only discovered. Mirrors a heavy real install. */
const MIX = {
	claude: { recent: 900, old: 150 },
	cli: { recent: 150, old: 750 },
	vscode: { recent: 40, old: 1500 },
	vibe: { recent: 40, old: 50 },
};

function claudeSession(i, day) {
	const at = (s) => new Date(day + s * 1000).toISOString();
	// A few sessions record no entrypoint, like real ones that were opened and left.
	const common = { sessionId: uuid(i), cwd: '/work/repo', ...(i % 18 === 0 ? {} : { entrypoint: ['cli', 'claude-vscode', 'claude-desktop'][i % 3] }) };
	const lines = [];
	for (let turn = 0; turn < 3; turn++) {
		lines.push({ type: 'user', ...common, uuid: `u${turn}`, timestamp: at(turn * 60), message: { role: 'user', content: 'Explain the function. '.repeat(20) } });
		lines.push({
			type: 'assistant', ...common, uuid: `a${turn}`, requestId: `r${i}-${turn}`, timestamp: at(turn * 60 + 20),
			message: { id: `m${i}-${turn}`, role: 'assistant', model: 'claude-sonnet-4-5', content: [{ type: 'text', text: 'It parses the file. '.repeat(40) }], usage: { input_tokens: 900, output_tokens: 300, cache_read_input_tokens: 5000, cache_creation_input_tokens: 100 } },
		});
	}
	return lines.map((l) => JSON.stringify(l)).join('\n') + '\n';
}

function cliSession(i, day) {
	const at = (s) => new Date(day + s * 1000).toISOString();
	const lines = [{ type: 'session.start', timestamp: at(0), data: { sessionId: uuid(i), startTime: at(0), context: { cwd: '/work/repo' } } }];
	for (let turn = 0; turn < 3; turn++) {
		lines.push({ type: 'user.message', timestamp: at(turn * 60 + 1), data: { content: 'Fix the failing test. '.repeat(20) } });
		lines.push({ type: 'assistant.message', timestamp: at(turn * 60 + 20), data: { content: 'Fixed it. '.repeat(40), model: 'gpt-5.2', outputTokens: 200 } });
	}
	return lines.map((l) => JSON.stringify(l)).join('\n') + '\n';
}

function vscodeSession(i, day) {
	return JSON.stringify({
		version: 3, sessionId: uuid(i), creationDate: day, lastMessageDate: day + 60_000,
		requests: [0, 1].map((n) => ({
			requestId: `request_${n}`, timestamp: day + n * 30_000, modelId: 'copilot/gpt-5.2',
			message: { text: 'Rename this variable', parts: [{ text: 'Rename this variable', kind: 'text' }] },
			response: [{ value: 'Renamed it. '.repeat(20) }], variableData: { variables: [] }, agent: { id: 'github.copilot.editsAgent' },
		})),
	});
}

function vibeSession(i, day) {
	const at = new Date(day).toISOString();
	return JSON.stringify({
		session_id: uuid(i), start_time: at, end_time: new Date(day + 60_000).toISOString(), environment: { working_directory: '/work/repo' },
		stats: { session_prompt_tokens: 1000, session_completion_tokens: 300, steps: 2 }, config: { active_model: 'devstral-2' }, total_messages: 4,
		...(i % 4 === 0 ? { runtime_path: 'session_api' } : {}),
	});
}

/** Where VS Code keeps user data below `home`, per platform; must match the environment set by startOnce(). */
function userDataDir(home) {
	if (process.platform === 'win32') { return path.join(home, 'AppData', 'Roaming', 'Code', 'User'); }
	if (process.platform === 'darwin') { return path.join(home, 'Library', 'Application Support', 'Code', 'User'); }
	return path.join(home, '.config', 'Code', 'User');
}

/** Writes the generated home folder; `scale` < 1 makes a smaller one for tests. Returns the number of sessions. */
function writeSessions(home, scale = 1, now = Date.now()) {
	let written = 0;
	const put = (file, content, mtimeMs) => {
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, content);
		fs.utimesSync(file, mtimeMs / 1000, mtimeMs / 1000);
	};
	const each = (agent, write) => {
		for (const [age, count] of Object.entries(MIX[agent])) {
			for (let i = 0; i < Math.ceil(count * scale); i++) {
				const day = now - (age === 'recent' ? 1 + (i % 20) : 120 + (i % 200)) * DAY_MS;
				write(age === 'recent' ? i : 100_000 + i, day, (file, content) => put(file, content, day + 10 * 60_000));
				written++;
			}
		}
	};
	each('claude', (i, day, write) => write(path.join(home, '.claude', 'projects', `-work-repo${i % 25}`, `${uuid(i)}.jsonl`), claudeSession(i, day)));
	each('cli', (i, day, write) => write(path.join(home, '.copilot', 'session-state', uuid(i), 'events.jsonl'), cliSession(i, day)));
	each('vscode', (i, day, write) => write(path.join(userDataDir(home), 'workspaceStorage', `ws${i % 100}`, 'chatSessions', `${uuid(i)}.json`), vscodeSession(i, day)));
	each('vibe', (i, day, write) => {
		const dir = path.join(home, '.vibe', 'logs', 'session', `session_${new Date(day).toISOString().slice(0, 10).replace(/-/g, '')}_000000_${String(i).padStart(8, '0')}`);
		write(path.join(dir, 'messages.jsonl'), ['user', 'assistant'].map((role) => JSON.stringify({ role, content: 'Hello. '.repeat(20) })).join('\n') + '\n');
		write(path.join(dir, 'meta.json'), vibeSession(i, day));
	});
	return written;
}

// ── Running ────────────────────────────────────────────────────────────────

function startOnce(extDir, home, storageDir) {
	const env = { ...process.env };
	// Nothing may point back at the real home, or the machine's own sessions would be counted.
	for (const key of ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'HERMES_HOME', 'VIBE_HOME', 'COPILOT_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME', 'COPILOT_OTEL_FILE_EXPORTER_PATH']) { delete env[key]; }
	// The extension refuses to read sessions below the temp folder, which is where `home` is.
	const temp = path.join(path.dirname(home), 'temp');
	fs.mkdirSync(temp, { recursive: true });
	Object.assign(env, {
		TEMP: temp, TMP: temp, TMPDIR: temp,
		HOME: home, USERPROFILE: home, HOMEDRIVE: '', HOMEPATH: home,
		APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
		XDG_CONFIG_HOME: path.join(home, '.config'), AI_ENGINEERING_FLUENCY_WSL: '0',
	});
	const res = spawnSync(process.execPath, [path.join(__dirname, 'startup-child.cjs'), extDir, storageDir], { env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 240_000 });
	const line = (res.stdout ?? '').split('\n').find((l) => l.startsWith('RESULT '));
	if (!line) { throw new Error(`The extension in ${extDir} did not finish starting (exit ${res.status}).\n${(res.stderr ?? '').split('\n').slice(-40).join('\n')}`); }
	return JSON.parse(line.slice('RESULT '.length));
}

const median = (values) => { const s = [...values].sort((a, b) => a - b); return s[s.length >> 1]; };

/** Folds the starts of one build into medians, and per call site the median number of blocking calls. */
function summarize({ cold, warm }) {
	const timings = {};
	for (const key of Object.keys(TIMINGS)) {
		const [scenario, field] = key.split('.');
		const values = (scenario === 'cold' ? cold : warm).map((r) => r[field]).filter((v) => typeof v === 'number');
		if (values.length > 0) { timings[key] = median(values); }
	}
	const blocking = {};
	for (const [scenario, runs] of Object.entries({ cold, warm })) {
		const sites = new Set(runs.flatMap((r) => Object.keys(r.blocking)));
		blocking[scenario] = Object.fromEntries([...sites].map((s) => [s, median(runs.map((r) => r.blocking[s] ?? 0))]).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]));
	}
	return { sessions: warm[0]?.sessions ?? cold[0]?.sessions, timings, blocking };
}

const total = (counts) => Object.values(counts).reduce((a, b) => a + b, 0);

/**
 * What changed from `base` to `head`. A call site is judged per scenario, and only when the scenario's
 * total grew too, so renaming or moving a function that already blocked is not a failure.
 */
function compare(base, head) {
	const failures = [];
	const warnings = [];
	for (const [scenario, sites] of Object.entries(head.blocking)) {
		const before = base.blocking[scenario] ?? {};
		if (total(sites) - total(before) < MAX_NEW_BLOCKING_CALLS) { continue; }
		const grown = Object.entries(sites).map(([site, n]) => ({ scenario, site, base: before[site] ?? 0, head: n })).filter((s) => s.head - s.base >= MAX_NEW_BLOCKING_CALLS);
		failures.push(...(grown.length > 0 ? grown : [{ scenario, site: '(spread over several functions)', base: total(before), head: total(sites) }]));
	}
	for (const [key, value] of Object.entries(head.timings)) {
		const was = base.timings[key];
		if (was === undefined || value - was < SLOWER_MIN_MS || value < was * (1 + SLOWER_PERCENT / 100)) { continue; }
		warnings.push({ key, base: was, head: value, percent: Math.round((value / was - 1) * 100) });
	}
	return { failures, warnings };
}

// ── Reporting ──────────────────────────────────────────────────────────────

function markdown(base, head, { failures, warnings }) {
	const ms = (v) => (v === undefined ? '—' : `${Math.round(v)} ms`);
	const out = ['## Startup benchmark', '', `${head.sessions} generated sessions. ${failures.length > 0 ? '❌ New blocking calls on the extension host.' : warnings.length > 0 ? '⚠️ Slower.' : '✅ No regression.'}`, ''];
	if (failures.length > 0) {
		out.push('These run once per session on the thread that also handles every click in VS Code. Use the asynchronous call, or move the work to a worker thread.', '');
		out.push('| Blocking call, and what calls it | Start | Base | This PR |', '| --- | --- | ---: | ---: |');
		for (const f of failures) { out.push(`| \`${f.site}\` | ${f.scenario === 'cold' ? 'no cache' : 'cached'} | ${f.base} | ${f.head} |`); }
		out.push('');
	}
	out.push(`| | ${base ? 'Base | This PR | Change' : 'Result'} |`, `| --- |${base ? ' ---: | ---: | --- |' : ' ---: |'}`);
	for (const [key, label] of Object.entries(TIMINGS)) {
		const h = head.timings[key];
		if (h === undefined) { continue; }
		const b = base?.timings[key];
		const change = b ? `${h >= b ? '+' : ''}${Math.round((h / b - 1) * 100)}%${warnings.some((w) => w.key === key) ? ' ⚠️' : ''}` : '—';
		out.push(base ? `| ${label} | ${ms(b)} | ${ms(h)} | ${change} |` : `| ${label} | ${ms(h)} |`);
	}
	for (const scenario of ['cold', 'warm']) {
		const label = scenario === 'cold' ? 'Blocking calls, no cache' : 'Blocking calls, cached';
		const b = base && total(base.blocking[scenario]);
		const h = total(head.blocking[scenario]);
		out.push(base ? `| ${label} | ${b} | ${h} | ${h - b >= 0 ? '+' : ''}${h - b} |` : `| ${label} | ${h} |`);
	}
	const top = Object.entries(head.blocking.warm).slice(0, 8);
	if (top.length > 0) {
		out.push('', '<details><summary>Most frequent blocking calls (cached start)</summary>', '', ...top.map(([site, n]) => `- ${n} × \`${site}\``), '', '</details>');
	}
	return out.join('\n') + '\n';
}

/** GitHub annotations: errors fail the check, warnings only show on the pull request. */
function annotations({ failures, warnings }) {
	// GitHub shows ten per step, so a call site that blocks both kinds of start gets one, with its worst count.
	const worst = new Map();
	for (const f of failures) { if (f.head > (worst.get(f.site)?.head ?? 0)) { worst.set(f.site, f); } }
	return [
		...[...worst.values()].map((f) => `::error title=Startup blocks the extension host::${f.site}: ${f.base} -> ${f.head} blocking calls with a few thousand sessions`),
		...warnings.map((w) => `::warning title=Startup is slower::${TIMINGS[w.key]}: ${Math.round(w.base)} ms -> ${Math.round(w.head)} ms (+${w.percent}%)`),
	];
}

// ── Command line ───────────────────────────────────────────────────────────

function parseArgs(argv) {
	const args = { runs: 5 };
	for (let i = 0; i < argv.length; i += 2) {
		const key = argv[i].replace(/^--/, '');
		if (!['head', 'base', 'runs', 'out', 'scale'].includes(key) || argv[i + 1] === undefined) { throw new Error(`Unknown or incomplete option: ${argv[i]}`); }
		args[key] = ['runs', 'scale'].includes(key) ? Number(argv[i + 1]) : argv[i + 1];
	}
	if (!args.head) { throw new Error('--head <vscode-extension-dir> is required'); }
	if (!(args.runs >= 1)) { throw new Error('--runs must be at least 1'); }
	return args;
}

function main() {
	const args = parseArgs(process.argv.slice(2));
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fluency-startup-'));
	try {
		const home = path.join(tmp, 'home');
		console.log(`Generated ${writeSessions(home, args.scale)} sessions in ${home}`);
		const builds = [...(args.base ? ['base'] : []), 'head'];
		const starts = Object.fromEntries(builds.map((b) => [b, { cold: [], warm: [] }]));
		for (let run = 0; run < COLD_STARTS + args.runs; run++) {
			const scenario = run < COLD_STARTS ? 'cold' : 'warm';
			for (const build of run % 2 === 0 ? builds : [...builds].reverse()) {
				// The machine-wide snapshot registry lives in the home folder; without this the second
				// build's cold start would find the first build's results.
				fs.rmSync(path.join(home, '.ai-engineering-fluency'), { recursive: true, force: true });
				fs.rmSync(path.join(home, '.copilot-token-tracker'), { recursive: true, force: true }); // pre-rename folder: migrated on first run
				const storage = path.join(tmp, `storage-${build}`);
				if (scenario === 'cold') { fs.rmSync(storage, { recursive: true, force: true }); }
				const result = startOnce(args[build], home, storage);
				starts[build][scenario].push(result);
				console.log(`${build} ${scenario}: busy ${Math.round(result.busyMs)} ms, ${total(result.blocking)} blocking calls, ${result.sessions} sessions`);
			}
		}
		const head = summarize(starts.head);
		const base = args.base ? summarize(starts.base) : undefined;
		if (!(head.sessions > 0) || head.timings['warm.firstPaintMs'] === undefined) { throw new Error('The benchmark measured nothing: no sessions found, or no first paint from the cache.'); }
		const verdict = base ? compare(base, head) : { failures: [], warnings: [] };
		const report = markdown(base, head, verdict);
		console.log(`\n${report}`);
		for (const line of annotations(verdict)) { console.log(line); }
		if (process.env.GITHUB_STEP_SUMMARY) { fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, report); }
		if (args.out) { fs.writeFileSync(args.out, JSON.stringify({ base, head, ...verdict }, null, 2)); }
		return verdict.failures.length > 0 ? 1 : 0;
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
	}
}

module.exports = { annotations, compare, markdown, summarize, writeSessions };

if (require.main === module) {
	try { process.exitCode = main(); } catch (e) { console.error(e.message); process.exitCode = 2; }
}
