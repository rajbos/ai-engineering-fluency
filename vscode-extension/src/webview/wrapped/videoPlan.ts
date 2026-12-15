// What the Wrapped video shows: the story's slides without the names that are private, and how
// long each one stays up.
import type { WrappedPeriodData } from '../../../../src/wrappedData';
import { isMcpTool } from '../../../../src/utils/toolUtils';
import { localize, localizeFormat } from '../shared/localization';
import { buildSlides, slideSeconds, type WrappedSlide } from './slides';

/**
 * The period without the names that must not be in a video or summary card meant for sharing.
 * Repository names are removed from the data rather than hidden on the slide, so no slide can show
 * one; skill and MCP server names go too, because people name those after their projects. A tool
 * the name map does not know keeps its raw id in the tools ranking, and a raw MCP tool id
 * (`mcp__<server>__<tool>`) carries its server's name, so those entries go as well, and so do model
 * names only unlisted models produce. The counts stay. The takeaways go as a whole: they are advice
 * for the person the review is about, and they can name a repository or a tool.
 */
export function videoPeriod(period: WrappedPeriodData): WrappedPeriodData {
	const tools = period.habits.tools.filter(tool => !isMcpTool(tool.name));
	return { ...period, ...withoutUnlistedModels(period), repositories: [], takeaways: [], habits: { ...period.habits, tools, skills: [], mcpServers: [] } };
}

/**
 * The model rankings and highlights without names that only unlisted models produce: a custom
 * deployment is named by its owner, often after a project. The model counts stay.
 */
function withoutUnlistedModels(period: WrappedPeriodData): Pick<WrappedPeriodData, 'models' | 'modelFamilies' | 'modelHighlights' | 'unlistedModelNames'> {
	const unlisted = new Set(period.unlistedModelNames ?? []);
	const keep = (item: { name: string }) => !unlisted.has(item.name);
	const highlights = period.modelHighlights;
	return {
		models: period.models.filter(keep),
		modelFamilies: period.modelFamilies?.filter(keep),
		modelHighlights: highlights && {
			rising: highlights.rising && keep(highlights.rising) ? highlights.rising : null,
			tried: highlights.tried && keep(highlights.tried) ? highlights.tried : null,
		},
		unlistedModelNames: [],
	};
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
