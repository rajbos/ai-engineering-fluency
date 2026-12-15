// The words of the "What to do differently" slides: for each takeaway its title, the sentence
// that says what happened, the figures behind it, one thing to try and the dashboard to open.
//
// Every sentence is a whole entry in the localization bundle with placeholders for the live
// values, and each grammatical variant has its own key, so a translator can reorder freely.
// The markup lives in slides.ts; this file only decides what a takeaway says.
import type {
	WrappedAskOnlyTakeaway, WrappedCacheExpiryTakeaway, WrappedCorrectionsTakeaway, WrappedEditReworkTakeaway,
	WrappedRepeatedPromptsTakeaway, WrappedTakeaway, WrappedToolFailuresTakeaway,
} from '../../../../src/wrappedData';
import { formatNumber, formatPercent } from '../shared/formatUtils';
import { localize, localizeFormat } from '../shared/localization';
import type { CountFormat } from './slides';

/** One figure of a takeaway: the value counts up on the slide, the label reads on after it. */
export interface TakeawayStat {
	value: number;
	format: CountFormat;
	label: string;
}

export interface TakeawayContent {
	title: string;
	body: string;
	tip: string;
	/** Label of the button that opens the dashboard where the pattern can be looked into. */
	open: string;
	stats: TakeawayStat[];
}

function percent(shareOfOne: number): string {
	return formatPercent(shareOfOne * 100, 0);
}

function cacheExpiry(takeaway: WrappedCacheExpiryTakeaway): TakeawayContent {
	const stats: TakeawayStat[] = [
		{ value: takeaway.breaks, format: 'number', label: localize('wrapped.takeaway.cacheExpiry.stat.breaks') },
		{ value: takeaway.tokensRewritten, format: 'compact', label: localize('wrapped.takeaway.cacheExpiry.stat.tokens') },
	];
	// A cost that rounds to nothing (or models without a price) is left out rather than shown as $0.00.
	if (takeaway.extraCostUsd >= 0.01) { stats.push({ value: takeaway.extraCostUsd, format: 'cost', label: localize('wrapped.takeaway.cacheExpiry.stat.cost') }); }
	return {
		title: localize('wrapped.takeaway.cacheExpiry.title'),
		body: takeaway.sessions === 1
			? localize('wrapped.takeaway.cacheExpiry.body.one')
			: localizeFormat('wrapped.takeaway.cacheExpiry.body.other', formatNumber(takeaway.sessions)),
		tip: localize('wrapped.takeaway.cacheExpiry.tip'),
		open: localize('wrapped.takeaway.cacheExpiry.open'),
		stats,
	};
}

function corrections(takeaway: WrappedCorrectionsTakeaway): TakeawayContent {
	const stats: TakeawayStat[] = [
		{ value: takeaway.corrections, format: 'number', label: localize('wrapped.takeaway.corrections.stat.corrections') },
		{ value: takeaway.sessions, format: 'number', label: localize('wrapped.takeaway.corrections.stat.sessions') },
	];
	if (takeaway.escalated > 0) { stats.push({ value: takeaway.escalated, format: 'number', label: localize('wrapped.takeaway.corrections.stat.escalated') }); }
	const top = takeaway.topRepository;
	return {
		title: localize('wrapped.takeaway.corrections.title'),
		body: top
			? localizeFormat('wrapped.takeaway.corrections.body.repository', formatNumber(takeaway.corrections), percent(top.share), top.name)
			: localizeFormat('wrapped.takeaway.corrections.body', formatNumber(takeaway.corrections)),
		tip: localize('wrapped.takeaway.corrections.tip'),
		open: localize('wrapped.takeaway.corrections.open'),
		stats,
	};
}

function repeatedPromptsBody(takeaway: WrappedRepeatedPromptsTakeaway): string {
	const sessions = formatNumber(takeaway.sessions);
	if (takeaway.recurring === 0) { return localizeFormat('wrapped.takeaway.repeatedPrompts.body', sessions); }
	return takeaway.recurring === 1
		? localizeFormat('wrapped.takeaway.repeatedPrompts.body.recurring.one', sessions)
		: localizeFormat('wrapped.takeaway.repeatedPrompts.body.recurring.other', sessions, formatNumber(takeaway.recurring));
}

function repeatedPrompts(takeaway: WrappedRepeatedPromptsTakeaway): TakeawayContent {
	return {
		title: localize('wrapped.takeaway.repeatedPrompts.title'),
		body: repeatedPromptsBody(takeaway),
		tip: localize('wrapped.takeaway.repeatedPrompts.tip'),
		open: localize('wrapped.takeaway.repeatedPrompts.open'),
		stats: [
			{ value: takeaway.sessions, format: 'number', label: localize('wrapped.takeaway.repeatedPrompts.stat.sessions') },
			{ value: takeaway.requests, format: 'number', label: localize('wrapped.takeaway.repeatedPrompts.stat.requests') },
		],
	};
}

function editRework(takeaway: WrappedEditReworkTakeaway): TakeawayContent {
	const reworked = percent(takeaway.reworkedShare);
	const { best, worst } = takeaway;
	return {
		title: localize('wrapped.takeaway.editRework.title'),
		body: best && worst
			? localizeFormat('wrapped.takeaway.editRework.body.models', reworked, best.name, percent(best.oneShotShare), worst.name, percent(worst.oneShotShare))
			: localizeFormat('wrapped.takeaway.editRework.body', reworked),
		tip: localize('wrapped.takeaway.editRework.tip'),
		open: localize('wrapped.takeaway.editRework.open'),
		stats: [
			{ value: takeaway.reworkedShare, format: 'percent', label: localize('wrapped.takeaway.editRework.stat.reworked') },
			{ value: takeaway.editTurns, format: 'number', label: localize('wrapped.takeaway.editRework.stat.turns') },
		],
	};
}

function toolFailures(takeaway: WrappedToolFailuresTakeaway): TakeawayContent {
	return {
		title: localize('wrapped.takeaway.toolFailures.title'),
		body: localizeFormat('wrapped.takeaway.toolFailures.body', takeaway.tool, formatNumber(takeaway.failed), formatNumber(takeaway.calls)),
		tip: localize('wrapped.takeaway.toolFailures.tip'),
		open: localize('wrapped.takeaway.toolFailures.open'),
		stats: [
			{ value: takeaway.failureShare, format: 'percent', label: localize('wrapped.takeaway.toolFailures.stat.share') },
			{ value: takeaway.failed, format: 'number', label: localize('wrapped.takeaway.toolFailures.stat.failed') },
		],
	};
}

function askOnly(takeaway: WrappedAskOnlyTakeaway): TakeawayContent {
	return {
		title: localize('wrapped.takeaway.askOnly.title'),
		body: localizeFormat('wrapped.takeaway.askOnly.body', percent(takeaway.askShare), formatNumber(takeaway.interactions)),
		tip: localize('wrapped.takeaway.askOnly.tip'),
		open: localize('wrapped.takeaway.askOnly.open'),
		stats: [{ value: takeaway.askShare, format: 'percent', label: localize('wrapped.takeaway.askOnly.stat.share') }],
	};
}

/**
 * What the slide of a takeaway says, or undefined for one this build has no words for: a payload
 * can come from a newer host, and one unknown takeaway must not take the whole story down.
 */
export function takeawayContent(takeaway: WrappedTakeaway): TakeawayContent | undefined {
	switch (takeaway.id) {
		case 'cacheExpiry': return cacheExpiry(takeaway);
		case 'corrections': return corrections(takeaway);
		case 'repeatedPrompts': return repeatedPrompts(takeaway);
		case 'editRework': return editRework(takeaway);
		case 'toolFailures': return toolFailures(takeaway);
		case 'askOnly': return askOnly(takeaway);
		default: return undefined;
	}
}
