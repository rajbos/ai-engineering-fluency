/**
 * The Wrapped payload: the shapes `src/wrappedBuilder.ts` produces and the Wrapped webview
 * renders. Kept free of imports so the browser bundle can use them without pulling in the
 * Node-side aggregation code.
 */
export type WrappedPeriodId = 'year' | 'last90' | 'last30';
export const WRAPPED_PERIOD_IDS: readonly WrappedPeriodId[] = ['year', 'last90', 'last30'];

/**
 * Whether Wrapped is in season (local time): December, while the year is wrapping up, and January,
 * to look back on it. Hosts offer their Wrapped button only then; the command always works.
 */
export function isWrappedSeason(now: Date): boolean {
	return now.getMonth() === 11 || now.getMonth() === 0;
}

/**
 * The calendar year Wrapped reviews (local time): the running year from December 1, and until then
 * the year that ended last, so a review stays available until the next one takes over.
 */
export function wrappedReviewYear(now: Date): number {
	return now.getMonth() === 11 ? now.getFullYear() : now.getFullYear() - 1;
}

export type WrappedArchetypeId = 'delegator' | 'terminalNative' | 'toolsmith' | 'contextCurator' | 'conversationalist' | 'pairProgrammer';
export type WrappedChronotype = 'earlyBird' | 'daytime' | 'evening' | 'nightOwl';

export interface WrappedRankedItem {
	name: string;
	/** The ranking measure: tokens for models/editors/repositories, calls for tools, lines for languages, USD for spend. */
	value: number;
	/** Share of the period total, 0-1. */
	share: number;
	sessions?: number;
}

export interface WrappedTotals {
	tokens: number;
	sessions: number;
	interactions: number;
	activeDays: number;
	costUsd: number;
	co2Grams: number;
	waterLiters: number;
	/** Mature trees needed for a full year to absorb `co2Grams`. Absent on payloads built before it existed. */
	treesEquivalent?: number;
	linesAdded: number;
	linesRemoved: number;
	novels: number;
	/** Share of input tokens served from the prompt cache, 0-1. */
	cacheReadShare: number;
	/** Share (0-1) of tokens that went through models without a price entry, which `costUsd` counts as free. */
	unpricedShare: number;
}

export interface WrappedStreak {
	days: number;
	start: string;
	end: string;
}

export interface WrappedRhythm {
	/** Tokens per weekday, Monday first. */
	weekdayTokens: number[];
	/** Index into `weekdayTokens` of the busiest weekday, or -1 without activity. */
	topWeekday: number;
	/** Sessions started per local hour, 0-23. */
	hourSessions: number[];
	/** Busiest local hour, or -1 when no session has a start time. */
	peakHour: number;
	chronotype: WrappedChronotype | null;
}

export interface WrappedHabits {
	/** Sessions with a usage analysis; the figures below cover only these. */
	analyzedSessions: number;
	toolCalls: number;
	distinctTools: number;
	tools: WrappedRankedItem[];
	mcpCalls: number;
	mcpServers: WrappedRankedItem[];
	skillCalls: number;
	/** Interactions per mode. */
	askInteractions: number;
	agenticInteractions: number;
	/** Share of interactions run with autonomy granted, 0-1; null when no surface reported it. */
	autonomousShare: number | null;
	userCorrections: number;
	contextReferences: number;
	subAgentCalls: number;
	/** Longest active (not wall-clock) session in ms, 0 when none recorded a duration. */
	longestSessionMs: number;
	/** Largest single session in tokens. */
	biggestSessionTokens: number;
	/** Skills by call count. Absent on payloads built before it existed. */
	skills?: WrappedRankedItem[];
	/** Times the context window was full and older messages were dropped, and in how many sessions. */
	truncations?: number;
	truncatedSessions?: number;
	/** The largest single request sent to a model, in input tokens. */
	biggestRequestTokens?: number;
	/** How far edits spread: sessions that edited one file, sessions that edited several, and files edited in total. */
	editScope?: { singleFileSessions: number; multiFileSessions: number; editedFiles: number };
}

export interface WrappedArchetype {
	id: WrappedArchetypeId;
	/** Shares (0-1) the slide shows as evidence. */
	agenticShare: number;
	autonomousShare: number | null;
	toolCallsPerSession: number;
}

export interface WrappedJourneyPoint {
	/** `YYYY-MM`. */
	month: string;
	tokensPerActiveDay: number;
	agenticShare: number;
	toolCallsPerSession: number;
}

/** One calendar month of a period. */
export interface WrappedMonth {
	/** `YYYY-MM`. */
	month: string;
	tokens: number;
	/** Distinct sessions active that month; a session spanning two months counts in both. */
	sessions: number;
	activeDays: number;
}

/** What happened to the session files of one editor while the review was built. */
export interface WrappedEditorCoverage {
	editor: string;
	/** Session files found on this machine. */
	files: number;
	/** Read and analysed: active in the period's window and readable. */
	analysed: number;
	/** Last written before the window started, so they cannot hold activity inside it. */
	beforeWindow: number;
	/** Over the size limit the parser reads; their usage is missing everywhere, not only here. */
	tooLarge: number;
	/** Could not be read or parsed. */
	unreadable: number;
	/** Day the oldest file was last written: how far back this editor's logs on disk reach. */
	oldestLogDay: string | null;
}

/** How the review was counted, so its totals can be checked. */
export interface WrappedCoverage {
	files: number;
	editors: WrappedEditorCoverage[];
	/** Sessions whose files are gone but whose usage the extension kept when it saw them. */
	retainedSessions: number;
	retainedTokens: number;
}

/** The six fluency categories, in the order every `stages` array uses. */
export const WRAPPED_FLUENCY_CATEGORIES = ['promptEngineering', 'contextEngineering', 'agentic', 'toolUsage', 'customization', 'workflowIntegration'] as const;
export type WrappedFluencyCategoryId = typeof WRAPPED_FLUENCY_CATEGORIES[number];

/** The fluency score as it stood at the end of one quarter. */
export interface WrappedFluencyQuarter {
	/** 1-4. */
	quarter: number;
	/** Last day of the 30-day window the score was computed over. */
	endDay: string;
	/** Analysed sessions in that window. */
	sessions: number;
	/** Overall stage, 1-4. */
	overall: number;
	/** Stage (1-4) per category, in {@link WRAPPED_FLUENCY_CATEGORIES} order. */
	stages: number[];
}

export interface WrappedFluency {
	/** Quarters with enough sessions to score, oldest first. */
	quarters: WrappedFluencyQuarter[];
	/** The category that gained the most stages between the first and the latest quarter; null when none grew. */
	growth: { category: WrappedFluencyCategoryId; from: number; to: number } | null;
}

/** A model family whose share of tokens grew most in the closing part of the period. */
export interface WrappedRisingModel {
	name: string;
	/** Share (0-1) of the tokens before the closing stretch, and inside it. 0 before means it is new. */
	earlierShare: number;
	recentShare: number;
	/** Length of the closing stretch in days (90 for the year, 30 and 10 for the rolling periods). */
	recentDays: number;
}

/** A model family the user only tried briefly: a small share, used on a handful of days. */
export interface WrappedTriedModel {
	name: string;
	sessions: number;
	days: number;
	firstDay: string;
	lastDay: string;
}

export interface WrappedModelHighlights {
	rising: WrappedRisingModel | null;
	tried: WrappedTriedModel | null;
}

/**
 * What a takeaway is about. The webview has the words for each one and the host the dashboard
 * it opens, so a new id needs both (see `wrapped/takeaways.ts` and `wrappedPanel.ts`).
 */
export const WRAPPED_TAKEAWAY_IDS = ['cacheExpiry', 'corrections', 'repeatedPrompts', 'editRework', 'toolFailures', 'askOnly'] as const;
export type WrappedTakeawayId = typeof WRAPPED_TAKEAWAY_IDS[number];

interface WrappedTakeawayBase {
	/** How strongly the period points at it, 0-1; the takeaways are ordered by it. */
	score: number;
	/**
	 * Whether the last 30 days show the pattern too. The dashboard a takeaway links to covers recent
	 * sessions only, so without this there is nothing there to open. Absent means not known.
	 */
	recent?: boolean;
}

/**
 * Sessions whose prompt cache expired between two requests, so the whole conversation was written
 * again. The logs record the gap, not its reason: the user stepping away, or a tool or sub-agent
 * that ran longer than the cache lasts.
 */
export interface WrappedCacheExpiryTakeaway extends WrappedTakeawayBase {
	id: 'cacheExpiry';
	/** Times the cache lifetime had passed between two requests of a session, and in how many sessions. */
	breaks: number;
	sessions: number;
	/** Tokens that were in the cache and had to be written again. */
	tokensRewritten: number;
	/**
	 * What writing them cost over reading them from the cache, at API list prices; 0 for models
	 * without a price. Where the split between the five-minute and the one-hour cache is not known,
	 * the cheaper rate is used, so this never overstates.
	 */
	extraCostUsd: number;
}

/** Times the user stepped in to correct the AI. */
export interface WrappedCorrectionsTakeaway extends WrappedTakeawayBase {
	id: 'corrections';
	corrections: number;
	sessions: number;
	/** Corrections the user had to repeat or sharpen. */
	escalated: number;
	/** The repository most of them happened in, when one stands out. */
	topRepository: { name: string; share: number } | null;
}

/** Sessions that opened with a request the user had made before. */
export interface WrappedRepeatedPromptsTakeaway extends WrappedTakeawayBase {
	id: 'repeatedPrompts';
	/** Sessions that opened with one of the repeated requests. */
	sessions: number;
	/** Distinct requests made often enough to count. */
	requests: number;
	/** Of those, the ones that come back on a daily, weekly or other regular rhythm. */
	recurring: number;
}

/** A model family's share of edit turns that landed without a retry or a self-correction. */
export interface WrappedEditModel {
	name: string;
	oneShotShare: number;
}

/** Edit turns that went back to a file the AI had just changed. */
export interface WrappedEditReworkTakeaway extends WrappedTakeawayBase {
	id: 'editRework';
	editTurns: number;
	/** Share (0-1) of edit turns with a retry or a self-correction. */
	reworkedShare: number;
	/** The model families that did best and worst, when two have enough edit turns and differ clearly. */
	best: WrappedEditModel | null;
	worst: WrappedEditModel | null;
}

/** The tool whose calls failed most often. */
export interface WrappedToolFailuresTakeaway extends WrappedTakeawayBase {
	id: 'toolFailures';
	tool: string;
	/** Calls whose log recorded a verdict, and how many of them failed. */
	calls: number;
	failed: number;
	failureShare: number;
}

/** Nearly every prompt was a question in ask mode. */
export interface WrappedAskOnlyTakeaway extends WrappedTakeawayBase {
	id: 'askOnly';
	/** Share (0-1) of prompts in ask mode, and the prompts that had a mode at all. */
	askShare: number;
	interactions: number;
}

/**
 * One thing the period's sessions suggest doing differently, with the figures behind it. It can
 * name a repository or a tool, so it is shown in the panel only and never in the shared card,
 * video or copied text.
 */
export type WrappedTakeaway =
	| WrappedCacheExpiryTakeaway | WrappedCorrectionsTakeaway | WrappedRepeatedPromptsTakeaway
	| WrappedEditReworkTakeaway | WrappedToolFailuresTakeaway | WrappedAskOnlyTakeaway;

export interface WrappedPeriodData {
	id: WrappedPeriodId;
	/** Calendar year the `year` period covers; absent for the rolling periods. */
	year?: number;
	startDay: string;
	endDay: string;
	totals: WrappedTotals;
	/** Tokens per day, one entry per calendar day from `startDay` to `endDay`. */
	dailyTokens: number[];
	peakDay: { date: string; tokens: number } | null;
	streak: WrappedStreak | null;
	rhythm: WrappedRhythm;
	models: WrappedRankedItem[];
	modelCount: number;
	/** Models grouped by family with versions dropped ("Claude Opus", "GPT Codex"), by tokens. Absent on payloads built before it existed. */
	modelFamilies?: WrappedRankedItem[];
	/** Distinct model families. Absent on payloads built before it existed. */
	modelFamilyCount?: number;
	/** What stood out in the model mix: a family on the rise, and one only tried. Absent on older payloads. */
	modelHighlights?: WrappedModelHighlights;
	/**
	 * Model and family names that come only from models without a pricing entry (custom deployments,
	 * private endpoints). Shown in the panel, left out of the shareable card, video and copied text.
	 * Absent on older payloads.
	 */
	unlistedModelNames?: string[];
	editors: WrappedRankedItem[];
	/** Editors grouped by product ("GitHub Copilot", "Claude"), by tokens; `editors` is the surface level below it. */
	products?: WrappedRankedItem[];
	/**
	 * Estimated spend at the model vendors' API list prices, per product and per editor
	 * (value in USD, share of the period's estimated cost). Not what the user paid: it is
	 * the figure to hold against their own subscription price, which we do not know.
	 */
	spend?: { products: WrappedRankedItem[]; editors: WrappedRankedItem[] };
	repositories: WrappedRankedItem[];
	repositoryCount: number;
	languages: WrappedRankedItem[];
	habits: WrappedHabits;
	archetype: WrappedArchetype;
	journey: { first: WrappedJourneyPoint; last: WrappedJourneyPoint } | null;
	/**
	 * What the work was (Coding, Debugging, Feature Dev, ...), by tokens, over the sessions that
	 * have a task classification; a session split across tasks counts toward each by its share.
	 */
	tasks?: WrappedRankedItem[];
	/** Every calendar month the window touches, oldest first, zero-filled. */
	months: WrappedMonth[];
	/** Fluency score per quarter; only on the `year` period, and only once a quarter could be scored. */
	fluency?: WrappedFluency;
	/** What to do differently, strongest first; empty when nothing stands out. Absent on payloads built before it existed. */
	takeaways?: WrappedTakeaway[];
}

export interface WrappedData {
	generatedAt: string;
	/** Set by the host that analysed the files; absent from payloads built elsewhere. */
	coverage?: WrappedCoverage;
	defaultPeriod: WrappedPeriodId;
	periods: Record<WrappedPeriodId, WrappedPeriodData>;
}
