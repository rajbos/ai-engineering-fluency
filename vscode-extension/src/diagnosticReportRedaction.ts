/**
 * The diagnostic report as it may leave the machine. "Copy report" and "Open issue" put it on the
 * clipboard to be pasted into a public GitHub issue, so it must not identify the user or name their
 * projects: the home directory becomes `~`, the OS user name `<user>`, the VS Code machine and
 * session IDs, the GitHub login, the team-server URL and the storage account are left out, and a
 * session file path keeps its editor's folder layout but not the workspace or repository it
 * belongs to. The diagnostics panel itself still shows the full report locally.
 */
import * as os from 'os';

export interface DiagnosticRedactionContext {
	homeDir: string;
	/** OS user name(s); the last segment of the home directory is always included. */
	userNames?: readonly string[];
	/** Exact values to drop wherever they appear (machine ID, session ID, GitHub login). */
	secrets?: readonly string[];
}

const OMITTED = '(omitted)';

/** Lines whose value identifies the user, the machine or the organization: the label stays, the value goes. */
const OMITTED_VALUE_LINES: readonly RegExp[] = [
	/^(VS Code Machine ID: ).*$/,
	/^(VS Code Session ID: ).*$/,
	/^(\s*- Server URL: ).*$/,
	/^(\s*- Storage Account: ).*$/,
];

/** `GitHub Authentication: Authenticated (login)` keeps whether, not who. */
const GITHUB_AUTH_LINE = /^(GitHub Authentication: Authenticated) \(.*\)$/;

/** A numbered session-file line: `  3. <path>`. */
const FILE_LINE = /^(\s+\d+\. )(.+)$/;
/** A per-directory count line under "Session Files by Directory": `  <path>: 12`. */
const DIR_LINE = /^( {2})(.+)(: \d+)$/;

function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Home directory spelled with either separator (and Windows' case-insensitivity), longest first. */
function homeVariants(homeDir: string): string[] {
	const trimmed = homeDir.replace(/[\\/]+$/, '');
	if (trimmed.length < 2) { return []; }
	return [...new Set([trimmed, trimmed.replace(/\\/g, '/'), trimmed.replace(/\//g, '\\')])].sort((a, b) => b.length - a.length);
}

function userNamesOf(ctx: DiagnosticRedactionContext): string[] {
	const fromHome = ctx.homeDir.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? '';
	// Very short names would match inside ordinary words, so they are left to the home-directory rule.
	return [...new Set([fromHome, ...(ctx.userNames ?? [])])].filter((name) => name.length >= 3);
}

/** Replaces the home directory with `~` and drops exact secret values anywhere in a line. */
function redactText(line: string, ctx: DiagnosticRedactionContext): string {
	let out = line;
	for (const home of homeVariants(ctx.homeDir)) {
		out = out.replace(new RegExp(escapeRegExp(home), 'gi'), '~');
	}
	for (const secret of ctx.secrets ?? []) {
		if (secret && secret.length >= 3) { out = out.split(secret).join(OMITTED); }
	}
	for (const name of userNamesOf(ctx)) {
		out = out.replace(new RegExp(escapeRegExp(name), 'gi'), '<user>');
	}
	return out;
}

/**
 * One session file or folder path, reduced to its editor's folder layout. Exported for tests.
 *
 * - Sessions kept inside a project (`<repo>/.vs/…`, `<repo>/.crush/…`) lose everything before that folder.
 * - Folders named after the workspace (Claude Code's `projects/<encoded cwd>`, Kiro's base64
 *   `workspace-sessions/<path>`) become `<workspace>`, as does any segment that embeds the user name.
 */
export function redactSessionPath(rawPath: string, ctx: DiagnosticRedactionContext): string {
	let p = rawPath;
	p = p.replace(/^.*?(?=[\\/]\.(?:vs|crush)(?:[\\/]|$))/i, '<project>');
	p = p.replace(/([\\/]\.vs[\\/])[^\\/]+/i, '$1<solution>');
	p = redactText(p, ctx);
	const sep = p.includes('\\') && !p.includes('/') ? '\\' : '/';
	const segments = p.split(/[\\/]/);
	for (let i = 0; i < segments.length; i++) {
		const previous = (segments[i - 1] ?? '').toLowerCase();
		const parent = (segments[i - 2] ?? '').toLowerCase();
		if ((previous === 'projects' && parent === '.claude') || previous === 'workspace-sessions') {
			segments[i] = '<workspace>';
		} else if (segments[i] !== '<user>' && segments[i].includes('<user>')) {
			segments[i] = '<workspace>';
		}
	}
	return segments.join(sep);
}

/** The report with identity and project names removed, ready to paste into a public issue. */
export function redactDiagnosticReport(report: string, ctx: DiagnosticRedactionContext): string {
	return report.split('\n').map((line) => {
		for (const pattern of OMITTED_VALUE_LINES) {
			if (pattern.test(line)) { return line.replace(pattern, `$1${OMITTED}`); }
		}
		if (GITHUB_AUTH_LINE.test(line)) { return line.replace(GITHUB_AUTH_LINE, '$1'); }
		const file = FILE_LINE.exec(line);
		if (file) { return `${file[1]}${redactSessionPath(file[2], ctx)}`; }
		const dir = DIR_LINE.exec(line);
		if (dir && /[\\/]/.test(dir[2])) { return `${dir[1]}${redactSessionPath(dir[2], ctx)}${dir[3]}`; }
		return redactText(line, ctx);
	}).join('\n');
}

/** {@link redactDiagnosticReport} with this machine's home directory and OS user name; `secrets` are the IDs and login to drop. */
export function redactDiagnosticReportForHost(report: string, secrets: ReadonlyArray<string | undefined>): string {
	let osUser: string | undefined;
	try { osUser = os.userInfo().username; } catch { osUser = undefined; }
	return redactDiagnosticReport(report, {
		homeDir: os.homedir(),
		userNames: osUser ? [osUser] : [],
		secrets: secrets.filter((value): value is string => typeof value === 'string' && value.length > 0),
	});
}
