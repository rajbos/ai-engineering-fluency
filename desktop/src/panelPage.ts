// Builds the HTML of a desktop panel. Kept free of `electron` so the headless render
// check (scripts/validate-desktop-render.js) can build the same pages under plain Node;
// main.ts supplies the Electron-specific bits through PanelHost.
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import { randomBytes } from 'crypto';
import {
    effectiveTokens,
    getDiagnosticPaths,
    getSessionBackingPath,
    getSessionLastActivity,
    getSessionMeta,
    processSessionFile,
    getCacheStats,
} from '../../cli/src/helpers';
import { standaloneUsageAnalysisViewInputs } from '../../cli/src/usageAnalysisView';
import { calculateMaturityScores, getFluencyLevelData } from '../../src/maturityScoring';
import { buildUsageAnalysisViewData } from '../../src/usageAnalysisViewBuilder';
import { evaluateUsageInsights } from '../../src/insightsEngine';
import { EMPTY_HOST_STATE, type HostState } from './hostState';
import { buildTeamServerDiagnostics, type TeamServerSnapshot } from './teamServerSettings';
import type { DisplaySettings } from './displaySettings';
import { PANEL_UPDATE_COMMANDS } from './panelUpdate';
import { buildStatusBarHtml, STATUS_BAR_CSS, STATUS_BAR_SCRIPT } from './statusBar';
import { VSCODE_ONLY_INSIGHT_COMMANDS } from './insightCommands';
import { buildCacheInfo, buildDiagnosticsViewData, buildSessionFolderData } from '../../src/diagnosticsViewBuilder';
import { getSkippedSessionFiles } from '../../src/utils/safeFileRead';
import { getEcosystems } from '../../cli/src/sessionProcessing';
import { getEditorSourceFromPath, runWithConcurrency } from '../../cli/src/analysis';
import type { DetailedStats, EvaluatedInsight, UsageAnalysisStats, WorkspaceCustomizationMatrix } from '../../src/types';
import { createEmptyContextRefs } from '../../src/tokenEstimation';
import { detectEditorSource } from '../../src/workspaceHelpers';
import { buildWebviewLocalization } from '../../vscode-extension/src/webviewLocalization';
import { createTranslator, resolvedLocale } from '../../cli/src/l10n';
import tokenEstimatorsData from '../../src/tokenEstimators.json';
import modelPricingData from '../../src/modelPricing.json';
import toolNamesData from '../../src/toolNames.json';
import automaticToolsData from '../../src/automaticTools.json';
import unsupportedWebviewCommands from './unsupportedWebviewCommands.json';
import themeDarkCss from '../../.github/skills/visual-view-diff/lib/theme-dark.css';
import themeLightCss from '../../.github/skills/visual-view-diff/lib/theme-light.css';

/** Every panel the app can show; one webview bundle each (`<id>.js`). */
export const PANEL_IDS = ['details', 'environmental', 'chart', 'efficiency', 'usage', 'diagnostics', 'maturity', 'fluency-level-viewer', 'work-items', 'repo-heatmap'] as const;
export type PanelId = typeof PANEL_IDS[number];

// ---------------------------------------------------------------------------
// VS Code CSS variable seed
// Provides concrete values for --vscode-* custom properties so the existing
// webview IIFE bundles render correctly outside of VS Code. The values come from
// the visual-view-diff harness's theme files, the one list of tokens the shared
// views reference; scripts/validate-webview-shell.js fails when a view starts
// using a token that list does not define.
// ---------------------------------------------------------------------------

export const VSCODE_THEME_VARS = `
${themeDarkCss}
@media (prefers-color-scheme: light) {
${themeLightCss}
}
`;

/**
 * Controls the desktop app cannot act on yet. They are rendered by the shared
 * webview bundles, so the only host-side way to avoid a dead control is to hide
 * it. The list is the 'hidden' entries of unsupportedWebviewCommands.json, which
 * scripts/validate-desktop-contract.js checks against the views' messages and
 * registerIpcHandlers — remove an entry there when its message gets a handler.
 */
const HIDDEN_CONTROL_SELECTORS: string[] = [...new Set(Object.values(unsupportedWebviewCommands.commands)
    .flatMap(entry => (entry as { hiddenBy?: string[] }).hiddenBy ?? []))];

/**
 * Text around hidden controls that only describes VS Code, hidden with them so no empty card is
 * left. The controls themselves are hidden through unsupportedWebviewCommands.json (whose check
 * accepts only simple #id/.class selectors); these are layout, not the contract.
 */
const VSCODE_ONLY_CONTEXT_SELECTORS: string[] = [
    // Diagnostics Display tab: the intro about the VS Code status bar, and the status-bar and
    // monthly-budget cards (updateDisplaySetting).
    '#tab-display > .info-box:first-child',
    '.backend-card:has(#select-show-tokens)',
    '.backend-card:has(#input-monthly-budget)',
    // Usage Analysis tab buttons whose panels are hidden through the contract list: Repository
    // PRs and Cloud Agent need a GitHub sign-in (loadRepoPrStats, loadAgentSessions) and AI
    // Readiness never loads (loadReadiness). The tab button needs an attribute selector, which the
    // contract list does not accept, so it is hidden here.
    '.tab-button[data-tab="repos"]',
    '.tab-button[data-tab="agent"]',
    '.tab-button[data-tab="readiness"]',
    // Diagnostics Model Usage tab: its only controls are hidden (analyzeModelUsage), so the tab
    // would open onto an explanation of a check that cannot be run.
    '.tab[data-tab="model-usage"]',
    '#tab-model-usage',
    // Fluency Score sharing: LinkedIn and Bluesky open a fixed address (shareCard.ts), but Mastodon
    // needs the user's own instance, which the desktop app has no text prompt for yet.
    '.share-btn-mastodon',
    // Insight card buttons that open VS Code's extensions view and Copilot Chat (insightCommands.ts).
    ...VSCODE_ONLY_INSIGHT_COMMANDS.map(command => `.insight-action-btn[data-command="${command}"]`),
];

export const BASE_BODY_STYLE = `
${VSCODE_ONLY_CONTEXT_SELECTORS.join(',\n')} { display: none !important; }
body {
    margin: 0;
    padding: 0;
    background-color: var(--vscode-editor-background);
    color: var(--vscode-editor-foreground);
    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
    font-size: 13px;
}
${HIDDEN_CONTROL_SELECTORS.length > 0 ? `${HIDDEN_CONTROL_SELECTORS.join(',\n')} { display: none !important; }` : ''}
`;


/**
 * Path prefix under which static files are also served from the panels' own
 * origin (app://panel). Web fonts are fetched in CORS mode, and the `app` scheme
 * has CORS disabled, so the codicon font cannot be loaded from app://static by
 * a page on app://panel — it has to be same-origin.
 */
export const PANEL_ASSET_PREFIX = 'assets/';

/** Editor display name for a session path: the CLI's detector, then the shared path detector. */
export function sessionEditorName(file: string): string {
    const editor = getEditorSourceFromPath(file);
    if (editor && editor !== 'Unknown') { return editor; }
    return detectEditorSource(file) || 'Unknown';
}

// ---------------------------------------------------------------------------
// HTML generation (mirrors VS Code extension's getDetailsHtml / getEnvironmentalHtml)
// ---------------------------------------------------------------------------

const JSON_CONFIG_SCRIPT = [
    `window.__TOKEN_ESTIMATORS__=${JSON.stringify(tokenEstimatorsData).replace(/</g, '\\u003c')};`,
    `window.__MODEL_PRICING__=${JSON.stringify(modelPricingData).replace(/</g, '\\u003c')};`,
    `window.__TOOL_NAMES__=${JSON.stringify(toolNamesData).replace(/</g, '\\u003c')};`,
    `window.__AUTOMATIC_TOOLS__=${JSON.stringify(automaticToolsData).replace(/</g, '\\u003c')};`,
    `window.__EXTENSION_POINT_BUTTONS__=[];`,
].join('');

/**
 * The localization dictionary and resolved locale for this app's webviews.
 *
 * The desktop app reuses the VS Code extension's webview bundles verbatim, and
 * those bundles only localize themselves if the host puts this dictionary in
 * the panel's initial payload. It did not, so every panel rendered the bundles'
 * built-in English fallback regardless of the user's system language — silently,
 * because each bundle guards with `if (initialData?.localization)` and simply
 * skips initialization when it is absent.
 *
 * Resolved once per language: the locale does not change while the app is running,
 * and rebuilding 147 strings per panel open would be wasted work.
 */
let cachedWebviewLocalization: Record<string, string> | undefined;
function desktopWebviewLocalization(language: string): Record<string, string> {
    if (!cachedWebviewLocalization || cachedWebviewLocalization.__language__ !== language) {
        cachedWebviewLocalization = {
            ...buildWebviewLocalization(createTranslator(language)),
            '__language__': language,
        };
    }
    return cachedWebviewLocalization;
}

/**
 * Serializes a panel's initial payload into its `window.__INITIAL_*__` script.
 *
 * Every payload goes through here so the localization dictionary cannot be
 * omitted from one of them — which is exactly how the desktop app came to ship
 * seven panels that were all unlocalizable. It also centralizes the `<`
 * escaping that each call site previously repeated.
 */
function panelPayloadScript(windowKey: string, data: object, host: PanelHost): string {
    return `window.${windowKey}=${JSON.stringify(withLocalization(data, host)).replace(/</g, '\\u003c')};`;
}

/** A payload with the localization dictionary and display language every panel's page needs. */
function withLocalization(data: object, host: PanelHost): object {
    return {
        ...data,
        localization: desktopWebviewLocalization(host.locale),
        // Display language — which strings. Separate from `locale` below, which
        // some panels set for number/date formatting: a German user on an English
        // system wants 1.234,56 with English UI.
        language: resolvedLocale(host.locale),
    };
}

/** Plain-text diagnostic report, shown in the Diagnostics view and copied by "Copy report". */
export function buildDiagnosticReport(sessionFileCount: number, appVersion: string, responsivenessLines: string[] = []): string {
    const responsiveness = responsivenessLines.length > 0 ? `\n\n${responsivenessLines.join('\n')}` : '';
    return `AI Engineering Fluency — Desktop Diagnostic Report\n${'='.repeat(50)}\n\nVersion: ${appVersion}\nSession files found: ${sessionFileCount}\nTimestamp: ${new Date().toISOString()}${responsiveness}`;
}

/** Same bounds the extension applies to the Diagnostics session table. */
const DIAGNOSTICS_SESSION_DAYS = 14;
const DIAGNOSTICS_SESSION_LIMIT = 500;

/**
 * Rows for the Diagnostics session table: the newest sessions of the last two
 * weeks, with the token and interaction counts the CLI's session parser
 * produces. The parser result is cached from the startup stats walk, so this is
 * cheap. The table reads every field here while rendering — a missing
 * `contextReferences` throws and leaves the whole panel blank — so the fields
 * the desktop cannot fill are set to their explicit "unknown" values, not left out.
 */
async function buildDetailedSessionFiles(sessionFiles: { file: string; size: number; modified: string }[]) {
    const cutoff = Date.now() - DIAGNOSTICS_SESSION_DAYS * 24 * 60 * 60 * 1000;
    // `modified` is the backing file's mtime. It is only a pre-filter that keeps
    // per-session parsing bounded on large histories; the real filter below uses
    // each session's own last activity. Virtual (DB-backed) sessions skip it:
    // SQLite can hold recent writes in its WAL while the .db file's mtime stays
    // old, so the mtime says nothing about a session's recency.
    // Stage 1 — pick the newest sessions from cheap signals only: the file's
    // mtime, or for virtual (DB-backed) sessions the adapter's single-row
    // last-activity lookup, since the database mtime says nothing about one
    // session. A virtual session whose adapter cannot answer falls back to the
    // full metadata read rather than to the mtime, so it is never dropped
    // unseen. Nothing is parsed here: only the path and the timestamp are needed.
    const preselected = await runWithConcurrency(sessionFiles, async (f) => {
        const virtual = getSessionBackingPath(f.file) !== f.file;
        let activity = f.modified;
        if (virtual) {
            const last = await getSessionLastActivity(f.file)
                ?? await getSessionMeta(f.file).then(m => (m?.lastInteraction ? new Date(m.lastInteraction) : null));
            if (!last) { return undefined; }
            activity = last.toISOString();
        }
        if (Date.parse(activity) < cutoff) { return undefined; }
        return { f, activity };
    });
    const selected = preselected
        .filter((p): p is NonNullable<typeof p> => p !== undefined)
        .sort((a, b) => b.activity.localeCompare(a.activity))
        .slice(0, DIAGNOSTICS_SESSION_LIMIT);
    // Stage 2 — parse and read adapter metadata (title, exact interaction
    // times) for the selected rows only. Both can read a session's messages,
    // so this is the expensive part and runs with bounded concurrency.
    const rows = await runWithConcurrency(selected, async ({ f }) => {
        const [data, meta] = await Promise.all([
            processSessionFile(f.file).catch(() => null),
            getSessionMeta(f.file),
        ]);
        const modelUsage: { [model: string]: { inputTokens: number; outputTokens: number } } = {};
        for (const [model, usage] of Object.entries(data?.modelUsage ?? {})) {
            modelUsage[model] = { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens };
        }
        const lastInteraction = meta?.lastInteraction ?? (data ? data.lastModified.toISOString() : null);
        return {
            ...f,
            interactions: data?.interactions ?? 0,
            // Same choice the stats make: the actual count when the session has one.
            tokens: data ? effectiveTokens(data) : undefined,
            modelUsage,
            // Adapters that know the session title provide it; otherwise name an
            // active session after its file so it is not labelled "(Empty session)".
            title: meta?.title || (data && data.interactions > 0 ? path.basename(f.file) : undefined),
            // The adapter's own repository id when it records one (Copilot CLI does),
            // else the workspace directory the view derives a name from.
            repository: meta?.repository ?? meta?.workspacePath,
            // Context references are not tracked by the CLI parser: zero, not guessed.
            contextReferences: createEmptyContextRefs(),
            firstInteraction: meta?.firstInteraction ?? null,
            lastInteraction,
            editorSource: data?.editorSource || sessionEditorName(f.file),
        };
    }, 8);
    return rows
        .filter((r): r is NonNullable<typeof r> => r !== undefined)
        .filter(r => r.lastInteraction !== null && Date.parse(r.lastInteraction) >= cutoff)
        .sort((a, b) => Date.parse(b.lastInteraction!) - Date.parse(a.lastInteraction!))
        .slice(0, DIAGNOSTICS_SESSION_LIMIT);
}

/** What the page needs from the Electron shell, so this module never imports `electron`. */
export interface PanelHost extends DisplaySettings {
    /** `app.getLocale()` */
    locale: string;
    /** `nativeTheme.shouldUseDarkColors` */
    isDark: boolean;
    /** The usage line of the status bar at the bottom of the window (trayStatus.ts `menuLabel`). */
    statusBarText: string;
    // Plus the desktop's display settings (display-settings.json): compact numbers, the
    // 24-hour clock and hiding automatic tool calls; the views format and filter with them.
}

/** The session-derived inputs of the panels; main.ts caches them, the render check computes them directly. */
export interface PanelDataSource {
    getStats(): Promise<DetailedStats>;
    getChartPayload(): Promise<object>;
    getEfficiencyPayload(): Promise<object>;
    /** The Work Items view's data (`WorkItemsViewData`): recent sessions grouped into pull requests, issues and branches. */
    getWorkItemsPayload(): Promise<object>;
    /** The Repository Heatmap's data (`RepoHeatmapViewData`): which files agents touched, per repository. */
    getRepoHeatmapPayload(): Promise<object>;
    getUsageStats(): Promise<UsageAnalysisStats>;
    getSessionFiles(): Promise<string[]>;
    /** Workspace customization matrix for the Customization category, as the CLI's `fluency` command builds it. */
    getCustomizationMatrix?(): Promise<WorkspaceCustomizationMatrix | undefined>;
    /** The desktop's GitHub sign-in and Team Server state, for the Diagnostics view's GitHub and Backend tabs. */
    getTeamServerSnapshot?(): TeamServerSnapshot | undefined;
    /** Main-process stall, click-latency and input-delay summary for the Diagnostics report. */
    getResponsivenessLines?(): string[];
    /** Whether the panel is built from held data that is being rebuilt; its view then shows the "still loading" banner. */
    isProvisional?(panel: PanelId): boolean;
    /** What the app remembers for its views (insight states, dismissed tips, table preferences); nothing when the host keeps none. */
    getHostState?(): HostState;
}

/** The payload field the views read for their "still loading" banner's first paint. */
function statsLoadingField(data: Pick<PanelDataSource, 'isProvisional'>, panel: PanelId): { statsLoading: boolean } {
    return { statsLoading: data.isProvisional?.(panel) === true };
}

/**
 * The Diagnostics view's `githubAuth` and `backendStorageInfo`, or nothing when the host has no
 * Team Server state (the headless render check), which keeps the view's "not available" defaults.
 */
export function teamServerDiagnostics(data: Pick<PanelDataSource, 'getTeamServerSnapshot'>, sessionCount: number): Partial<ReturnType<typeof buildTeamServerDiagnostics>> {
    const snapshot = data.getTeamServerSnapshot?.();
    return snapshot ? buildTeamServerDiagnostics(snapshot, sessionCount) : {};
}

/**
 * The fluency score, computed once for both the Fluency Score panel and the team-server upload
 * so the server always shows what the panel shows.
 */
export async function computeFluencyScore(data: Pick<PanelDataSource, 'getUsageStats' | 'getCustomizationMatrix'>): Promise<Awaited<ReturnType<typeof calculateMaturityScores>>> {
    return calculateMaturityScores(await data.getCustomizationMatrix?.(), () => data.getUsageStats());
}

// ---------------------------------------------------------------------------
// Payloads shared by a panel's first page and by the update pushed to an open one
// ---------------------------------------------------------------------------

function statsWindowKey(panel: 'details' | 'environmental'): string {
    return panel === 'details' ? '__INITIAL_DETAILS__' : '__INITIAL_ENVIRONMENTAL__';
}

/**
 * Details / Environmental payload. An update leaves out the sort settings: the open view keeps the
 * user's own sort choices, as the extension's silent background update does.
 */
async function statsPayload(panel: 'details' | 'environmental', host: PanelHost, data: PanelDataSource, options: { forUpdate: boolean }): Promise<object> {
    const stats = await data.getStats();
    return {
        ...stats,
        backendConfigured: false,
        compactNumbers: host.compactNumbers,
        skippedSessionFileCount: getSkippedSessionFiles().length,
        ...statsLoadingField(data, panel),
        ...(panel === 'details' && !options.forUpdate ? {
            // What the user last chose (saveSortSettings), else the view's own defaults.
            sortSettings: hostStateOf(data).detailsSortSettings ?? {
                editor: { key: 'last30Days', dir: 'desc' },
                model: { key: 'last30Days', dir: 'desc' },
                modelOtherExpanded: false,
                editorOtherExpanded: false,
            },
        } : {}),
    };
}

/** An update leaves out the initial toggles: the open view keeps the period, metric and split the user chose. */
async function chartPayload(host: PanelHost, data: PanelDataSource, options: { forUpdate: boolean }): Promise<object> {
    return {
        ...await data.getChartPayload(),
        ...(options.forUpdate ? {} : { initialPeriod: 'day', initialView: 'total', initialMetric: 'tokens', initialSplit: 'total' }),
        monthlyBudget: 0,
        // Set per page, not baked into the cached payload, so toggling it needs no rebuild.
        compactNumbers: host.compactNumbers,
        ...statsLoadingField(data, 'chart'),
    };
}

async function usagePayload(host: PanelHost, data: PanelDataSource): Promise<object> {
    const usageStats = await data.getUsageStats();
    const locale = Intl.DateTimeFormat().resolvedOptions().locale;
    const state = hostStateOf(data);
    const standalone = standaloneUsageAnalysisViewInputs(locale, resolvedLocale(host.locale));
    // The shared builder the extension and CLI use, with the insight state the user's card
    // actions (`insightAction`) left behind, so a dismissed or snoozed card stays that way.
    return {
        ...buildUsageAnalysisViewData(
            usageStats,
            {
                ...standalone,
                // The desktop's own View menu settings, in place of the CLI's fixed values.
                use24HourTime: host.use24HourTime,
                hideAutomaticToolCalls: host.hideAutomaticToolCalls,
                insights: { ...standalone.insights, stateBag: state.insightStates },
            },
        ),
        // The session table's columns the user chose (saveSessionColumnSettings).
        ...(state.sessionColumnSettings ? { sessionColumnSettings: state.sessionColumnSettings } : {}),
        ...statsLoadingField(data, 'usage'),
    };
}

function hostStateOf(data: Pick<PanelDataSource, 'getHostState'>): HostState {
    return data.getHostState?.() ?? EMPTY_HOST_STATE;
}

/**
 * The insight cards for `stats` against the saved state: what the open Usage Analysis view shows
 * after a card action (`updateInsights`). The same evaluation {@link usagePayload} embeds.
 */
export function evaluateHostInsights(stats: UsageAnalysisStats, host: Pick<PanelHost, 'locale'>, state: HostState): EvaluatedInsight[] {
    const { insights } = standaloneUsageAnalysisViewInputs(Intl.DateTimeFormat().resolvedOptions().locale, resolvedLocale(host.locale));
    return evaluateUsageInsights(stats, { ...insights, stateBag: state.insightStates });
}

/**
 * The message the open panel's page handles to show fresh data without reloading, the same one the
 * VS Code extension posts (`updateStats`, `updateChartData`). Null for panels with no such handler
 * (they have to be reloaded). The payload gets the same localization fields as a first page's.
 */
export async function buildPanelUpdate(panel: PanelId, host: PanelHost, data: PanelDataSource): Promise<{ command: string; data: object } | null> {
    const command = Object.prototype.hasOwnProperty.call(PANEL_UPDATE_COMMANDS, panel) ? PANEL_UPDATE_COMMANDS[panel] : undefined;
    if (!command) { return null; }
    let payload: object;
    if (panel === 'details' || panel === 'environmental') { payload = await statsPayload(panel, host, data, { forUpdate: true }); }
    else if (panel === 'chart') { payload = await chartPayload(host, data, { forUpdate: true }); }
    else { payload = await usagePayload(host, data); }
    return { command, data: withLocalization(payload, host) };
}


export async function buildPanelHtml(panel: PanelId, host: PanelHost, data: PanelDataSource, appVersion: string): Promise<string> {
    const isDark = host.isDark;
    const themeKind = isDark ? 'vscode-dark' : 'vscode-light';

    let initialDataScript = '';
    // Inline script appended after the view bundle, for messages the page must
    // receive once its own listener exists. Part of this page's markup, so it
    // can never reach a different navigation.
    let afterBundleScript = '';
    let scriptFile = `${panel}.js`;
    let title = 'AI Engineering Fluency';

    if (panel === 'details' || panel === 'environmental') {
        title = panel === 'details' ? 'AI Engineering Fluency' : 'Environmental Impact';
        initialDataScript = panelPayloadScript(statsWindowKey(panel), await statsPayload(panel, host, data, { forUpdate: false }), host);

    } else if (panel === 'chart') {
        title = 'Token Usage Chart';
        initialDataScript = panelPayloadScript('__INITIAL_CHART__', await chartPayload(host, data, { forUpdate: false }), host);

    } else if (panel === 'efficiency') {
        title = 'AI Efficiency Trends';
        initialDataScript = panelPayloadScript('__INITIAL_EFFICIENCY__', { ...await data.getEfficiencyPayload(), compactNumbers: host.compactNumbers, ...statsLoadingField(data, 'efficiency') }, host);

    } else if (panel === 'work-items') {
        title = 'Work Items';
        // The data is embedded, so the view renders at once; its `ready` handshake needs no answer.
        initialDataScript = panelPayloadScript('__INITIAL_WORK_ITEMS__', { data: await data.getWorkItemsPayload(), loading: false }, host);

    } else if (panel === 'repo-heatmap') {
        title = 'Repository Heatmap';
        initialDataScript = panelPayloadScript('__INITIAL_REPO_HEATMAP__', { data: await data.getRepoHeatmapPayload(), loading: false }, host);

    } else if (panel === 'usage') {
        title = 'Usage Analysis';
        initialDataScript = panelPayloadScript('__INITIAL_USAGE__', await usagePayload(host, data), host);

    } else if (panel === 'diagnostics') {
        title = 'Diagnostics';
        const files = await data.getSessionFiles();
        const diagnosticPaths = getDiagnosticPaths();
        const sessionFiles = await Promise.all(files.map(async (f) => {
            try {
                // Stat the backing file: DB-backed sessions use virtual paths.
                const s = await fs.promises.stat(getSessionBackingPath(f));
                return { file: f, size: s.size, modified: s.mtime.toISOString() };
            } catch {
                return { file: f, size: 0, modified: new Date().toISOString() };
            }
        }));
        const detailedSessionFiles = await buildDetailedSessionFiles(sessionFiles);
        if (detailedSessionFiles.length === 0) {
            // The shared view reads an empty initial list as "still loading" and
            // waits for the host's completion message; without it the Session
            // Files tab spins forever. Post it from the page itself, right after
            // the bundle has registered its listener.
            afterBundleScript = `window.postMessage(${JSON.stringify({ command: 'sessionFilesLoaded', detailedSessionFiles: [] })}, '*');`;
        }
        // The shared builder the extension uses. Fields that are VS Code state (backend sync,
        // globalState counters, Copilot quota and budgets) are passed as the builder's
        // documented "not available in this host" values.
        const cache = getCacheStats();
        const diagData = {
            ...buildDiagnosticsViewData({
                report: buildDiagnosticReport(files.length, appVersion, data.getResponsivenessLines?.()),
                sessionFiles,
                detailedSessionFiles,
                sessionFolders: buildSessionFolderData(files, { findEcosystem: f => getEcosystems().find(e => e.handles(f)) ?? null, homeDir: os.homedir() }),
                // Entry count of the CLI walk cache; its on-disk size is not measured here.
                cacheInfo: buildCacheInfo(cache.entries, 0, 'Desktop session cache', null),
                backendStorageInfo: null,
                backendConfigured: false,
                isDebugMode: false,
                globalStateCounters: { openCount: 0, unknownMcpOpenCount: 0, fluencyBannerDismissed: false, unknownMcpDismissedVersion: '' },
                // Status bar and budget settings: VS Code only, and their inputs are hidden
                // in this app (unsupportedWebviewCommands.json, updateDisplaySetting).
                displaySettings: { showTokens: true, showCost: true, monthlyBudget: 0 },
                quotaEntitlements: null,
                accountBudgets: [],
            }),
            diagnosticPaths,
            // githubAuth + backendStorageInfo from the desktop's own sign-in and Team Server sync.
            ...teamServerDiagnostics(data, files.length),
        };
        initialDataScript = panelPayloadScript('__INITIAL_DIAGNOSTICS__', diagData, host);

    } else if (panel === 'maturity') {
        title = 'AI Engineering Fluency Score';
        const maturityData = await computeFluencyScore(data);
        // Categories whose tips the user dismissed (dismissTips) stay collapsed until they reset them.
        const maturityWithMeta = { ...maturityData, backendConfigured: false, dismissedTips: hostStateOf(data).dismissedFluencyTips, isDebugMode: false, ...statsLoadingField(data, 'maturity') };
        initialDataScript = panelPayloadScript('__INITIAL_MATURITY__', maturityWithMeta, host);

    } else if (panel === 'fluency-level-viewer') {
        title = 'Scoring Guide';
        scriptFile = 'fluency-level-viewer.js';
        const fluencyData = { ...getFluencyLevelData(false), backendConfigured: false };
        initialDataScript = panelPayloadScript('__INITIAL_FLUENCY_LEVEL_DATA__', fluencyData, host);
    }

    // Inline scripts run only with this per-page nonce, like the extension's own
    // webview CSP, so markup that ends up in the page cannot execute as script.
    const nonce = randomBytes(16).toString('base64');

    // Set data-vscode-theme-kind on the body so the existing CSS selectors in theme.css work
    const themeScript = `document.body.setAttribute('data-vscode-theme-kind','${themeKind}');`;

    return `<!DOCTYPE html>
<html lang="${resolvedLocale(host.locale)}">
<head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline' app://panel; script-src 'nonce-${nonce}' app://static; img-src data: app://static blob:; font-src app://panel data:;" />
    <link id="vscode-codicon-stylesheet" rel="stylesheet" href="app://panel/${PANEL_ASSET_PREFIX}codicons/codicon.css" />
    <title>${title}</title>
    <style>${VSCODE_THEME_VARS}${BASE_BODY_STYLE}${STATUS_BAR_CSS}</style>
</head>
<body>
    <div id="root"></div>
    ${buildStatusBarHtml(host.statusBarText)}
    <script nonce="${nonce}">${themeScript}${initialDataScript}${JSON_CONFIG_SCRIPT}${STATUS_BAR_SCRIPT}</script>
    <script nonce="${nonce}" src="app://static/${scriptFile}"></script>${afterBundleScript ? `
    <script nonce="${nonce}">${afterBundleScript}</script>` : ''}
</body>
</html>`;
}

