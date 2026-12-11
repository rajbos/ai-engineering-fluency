// The "Save video" button on the summary slide: starts the render, shows how far it is, and turns
// into a cancel button meanwhile. The state outlives the slide, which is rebuilt on navigation.
import type { WrappedPeriodData } from '../../../../src/wrappedData';
import { localize, localizeFormat } from '../shared/localization';
import { VideoCancelled, renderVideo } from './video';

export interface VideoControlHost {
	styles: string;
	/** Hands the finished MP4 to the extension, which asks where to save it. */
	save: (video: ArrayBuffer, period: WrappedPeriodData) => void;
	/** The render is starting or has ended: the panel's own scene rests in between. */
	onBusy: (busy: boolean) => void;
}

let job: { cancelled: boolean; percent: number } | undefined;
let failed = false;

function statusText(): string {
	if (job) { return localizeFormat('wrapped.video.progress', String(job.percent)); }
	return failed ? localize('wrapped.video.failed') : '';
}

function paint(): void {
	const label = document.getElementById('wrapped-save-video')?.querySelector('.label');
	const status = document.getElementById('wrapped-video-status');
	if (label) { label.textContent = localize(job ? 'wrapped.video.cancel' : 'wrapped.summary.saveVideo'); }
	if (status) { status.textContent = statusText(); }
}

async function start(period: WrappedPeriodData, host: VideoControlHost): Promise<void> {
	const mine = { cancelled: false, percent: 0 };
	job = mine;
	failed = false;
	host.onBusy(true);
	paint();
	try {
		const video = await renderVideo(period, {
			styles: host.styles,
			isCancelled: () => mine.cancelled,
			onProgress: fraction => {
				const percent = Math.floor(fraction * 100);
				if (percent !== mine.percent) { mine.percent = percent; paint(); }
			},
		});
		if (!mine.cancelled) { host.save(video.buffer, period); }
	} catch (error) {
		failed = !(error instanceof VideoCancelled);
		if (failed) { console.error('Wrapped: could not create the video', error); }
	} finally {
		job = undefined;
		host.onBusy(false);
		paint();
	}
}

/** Wires the button of the slide that was just rendered; does nothing on a slide without one. */
export function wireVideoButton(period: WrappedPeriodData, host: VideoControlHost): void {
	document.getElementById('wrapped-save-video')?.addEventListener('click', () => {
		if (job) { job.cancelled = true; } else { void start(period, host); }
	});
	paint();
}
