/**
 * The Wrapped panel: a year-in-review story (totals, top models and tools, rhythm, archetype)
 * told as animated slides over a 3D scene.
 *
 * Self-contained so `extension.ts` only has to hand over a {@link WrappedHost}: the panel owns
 * its webview and builds its payload from the session cache plus the retained usage history
 * (`src/wrappedBuilder.ts`). Everything it shows is derived locally and is never uploaded; the
 * summary image or video leaves the machine only when the user saves and shares it themselves.
 */
import * as vscode from 'vscode';
import type { SessionFileCache } from '../../src/types';
import type { SessionAggregateInput } from '../../src/statsHelpers';
import { buildWrappedData, wrappedPeriodWindows, type WrappedSessionInput } from '../../src/wrappedBuilder';
import { addWrappedFluency } from '../../src/wrappedFluency';
import { buildWrappedCoverage, type WrappedFileRecord } from '../../src/wrappedCoverage';
import { buildWrappedSharePayload, wrappedSharePeriodKey } from '../../src/wrappedShare';
import { publishWrappedShare, removeWrappedShare } from '../../src/teamServer/wrappedShareClient';
import type { WrappedCoverage, WrappedData, WrappedPeriodData, WrappedPeriodId } from '../../src/wrappedData';
import modelPricingData from '../../src/modelPricing.json';
import toolNamesData from '../../src/toolNames.json';
import type { ModelPricing } from '../../src/types';
import { t as l10nT, resolvedLocale } from './l10n';
import { buildWebviewLocalization } from './webviewLocalization';
import { buildCspMeta, getCodiconStylesheetTag, getNonce } from './utils/webviewUtils';

export const WRAPPED_VIEW_TYPE = 'aiFluencyWrapped';
const PNG_DATA_URL_PREFIX = 'data:image/png;base64,';
/** Upper bound for a saved summary image; the card is about 1 MB, so anything near this is not ours. */
const MAX_IMAGE_BYTES = 12 * 1024 * 1024;
/** Upper bound for a saved video; at 8 Mbit/s the story is well under this. */
const MAX_VIDEO_BYTES = 256 * 1024 * 1024;
/** Longest summary text the panel will put on the clipboard. */
const MAX_SUMMARY_LENGTH = 4000;

/** What the panel needs from the extension. */
export interface WrappedHost {
	extensionUri: vscode.Uri;
	getSessionFiles(): Promise<string[]>;
	/**
	 * The file's last-write time and, when it can hold activity at or after `cutoffMs`, its fully
	 * analysed session: served from the cache when current, otherwise parsed now (and cached for
	 * next time). Throws when the file cannot be read.
	 */
	loadSession(sessionFile: string, cutoffMs: number): Promise<{ mtimeMs: number; session?: SessionFileCache }>;
	/** Files the parser refused for size (`getSkippedSessionFiles()`); read once, after loading. */
	tooLargeFiles(): ReadonlySet<string>;
	/** Opens the Chart grouped by month over all its history, to check the review's month totals against. */
	openChartByMonth(): Promise<void>;
	getEditorName(sessionFile: string): string;
	/** Sessions whose files are gone but whose usage was retained, active on or after `cutoffMs`. */
	getRetainedSessions(liveFiles: readonly string[], cutoffMs: number): SessionAggregateInput[];
	warn(message: string): void;
	/** Where a review can be published: the configured team server and the signed-in GitHub token. Undefined without a team server. */
	getShareTarget(): WrappedShareTarget | undefined;
	/** Remembers which periods are published, across restarts. */
	state: Pick<vscode.Memento, 'get' | 'update'>;
}

export interface WrappedShareTarget {
	endpointUrl: string;
	token: string | undefined;
}

/** A published review as remembered locally: enough to show its link and to remove it. */
export interface StoredWrappedShare {
	id: string;
	url: string;
	endpointUrl: string;
}

export const WRAPPED_SHARES_STATE_KEY = 'wrapped.publishedShares';

/** The stored shares that are well-formed; anything else in the memento is ignored. */
export function readStoredShares(state: Pick<vscode.Memento, 'get'>): Record<string, StoredWrappedShare> {
	const raw = state.get<unknown>(WRAPPED_SHARES_STATE_KEY);
	const shares: Record<string, StoredWrappedShare> = {};
	if (typeof raw !== 'object' || raw === null) { return shares; }
	for (const [key, value] of Object.entries(raw as Record<string, Partial<StoredWrappedShare> | null>)) {
		if (value && typeof value.id === 'string' && typeof value.url === 'string' && typeof value.endpointUrl === 'string' && /^https?:\/\//.test(value.url)) {
			shares[key] = { id: value.id, url: value.url, endpointUrl: value.endpointUrl };
		}
	}
	return shares;
}

/** The link of each period of `data` that is currently published. */
export function shareLinks(data: WrappedData | undefined, stored: Record<string, StoredWrappedShare>): Partial<Record<WrappedPeriodId, string>> {
	const links: Partial<Record<WrappedPeriodId, string>> = {};
	if (!data) { return links; }
	for (const period of Object.values(data.periods)) {
		const share = stored[wrappedSharePeriodKey(period)];
		if (share) { links[period.id] = share.url; }
	}
	return links;
}

/** Start (ms) of the earliest day any Wrapped period reaches back to. */
export function wrappedCutoffMs(now: Date): number {
	const earliest = wrappedPeriodWindows(now).map(window => window.startDay).sort()[0];
	return new Date(`${earliest}T00:00:00`).getTime();
}

/** Session files analysed at once: enough to keep the disk busy without flooding the extension host. */
const LOAD_CONCURRENCY = 8;
/** Progress is reported at most this often (ms), so a fast cache pass does not flood the webview. */
const PROGRESS_INTERVAL_MS = 150;

export type WrappedProgress = (done: number, total: number) => void;

/**
 * Every session the builder should see: the fully analysed sessions of the files that exist
 * (analysing the ones the cache does not hold yet, which is what makes the whole period count
 * rather than only what the Chart view already looked at), plus the retained usage of files that
 * are gone. A file that cannot be analysed is skipped and counted in `failed`.
 */
export async function wrappedSessionInputs(
	host: Pick<WrappedHost, 'loadSession' | 'tooLargeFiles' | 'getEditorName' | 'getRetainedSessions'>, sessionFiles: readonly string[], now: Date,
	options: { onProgress?: WrappedProgress; isCancelled?: () => boolean } = {},
): Promise<{ inputs: WrappedSessionInput[]; failed: number; coverage: WrappedCoverage }> {
	const cutoffMs = wrappedCutoffMs(now);
	const loaded: Array<WrappedSessionInput | undefined> = new Array(sessionFiles.length);
	const records: Array<WrappedFileRecord | undefined> = new Array(sessionFiles.length);
	let next = 0;
	let done = 0;
	let failed = 0;
	let lastReportAt = 0;
	const report = (force: boolean): void => {
		const at = Date.now();
		if (!force && at - lastReportAt < PROGRESS_INTERVAL_MS) { return; }
		lastReportAt = at;
		options.onProgress?.(done, sessionFiles.length);
	};
	const worker = async (): Promise<void> => {
		while (next < sessionFiles.length && !options.isCancelled?.()) {
			const index = next++;
			const sessionFile = sessionFiles[index];
			const editor = host.getEditorName(sessionFile);
			try {
				const { mtimeMs, session } = await host.loadSession(sessionFile, cutoffMs);
				records[index] = { editor, outcome: session ? 'analysed' : 'beforeWindow', mtimeMs };
				if (session && !session.detailsOnly) { loaded[index] = { editor, session, sessionFile }; }
			} catch {
				failed++;
				records[index] = { editor, outcome: 'unreadable' };
			}
			done++;
			report(false);
		}
	};
	await Promise.all(Array.from({ length: Math.min(LOAD_CONCURRENCY, sessionFiles.length) }, worker));
	report(true);
	// The parser records a file it refused for size instead of failing; it returns an empty session.
	const tooLarge = host.tooLargeFiles();
	sessionFiles.forEach((file, index) => {
		const record = records[index];
		if (record?.outcome === 'analysed' && tooLarge.has(file)) { records[index] = { ...record, outcome: 'tooLarge' }; loaded[index] = undefined; }
	});
	const inputs = loaded.filter((input): input is WrappedSessionInput => input !== undefined);
	const retained: WrappedSessionInput[] = host.getRetainedSessions(sessionFiles, cutoffMs)
		.map(entry => ({ editor: entry.editorType, session: entry.sessionData, sessionFile: entry.sessionFile }));
	inputs.push(...retained);
	const coverage = buildWrappedCoverage(records.filter((record): record is WrappedFileRecord => record !== undefined), retained);
	return { inputs, failed, coverage };
}

/** The bytes of a PNG data URL, or undefined when it is not one, is empty or is implausibly large. */
export function decodePngDataUrl(dataUrl: unknown): Buffer | undefined {
	if (typeof dataUrl !== 'string' || !dataUrl.startsWith(PNG_DATA_URL_PREFIX)) { return undefined; }
	const base64 = dataUrl.slice(PNG_DATA_URL_PREFIX.length);
	if (!/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) { return undefined; }
	const bytes = Buffer.from(base64, 'base64');
	const isPng = bytes.length > 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
	return isPng && bytes.length <= MAX_IMAGE_BYTES ? bytes : undefined;
}

/** The bytes of an MP4 posted by the webview, or undefined when it is not one or is implausibly large. */
export function readMp4(video: unknown): Uint8Array | undefined {
	const bytes = video instanceof Uint8Array ? video : video instanceof ArrayBuffer ? new Uint8Array(video) : undefined;
	if (!bytes || bytes.length < 12 || bytes.length > MAX_VIDEO_BYTES) { return undefined; }
	return Buffer.from(bytes.subarray(4, 8)).toString('latin1') === 'ftyp' ? bytes : undefined;
}

export type WrappedFeedbackKind = 'problem' | 'wish';

const NEW_ISSUE_URL = 'https://github.com/rajbos/ai-engineering-fluency/issues/new';

/**
 * The GitHub page for a new issue about Wrapped. It names the repository's issue form, because
 * blank issues are turned off there; only the title is filled in, so nothing personal is sent.
 */
export function wrappedFeedbackUrl(kind: WrappedFeedbackKind): string {
	const [template, title] = kind === 'problem' ? ['bug_report.md', '[BUG][vscode] Wrapped: '] : ['feature_request.md', '[FEATURE][vscode] Wrapped: '];
	return `${NEW_ISSUE_URL}?template=${template}&title=${encodeURIComponent(title)}`;
}

type WrappedMessage = { command?: string; video?: unknown; dataUrl?: unknown; text?: unknown; fileName?: unknown; period?: unknown; slide?: unknown };

/** Where the user was in the story, so a reopened or re-shown panel continues there instead of restarting. */
export interface WrappedPosition {
	period: WrappedPeriodId;
	slide: number;
}

/** A payload this recent is shown again as is when the panel comes back; older ones are rebuilt. */
export const WRAPPED_REUSE_MS = 30 * 60 * 1000;

/** The position a webview reported, or undefined when it is not one. */
export function readPosition(message: { period?: unknown; slide?: unknown }): WrappedPosition | undefined {
	const { period, slide } = message;
	if (period !== 'year' && period !== 'last90' && period !== 'last30') { return undefined; }
	if (typeof slide !== 'number' || !Number.isInteger(slide) || slide < 0 || slide > 100) { return undefined; }
	return { period, slide };
}

export class WrappedPanel {
	private panel: vscode.WebviewPanel | undefined;
	private building: Promise<void> | undefined;
	private data: WrappedData | undefined;
	private builtAt = 0;
	private position: WrappedPosition | undefined;

	constructor(private readonly host: WrappedHost) {}

	/** Opens the panel, or reveals it when already open. */
	show(): void {
		if (this.panel) { this.panel.reveal(); return; }
		const panel = vscode.window.createWebviewPanel(
			WRAPPED_VIEW_TYPE,
			l10nT('wrapped.title'),
			{ viewColumn: vscode.ViewColumn.One, preserveFocus: true },
			{
				enableScripts: true,
				retainContextWhenHidden: false,
				localResourceRoots: [
					vscode.Uri.joinPath(this.host.extensionUri, 'dist', 'webview'),
					vscode.Uri.joinPath(this.host.extensionUri, 'media'),
				],
			},
		);
		this.panel = panel;
		panel.webview.html = this.getHtml(panel.webview);
		panel.webview.onDidReceiveMessage((message: WrappedMessage) => { void this.handleMessage(message); });
		panel.onDidDispose(() => { if (this.panel === panel) { this.panel = undefined; } });
	}

	private async handleMessage(message: WrappedMessage): Promise<void> {
		switch (message?.command) {
			case 'ready':
				// The webview was (re)loaded: revealing a hidden panel reloads it. Show what was built
				// moments ago where the user left off, rather than restarting the story and the analysis.
				if (this.data && Date.now() - this.builtAt < WRAPPED_REUSE_MS) { this.postData(this.data, this.position); } else { await this.build(); }
				break;
			case 'refresh':
				await this.build();
				break;
			case 'openChart':
				await this.host.openChartByMonth();
				break;
			case 'position':
				this.position = readPosition(message) ?? this.position;
				break;
			default:
				await this.handleSummaryMessage(message);
		}
	}

	/** The buttons of the summary slide. */
	private async handleSummaryMessage(message: WrappedMessage): Promise<void> {
		switch (message?.command) {
			case 'saveImage':
				await this.saveImage(message);
				break;
			case 'saveVideo':
				await this.saveVideo(message);
				break;
			case 'copySummary':
				await this.copySummary(message.text);
				break;
			case 'feedback':
				await this.openFeedback();
				break;
			case 'share':
				await this.share(message);
				break;
			case 'unshare':
				await this.unshare(message.period);
				break;
			case 'copyLink':
				await this.copyLink(message.period);
				break;
		}
	}

	/** Builds the payload and posts it; concurrent requests share one build. */
	private build(): Promise<void> {
		this.building ??= this.runBuild().finally(() => { this.building = undefined; });
		return this.building;
	}

	private post(message: unknown): void {
		void this.panel?.webview.postMessage(message);
	}

	private async runBuild(): Promise<void> {
		try {
			const now = new Date();
			const panel = this.panel;
			const { inputs, failed, coverage } = await wrappedSessionInputs(this.host, await this.host.getSessionFiles(), now, {
				onProgress: (done, total) => this.post({ command: 'progress', done, total }),
				// The panel was closed while sessions were still being analysed: stop, the cache keeps what was done.
				isCancelled: () => this.panel !== panel,
			});
			if (this.panel !== panel) { return; }
			if (failed > 0) { this.host.warn(`Wrapped: ${failed} session file(s) could not be analysed and are not counted.`); }
			const data = await addWrappedFluency(buildWrappedData(inputs, {
				now,
				modelPricing: modelPricingData.pricing as { [key: string]: ModelPricing },
				toolNameMap: toolNamesData as Record<string, string>,
			}), inputs, now);
			data.coverage = coverage;
			this.data = data;
			this.builtAt = Date.now();
			this.postData(data, this.position);
		} catch (error) {
			this.host.warn(`Wrapped: could not build the review: ${String(error)}`);
			this.post({ command: 'error' });
		}
	}

	private async saveImage(message: WrappedMessage): Promise<void> {
		const bytes = decodePngDataUrl(message.dataUrl);
		if (!bytes) {
			this.host.warn('Wrapped: ignored a summary image that is not a PNG.');
			return;
		}
		const requested = typeof message.fileName === 'string' && /^[\w-]{1,60}\.png$/.test(message.fileName) ? message.fileName : 'ai-engineering-wrapped.png';
		await this.saveFile(bytes, requested, { PNG: ['png'] }, {
			title: l10nT('wrapped.save.dialogTitle'),
			done: path => l10nT('wrapped.save.done', path),
			failed: () => l10nT('wrapped.save.failed'),
		});
	}

	private async saveVideo(message: WrappedMessage): Promise<void> {
		const bytes = readMp4(message.video);
		if (!bytes) {
			this.host.warn('Wrapped: ignored a video that is not an MP4.');
			return;
		}
		const requested = typeof message.fileName === 'string' && /^[\w-]{1,60}\.mp4$/.test(message.fileName) ? message.fileName : 'ai-engineering-wrapped.mp4';
		await this.saveFile(bytes, requested, { MP4: ['mp4'] }, {
			title: l10nT('wrapped.video.dialogTitle'),
			done: path => l10nT('wrapped.video.done', path),
			failed: () => l10nT('wrapped.video.saveFailed'),
		});
	}

	/** Asks where to save the file, writes it, and says how that went. */
	private async saveFile(bytes: Uint8Array, name: string, filters: Record<string, string[]>, text: { title: string; done: (path: string) => string; failed: () => string }): Promise<void> {
		const uri = await vscode.window.showSaveDialog({ defaultUri: vscode.Uri.file(name), filters, title: text.title });
		if (!uri) { return; }
		try {
			await vscode.workspace.fs.writeFile(uri, bytes);
			void vscode.window.showInformationMessage(text.done(uri.fsPath));
		} catch (error) {
			this.host.warn(`Wrapped: could not save ${name}: ${String(error)}`);
			void vscode.window.showErrorMessage(text.failed());
		}
	}

	private async copySummary(text: unknown): Promise<void> {
		if (typeof text !== 'string' || text.length === 0 || text.length > MAX_SUMMARY_LENGTH) { return; }
		await vscode.env.clipboard.writeText(text);
		void vscode.window.showInformationMessage(l10nT('wrapped.copy.done'));
	}

	/** Asks what kind of feedback it is and opens the matching new-issue page on GitHub. */
	private async openFeedback(): Promise<void> {
		const choices: Array<vscode.QuickPickItem & { feedback: WrappedFeedbackKind }> = [
			{ label: `$(bug) ${l10nT('wrapped.feedback.problem')}`, feedback: 'problem' },
			{ label: `$(lightbulb) ${l10nT('wrapped.feedback.wish')}`, feedback: 'wish' },
		];
		const picked = await vscode.window.showQuickPick(choices, { title: l10nT('wrapped.summary.feedback'), placeHolder: l10nT('wrapped.feedback.placeholder') });
		if (picked) { await vscode.env.openExternal(vscode.Uri.parse(wrappedFeedbackUrl(picked.feedback))); }
	}

	/** Posts the payload; `resume` asks a freshly loaded webview to continue at that slide, paused. */
	private postData(data: WrappedData, resume: WrappedPosition | undefined): void {
		this.post({ command: 'data', data, shares: shareLinks(data, readStoredShares(this.host.state)), ...(resume ? { resume } : {}) });
	}

	private periodOf(id: unknown): WrappedPeriodData | undefined {
		return typeof id === 'string' && this.data && Object.hasOwn(this.data.periods, id) ? this.data.periods[id as WrappedPeriodId] : undefined;
	}

	private postShares(): void {
		this.post({ command: 'shares', shares: shareLinks(this.data, readStoredShares(this.host.state)) });
	}

	private async storeShare(key: string, share: StoredWrappedShare | undefined): Promise<void> {
		const shares = readStoredShares(this.host.state);
		if (share) { shares[key] = share; } else { delete shares[key]; }
		await this.host.state.update(WRAPPED_SHARES_STATE_KEY, shares);
		this.postShares();
	}

	/** The team server and token to publish with, after telling the user what is missing. */
	private async shareTarget(): Promise<{ endpointUrl: string; token: string } | undefined> {
		const target = this.host.getShareTarget();
		if (!target) {
			const open = l10nT('wrapped.share.openSettings');
			const picked = await vscode.window.showInformationMessage(l10nT('wrapped.share.noServer'), open);
			if (picked === open) { await vscode.commands.executeCommand('workbench.action.openSettings', 'aiEngineeringFluency.backend.sharingServer'); }
			return undefined;
		}
		if (!target.token) {
			void vscode.window.showWarningMessage(l10nT('wrapped.share.noToken'));
			return undefined;
		}
		return { endpointUrl: target.endpointUrl, token: target.token };
	}

	/** Publishes the period to the team server's anonymous page, after the user confirms what goes public. */
	private async share(message: WrappedMessage): Promise<void> {
		const period = this.periodOf(message.period);
		if (!period) { return; }
		const target = await this.shareTarget();
		if (!target) { return; }
		// Absent image: publish without one. A present but invalid one is not ours, so nothing is sent.
		const image = message.dataUrl === undefined ? undefined : decodePngDataUrl(message.dataUrl) ? message.dataUrl as string : null;
		if (image === null) {
			this.host.warn('Wrapped: ignored a summary image that is not a PNG.');
			return;
		}
		const name = period.id === 'year' ? String(period.year ?? '') : l10nT(`wrapped.share.period.${period.id}`);
		const publish = l10nT('wrapped.share.publish');
		const confirmed = await vscode.window.showWarningMessage(
			l10nT('wrapped.share.confirm', name, target.endpointUrl), { modal: true, detail: l10nT('wrapped.share.confirm.detail') }, publish,
		);
		if (confirmed !== publish) { return; }
		const result = await publishWrappedShare(target.endpointUrl, target.token, buildWrappedSharePayload(period), image);
		if (!result.ok) {
			this.host.warn(`Wrapped: could not publish the review: ${result.error}`);
			void vscode.window.showErrorMessage(l10nT('wrapped.share.failed', result.error));
			return;
		}
		await this.storeShare(wrappedSharePeriodKey(period), { id: result.id, url: result.url, endpointUrl: target.endpointUrl });
		await vscode.env.clipboard.writeText(result.url);
		const open = l10nT('wrapped.share.open');
		void vscode.window.showInformationMessage(l10nT('wrapped.share.done'), open).then(picked => {
			if (picked === open) { void vscode.env.openExternal(vscode.Uri.parse(result.url)); }
		});
	}

	/** Removes the period's published review from the server it was published to. */
	private async unshare(periodId: unknown): Promise<void> {
		const period = this.periodOf(periodId);
		const key = period && wrappedSharePeriodKey(period);
		const stored = key ? readStoredShares(this.host.state)[key] : undefined;
		if (!key || !stored) { return; }
		const token = this.host.getShareTarget()?.token;
		if (!token) {
			void vscode.window.showWarningMessage(l10nT('wrapped.share.noToken'));
			return;
		}
		const result = await removeWrappedShare(stored.endpointUrl, token, stored.id);
		if (!result.ok) {
			this.host.warn(`Wrapped: could not remove the published review: ${result.error}`);
			void vscode.window.showErrorMessage(l10nT('wrapped.share.removeFailed', result.error));
			return;
		}
		await this.storeShare(key, undefined);
		void vscode.window.showInformationMessage(l10nT('wrapped.share.removed'));
	}

	private async copyLink(periodId: unknown): Promise<void> {
		const period = this.periodOf(periodId);
		const stored = period ? readStoredShares(this.host.state)[wrappedSharePeriodKey(period)] : undefined;
		if (!stored) { return; }
		await vscode.env.clipboard.writeText(stored.url);
		void vscode.window.showInformationMessage(l10nT('wrapped.share.linkCopied'));
	}

	private getHtml(webview: vscode.Webview): string {
		const nonce = getNonce();
		const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(this.host.extensionUri, 'dist', 'webview', 'wrapped.js'));
		const initial = JSON.stringify({
			data: null,
			loading: true,
			localization: buildWebviewLocalization(l10nT),
			language: resolvedLocale(vscode.env.language),
		}).replace(/</g, '\\u003c');
		return `<!DOCTYPE html>
		<html lang="en">
		<head>
			<meta charset="UTF-8" />
			<meta name="viewport" content="width=device-width, initial-scale=1.0" />
			${buildCspMeta(webview, nonce)}
			${getCodiconStylesheetTag(webview, this.host.extensionUri)}
			<title>${l10nT('wrapped.title')}</title>
		</head>
		<body>
			<div id="root"></div>
			<script nonce="${nonce}">window.__INITIAL_WRAPPED__ = ${initial};</script>
			<script nonce="${nonce}" src="${scriptUri}"></script>
		</body>
		</html>`;
	}
}
