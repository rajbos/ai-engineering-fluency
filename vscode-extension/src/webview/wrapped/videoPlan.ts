// What the Wrapped video shows: the story's slides without the names that are private, and how
// long each one stays up.
import type { WrappedPeriodData } from '../../../../src/wrappedData';
import { localize, localizeFormat } from '../shared/localization';
import { buildSlides, slideSeconds, type WrappedSlide } from './slides';

/**
 * The period without the names that must not be in a video meant for sharing. Repository names are
 * removed from the data rather than hidden on the slide, so no slide can show one; skill and MCP
 * server names go too, because people name those after their projects. The counts stay.
 */
export function videoPeriod(period: WrappedPeriodData): WrappedPeriodData {
	return { ...period, repositories: [], habits: { ...period.habits, skills: [], mcpServers: [] } };
}

/** The slides of the video, in story order. */
export function videoSlides(period: WrappedPeriodData): WrappedSlide[] {
	return buildSlides(videoPeriod(period));
}

/** Seconds a slide is on screen in the video: the same pace as autoplay in the panel. */
export function videoSlideSeconds(id: WrappedSlide['id']): number {
	return slideSeconds(id);
}

/** Where people get the extension, as the shoutout before the summary card spells it out. */
export const PROJECT_URL = 'github.com/rajbos/ai-engineering-fluency';

/** Seconds the shoutout stays up: long enough to read the address. */
export const SHOUTOUT_SECONDS = 4.2;

/** The words of the shoutout shot that comes just before the summary card. */
export function videoShoutout(): { title: string; line: string } {
	return {
		title: localize('wrapped.video.shoutout.title'),
		line: localizeFormat('wrapped.video.shoutout.line', PROJECT_URL),
	};
}
