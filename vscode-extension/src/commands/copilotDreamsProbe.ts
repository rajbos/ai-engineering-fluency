/**
 * "Probe Copilot Dreaming API" command: an explicit, read-only discovery probe that checks
 * whether VS Code's GitHub session can read Copilot Dreaming runs and the account-level
 * Copilot Memory switch, and shows the result as a read-only Markdown document. See
 * `src/copilotDreams.ts` for the routes and what each status means.
 *
 * Runs only when the user invokes it. Nothing is written anywhere: the report is served
 * from memory by a content provider (a read-only virtual document, so VS Code never backs
 * it up to disk the way it does a dirty untitled file), and the token never appears in
 * the report or the log.
 */
import type * as http from 'http';
import * as https from 'https';
import * as vscode from 'vscode';
import { formatDreamsProbeReport, probeCopilotDreams, type DreamsProbeOptions, type DreamsProbeResult } from '../../../src/copilotDreams';
import { PUBLIC_GITHUB_AUTH_PROVIDER_ID } from '../serverMemoriesPolicy';
import { fetchCopilotPlanInfoPage } from '../githubPrService';
import { GITHUB_API_HOSTNAME, getGitHubApiEndpoints } from '../githubApiConfig';

export const DREAMS_PROBE_SCHEME = 'ai-fluency-dreams-probe';

export interface CopilotDreamsProbeHost {
	log(message: string): void;
	readonly serverMemories: { resolveWorkspaceRepoSlug(): { repo: string } | undefined };
	/** Set when the user disconnected GitHub in this extension; the provider session survives that. */
	readonly github: {
		readonly _githubSignedOutByUser: boolean;
		/** Explicit sign-outs so far: a disconnect followed by a new sign-in clears the flag but not this. */
		readonly signOutCount: number;
	};
}

/** The command's outside effects, injectable so tests drive it without VS Code or the network. */
export interface CopilotDreamsProbeDeps {
	getSession(): Promise<{ id: string; accessToken: string; account: { label: string } } | undefined>;
	/**
	 * Call `onChanged` when the public GitHub sign-ins change (for example a sign-out from VS Code's
	 * Accounts menu, which leaves this extension's disconnect state untouched).
	 */
	watchSessions?(onChanged: () => void): { dispose(): void };
	/** Whether the session with this id is still the current public GitHub session. */
	isCurrentSession?(sessionId: string): Promise<boolean>;
	/**
	 * A control request through the budget call's own helper (`copilot_internal/user`). When it
	 * also gets no answer, this window cannot reach GitHub at all and the probe is not to blame.
	 */
	control?(token: string): Promise<{ statusCode?: number; error?: string }>;
	probe(options: DreamsProbeOptions): Promise<DreamsProbeResult>;
	/** Open the report; `isCancelled` is checked again once the document is open. */
	showReport(uri: vscode.Uri, isCancelled: () => boolean): Promise<unknown>;
}

/** In-memory reports, served read-only; the latest few only. */
export class ProbeReportProvider implements vscode.TextDocumentContentProvider {
	private readonly reports = new Map<string, string>();
	private sequence = 0;

	add(content: string): vscode.Uri {
		// The timestamp keeps the URI unique across extension-host restarts: a reused URI would
		// make openTextDocument() return an already-open report with its old content.
		const uri = vscode.Uri.parse(`${DREAMS_PROBE_SCHEME}:/copilot-dreaming-probe-${Date.now()}-${++this.sequence}.md`);
		this.reports.set(uri.toString(), content);
		while (this.reports.size > 5) { this.reports.delete(this.reports.keys().next().value as string); }
		return uri;
	}

	provideTextDocumentContent(uri: vscode.Uri): string {
		return this.reports.get(uri.toString()) ?? 'This probe report is no longer available. Run the command again.';
	}
}

/** Register `aiEngineeringFluency.probeCopilotDreams` and its read-only report provider. */
export function registerCopilotDreamsProbeCommand(context: vscode.ExtensionContext, host: CopilotDreamsProbeHost): void {
	const provider = new ProbeReportProvider();
	const deps: CopilotDreamsProbeDeps = {
		getSession: getPublicGitHubSession,
		watchSessions: onChanged => vscode.authentication.onDidChangeSessions(e => {
			if (e.provider.id === PUBLIC_GITHUB_AUTH_PROVIDER_ID) { onChanged(); }
		}),
		isCurrentSession: async sessionId => (await vscode.authentication.getSession(PUBLIC_GITHUB_AUTH_PROVIDER_ID, ['read:user'], { silent: true }))?.id === sessionId,
		control: token => runControlRequest(token),
		probe: options => probeCopilotDreams({ fetchFn: createRequestFetch(https.request, options.isCancelled), ...options }),
		showReport: (uri, isCancelled) => openProbeReport(uri, isCancelled),
	};
	context.subscriptions.push(
		vscode.workspace.registerTextDocumentContentProvider(DREAMS_PROBE_SCHEME, provider),
		vscode.commands.registerCommand('aiEngineeringFluency.probeCopilotDreams', () => runCopilotDreamsProbe(host, provider, deps)),
	);
}

/**
 * Open a probe report, unless the probe was cancelled while the document was opening: the user
 * may disconnect GitHub or sign out in that moment, and the report belongs to the old account.
 */
export async function openProbeReport(
	uri: vscode.Uri,
	isCancelled: () => boolean,
	open: (uri: vscode.Uri) => Thenable<vscode.TextDocument> = u => vscode.workspace.openTextDocument(u),
	show: (doc: vscode.TextDocument) => Thenable<unknown> = doc => vscode.window.showTextDocument(doc, { preview: false }),
): Promise<boolean> {
	// The `.md` path makes VS Code open it as Markdown.
	const doc = await open(uri);
	if (isCancelled()) { return false; }
	await show(doc);
	return true;
}

/**
 * A GET-only fetch over Node's `https.request`, the transport every other GitHub call in this
 * extension uses, including the budget call. The Response resolves when the headers arrive and
 * streams the body, so a body that drops or stalls rejects `response.text()` and the probe still
 * reports the status it got.
 */
export const createRequestFetch = (requestFn: typeof https.request, isCancelled: () => boolean = () => false) => ((input: string | URL | Request, init?: RequestInit) => {
	const url = typeof input === 'string' || input instanceof URL ? new URL(input.toString()) : new URL(input.url);
	return requestFollowingRedirects({ requestFn, isCancelled }, url, init, MAX_REDIRECTS);
}) as typeof fetch;

const MAX_REDIRECTS = 3;

/**
 * GitHub redirects a renamed repository's routes (301), which fetch followed on its own. Follow
 * a redirect only to the same origin, so the Authorization header never goes to another host;
 * any other redirect is returned as it is.
 */
function requestFollowingRedirects(
	transport: { requestFn: typeof https.request; isCancelled: () => boolean },
	url: URL,
	init: RequestInit | undefined,
	hopsLeft: number,
): Promise<Response> {
	return new Promise<Response>((resolve, reject) => {
		const req = transport.requestFn(url, { method: 'GET', headers: init?.headers as Record<string, string> | undefined, signal: init?.signal ?? undefined }, res => {
			const status = res.statusCode ?? 0;
			const next = redirectTarget(url, status, res.headers.location);
			// Each hop is a fresh authenticated request: none once the probe has been cancelled.
			if (next && hopsLeft > 0 && !transport.isCancelled()) {
				// Nothing in a redirect's body is needed, and one that never ends would keep its
				// socket open after the next hop: close it rather than drain it.
				res.destroy();
				requestFollowingRedirects(transport, next, init, hopsLeft - 1).then(resolve, reject);
				return;
			}
			resolve(new Response(responseBody(res, status), { status: status < 200 || status > 599 ? 502 : status, statusText: res.statusMessage }));
		});
		req.on('error', reject);
		req.end();
	});
}

function redirectTarget(from: URL, status: number, location: string | undefined): URL | undefined {
	if (![301, 302, 307, 308].includes(status) || !location) { return undefined; }
	let target: URL;
	// A malformed Location (`http://[`) would throw inside the response callback, where nothing
	// catches it; return the redirect response unfollowed instead.
	try { target = new URL(location, from); } catch { return undefined; }
	return target.origin === from.origin ? target : undefined;
}

/** The body as a stream that errors when the connection fails before the body ends. */
function responseBody(res: http.IncomingMessage, status: number): ReadableStream<Uint8Array> | null {
	// Response rejects a body for 1xx/204/205/304 statuses.
	if ([204, 205, 304].includes(status) || status < 200) {
		res.resume();
		return null;
	}
	return new ReadableStream<Uint8Array>({
		start(controller) {
			let settled = false;
			const fail = (error: Error) => { if (!settled) { settled = true; controller.error(error); } };
			res.on('data', (chunk: Buffer) => { if (!settled) { controller.enqueue(new Uint8Array(chunk)); } });
			res.on('end', () => { if (!settled) { settled = true; controller.close(); } });
			res.on('error', fail);
			res.on('close', () => fail(new Error('Connection closed before the response body ended.')));
		},
		cancel() { res.destroy(); },
	});
}


/**
 * The public `github` provider, as the server-memories feature uses, since every route here
 * is on public GitHub. Silent first; this is an explicit action, so when there is no session
 * the user is asked once with the same `read:user` scope the rest of the extension requests.
 */
async function getPublicGitHubSession(): Promise<vscode.AuthenticationSession | undefined> {
	const silent = await vscode.authentication.getSession(PUBLIC_GITHUB_AUTH_PROVIDER_ID, ['read:user'], { silent: true });
	if (silent) { return silent; }
	return vscode.authentication.getSession(PUBLIC_GITHUB_AUTH_PROVIDER_ID, ['read:user'], { createIfNone: true });
}

const SIGNED_OUT_MESSAGE = 'Copilot Dreaming probe stopped: you disconnected GitHub, or signed out of it in VS Code. Run "Authenticate with GitHub" first.';

/** What the probe holds on to while it runs, to tell when its token is no longer the user's choice. */
interface SignOutGuard {
	readonly signOutsAtStart: number;
	/**
	 * Set on any change to the public GitHub sign-ins once the session is in hand. Deliberately
	 * strict: a change that left this session in place only costs a rerun of a diagnostic.
	 */
	sessionsChanged: boolean;
}

/**
 * Disconnecting GitHub here does not revoke the provider session, so getSession() would still
 * hand one back. Honour the user's decision, as serverMemoriesService does: warn and stop.
 */
function isDisconnected(host: CopilotDreamsProbeHost, guard: SignOutGuard): boolean {
	// The count catches a disconnect then a new sign-in while a request was pending: the flag is
	// clear again, but the token this probe holds belongs to the session the user disconnected.
	return host.github._githubSignedOutByUser || host.github.signOutCount !== guard.signOutsAtStart || guard.sessionsChanged;
}

function stopIfSignedOut(host: CopilotDreamsProbeHost, context: string, guard: SignOutGuard): boolean {
	if (!isDisconnected(host, guard)) { return false; }
	host.log(`Copilot Dreaming probe: stopped ${context}, GitHub is disconnected or its sign-in changed`);
	vscode.window.showWarningMessage(SIGNED_OUT_MESSAGE);
	return true;
}

const CONTROL_TIMEOUT_MS = 20_000;

/**
 * The control request: the budget call (`copilot_internal/user`) through its own helper. That
 * helper calls the configured API host, so with `github-enterprise.uri` set it would send this
 * public github.com token to the Enterprise server; it is skipped there instead.
 */
export async function runControlRequest(
	token: string,
	hostname: string = getGitHubApiEndpoints().hostname,
	fetchPlan: (token: string) => Promise<{ statusCode?: number; error?: string }> = fetchCopilotPlanInfoPage,
	timeoutMs = CONTROL_TIMEOUT_MS,
): Promise<{ statusCode?: number; error?: string }> {
	if (hostname !== GITHUB_API_HOSTNAME) {
		return { error: 'skipped: a GitHub Enterprise host is configured, and the public github.com token is never sent there' };
	}
	// The helper settles only on the response's `end` (or a socket error), so a truncated
	// response, or a request the proxy layer never puts on a socket, would wait forever and
	// stall the whole command. Give up after a hard deadline, as the Dreams requests do.
	let timer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<{ error: string }>(resolve => {
		timer = setTimeout(() => resolve({ error: `No response within ${Math.round(timeoutMs / 1000)} s.` }), timeoutMs);
	});
	const { statusCode, error } = await Promise.race([fetchPlan(token), deadline]).finally(() => clearTimeout(timer)) as { statusCode?: number; error?: string };
	// The helper passes parse and transport errors through unchanged, and those get logged:
	// redact the token in case one echoes it.
	return { statusCode, error: error && token ? error.split(token).join('[REDACTED]') : error };
}

/**
 * Log what shapes this window's outbound requests (VS Code routes extension `https` and fetch
 * through its proxy layer), and run the control request. Only whether a proxy is set is
 * logged, never its address, which can carry credentials.
 */
async function logNetworkContext(host: CopilotDreamsProbeHost, deps: CopilotDreamsProbeDeps, token: string): Promise<void> {
	const http = vscode.workspace.getConfiguration('http');
	const envProxy = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy'].some(name => !!process.env[name]);
	host.log(`Copilot Dreaming probe: http.proxy set=${http.get<string>('proxy') ? 'yes' : 'no'}, http.proxySupport=${http.get<string>('proxySupport') ?? 'default'}, proxy env var set=${envProxy ? 'yes' : 'no'}`);
	if (!deps.control) { return; }
	const started = Date.now();
	const control = await deps.control(token);
	host.log(`Copilot Dreaming probe: control GET copilot_internal/user (the budget call) → ${control.statusCode ?? 'no response'}${control.error ? ` (${control.error})` : ''} in ${Date.now() - started} ms`);
}

/**
 * Sessions changing during the lookup is expected for an interactive sign-in, but it can also be
 * the removal of the very session the lookup returned. Then confirm that session is still current.
 */
async function revalidateAfterLookup(deps: CopilotDreamsProbeDeps, guard: SignOutGuard, sessionId: string, changedDuringLookup: boolean): Promise<void> {
	if (!changedDuringLookup || !deps.isCurrentSession) { return; }
	if (!(await deps.isCurrentSession(sessionId))) { guard.sessionsChanged = true; }
}

function describeStatuses(result: DreamsProbeResult): string {
	return [
		`memory=${result.memoryEnabled.status ?? 'none'}`,
		`userDreams=${result.userDreams.status ?? 'none'} (${result.userDreams.data?.summaries.length ?? 0} runs)`,
		result.repository ? `repo=${result.repository.slug} lookup=${result.repository.lookup.status ?? 'none'} repoDreams=${result.repositoryDreams?.status ?? 'skipped'}` : 'repo=none',
	].join(', ');
}

export async function runCopilotDreamsProbe(host: CopilotDreamsProbeHost, provider: ProbeReportProvider, deps: CopilotDreamsProbeDeps): Promise<void> {
	host.log('Copilot Dreaming probe command called');
	const guard: SignOutGuard = { signOutsAtStart: host.github.signOutCount, sessionsChanged: false };
	if (stopIfSignedOut(host, 'before starting', guard)) { return; }
	let watcher: { dispose(): void } | undefined;
	try {
		const lookup = { pending: true, changed: false };
		watcher = deps.watchSessions?.(() => { if (lookup.pending) { lookup.changed = true; } else { guard.sessionsChanged = true; } });
		const session = await deps.getSession();
		lookup.pending = false;
		if (!session) {
			vscode.window.showWarningMessage('Copilot Dreaming probe: no GitHub session is available.');
			return;
		}
		await revalidateAfterLookup(deps, guard, session.id, lookup.changed);
		// The session lookup can wait on a sign-in prompt; the user may disconnect meanwhile.
		if (stopIfSignedOut(host, 'before any request', guard)) { return; }
		// resolveWorkspaceRepoSlug() already returns nothing for an untrusted or virtual workspace.
		const repoSlug = host.serverMemories.resolveWorkspaceRepoSlug()?.repo;
		const result = await vscode.window.withProgress(
			{ location: vscode.ProgressLocation.Notification, title: 'Probing the Copilot Dreaming API…' },
			async () => {
				await logNetworkContext(host, deps, session.accessToken);
				// The user may disconnect GitHub while the control request runs: send nothing more.
				if (stopIfSignedOut(host, 'after the control request', guard)) { return undefined; }
				return deps.probe({
					token: session.accessToken,
					repoSlug,
					log: line => host.log(`Copilot Dreaming probe: ${line}`),
					// A disconnect mid-probe stops the remaining requests, not just the report.
					isCancelled: () => isDisconnected(host, guard),
				});
			},
		);
		if (!result) { return; }
		// The user may disconnect GitHub while the requests are in flight: drop the result.
		if (stopIfSignedOut(host, 'and discarded the result', guard)) { return; }
		host.log(`Copilot Dreaming probe: ${describeStatuses(result)}`);
		const uri = provider.add(formatDreamsProbeReport(result, {
			tokenSource: `VS Code's GitHub session (account: ${session.account.label})`,
			generatedAt: new Date(),
		}));
		await deps.showReport(uri, () => isDisconnected(host, guard));
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		host.log(`Copilot Dreaming probe failed: ${message}`);
		vscode.window.showErrorMessage(`Copilot Dreaming probe failed: ${message}`);
	} finally {
		watcher?.dispose();
	}
}
