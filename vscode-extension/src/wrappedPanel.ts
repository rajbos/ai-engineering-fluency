/**
 * The Wrapped panel: a year-in-review story (totals, top models and tools, rhythm, archetype)
 * told as animated slides over a 3D scene.
 *
 * Self-contained so `extension.ts` only has to hand over a {@link WrappedHost}: the panel owns
 * its webview and builds its payload from the session cache plus the retained usage history
 * (`src/wrappedBuilder.ts`). Everything it shows is derived locally and is never uploaded; the
 * summary image, video or PDF leaves the machine only when the user saves and shares it themselves.
 */
import * as vscode from 'vscode';
import type { SessionFileCache } from '../../src/types';
import type { SessionAggregateInput } from '../../src/statsHelpers';
import { buildWrappedData, wrappedPeriodWindows, type WrappedSessionInput } from '../../src/wrappedBuilder';
import { addWrappedFluency } from '../../src/wrappedFluency';
import { addWrappedTakeaways } from '../../src/wrappedTakeaways';
import { buildWrappedCoverage, type WrappedFileRecord } from '../../src/wrappedCoverage';
import type { WrappedCoverage, WrappedData, WrappedPeriodId, WrappedTakeawayId } from '../../src/wrappedData';
import { automationRunName } from '../../src/copilotAutomationRuns';
import modelPricingData from '../../src/modelPricing.json';
import toolNamesData from '../../src/toolNames.json';
import type { ModelPricing } from '../../src/types';
import { t as l10nT, resolvedLocale } from './l10n';
import { buildWebviewLocalization } from './webviewLocalization';
import { buildStoryPdf, readJpegPages } from './wrappedPdf';
import { buildCspMeta, getCodiconStylesheetTag, getNonce } from './utils/webviewUtils';
import { plainNotificationText } from './utils/notificationText';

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
	/** Opens the view, tab and section a View index entry (`whatsNew/viewIndex.ts`) points at. */
	openViewEntry(entryId: string): Promise<void>;
	/**
	 * Session id to automation name for every run of a scheduled GitHub Copilot automation, so a run
	 * is not counted as a request the user typed again. A host without that data leaves it out.
	 */
	getAutomationRuns?(): Promise<ReadonlyMap<string, string>>;
	getEditorName(sessionFile: string): string;
	/** Sessions whose files are gone but whose usage was retained, active on or after `cutoffMs`. */
	getRetainedSessions(liveFiles: readonly string[], cutoffMs: number): SessionAggregateInput[];
	/** Called every time the panel is opened or revealed, so What's New knows the user found it. */
	onShown(): void;
	warn(message: string): void;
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
	host: Pick<WrappedHost, 'loadSession' | 'tooLargeFiles' | 'getEditorName' | 'getRetainedSessions' | 'getAutomationRuns'>, sessionFiles: readonly string[], now: Date,
	options: { onProgress?: WrappedProgress; isCancelled?: () => boolean } = {},
): Promise<{ inputs: WrappedSessionInput[]; failed: number; coverage: WrappedCoverage }> {
	const cutoffMs = wrappedCutoffMs(now);
	// Not worth failing the review over: without it a scheduled run merely counts as a typed request.
	const automationRuns: ReadonlyMap<string, string> = await host.getAutomationRuns?.().catch(() => undefined) ?? new Map();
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
				const automation = automationRunName(sessionFile, automationRuns);
				if (session && !session.detailsOnly) { loaded[index] = { editor, session, sessionFile, ...(automation ? { automation } : {}) }; }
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

type WrappedMessage = { command?: string; video?: unknown; pages?: unknown; dataUrl?: unknown; text?: unknown; fileName?: unknown; period?: unknown; slide?: unknown; takeaway?: unknown };

/**
 * Where the button of each takeaway leads: the View index entry of the dashboard that shows the
 * same pattern for the user's recent sessions. An entry that no longer exists fails a unit test.
 */
export const WRAPPED_TAKEAWAY_ENTRIES: Readonly<Record<WrappedTakeawayId, string>> = {
	cacheExpiry: 'efficiency.cache',
	corrections: 'usage.corrections',
	repeatedPrompts: 'usage.tools.skill-suggestions',
	editRework: 'usage.activity.model-leaderboard',
	toolFailures: 'usage.tools.reliability',
	askOnly: 'usage.activity.interaction-modes',
};

/** The View index entry a webview's `openTakeaway` message asks for, or undefined when it names no takeaway. */
export function takeawayEntry(takeaway: unknown): string | undefined {
	return typeof takeaway === 'string' && Object.hasOwn(WRAPPED_TAKEAWAY_ENTRIES, takeaway) ? WRAPPED_TAKEAWAY_ENTRIES[takeaway as WrappedTakeawayId] : undefined;
}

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
		this.host.onShown();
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
			case 'openTakeaway':
				await this.openTakeaway(message.takeaway);
				break;
			case 'position':
				this.position = readPosition(message) ?? this.position;
				break;
			default:
				await this.handleSummaryMessage(message);
		}
	}

	/** Opens the dashboard a takeaway slide points at. */
	private async openTakeaway(takeaway: unknown): Promise<void> {
		const entry = takeawayEntry(takeaway);
		if (!entry) { return; }
		try {
			await this.host.openViewEntry(entry);
		} catch (error) {
			this.host.warn(`Wrapped: could not open ${entry}: ${String(error)}`);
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
			case 'savePdf':
				await this.savePdf(message);
				break;
			case 'copySummary':
				await this.copySummary(message.text);
				break;
			case 'feedback':
				await this.openFeedback();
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
			const modelPricing = modelPricingData.pricing as { [key: string]: ModelPricing };
			const toolNameMap = toolNamesData as Record<string, string>;
			const review = await addWrappedFluency(buildWrappedData(inputs, { now, modelPricing, toolNameMap }), inputs, now);
			// Worked out in slices that hand the thread back: a year of prompts to cluster would otherwise hold the extension host.
			const data = await addWrappedTakeaways(review, inputs, {
				modelPricing,
				toolNameMap,
				onError: error => this.host.warn(`Wrapped: could not work out what to do differently, so those slides are left out: ${String(error)}`),
			});
			if (this.panel !== panel) { return; }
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

	private async savePdf(message: WrappedMessage): Promise<void> {
		const pages = readJpegPages(message.pages);
		if (!pages) {
			this.host.warn('Wrapped: ignored PDF pages that are not JPEG images.');
			return;
		}
		const requested = typeof message.fileName === 'string' && /^[\w-]{1,60}\.pdf$/.test(message.fileName) ? message.fileName : 'ai-engineering-wrapped.pdf';
		let bytes: Uint8Array;
		try {
			bytes = await buildStoryPdf(pages, l10nT('wrapped.summary.card.title'));
		} catch (error) {
			this.host.warn(`Wrapped: could not create ${requested}: ${String(error)}`);
			void vscode.window.showErrorMessage(l10nT('wrapped.pdf.saveFailed'));
			return;
		}
		await this.saveFile(bytes, requested, { PDF: ['pdf'] }, {
			title: l10nT('wrapped.pdf.dialogTitle'),
			done: path => l10nT('wrapped.pdf.done', path),
			failed: () => l10nT('wrapped.pdf.saveFailed'),
		});
	}

	/** Asks where to save the file, writes it, and says how that went. */
	private async saveFile(bytes: Uint8Array, name: string, filters: Record<string, string[]>, text: { title: string; done: (path: string) => string; failed: () => string }): Promise<void> {
		const uri = await vscode.window.showSaveDialog({ defaultUri: vscode.Uri.file(name), filters, title: text.title });
		if (!uri) { return; }
		try {
			await vscode.workspace.fs.writeFile(uri, bytes);
			void vscode.window.showInformationMessage(plainNotificationText(text.done(uri.fsPath)));
		} catch (error) {
			this.host.warn(`Wrapped: could not save ${name}: ${String(error)}`);
			void vscode.window.showErrorMessage(plainNotificationText(text.failed()));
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
		this.post({ command: 'data', data, ...(resume ? { resume } : {}) });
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
