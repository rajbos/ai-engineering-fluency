// The "Save video" and "Save PDF" buttons on the summary slide: each starts its render, shows how
// far it is, and turns into a cancel button meanwhile. One render runs at a time, so the other
// button rests. The state outlives the slide, which is rebuilt on navigation.
import type { WrappedPeriodData } from '../../../../src/wrappedData';
import { localize, localizeFormat } from '../shared/localization';
import { ExportCancelled, renderPages, renderVideo, type ExportOptions } from './video';

export interface ExportControlHost {
	styles: string;
	/** Hands the finished MP4 to the extension, which asks where to save it. */
	saveVideo: (video: ArrayBuffer, period: WrappedPeriodData) => void;
	/** Hands the pages, one JPEG each, to the extension, which makes the PDF and asks where to save it. */
	savePdf: (pages: ArrayBuffer[], period: WrappedPeriodData) => void;
	/** The render is starting or has ended: the panel's own scene rests in between. */
	onBusy: (busy: boolean) => void;
}

interface ExportKind {
	buttonId: string;
	text: { save: () => string; cancel: () => string; progress: (percent: string) => string; failed: () => string };
	/** Renders the file; the result hands it over. */
	render: (period: WrappedPeriodData, options: ExportOptions, host: ExportControlHost) => Promise<() => void>;
}

const KINDS: readonly ExportKind[] = [
	{
		buttonId: 'wrapped-save-video',
		text: {
			save: () => localize('wrapped.summary.saveVideo'),
			cancel: () => localize('wrapped.video.cancel'),
			progress: percent => localizeFormat('wrapped.video.progress', percent),
			failed: () => localize('wrapped.video.failed'),
		},
		render: async (period, options, host) => {
			const video = await renderVideo(period, options);
			return () => { host.saveVideo(video.buffer, period); };
		},
	},
	{
		buttonId: 'wrapped-save-pdf',
		text: {
			save: () => localize('wrapped.summary.savePdf'),
			cancel: () => localize('wrapped.pdf.cancel'),
			progress: percent => localizeFormat('wrapped.pdf.progress', percent),
			failed: () => localize('wrapped.pdf.failed'),
		},
		render: async (period, options, host) => {
			const pages = await renderPages(period, options);
			return () => { host.savePdf(pages, period); };
		},
	},
];

let job: { kind: ExportKind; cancelled: boolean; percent: number } | undefined;
let failed: ExportKind | undefined;

function statusText(): string {
	if (job) { return job.kind.text.progress(String(job.percent)); }
	return failed?.text.failed() ?? '';
}

function paint(): void {
	for (const kind of KINDS) {
		const button = document.getElementById(kind.buttonId) as HTMLButtonElement | null;
		const label = button?.querySelector('.label');
		if (button) { button.disabled = job !== undefined && job.kind !== kind; }
		if (label) { label.textContent = job?.kind === kind ? kind.text.cancel() : kind.text.save(); }
	}
	const status = document.getElementById('wrapped-export-status');
	if (status) { status.textContent = statusText(); }
}

async function start(kind: ExportKind, period: WrappedPeriodData, host: ExportControlHost): Promise<void> {
	const mine = { kind, cancelled: false, percent: 0 };
	job = mine;
	failed = undefined;
	host.onBusy(true);
	paint();
	try {
		const save = await kind.render(period, {
			styles: host.styles,
			isCancelled: () => mine.cancelled,
			onProgress: fraction => {
				const percent = Math.floor(fraction * 100);
				if (percent !== mine.percent) { mine.percent = percent; paint(); }
			},
		}, host);
		if (!mine.cancelled) { save(); }
	} catch (error) {
		if (!(error instanceof ExportCancelled)) {
			failed = kind;
			console.error(`Wrapped: ${kind.buttonId} failed`, error);
		}
	} finally {
		job = undefined;
		host.onBusy(false);
		paint();
	}
}

/**
 * Keeps room for every text an element can show, so the buttons around it stay put when it changes:
 * a click whose press and release straddle such a move would miss its button.
 */
function reserveSpace(element: Element | null | undefined, texts: readonly string[]): void {
	for (const text of texts) {
		const reserve = document.createElement('span');
		reserve.className = 'steady-reserve';
		reserve.setAttribute('aria-hidden', 'true');
		reserve.dataset.text = text;
		element?.parentElement?.append(reserve);
	}
}

/** Wires the buttons of the slide that was just rendered; does nothing on a slide without them. */
export function wireExportButtons(period: WrappedPeriodData, host: ExportControlHost): void {
	reserveSpace(document.getElementById('wrapped-export-status'), KINDS.flatMap(({ text }) => [text.progress('100'), text.failed()]));
	for (const kind of KINDS) {
		reserveSpace(document.querySelector(`#${kind.buttonId} .label`), [kind.text.save(), kind.text.cancel()]);
		document.getElementById(kind.buttonId)?.addEventListener('click', () => {
			if (!job) { void start(kind, period, host); } else if (job.kind === kind) { job.cancelled = true; }
		});
	}
	paint();
}
