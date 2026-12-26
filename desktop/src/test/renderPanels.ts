// Entry point of the headless render check (scripts/validate-desktop-render.js).
//
// Bundled and run under plain Node, with HOME pointed at a temporary directory, it
// builds every panel's page with the desktop's own panel builder (panelPage.ts) over
// session files written below, and writes the pages to the output directory. The
// check script then loads them in a browser. Nothing here imports `electron`.
//
// Usage: node renderPanels.js <outDir> <populated|empty>
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
    discoverSessionFiles,
    calculateDetailedStats,
    calculateUsageAnalysisStats,
    calculateViewStats,
    buildChartPayload,
    buildEfficiencyPayload,
} from '../../../cli/src/helpers';
import { buildWorkItemsPayload } from '../../../cli/src/commands/payloads';
import { getEcosystems } from '../../../cli/src/sessionProcessing';
import { runRepoHeatmapJob } from '../repoHeatmapJob';
import { withUsageAnalysisViewStats } from '../../../cli/src/usageAnalysisView';
import { buildPanelHtml, buildPanelUpdate, evaluateHostInsights, PANEL_IDS, type PanelDataSource } from '../panelPage';
import { applyInsightAction } from '../../../src/insightsEngine';
import { EMPTY_HOST_STATE, type HostState } from '../hostState';
import { DEFAULT_TEAM_SERVER_SETTINGS } from '../teamServerSettings';
import { DEFAULT_DISPLAY_SETTINGS } from '../displaySettings';
import { buildTrayStatus } from '../trayStatus';

const DAY_MS = 24 * 60 * 60 * 1000;

/** The file the fixture sessions read and edit: gives the Repository Heatmap a cell to render. */
const FIXTURE_FILE = '/work/demo/src/app.ts';

/** A small Claude Code session (two models, cache tokens, a file read and edit) that started `daysAgo` days ago. */
function claudeCodeSession(sessionId: string, daysAgo: number): string {
    const start = Date.now() - daysAgo * DAY_MS;
    const at = (seconds: number) => new Date(start + seconds * 1000).toISOString();
    const base = { sessionId, cwd: '/work/demo', isSidechain: false };
    return [
        { ...base, type: 'user', timestamp: at(0), message: { role: 'user', content: 'Add a README' } },
        { ...base, type: 'assistant', timestamp: at(5), requestId: `${sessionId}-r1`, message: { id: `${sessionId}-m1`, role: 'assistant', model: 'claude-sonnet-4.5', content: [{ type: 'text', text: 'Done.' }, { type: 'tool_use', id: `${sessionId}-t1`, name: 'Read', input: { file_path: FIXTURE_FILE } }, { type: 'tool_use', id: `${sessionId}-t2`, name: 'Edit', input: { file_path: FIXTURE_FILE, old_string: 'a', new_string: 'b' } }], usage: { input_tokens: 100, cache_creation_input_tokens: 1000, cache_read_input_tokens: 5000, output_tokens: 200 } } },
        { ...base, type: 'user', timestamp: at(60), message: { role: 'user', content: 'Summarize it' } },
        { ...base, type: 'assistant', timestamp: at(63), requestId: `${sessionId}-r2`, message: { id: `${sessionId}-m2`, role: 'assistant', model: 'claude-haiku-4.5', content: [{ type: 'text', text: 'Summary.' }], usage: { input_tokens: 400, output_tokens: 80 } } },
    ].map(line => JSON.stringify(line)).join('\n') + '\n';
}

function writeFixtureSessions(): void {
    const dir = path.join(os.homedir(), '.claude', 'projects', '-work-demo');
    fs.mkdirSync(dir, { recursive: true });
    [0, 1, 3, 9, 20].forEach((daysAgo, i) => {
        const id = `00000000-0000-4000-8000-00000000000${i}`;
        fs.writeFileSync(path.join(dir, `${id}.jsonl`), claudeCodeSession(id, daysAgo));
    });
}

/** Dismisses the first insight the fixture sessions yield, in `state`; its id, or undefined when none applies. */
async function dismissFirstInsight(source: PanelDataSource, state: HostState): Promise<string | undefined> {
    const [first] = evaluateHostInsights(await source.getUsageStats(), { locale: 'en-US' }, EMPTY_HOST_STATE);
    if (!first) { return undefined; }
    applyInsightAction(state.insightStates, first.id, 'dismiss', new Date().toISOString());
    return first.id;
}

/** What the user chose reaches the pages: fails the render check when a saved choice is ignored. */
function verifyRememberedState(panel: string, html: string, update: { data: object } | null, dismissedInsight: string | undefined): void {
    const expectIn = (text: string, needle: string, what: string) => {
        if (!text.includes(needle)) { throw new Error(`${panel}: ${what} did not reach the page`); }
    };
    if (panel === 'maturity') { expectIn(html, '"dismissedTips":["Prompt Engineering"]', 'the dismissed Fluency Score tips'); }
    if (panel === 'details') { expectIn(html, '"editor":{"key":"tokens","dir":"asc"}', 'the saved Details sort order'); }
    if (panel === 'usage') {
        expectIn(html, '"sessionColumnSettings":{"enabledColumns":["title","cost"]}', 'the saved session columns');
        if (dismissedInsight && html.includes(`"id":"${dismissedInsight}"`)) { throw new Error(`usage: the dismissed insight '${dismissedInsight}' is still shown`); }
        if (dismissedInsight && update && JSON.stringify(update.data).includes(`"id":"${dismissedInsight}"`)) { throw new Error(`usage: the dismissed insight '${dismissedInsight}' is still in the in-place update`); }
    }
}

async function main(): Promise<void> {
    const [outDir, scenario] = process.argv.slice(2);
    if (!outDir || (scenario !== 'populated' && scenario !== 'empty')) {
        throw new Error('usage: renderPanels.js <outDir> <populated|empty>');
    }
    if (scenario === 'populated') { writeFixtureSessions(); }

    // Uncached equivalents of main.ts's loaders: the same cli/src calls over the discovered files.
    const files = await discoverSessionFiles();
    const viewStats = () => calculateViewStats(files, false);
    const usage = async () => withUsageAnalysisViewStats(files, await calculateUsageAnalysisStats(files), { workspaceFolderPaths: [] });
    const source: PanelDataSource = {
        getStats: () => calculateDetailedStats(files),
        getUsageStats: usage,
        getSessionFiles: async () => files,
        getChartPayload: async () => buildChartPayload((await viewStats()).dailyStats),
        getEfficiencyPayload: async () => {
            const [stats, usageStats] = await Promise.all([viewStats(), usage()]);
            return buildEfficiencyPayload({ dailyStats: stats.dailyStats, usage: usageStats, sessionInputs: stats.efficiencySessionInputs });
        },
        getWorkItemsPayload: () => buildWorkItemsPayload(files),
        // No cache file: the render check scans the fixture sessions afresh.
        getRepoHeatmapPayload: () => runRepoHeatmapJob(files, undefined, { collect: { ecosystems: getEcosystems() }, homeDir: os.homedir(), warn: (m) => console.warn(m) }),
        // Populated: signed in with a configured Team Server, so Diagnostics renders its GitHub
        // and Backend tabs from desktop state. Empty: no state, the view's own defaults.
        getTeamServerSnapshot: () => scenario === 'populated'
            ? {
                settings: { ...DEFAULT_TEAM_SERVER_SETTINGS, enabled: true, endpointUrl: 'https://team-server.render-check.invalid' },
                status: { state: 'ok', message: 'Uploaded 5 rollups.', githubLogin: 'render-check-user', lastSyncAt: Date.now(), lastAttemptAt: Date.now() },
                signedIn: true,
            }
            : undefined,
    };

    // Populated: the user has dismissed a tip and an insight card and chose a sort order and session columns.
    const state: HostState = scenario === 'populated'
        ? {
            ...EMPTY_HOST_STATE,
            dismissedFluencyTips: ['Prompt Engineering'],
            detailsSortSettings: { editor: { key: 'tokens', dir: 'asc' }, model: { key: 'cost', dir: 'desc' }, modelOtherExpanded: false, editorOtherExpanded: false, editorSectionCollapsed: false, excludedProviders: [] },
            sessionColumnSettings: { enabledColumns: ['title', 'cost'] },
        }
        : EMPTY_HOST_STATE;
    source.getHostState = () => state;
    const dismissedInsight = scenario === 'populated' ? await dismissFirstInsight(source, state) : undefined;

    const statusBarText = buildTrayStatus(await source.getStats(), { compactNumbers: DEFAULT_DISPLAY_SETTINGS.compactNumbers, locale: 'en-US' }).menuLabel;
    fs.mkdirSync(outDir, { recursive: true });
    for (const isDark of [true, false]) {
        for (const panel of PANEL_IDS) {
            const host = { locale: 'en-US', isDark, statusBarText, ...DEFAULT_DISPLAY_SETTINGS };
            const theme = isDark ? 'dark' : 'light';
            const html = await buildPanelHtml(panel, host, source, '0.0.0-render-check');
            fs.writeFileSync(path.join(outDir, `${panel}.${theme}.html`), html);
            // The message main.ts posts to the open page for a refresh (panels with an update handler only),
            // so the check can deliver it to the loaded page the way the preload does.
            const update = await buildPanelUpdate(panel, host, source);
            if (update) { fs.writeFileSync(path.join(outDir, `${panel}.${theme}.update.json`), JSON.stringify(update)); }
            if (scenario === 'populated') { verifyRememberedState(panel, html, update, dismissedInsight); }
        }
    }
    console.log(JSON.stringify({ sessionFiles: files.length, panels: [...PANEL_IDS] }));
}

main().catch((err) => { console.error(err); process.exit(1); });
