/**
 * Git worktrees for the Diagnostics view: the on-demand and once-daily scans, their git and disk
 * details, and removing pushed worktrees. Pure helpers stay in `worktreeScan.ts`,
 * `worktreeBackgroundScan.ts` and `worktreeRemoval.ts`.
 */
import * as childProcess from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import type { SessionDiscovery } from '../../../src/sessionDiscovery';
import type { SessionFileDetails } from '../../../src/types';
import { isLocalProbeTarget } from '../../../src/localProbePath';
import { stripWindowsLongPathPrefix as _stripWindowsLongPathPrefix } from '../../../src/workspaceGrouping';
import {
	normalizePathForDedup as _normalizePathForDedup,
	normalizeToRepoRoot as _normalizeToRepoRoot,
} from '../../../src/workspaceHelpers';
import { dedupePathList } from '../dedupePathList';
import { isLocalGitFolder } from '../localGitFolder';
import { type NotificationBudget, showWithTurnOff } from '../notificationBudget';
import { isPanelOpen, type PanelSlots } from '../panels/panelSlots';
import { checkWebviewLocalPath } from '../webviewMessageGuards';
import {
	buildCleanupConfirmTitle as _buildCleanupConfirmTitle,
	type CleanupWorktreeCandidate,
	type OldWorktreeCleanupOptions,
	enqueueCleanupCandidates as _enqueueCleanupCandidates,
	formatBytesForNotification as _formatBytesForNotification,
	parseCleanupPushedWorktreesMessage as _parseCleanupPushedWorktreesMessage,
	shouldNotifyWorktreeFindings as _shouldNotifyWorktreeFindings,
	shouldRunDailyWorktreeScan as _shouldRunDailyWorktreeScan,
	sumWorktreeBytes as _sumWorktreeBytes,
	validateWorktreeRepoRootFromSessionPaths as _validateWorktreeRepoRootFromSessionPaths,
	WORKTREE_SCAN_NOTIFY_MIN_DAYS as _WORKTREE_SCAN_NOTIFY_MIN_DAYS,
	type WorktreeBackgroundScanResult,
} from '../worktreeBackgroundScan';
import {
	getLocaleStableGitEnvironment,
	isWorktreeDirectoryRemovalFailure,
	retrySubmoduleWorktreeRemovalWithConfirmation,
} from '../worktreeRemoval';
import { scanWorktreeRootsWithTimeout as _scanWorktreeRootsWithTimeout } from '../worktreeScan';
import { t as l10nT } from '../l10n';
import type { UsageAnalysisPanel } from '../panels/usageAnalysisPanel';
import type { DiagnosticsPanel } from '../panels/diagnosticsPanel';
import {
	claudeTranscriptActivityMs,
	collectSessionActivity,
	isAbandonedAgentLock,
	isSameOrInside,
	oldWorktreeCutoff,
	parseOldWorktreeDays,
	parseStatusPaths,
	parseWorktreeList,
	sessionUseOfWorktree,
	type WorktreeSessionActivity,
} from '../worktreeStaleCleanup';
import { trustedExecutable } from '../../../src/utils/trustedExecutable';
import { plainNotificationText } from '../utils/notificationText';

const l10n = { t: l10nT };

/**
 * Whether a scan root is an existing directory on this machine. Roots are derived from session
 * logs, so a network share, a device path or a link to one is refused before anything touches it (PA-02).
 */
async function isLocalDirectory(root: string): Promise<boolean> {
	if (!(await isLocalProbeTarget(root))) { return false; }
	try { return (await fs.promises.stat(root)).isDirectory(); } catch { return false; }
}

/** A scan root as a plain drive path when it was typed or saved as `\\?\C:\...`; others are unchanged. */
function plainScanRoot(root: string): string {
	const plain = _stripWindowsLongPathPrefix(root);
	return /^[a-z]:[\\/]/i.test(plain) ? plain : root;
}

/**
 * A discovered git worktree row for the diagnostics Worktrees tab. `files`/`folders`/`bytes`
 * are -1 while their (expensive) size walk is still pending; `pushed` is "?" until the
 * background push-status check completes.
 */
interface WorktreeScanResult {
	path: string;
	repoLabel: string;
	branch: string;
	lastCommit: string;
	lastCommitDate: string | null;
	/** When the worktree was last worked in (ISO); null while pending or when it could not be read. */
	lastActive: string | null;
	pushed: "yes" | "no" | "?";
	files: number;
	folders: number;
	bytes: number;
}

/**
 * Extra git/filesystem context gathered for a worktree the bulk cleanup could not delete.
 * A bare "Has uncommitted or untracked changes." tells the user nothing about *what* to do,
 * so every field here exists to answer a remediation question: is this stale or still active
 * (lastModified/lastCommitDate), does the branch exist on the remote and is it in sync
 * (remoteBranch/ahead/behind), and how much local work is actually at risk (modifiedFiles/
 * untrackedFiles). Fields are optional because each probe is best-effort — a git failure
 * degrades that one field, it never fails the whole report.
 */
interface WorktreeCleanupDiagnostics {
	/** Newest mtime seen at the worktree root (ISO), i.e. when the folder was last touched. */
	lastModified?: string;
	/** ISO timestamp of the last commit on the checked-out branch. */
	lastCommitDate?: string;
	/** Human-readable relative age of the last commit ("3 weeks ago"). */
	lastCommitRelative?: string;
	/** Upstream tracking ref (e.g. "origin/feature-x"), present only when `remoteStatus` is "tracked" or "gone". */
	remoteBranch?: string;
	/**
	 * Tri-state so an unreadable worktree is never reported as a fact: "tracked" (upstream exists),
	 * "gone" (upstream configured but its remote-tracking ref is gone), "none" (branch has no
	 * upstream). Left undefined when the probe itself failed — the UI then shows no remote chip
	 * rather than claiming the branch was never pushed.
	 */
	remoteStatus?: "tracked" | "gone" | "none";
	/** Commits on HEAD not on the upstream branch. */
	ahead?: number;
	/** Commits on the upstream branch not on HEAD. */
	behind?: number;
	/** Tracked files with uncommitted modifications. */
	modifiedFiles?: number;
	/** Untracked files (excluding ignored ones). */
	untrackedFiles?: number;
}

/** How a bulk cleanup ended for one worktree. */
interface WorktreeCleanupOutcome {
	status: "deleted" | "skipped" | "error";
	reason?: string;
}

/** What {@link WorktreeService} needs from the extension; `CopilotTokenTracker` provides it. */
export interface WorktreeServiceHost {
	/** The open panel of each view. */
	readonly panels: Pick<PanelSlots, 'analysis'>;
	readonly diagnosticsPanel: Pick<DiagnosticsPanel, 'diagnosticsCachedFiles'>;
	readonly sessionDiscovery: SessionDiscovery;
	readonly context: vscode.ExtensionContext;
	/** Shared once-a-day budget for unsolicited notifications; see notificationBudget.ts. */
	readonly notifyBudget: NotificationBudget;
	/** Run async tasks over session files with bounded concurrency (default: 10). */
	runWithConcurrency<R>(files: string[], fn: (file: string, index: number) => Promise<R>, limit?: number): Promise<(R | undefined)[]>;
	sleep(ms: number): Promise<void>;
	log(message: string): void;
	warn(message: string): void;
	/** Get detailed session file information for diagnostics view. */
	getSessionFileDetails(sessionFile: string, existingStat?: fs.Stats): Promise<SessionFileDetails>;
	readonly usageAnalysisPanel: Pick<UsageAnalysisPanel, 'showUsageAnalysisOnWorktreesTab'>;
}

export class WorktreeService {
	// Incremented on each worktree scan start/cancel; in-flight scans check this to stop early
	private worktreeScanId: number = 0;
	// Incremented on each cleanup start/cancel; an in-flight cleanup loop checks this to stop early
	private worktreeCleanupId: number = 0;
	// Candidates of the cleanup run in flight (undefined when idle); later requests append to it.
	private worktreeCleanupQueue: CleanupWorktreeCandidate[] | undefined;
	// The last answer of getSessionActivity
	private sessionActivity: { days: number; readAt: number; sessions: WorktreeSessionActivity[] } | undefined;
	// Incremented on each background worktree scan start/dispose; the in-flight drip scan checks this to stop early
	backgroundWorktreeScanId: number = 0;
	// True while a daily background worktree scan is in flight in this window, to avoid starting a second one concurrently
	private backgroundWorktreeScanRunning: boolean = false;
	private static readonly WORKTREE_BG_SCAN_STARTED_KEY = 'worktrees.backgroundScan.startedAt';
	static readonly WORKTREE_BG_SCAN_RESULT_KEY = 'worktrees.backgroundScan.result';
	private static readonly WORKTREE_BG_SCAN_NOTIFIED_BYTES_KEY = 'worktrees.backgroundScan.lastNotifiedBytes';

	constructor(private readonly host: WorktreeServiceHost) {}

  async diagHandlePickWorktreeRoot(): Promise<void> {
    const uris = await vscode.window.showOpenDialog({ canSelectFiles: false, canSelectFolders: true, canSelectMany: false, openLabel: "Select Root Folder to Scan" });
    if (uris && uris.length > 0 && this.host.panels.analysis && isPanelOpen(this.host.panels.analysis)) {
      this.host.panels.analysis.webview.postMessage({ command: "worktreeRootPicked", folderPath: uris[0].fsPath });
    }
  }

  async diagHandleScanWorktrees(message: any): Promise<void> {
    const rootPaths: string[] = Array.isArray(message.rootPaths)
      ? message.rootPaths.filter((p: unknown): p is string => typeof p === "string" && p.trim().length > 0).map((p: string) => plainScanRoot(p.trim()))
      : [];
    await this.host.context.globalState.update("worktrees.scanRoots", rootPaths);
    if (!this.host.panels.analysis) { return; }
    if (rootPaths.length === 0) {
      this.host.panels.analysis.webview.postMessage({ command: "worktreeScanComplete", totalWorktrees: 0, elapsedMs: 0 });
      return;
    }
    await this.scanWorktreesIncremental(this.host.panels.analysis, rootPaths);
  }

  diagHandleCancelWorktreeScan(): void {
    this.worktreeScanId++;
    if (this.host.panels.analysis && isPanelOpen(this.host.panels.analysis)) {
      this.host.panels.analysis.webview.postMessage({ command: "worktreeScanCancelled" });
    }
  }

  /**
   * Incrementally discovers uncleaned git worktree folders under the given root paths and
   * streams progress + per-worktree results to the diagnostics webview as they're found.
   * A worktree is identified by a ".git" FILE (not a directory) containing a "gitdir:" pointer.
   */
  private async scanWorktreesIncremental(panel: vscode.WebviewPanel, rootPaths: string[]): Promise<void> {
    const scanId = ++this.worktreeScanId;
    const excludeDirs = new Set(["node_modules", ".git", ".hg", ".svn", "packages", "vendor"]);
    const startTime = Date.now();
    const isActive = () => scanId === this.worktreeScanId;
    const send = (msg: Record<string, unknown>) => { if (isPanelOpen(panel)) { panel.webview.postMessage(msg); } };

    send({ command: "worktreeScanStarted", rootPaths });

    // Phase 1 — fast discovery: locate worktrees and report each with cheap git metadata only
    // (size and push status are left pending and filled in during phase 2).
    const discovered = await _scanWorktreeRootsWithTimeout<WorktreeScanResult>({
      roots: rootPaths,
      isActive,
      scanRoot: async (root, isRootActive) => {
        const isDirectory = await isLocalDirectory(root);
        if (!isRootActive()) { return []; }
        if (!isDirectory) {
          send({ command: "worktreeScanRootSkipped", root, reason: "Path does not exist or is not a local directory" });
          return [];
        }

        send({ command: "worktreeScanRootStarted", root });
        const gitMarkers: string[] = [];
        // Report folder-walk progress (throttled) so the user sees activity on large roots
        // long before the first worktree is found.
        let dirsScanned = 0;
        let lastWalkPost = 0;
        const onDir = (): void => {
          if (!isRootActive()) { return; }
          dirsScanned++;
          const now = Date.now();
          if (now - lastWalkPost >= 200) {
            lastWalkPost = now;
            send({ command: "worktreeScanWalkProgress", root, dirsScanned, markersFound: gitMarkers.length, elapsedMs: now - startTime });
          }
        };
        await this.findGitMarkerFiles(root, excludeDirs, gitMarkers, isRootActive, onDir);
        if (!isRootActive()) { return []; }
        send({ command: "worktreeScanRootMarkersFound", root, count: gitMarkers.length });

        return this.discoverWorktreesFromMarkers(gitMarkers, root, isRootActive, send, startTime);
      },
      onRootError: (root, error) => {
        send({ command: "worktreeScanRootSkipped", root, reason: error.message });
      },
    });
    if (!isActive()) { return; }

    // Phase 2 — background enrichment: compute disk size and push status concurrently and
    // patch each row as results arrive, so discovery is not blocked by these slow operations.
    await this.enrichWorktrees(discovered, isActive, send, startTime);
    if (!isActive()) { return; }

    send({ command: "worktreeScanComplete", totalWorktrees: discovered.length, elapsedMs: Date.now() - startTime });
  }

  /**
   * Starts the once-daily background worktree scan if it's due and this window is the current
   * refresh leader. A no-op most of the time (cheap timestamp check); when it does run, it runs
   * detached from the caller so it never blocks the cache refresh that gated it.
   */
  async maybeStartBackgroundWorktreeScan(): Promise<void> {
    if (this.backgroundWorktreeScanRunning) { return; }
    const startedAt = this.host.context.globalState.get<string>(WorktreeService.WORKTREE_BG_SCAN_STARTED_KEY);
    if (!_shouldRunDailyWorktreeScan(startedAt, Date.now())) { return; }
    const rootPaths = this.buildInitialWorktreeRoots();
    if (rootPaths.length === 0) { return; }

    this.backgroundWorktreeScanRunning = true;
    const scanId = ++this.backgroundWorktreeScanId;
    await this.host.context.globalState.update(WorktreeService.WORKTREE_BG_SCAN_STARTED_KEY, new Date().toISOString());
    this.host.log(`🌳 Starting daily background worktree scan across ${rootPaths.length} root(s)`);
    try {
      await this.runBackgroundWorktreeScan(rootPaths, scanId);
    } catch (err) {
      this.host.warn(`Background worktree scan failed: ${err}`);
    } finally {
      this.backgroundWorktreeScanRunning = false;
    }
  }

  /**
   * Drip-scans the given roots at low concurrency with pacing delays between each worktree, so
   * the scan can run unattended over the course of the day without contending with foreground
   * disk activity. Reuses the same discovery/enrichment helpers as the interactive Worktrees tab
   * scan, just with no webview to stream progress to and much gentler throttling.
   */
  private async runBackgroundWorktreeScan(rootPaths: string[], scanId: number): Promise<void> {
    const excludeDirs = new Set(["node_modules", ".git", ".hg", ".svn", "packages", "vendor"]);
    const isActive = () => scanId === this.backgroundWorktreeScanId;
    const noop = () => { /* no webview open for this scan — findings are persisted instead */ };
    const startTime = Date.now();

    const discovered: WorktreeScanResult[] = [];
    for (const root of rootPaths) {
      if (!isActive()) { return; }
      if (!(await isLocalDirectory(root))) { continue; }

      const gitMarkers: string[] = [];
      await this.findGitMarkerFiles(root, excludeDirs, gitMarkers, isActive);
      if (!isActive()) { return; }

      discovered.push(...await this.discoverWorktreesFromMarkers(gitMarkers, root, isActive, noop, startTime, { concurrency: 1, throttleMs: 200 }));
      if (!isActive()) { return; }
      await this.host.sleep(500);
    }

    await this.enrichWorktrees(discovered, isActive, noop, startTime, { concurrency: 1, throttleMs: 400 });
    if (!isActive()) { return; }

    await this.finishBackgroundWorktreeScan(discovered);
  }

  /** Persists the completed background scan and decides whether to surface a findings notification. */
  private async finishBackgroundWorktreeScan(discovered: WorktreeScanResult[]): Promise<void> {
    const totalBytes = _sumWorktreeBytes(discovered);
    const result: WorktreeBackgroundScanResult = {
      scannedAt: new Date().toISOString(),
      totalBytes,
      worktreeCount: discovered.length,
      worktrees: discovered,
    };
    await this.host.context.globalState.update(WorktreeService.WORKTREE_BG_SCAN_RESULT_KEY, result);
    this.postWorktreeBackgroundResults();

    const lastNotifiedBytes = this.host.context.globalState.get<number>(WorktreeService.WORKTREE_BG_SCAN_NOTIFIED_BYTES_KEY);
    if (vscode.workspace.getConfiguration('aiEngineeringFluency').get<boolean>('worktrees.notificationsEnabled', true)
      && _shouldNotifyWorktreeFindings(totalBytes, lastNotifiedBytes)
      && await this.host.notifyBudget.tryClaim('worktreeFindings', { minDaysBetween: _WORKTREE_SCAN_NOTIFY_MIN_DAYS })) {
      await this.host.context.globalState.update(WorktreeService.WORKTREE_BG_SCAN_NOTIFIED_BYTES_KEY, totalBytes);
      this.showWorktreeFindingsNotification(totalBytes, discovered.length);
    }
    this.host.log(`🌳 Background worktree scan complete: ${discovered.length} worktree(s), ${_formatBytesForNotification(totalBytes)}`);
  }

  /** Native notification pointing the user at the Worktrees tab findings. Fire-and-forget. */
  private showWorktreeFindingsNotification(totalBytes: number, count: number): void {
    const sizeLabel = _formatBytesForNotification(totalBytes);
    void (async () => {
      const choice = await showWithTurnOff('info',
        `We found ${sizeLabel} of data hidden in ${count} git worktree${count === 1 ? "" : "s"} that might no longer be needed.`,
        'worktrees.notificationsEnabled',
        "Show Me",
      );
      if (choice === "Show Me") { await this.host.usageAnalysisPanel.showUsageAnalysisOnWorktreesTab(); }
    })();
  }

  /** Sends the persisted background scan result to the Usage Analysis webview, if it's open. */
  postWorktreeBackgroundResults(): void {
    if (!this.host.panels.analysis) { return; }
    const result = this.host.context.globalState.get<WorktreeBackgroundScanResult>(WorktreeService.WORKTREE_BG_SCAN_RESULT_KEY);
    if (!result) { return; }
    void this.host.panels.analysis.webview.postMessage({ command: "worktreeBackgroundResults", ...result });
  }

  /**
   * Resolve .git markers to unique worktree roots (cheap, sequential) then fetch cheap git
   * metadata concurrently, streaming each worktree to the webview as soon as it is known.
   */
  private async discoverWorktreesFromMarkers(
    gitMarkers: string[],
    root: string,
    isActive: () => boolean,
    send: (msg: Record<string, unknown>) => void,
    startTime: number,
    options?: { concurrency?: number; throttleMs?: number },
  ): Promise<WorktreeScanResult[]> {
    const concurrency = options?.concurrency ?? 8;
    const throttleMs = options?.throttleMs ?? 0;
    const foundRoots: string[] = [];
    const worktreeRoots: string[] = [];
    let checked = 0;
    for (const markerFile of gitMarkers) {
      if (!isActive()) { return []; }
      checked++;
      const worktreeRoot = await this.resolveWorktreeRootFromMarker(markerFile, foundRoots);
      if (worktreeRoot) { worktreeRoots.push(worktreeRoot); }
      if (checked % 10 === 0 || checked === gitMarkers.length) {
        send({ command: "worktreeScanProgress", root, checked, total: gitMarkers.length, foundCount: worktreeRoots.length, elapsedMs: Date.now() - startTime });
      }
    }

    const discovered: WorktreeScanResult[] = [];
    await this.host.runWithConcurrency(worktreeRoots, async (worktreeRoot) => {
      if (!isActive()) { return; }
      const result = await this.buildWorktreeDiscovery(worktreeRoot);
      if (!isActive()) { return; }
      discovered.push(result);
      send({ command: "worktreeFound", worktree: result });
      if (throttleMs) { await this.host.sleep(throttleMs); }
    }, concurrency);
    return discovered;
  }

  /**
   * Compute disk usage and push status for every discovered worktree, with bounded concurrency,
   * streaming a `worktreeEnriched` patch per worktree plus throttled overall progress.
   */
  private async enrichWorktrees(
    worktrees: WorktreeScanResult[],
    isActive: () => boolean,
    send: (msg: Record<string, unknown>) => void,
    startTime: number,
    options?: { concurrency?: number; throttleMs?: number },
  ): Promise<void> {
    const concurrency = options?.concurrency ?? 4;
    const throttleMs = options?.throttleMs ?? 0;
    const total = worktrees.length;
    if (total === 0) { return; }
    send({ command: "worktreeEnrichStarted", total, elapsedMs: Date.now() - startTime });
    let enriched = 0;
    let lastPost = 0;
    await this.host.runWithConcurrency(worktrees.map((w) => w.path), async (worktreePath) => {
      if (!isActive()) { return; }
      const [stats, pushed, lastActiveMs] = await Promise.all([
        this.computeFolderStats(worktreePath),
        this.getWorktreePushedStatus(worktreePath),
        this.getWorktreeLastActiveMs(worktreePath),
      ]);
      if (!isActive()) { return; }
      const lastActive = lastActiveMs === undefined ? null : new Date(lastActiveMs).toISOString();
      // Patch the caller's own objects (not just the webview, which tracks its own copy from
      // the message below) so callers without a webview — the background scan — still end up
      // with fully-enriched results in `worktrees` once this resolves.
      const target = worktrees.find((w) => w.path === worktreePath);
      if (target) { target.files = stats.files; target.folders = stats.folders; target.bytes = stats.bytes; target.pushed = pushed; target.lastActive = lastActive; }
      enriched++;
      send({ command: "worktreeEnriched", path: worktreePath, files: stats.files, folders: stats.folders, bytes: stats.bytes, pushed, lastActive });
      const now = Date.now();
      if (now - lastPost >= 200 || enriched === total) {
        lastPost = now;
        send({ command: "worktreeEnrichProgress", enriched, total, elapsedMs: now - startTime });
      }
      if (throttleMs) { await this.host.sleep(throttleMs); }
    }, concurrency);
  }

  /**
   * Recursively collects paths to ".git" marker FILES (worktree pointers) under `dir`,
   * skipping excluded directory names for speed. Does not descend into any ".git" entry
   * itself (file or directory), so nested worktrees inside a scanned repo are still found.
   */
  private async findGitMarkerFiles(dir: string, excludeDirs: Set<string>, results: string[], isActive: () => boolean, onDir?: () => void): Promise<void> {
    if (!isActive()) { return; }
    let entries: fs.Dirent[];
    try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return; }
    onDir?.();
    for (const entry of entries) {
      if (!isActive()) { return; }
      if (entry.name === ".git") {
        if (entry.isFile()) { results.push(path.join(dir, entry.name)); }
        continue;
      }
      if (entry.isDirectory() && !excludeDirs.has(entry.name)) {
        await this.findGitMarkerFiles(path.join(dir, entry.name), excludeDirs, results, isActive, onDir);
      }
    }
  }

  /**
   * Validates a ".git" marker file points to a worktree (starts with "gitdir:", names a local git
   * directory) and skips worktrees nested inside an already-discovered worktree. Returns the
   * worktree root, or null.
   */
  private async resolveWorktreeRootFromMarker(markerFile: string, foundRoots: string[]): Promise<string | null> {
    // The walk only collects regular files, but it can take minutes: look again right before the read.
    if (!(await isLocalProbeTarget(markerFile))) { return null; }
    let firstLine = "";
    try {
      const handle = await fs.promises.open(markerFile, "r");
      try {
        const buf = Buffer.alloc(200);
        const { bytesRead } = await handle.read(buf, 0, 200, 0);
        firstLine = buf.toString("utf8", 0, bytesRead).split(/\r?\n/)[0];
      } finally {
        await handle.close();
      }
    } catch {
      return null;
    }
    if (!firstLine.startsWith("gitdir:")) { return null; }

    const worktreeRoot = path.dirname(markerFile);
    const normalizedRoot = worktreeRoot.toLowerCase();
    for (const known of foundRoots) {
      if (normalizedRoot.startsWith(known.toLowerCase() + path.sep)) { return null; }
    }
    if (!(await isLocalGitFolder(worktreeRoot))) { return null; }
    foundRoots.push(worktreeRoot);
    return worktreeRoot;
  }

  /**
   * Fast per-worktree discovery: cheap git metadata only (branch, last commit, remote → repo
   * label). Size and push status are left pending (-1 / "?") and filled in by enrichWorktrees.
   */
  private async buildWorktreeDiscovery(worktreeRoot: string): Promise<WorktreeScanResult> {
    const gitInfo = await this.getWorktreeGitInfoFast(worktreeRoot);
    const repoLabel = gitInfo.remoteUrl ? this.getRepoLabelFromRemote(gitInfo.remoteUrl) : path.basename(path.dirname(worktreeRoot));
    return {
      path: worktreeRoot,
      repoLabel,
      branch: gitInfo.branch,
      lastCommit: gitInfo.lastCommit,
      lastCommitDate: gitInfo.lastCommitDate,
      lastActive: null,
      pushed: "?",
      files: -1,
      folders: -1,
      bytes: -1,
    };
  }

  /** Recursively computes file/folder counts and total byte size for a worktree (no exclusions — reflects true disk usage). */
  private async computeFolderStats(dir: string): Promise<{ files: number; folders: number; bytes: number }> {
    let files = 0, folders = 0, bytes = 0;
    const walk = async (d: string): Promise<void> => {
      let entries: fs.Dirent[];
      try { entries = await fs.promises.readdir(d, { withFileTypes: true }); } catch { return; }
      for (const entry of entries) {
        const full = path.join(d, entry.name);
        if (entry.isDirectory()) {
          folders++;
          await walk(full);
        } else if (entry.isFile()) {
          files++;
          try { bytes += (await fs.promises.stat(full)).size; } catch { /* unreadable file, skip its size */ }
        }
      }
    };
    await walk(dir);
    return { files, folders, bytes };
  }

  /** Runs a git subcommand without blocking the event loop; resolves { ok, stdout } (never rejects). */
  private async runGit(args: string[], cwd: string, timeoutMs = 8000): Promise<{ ok: boolean; stdout: string; stderr: string }> {
    if (!(await isLocalGitFolder(cwd))) { return { ok: false, stdout: "", stderr: `Refused to run git in "${cwd}": not a local folder.` }; }
    return new Promise((resolve) => {
      childProcess.execFile(
        trustedExecutable("git"),
        args,
        {
          cwd,
          encoding: "utf8",
          timeout: timeoutMs,
          windowsHide: true,
          maxBuffer: 8 * 1024 * 1024,
          env: getLocaleStableGitEnvironment(),
        },
        (err, stdout, stderr) => resolve({ ok: !err, stdout: String(stdout ?? "").trim(), stderr: String(stderr ?? "").trim() }),
      );
    });
  }

  /** Cheap git metadata for discovery (branch, last commit, remote). Excludes the slow push check. */
  private async getWorktreeGitInfoFast(worktreeRoot: string): Promise<{ branch: string; lastCommit: string; lastCommitDate: string | null; remoteUrl: string }> {
    const [branch, lastCommit, lastCommitDate, remoteUrl] = await Promise.all([
      this.runGit(["branch", "--show-current"], worktreeRoot),
      this.runGit(["log", "-1", "--format=%cr"], worktreeRoot),
      this.runGit(["log", "-1", "--format=%cI"], worktreeRoot),
      this.runGit(["remote", "get-url", "origin"], worktreeRoot),
    ]);
    return {
      branch: branch.stdout || "?",
      lastCommit: lastCommit.stdout || "?",
      lastCommitDate: lastCommitDate.stdout || null,
      remoteUrl: remoteUrl.ok ? remoteUrl.stdout : "",
    };
  }

  /**
   * Whether every commit of the worktree survives its deletion: "no" when some are on no remote and
   * no local branch (a detached HEAD). "?" when it cannot be determined. Without the explicit HEAD
   * git has nothing to list and every worktree looks pushed.
   */
  private async getWorktreePushedStatus(worktreeRoot: string): Promise<"yes" | "no" | "?"> {
    const r = await this.runGit(["log", "--oneline", "HEAD", "--not", "--remotes", "--branches"], worktreeRoot);
    if (!r.ok) { return "?"; }
    return r.stdout === "" ? "yes" : "no";
  }

  private getRepoLabelFromRemote(remoteUrl: string): string {
    const match = remoteUrl.match(/[:/]([^/]+\/[^/]+?)(\.git)?$/);
    return match ? match[1] : remoteUrl;
  }

  /** Counts `git status --porcelain` lines, split into untracked ("??") and modified/staged. */
  private async getWorktreeDirtyCounts(worktreeRoot: string): Promise<{ modifiedFiles?: number; untrackedFiles?: number }> {
    const status = await this.runGit(["status", "--porcelain"], worktreeRoot);
    if (!status.ok) { return {}; }
    const lines = status.stdout.split(/\r?\n/).filter((line) => line.trim().length > 0);
    const untrackedFiles = lines.filter((line) => line.startsWith("??")).length;
    return { modifiedFiles: lines.length - untrackedFiles, untrackedFiles };
  }

  /**
   * Upstream tracking info: the upstream ref name, whether it still exists on the remote
   * (a branch deleted after a merged PR is the single most common reason a leftover worktree
   * is safe to remove), and the ahead/behind commit counts against it.
   *
   * A failing `@{upstream}` lookup is ambiguous — it means both "this branch has no upstream"
   * and "this is not a readable git worktree" — so the worktree is probed for readability
   * first. When that probe fails nothing is reported, because claiming "never pushed" for a
   * worktree we could not read would put a false remediation fact in front of the user.
   */
  private async getWorktreeRemoteBranchInfo(worktreeRoot: string): Promise<{ remoteBranch?: string; remoteStatus?: "tracked" | "gone" | "none"; ahead?: number; behind?: number }> {
    const readable = await this.runGit(["rev-parse", "--is-inside-work-tree"], worktreeRoot);
    if (!readable.ok || readable.stdout !== "true") { return {}; }

    const upstream = await this.runGit(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"], worktreeRoot);
    if (!upstream.ok || !upstream.stdout) { return { remoteStatus: "none" }; }
    const remoteBranch = upstream.stdout;
    // Resolving the remote-tracking ref locally (no network) tells us whether git still knows
    // about that branch; a pruned/deleted remote branch leaves the upstream name but no ref.
    const refExists = await this.runGit(["rev-parse", "--verify", "--quiet", `refs/remotes/${remoteBranch}`], worktreeRoot);
    const counts = await this.runGit(["rev-list", "--left-right", "--count", `HEAD...${remoteBranch}`], worktreeRoot);
    const [aheadRaw, behindRaw] = counts.ok ? counts.stdout.split(/\s+/) : [];
    return {
      remoteBranch,
      remoteStatus: refExists.ok && refExists.stdout.length > 0 ? "tracked" : "gone",
      ahead: Number.isFinite(Number(aheadRaw)) && aheadRaw !== undefined ? Number(aheadRaw) : undefined,
      behind: Number.isFinite(Number(behindRaw)) && behindRaw !== undefined ? Number(behindRaw) : undefined,
    };
  }

  /** Newest mtime among the worktree root's direct entries, as an ISO string ("when was this last touched"). */
  private async getWorktreeLastModified(worktreeRoot: string): Promise<string | undefined> {
    if (!(await isLocalDirectory(worktreeRoot))) { return undefined; }
    try {
      const entries = await fs.promises.readdir(worktreeRoot, { withFileTypes: true });
      let newest = (await fs.promises.stat(worktreeRoot)).mtimeMs;
      for (const entry of entries) {
        if (entry.name === ".git") { continue; }
        try {
          const stat = await fs.promises.lstat(path.join(worktreeRoot, entry.name)); // never follows a link out of the worktree
          if (stat.mtimeMs > newest) { newest = stat.mtimeMs; }
        } catch { /* unreadable entry, ignore */ }
      }
      return new Date(newest).toISOString();
    } catch {
      return undefined;
    }
  }

  /**
   * Best-effort remediation context for a worktree the cleanup skipped or failed on. Every
   * probe degrades independently, so a partially broken repository still yields whatever
   * fields could be read instead of an all-or-nothing failure.
   */
  private async collectWorktreeCleanupDiagnostics(worktreeRoot: string): Promise<WorktreeCleanupDiagnostics> {
    const [lastModified, lastCommitDate, lastCommitRelative, remoteInfo, dirty] = await Promise.all([
      this.getWorktreeLastModified(worktreeRoot),
      this.runGit(["log", "-1", "--format=%cI"], worktreeRoot),
      this.runGit(["log", "-1", "--format=%cr"], worktreeRoot),
      this.getWorktreeRemoteBranchInfo(worktreeRoot),
      this.getWorktreeDirtyCounts(worktreeRoot),
    ]);
    return {
      lastModified,
      lastCommitDate: lastCommitDate.ok && lastCommitDate.stdout ? lastCommitDate.stdout : undefined,
      lastCommitRelative: lastCommitRelative.ok && lastCommitRelative.stdout ? lastCommitRelative.stdout : undefined,
      ...remoteInfo,
      ...dirty,
    };
  }

  /**
   * Resolve the main (non-linked) repository root that owns a given worktree, so `git worktree
   * remove` can be run from a location git recognizes as the repository. Returns null when the
   * shared .git directory cannot be resolved or does not sit at the root of a normal (non-bare)
   * working tree — callers should refuse to proceed rather than guess in that case.
   */
  private async resolveMainRepoRoot(worktreePath: string): Promise<string | null> {
    let commonDir = (await this.runGit(["rev-parse", "--path-format=absolute", "--git-common-dir"], worktreePath)).stdout;
    if (!commonDir) {
      const legacy = await this.runGit(["rev-parse", "--git-common-dir"], worktreePath);
      if (!legacy.ok || !legacy.stdout) { return null; }
      commonDir = path.isAbsolute(legacy.stdout) ? legacy.stdout : path.resolve(worktreePath, legacy.stdout);
    }
    if (path.basename(commonDir).toLowerCase() !== ".git") { return null; }
    return path.dirname(commonDir);
  }

  /**
   * Removes a linked worktree via `git worktree remove` (never a raw folder delete): this keeps
   * the main repository's worktree registry consistent and — without `force` — refuses when the
   * worktree has uncommitted or untracked changes, protecting the user from silently losing work.
   * Committed history is never at risk either way, since it lives in the shared object database.
   */
  private async removeGitWorktree(mainRepoRoot: string, worktreePath: string, force: boolean): Promise<{ ok: boolean; stderr: string }> {
    const args = ["worktree", "remove", ...(force ? ["--force"] : []), worktreePath];
    const result = await this.runGit(args, mainRepoRoot, 120000);
    return { ok: result.ok, stderr: result.stderr };
  }

  /**
   * True when git's own directory-removal step failed at the OS level (git's message is
   * "failed to delete/remove '<path>': <errno text>") as opposed to refusing for a safety
   * reason (uncommitted/untracked changes). On Windows this is a known git-for-windows gap:
   * its internal directory walker can choke on reparse points/junctions (e.g. a pnpm
   * node_modules layout) or paths exceeding MAX_PATH, well after git's dirty-tree check has
   * already passed — so falling back to a direct filesystem delete here does not relax that
   * safety check, it only swaps out a less capable directory-removal implementation for a
   * more capable one (Node's fs.rm).
   */
  /** Deletes a worktree's folder directly (Node's fs.rm handles junctions/long paths git's Windows walker sometimes cannot). */
  private async forceRemoveWorktreeDirectory(worktreePath: string): Promise<{ ok: boolean; error?: string }> {
    try {
      await fs.promises.rm(worktreePath, { recursive: true, force: true, maxRetries: 3, retryDelay: 300 });
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /**
   * Falls back to a direct filesystem delete + git registration cleanup when git's own
   * directory-removal step failed at the OS level (see isWorktreeDirectoryRemovalFailure).
   * Returns the final remove/prune result.
   */
  private async removeWorktreeDirectoryFallback(mainRepoRoot: string, worktreePath: string): Promise<{ ok: boolean; stderr: string }> {
    const manual = await this.forceRemoveWorktreeDirectory(worktreePath);
    if (!manual.ok) {
      return { ok: false, stderr: `Could not delete the worktree folder: ${manual.error}. Close any editor, terminal, or process using files in "${worktreePath}" and try again.` };
    }
    // The folder is gone; git only needs to clean up its now-trivial administrative record.
    let result = await this.removeGitWorktree(mainRepoRoot, worktreePath, true);
    if (!result.ok) {
      const prune = await this.runGit(["worktree", "prune"], mainRepoRoot, 30000);
      result = { ok: prune.ok, stderr: prune.stderr };
    }
    return result;
  }

  /**
   * Removes a worktree, escalating through a fallback chain: plain removal, then (with user
   * confirmation) force removal for dirty or submodule-containing worktrees, then an OS-level
   * directory-removal fallback for Git-for-Windows junction/long-path failures. Returns the
   * final result, or `undefined` if the user declined a force-delete confirmation.
   */
  private async _removeWorktreeWithFallback(mainRepoRoot: string, worktreePath: string): Promise<{ ok: boolean; stderr: string } | undefined> {
    let result = await this.removeGitWorktree(mainRepoRoot, worktreePath, false);
    if (!result.ok && /modified or untracked/i.test(result.stderr)) {
      const forceChoice = await vscode.window.showWarningMessage(
        `"${worktreePath}" has uncommitted or untracked changes.`,
        { modal: true, detail: "Force-deleting will permanently discard those changes — this cannot be undone. Committed history elsewhere in the repository is not affected." },
        "Force Delete",
      );
      if (forceChoice !== "Force Delete") { return undefined; }
      result = await this.removeGitWorktree(mainRepoRoot, worktreePath, true);
    }

    const submoduleRetry = await retrySubmoduleWorktreeRemovalWithConfirmation(
      worktreePath,
      result,
      (message, options, action) => vscode.window.showWarningMessage(message, options, action),
      () => this.removeGitWorktree(mainRepoRoot, worktreePath, true),
      () => this.removeWorktreeDirectoryFallback(mainRepoRoot, worktreePath),
    );
    if (!submoduleRetry) { return undefined; }
    result = submoduleRetry;

    if (!result.ok && isWorktreeDirectoryRemovalFailure(result.stderr)) {
      result = await this.removeWorktreeDirectoryFallback(mainRepoRoot, worktreePath);
    }
    return result;
  }

  /** Parse and normalize the delete-worktree webview message's fields, defaulting missing ones. */
  private _parseDeleteWorktreeMessage(message: any): { worktreePath: string; branch: string; repoLabel: string; pushed: "yes" | "no" | "?" } {
    const worktreePath = checkWebviewLocalPath(typeof message?.path === "string" ? message.path.trim() : undefined, "deleteWorktree", m => this.host.log(m)) ?? "";
    const branch = typeof message?.branch === "string" && message.branch ? message.branch : "?";
    const repoLabel = typeof message?.repoLabel === "string" && message.repoLabel ? message.repoLabel : path.basename(path.dirname(worktreePath));
    const pushed = message?.pushed === "yes" || message?.pushed === "no" ? message.pushed : "?";
    return { worktreePath, branch, repoLabel, pushed };
  }

  async diagHandleDeleteWorktree(message: any): Promise<void> {
    const { worktreePath, branch, repoLabel, pushed } = this._parseDeleteWorktreeMessage(message);
    if (!worktreePath) { return; }

    // Progress/outcome messages let the cleanup report show a bar and the final state for the row.
    const post = (msg: Record<string, unknown>) => {
      if (this.host.panels.analysis && isPanelOpen(this.host.panels.analysis)) { this.host.panels.analysis.webview.postMessage(msg); }
    };
    const finish = (status: "deleted" | "error" | "cancelled", reason?: string) =>
      post({ command: "worktreeDeleteResult", path: worktreePath, status, reason });

    if (!(await this.confirmDeleteWorktree(worktreePath, branch, repoLabel, pushed))) { finish("cancelled"); return; }

    post({ command: "worktreeDeleteStarted", path: worktreePath });

    const mainRepoRoot = await this.resolveMainRepoRoot(worktreePath);
    if (!mainRepoRoot || path.resolve(mainRepoRoot).toLowerCase() === path.resolve(worktreePath).toLowerCase()) {
      const reason = `Could not safely locate the main repository for "${worktreePath}". Remove it manually with "git worktree remove".`;
      vscode.window.showErrorMessage(plainNotificationText(reason));
      finish("error", reason);
      return;
    }

    const result = await this._removeWorktreeWithFallback(mainRepoRoot, worktreePath);
    if (!result) { finish("cancelled"); return; }

    if (!result.ok) {
      const reason = result.stderr || l10n.t('usage.worktreeCleanup.unknownError');
      vscode.window.showErrorMessage(plainNotificationText(`Could not delete worktree: ${reason}`));
      finish("error", reason);
      return;
    }

    this.host.log(`🗑️ Deleted worktree: ${worktreePath}`);
    vscode.window.showInformationMessage(plainNotificationText(`Deleted worktree "${branch}" (${repoLabel}).`));
    post({ command: "worktreeDeleted", path: worktreePath });
    finish("deleted");
  }

  /**
   * Opens a worktree folder in a VS Code window so the user can immediately deal with whatever
   * blocked its cleanup (commit, push, or delete files). Uses a new window rather than replacing
   * the current one so the Usage Analysis panel — and the cleanup report it is showing — survives.
   */
  async diagHandleOpenWorktreeInEditor(message: any): Promise<void> {
    const worktreePath = checkWebviewLocalPath(typeof message?.path === "string" ? message.path.trim() : undefined, "openWorktreeInEditor", m => this.host.log(m)) ?? "";
    if (!worktreePath) { return; }
    if (!(await isLocalDirectory(worktreePath))) {
      vscode.window.showErrorMessage(plainNotificationText(`Could not open "${worktreePath}" — the folder no longer exists or is not on this machine.`));
      return;
    }
    await vscode.commands.executeCommand("vscode.openFolder", vscode.Uri.file(worktreePath), { forceNewWindow: true });
  }

  diagHandleCancelCleanupPushedWorktrees(): void {
    this.worktreeCleanupId++;
    this.worktreeCleanupQueue = undefined;
    if (this.host.panels.analysis && isPanelOpen(this.host.panels.analysis)) {
      this.host.panels.analysis.webview.postMessage({ command: "cleanupCancelled" });
    }
  }

  /**
   * Bulk-deletes worktrees the caller believes are fully pushed, one at a time. Unlike the
   * single-worktree delete flow, this NEVER force-deletes: if a worktree turns out to have
   * uncommitted/untracked changes or unpushed commits (re-checked live, not trusted from the
   * webview's possibly-stale list), it is skipped and the loop moves on to the next one. The
   * OS-level directory-removal fallback (for git-for-windows junction/long-path failures) still
   * applies, since that is not a safety bypass — the dirty-tree check already passed by then.
   *
   * `message.repoLabel` is optional: when present, the webview has already filtered `worktrees`
   * down to a single repository's row (its own "Clean up" button), and this only changes the
   * confirmation wording to name that repository — the deletion logic is identical either way.
   */
  async diagHandleCleanupPushedWorktrees(message: any): Promise<void> {
    const parsed = _parseCleanupPushedWorktreesMessage(message);
    const candidates = parsed.candidates.filter((c) => checkWebviewLocalPath(c.path, "cleanupPushedWorktrees", m => this.host.log(m)));
    const { scopeRepoLabel } = parsed;

    if (!this.host.panels.analysis || !isPanelOpen(this.host.panels.analysis)) { return; }
    const panel = this.host.panels.analysis;

    if (candidates.length === 0) {
      panel.webview.postMessage({ command: "cleanupDeclined" });
      return;
    }

    const choice = await vscode.window.showWarningMessage(
      _buildCleanupConfirmTitle(candidates.length, scopeRepoLabel),
      {
        modal: true,
        detail: 'Removes worktrees whose commits are already pushed to a remote, using "git worktree remove". Any worktree found to have uncommitted, untracked, or unpushed changes is automatically skipped (never force-deleted) and the cleanup continues with the rest.',
      },
      "Clean Up",
    );
    if (choice !== "Clean Up") {
      panel.webview.postMessage({ command: "cleanupDeclined" });
      return;
    }

    await this.runOrQueueCleanup(panel, candidates);
  }

  /**
   * Bulk-deletes worktrees that nobody used for a number of days and that have no open agent session.
   * Unlike the pushed cleanup it can also discard uncommitted changes, when the user picks that in the
   * confirmation. Every worktree is checked again right before it is deleted, see
   * {@link findOldWorktreeBlocker}.
   */
  async diagHandleCleanupOldWorktrees(message: unknown): Promise<void> {
    const panel = this.host.panels.analysis;
    if (!panel || !isPanelOpen(panel)) { return; }
    const days = parseOldWorktreeDays((message as { days?: unknown } | undefined)?.days);
    const requested = _parseCleanupPushedWorktreesMessage(message).candidates
      .filter((c) => checkWebviewLocalPath(c.path, "cleanupOldWorktrees", m => this.host.log(m)));
    const options = days === undefined || requested.length === 0 ? undefined : await this.confirmOldWorktreeCleanup(requested, days);
    if (!options) {
      panel.webview.postMessage({ command: "cleanupDeclined" });
      return;
    }
    await this.runOrQueueCleanup(panel, options);
  }

  /** Leaves out worktrees that are in use, then asks what to do with the rest. Undefined when nothing is to be deleted. */
  private async confirmOldWorktreeCleanup(requested: CleanupWorktreeCandidate[], days: number): Promise<CleanupWorktreeCandidate[] | undefined> {
    const sessions = await this.getSessionActivity(days);
    const unused = requested.filter((c) => !sessionUseOfWorktree(c.path, sessions, oldWorktreeCutoff(days)));
    const inUse = requested.length - unused.length;
    if (unused.length === 0) {
      vscode.window.showInformationMessage(plainNotificationText(l10n.t('worktree.old.allInUse', inUse, days)));
      return undefined;
    }
    const deleteAll = l10n.t('worktree.old.deleteAll');
    const onlyClean = l10n.t('worktree.old.onlyClean');
    const detail = [
      ...(inUse > 0 ? [l10n.t('worktree.old.confirmInUse', inUse)] : []),
      l10n.t('worktree.old.confirmDetail', deleteAll, onlyClean, days),
    ].join("\n\n");
    const choice = await vscode.window.showWarningMessage(l10n.t('worktree.old.confirmTitle', unused.length, days), { modal: true, detail }, deleteAll, onlyClean);
    if (choice !== deleteAll && choice !== onlyClean) { return undefined; }
    return unused.map((c) => ({ ...c, old: { days, discardChanges: choice === deleteAll } }));
  }

  /** Deletes the confirmed worktrees one at a time, or queues them behind the run that is in flight. */
  private async runOrQueueCleanup(panel: vscode.WebviewPanel, candidates: CleanupWorktreeCandidate[]): Promise<void> {
    const send = (msg: Record<string, unknown>) => { if (isPanelOpen(panel)) { panel.webview.postMessage(msg); } };
    // A run is already in flight (checked after the modal, since it may have finished meanwhile): queue behind it.
    if (this.worktreeCleanupQueue) {
      const added = _enqueueCleanupCandidates(this.worktreeCleanupQueue, candidates);
      send({ command: "cleanupQueued", added, total: this.worktreeCleanupQueue.length });
      return;
    }

    const cleanupId = ++this.worktreeCleanupId;
    const isActive = () => cleanupId === this.worktreeCleanupId;
    const queue = this.worktreeCleanupQueue = [...candidates];

    send({ command: "cleanupStarted", total: queue.length, worktrees: queue });
    let deleted = 0, skipped = 0, errors = 0;
    for (let i = 0; i < queue.length; i++) {
      if (!isActive()) { break; }
      const target = queue[i];
      send({ command: "cleanupWorktreeStarted", ...target });
      const outcome = target.old
        ? await this.cleanupSingleOldWorktree(target.path, target.old)
        : await this.cleanupSinglePushedWorktree(target.path);
      if (outcome.status === "deleted") { deleted++; send({ command: "worktreeDeleted", path: target.path }); }
      else if (outcome.status === "skipped") { skipped++; }
      else { errors++; }
      // Only the rows the user still has to act on get the (git-invoking) diagnostics pass.
      const diagnostics = outcome.status === "deleted" ? undefined : await this.collectWorktreeCleanupDiagnostics(target.path);
      send({
        command: "cleanupWorktreeResult",
        path: target.path, branch: target.branch, repoLabel: target.repoLabel,
        status: outcome.status, reason: outcome.reason, diagnostics,
        processed: i + 1, total: queue.length,
      });
    }

    if (this.worktreeCleanupQueue === queue) { this.worktreeCleanupQueue = undefined; }
    send({ command: "cleanupComplete", deleted, skipped, errors, cancelled: !isActive() });
    this.host.log(`🧹 Worktree cleanup finished: ${deleted} deleted, ${skipped} skipped, ${errors} error(s)`);
  }

  /**
   * Locates the main repository a bulk-cleanup worktree belongs to, cross-checking git's answer
   * against session evidence. Returns a `reason` instead when no safe, unambiguous root exists.
   */
  private async resolveCleanupRepoRoot(worktreePath: string): Promise<{ repoRoot: string } | { repoRoot?: undefined; reason: string }> {
    const sessionEvidence = await this.findSessionRepoEvidenceForWorktree(worktreePath);
    const mainRepoRoot = await this.resolveMainRepoRoot(worktreePath);
    const validatedMainRepoRoot = mainRepoRoot ?? sessionEvidence?.repoRoot;
    // Compared with the worktree itself: its repo root *is* the main repository for `<repo>/.claude/worktrees/<name>`.
    if (!validatedMainRepoRoot || _normalizePathForDedup(validatedMainRepoRoot) === _normalizePathForDedup(worktreePath)) {
      return { reason: `Could not safely locate the main repository for "${worktreePath}".` };
    }
    if (mainRepoRoot && sessionEvidence && _normalizePathForDedup(mainRepoRoot) !== _normalizePathForDedup(sessionEvidence.repoRoot)) {
      return {
        reason: `Repo validation failed for "${worktreePath}": git resolved "${mainRepoRoot}" but session "${sessionEvidence.sessionWorkspacePath}" points to "${sessionEvidence.repoRoot}".`,
      };
    }
    return { repoRoot: validatedMainRepoRoot };
  }

  /**
   * Attempts to delete a single worktree as part of a bulk cleanup. Re-checks push status live
   * (never trusts the webview's cached value) and never passes --force: a dirty or unpushed
   * worktree is reported as "skipped", not force-removed.
   */
  private async cleanupSinglePushedWorktree(worktreePath: string): Promise<WorktreeCleanupOutcome> {
    const located = await this.resolveCleanupRepoRoot(worktreePath);
    if (located.repoRoot === undefined) { return { status: "error", reason: located.reason }; }

    const pushed = await this.getWorktreePushedStatus(worktreePath);
    if (pushed !== "yes") {
      return {
        status: "skipped",
        reason: pushed === "no"
          ? `Worktree at "${worktreePath}" has commits that are on no branch or remote.`
          : `Could not confirm push status for worktree at "${worktreePath}".`,
      };
    }

    return this.removeCleanupWorktree(located.repoRoot, worktreePath, false);
  }

  /**
   * Attempts to delete a single worktree of the old-worktree cleanup. Anything that shows it is still
   * in use, or that its commits would be lost, is reported as "skipped".
   */
  private async cleanupSingleOldWorktree(worktreePath: string, options: OldWorktreeCleanupOptions): Promise<WorktreeCleanupOutcome> {
    const located = await this.resolveCleanupRepoRoot(worktreePath);
    if (located.repoRoot === undefined) { return { status: "error", reason: located.reason }; }
    const blocker = await this.findOldWorktreeBlocker(located.repoRoot, worktreePath, options);
    if (blocker) { return { status: "skipped", reason: blocker }; }
    return this.removeCleanupWorktree(located.repoRoot, worktreePath, options.discardChanges);
  }

  /** Why an old worktree must stay, checked live, or undefined when it can go. */
  private async findOldWorktreeBlocker(repoRoot: string, worktreePath: string, options: OldWorktreeCleanupOptions): Promise<string | undefined> {
    const cutoff = oldWorktreeCutoff(options.days);
    const use = sessionUseOfWorktree(worktreePath, await this.getSessionActivity(options.days), cutoff);
    if (use === 'open') { return l10n.t('worktree.old.sessionOpen'); }
    if (use === 'recent') { return l10n.t('worktree.old.usedRecently', options.days); }
    // Agents make worktrees inside worktrees, and deleting the outer folder deletes those too.
    const registered = await this.runGit(["worktree", "list", "--porcelain"], repoRoot);
    if (!registered.ok) { return l10n.t('worktree.old.checkFailed'); }
    const nested = parseWorktreeList(registered.stdout).filter((w) => isSameOrInside(w.path, worktreePath) && !isSameOrInside(worktreePath, w.path));
    for (const inner of nested) {
      if (!(await isLocalDirectory(inner.path))) { continue; } // already deleted, only its registration is left
      const locked = inner.lockReason !== undefined && !isAbandonedAgentLock(inner.lockReason);
      const reason = locked ? l10n.t('worktree.old.locked') : await this.findOldFolderBlocker(inner.path, options, cutoff);
      if (reason) { return l10n.t('worktree.old.nested', inner.path, reason); }
    }
    return this.findOldFolderBlocker(worktreePath, options, cutoff);
  }

  /** The checks on one worktree folder: recent use, uncommitted files, and commits that exist nowhere else. */
  private async findOldFolderBlocker(folder: string, options: OldWorktreeCleanupOptions, cutoff: number): Promise<string | undefined> {
    const lastActive = await this.getWorktreeLastActiveMs(folder);
    if (lastActive === undefined) { return l10n.t('worktree.old.checkFailed'); }
    if (lastActive >= cutoff) { return l10n.t('worktree.old.usedRecently', options.days); }

    const status = await this.runGit(["--no-optional-locks", "status", "--porcelain=v2", "-z", "--untracked-files=all"], folder, 60000);
    if (!status.ok) { return l10n.t('worktree.old.checkFailed'); }
    const changed = parseStatusPaths(status.stdout);
    if (changed.length > 0 && !options.discardChanges) { return l10n.t('worktree.old.hasChanges'); }
    if (await this.anyModifiedSince(folder, changed, cutoff)) { return l10n.t('worktree.old.usedRecently', options.days); }

    const kept = await this.getWorktreePushedStatus(folder);
    if (kept === "yes") { return undefined; }
    return l10n.t(kept === "no" ? 'worktree.old.commitsLost' : 'worktree.old.checkFailed');
  }

  private async anyModifiedSince(folder: string, relativePaths: string[], cutoff: number): Promise<boolean> {
    for (const relative of relativePaths) {
      try {
        if ((await fs.promises.lstat(path.join(folder, relative))).mtimeMs >= cutoff) { return true; }
      } catch { /* a deleted file has no date */ }
    }
    return false;
  }

  /**
   * When a worktree was last worked in: its files, its HEAD (commits and checkouts) and Claude Code's
   * transcripts for it. Undefined when the folder cannot be read.
   */
  private async getWorktreeLastActiveMs(worktreePath: string): Promise<number | undefined> {
    const [lastModified, headMoved, transcript] = await Promise.all([
      this.getWorktreeLastModified(worktreePath),
      this.runGit(["log", "-g", "-1", "--date=unix", "--format=%gd"], worktreePath),
      claudeTranscriptActivityMs(worktreePath),
    ]);
    if (!lastModified) { return undefined; }
    const headMovedMs = Number(/@\{(\d+)\}$/.exec(headMoved.stdout)?.[1] ?? 0) * 1000;
    return Math.max(Date.parse(lastModified), headMovedMs, transcript);
  }

  /** Sessions that are open or were used in the last `days` days. Kept for a minute, as a cleanup asks for every worktree. */
  private async getSessionActivity(days: number): Promise<WorktreeSessionActivity[]> {
    const cached = this.sessionActivity;
    if (cached?.days === days && Date.now() - cached.readAt < 60_000) { return cached.sessions; }
    const known = this.host.diagnosticsPanel.diagnosticsCachedFiles
      .filter((details) => details.workspacePath && details.lastInteraction)
      .map((details) => ({ cwd: details.workspacePath!, open: false, lastActiveMs: Date.parse(details.lastInteraction!) }));
    const openFolders = (vscode.workspace.workspaceFolders ?? []).map((folder) => ({ cwd: folder.uri.fsPath, open: true, lastActiveMs: Date.now() }));
    const sessions = [...await collectSessionActivity(oldWorktreeCutoff(days)), ...known, ...openFolders];
    this.sessionActivity = { days, readAt: Date.now(), sessions };
    return sessions;
  }

  /**
   * The deletion step both bulk cleanups share. It only uses --force for changes the user chose to
   * discard, and only lifts a lock whose Claude agent is no longer running.
   */
  private async removeCleanupWorktree(repoRoot: string, worktreePath: string, discardChanges: boolean): Promise<WorktreeCleanupOutcome> {
    let result = await this.removeGitWorktree(repoRoot, worktreePath, false);
    if (!result.ok && /locked working tree/i.test(result.stderr) && isAbandonedAgentLock(result.stderr)) {
      await this.runGit(["worktree", "unlock", worktreePath], repoRoot);
      result = await this.removeGitWorktree(repoRoot, worktreePath, false);
    }
    if (!result.ok && /modified or untracked/i.test(result.stderr)) {
      if (!discardChanges) { return { status: "skipped", reason: l10n.t('worktree.old.hasChanges') }; }
      result = await this.removeGitWorktree(repoRoot, worktreePath, true);
    }
    if (!result.ok && isWorktreeDirectoryRemovalFailure(result.stderr)) {
      result = await this.removeWorktreeDirectoryFallback(repoRoot, worktreePath);
    }
    if (!result.ok) {
      return { status: "error", reason: `Could not delete worktree at "${worktreePath}": ${result.stderr || "unknown error"}` };
    }
    return { status: "deleted" };
  }

  private getKnownSessionWorkspacePaths(): string[] {
    return this.host.diagnosticsPanel.diagnosticsCachedFiles
      .map((details) => typeof details.workspacePath === "string" ? details.workspacePath.trim() : "")
      .filter((value): value is string => value.length > 0);
  }

  private async findSessionRepoEvidenceForWorktree(worktreePath: string): Promise<{ sessionWorkspacePath: string; repoRoot: string } | undefined> {
    const cachedMatch = _validateWorktreeRepoRootFromSessionPaths(worktreePath, this.getKnownSessionWorkspacePaths());
    if (cachedMatch && await this.isMainRepository(cachedMatch.repoRoot)) { return cachedMatch; }

    const sessionFiles = await this.host.sessionDiscovery.getCopilotSessionFiles();
    const maxFilesToInspect = 25;
    for (const sessionFile of sessionFiles.slice(0, maxFilesToInspect)) {
      try {
        const details = await this.host.getSessionFileDetails(sessionFile);
        if (!details.workspacePath) { continue; }
        const match = _validateWorktreeRepoRootFromSessionPaths(worktreePath, [details.workspacePath]);
        if (match && await this.isMainRepository(match.repoRoot)) { return match; }
      } catch {
        // Ignore individual session parse failures; this is only a best-effort validation path.
      }
    }

    return undefined;
  }

  /**
   * Whether a folder is a main repository. A session that ran in the worktree itself, or in an agent's
   * worktree store (`~/.claude/worktrees/<repo>`), says nothing about where the repository is.
   */
  private async isMainRepository(folder: string): Promise<boolean> {
    return isLocalDirectory(path.join(folder, ".git"));
  }

  private async confirmDeleteWorktree(worktreePath: string, branch: string, repoLabel: string, pushed: "yes" | "no" | "?"): Promise<boolean> {
    const unpushedWarning = pushed === "no"
      ? " ⚠️ This worktree has commits that have not been pushed to any remote — deleting it will permanently lose that work."
      : pushed === "?"
        ? " Push status could not be determined — make sure any important work has been pushed first."
        : "";
    const choice = await vscode.window.showWarningMessage(
      `Delete worktree "${branch}" (${repoLabel})?`,
      {
        modal: true,
        detail: `This removes the working copy at:\n${worktreePath}\n\nOnly the local working copy is removed via "git worktree remove" — committed history stays safe in the repository's shared object database. Only uncommitted or unpushed local changes in this worktree can be lost.${unpushedWarning}`,
      },
      "Delete Worktree",
    );
    return choice === "Delete Worktree";
  }

  /**
   * Derive candidate worktree scan roots from discovered sessions and known session folders.
   * Session workspace paths are normalized up to their repo root; known candidate folders are
   * added as-is. Results are deduplicated (case/separator-insensitive) and filtered to paths
   * that currently exist as directories on this machine.
   */
  private async computeDiscoveredWorktreeRoots(
    detailedFiles: SessionFileDetails[],
    candidatePaths: { path: string; exists: boolean; source: string }[],
  ): Promise<string[]> {
    const seen = new Set<string>();
    const ordered: string[] = [];
    const add = (raw: string | undefined): void => {
      const value = (raw ?? "").trim();
      if (!value) { return; }
      const key = _normalizePathForDedup(value);
      if (seen.has(key)) { return; }
      seen.add(key);
      ordered.push(value);
    };
    for (const f of detailedFiles) {
      if (f.workspacePath) { add(_normalizeToRepoRoot(_stripWindowsLongPathPrefix(f.workspacePath))); }
    }
    for (const cp of candidatePaths) { add(cp.path); }
    const result: string[] = [];
    for (const p of ordered) {
      if (await isLocalDirectory(p)) { result.push(p); }
    }
    return result;
  }

  /**
   * Merge freshly discovered roots into the persisted worktrees.scanRoots set (existing entries
   * kept first), persist the union, and return it. This is what enables reboot hydration: the
   * next diagnostics open reads worktrees.scanRoots directly.
   */
  private async mergeAndPersistWorktreeRoots(newRoots: string[]): Promise<string[]> {
    const existing = this.host.context.globalState.get<string[]>("worktrees.scanRoots") ?? [];
    const merged = dedupePathList([...existing.map(plainScanRoot), ...newRoots]);
    await this.host.context.globalState.update("worktrees.scanRoots", merged);
    return merged;
  }

  /**
   * Synchronous known-folder roots for first render: the existing candidate-path directories
   * reported by the discovery adapters (e.g. ~/.claude/projects, Copilot session dirs). File
   * candidate paths (e.g. *.db) are excluded so the scanner is not handed a non-directory root.
   */
  private getKnownFolderWorktreeRoots(): string[] {
    let candidatePaths: { path: string; exists: boolean; source: string }[] = [];
    try { candidatePaths = this.host.sessionDiscovery.getDiagnosticCandidatePaths(); } catch { candidatePaths = []; }
    const dirs = candidatePaths.filter((cp) => {
      try { return fs.statSync(cp.path).isDirectory(); } catch { return false; }
    });
    return dedupePathList(dirs.map((cp) => cp.path));
  }

  /** Union of persisted scan roots and known-folder roots, for the initial diagnostics render. */
  buildInitialWorktreeRoots(): string[] {
    const persisted = this.host.context.globalState.get<string[]>("worktrees.scanRoots") ?? [];
    return dedupePathList([...persisted.map(plainScanRoot), ...this.getKnownFolderWorktreeRoots()]);
  }

  /**
   * Derive worktree scan roots from the loaded sessions' workspace paths (plus known session
   * folders), persist the union to worktrees.scanRoots (for reboot hydration), and push it to
   * the Usage Analysis webview so the Worktrees tab roots list is pre-filled. Does not start a
   * scan. Triggered by whichever panel's background session load ran (currently only the
   * Diagnostics panel loads detailed session files), but always targets the Usage Analysis panel
   * since that is where the Worktrees tab now lives.
   */
  async discoverAndSendWorktreeRoots(detailedSessionFiles: SessionFileDetails[]): Promise<void> {
    try {
      const candidatePaths = this.host.sessionDiscovery.getDiagnosticCandidatePaths();
      const discovered = await this.computeDiscoveredWorktreeRoots(detailedSessionFiles, candidatePaths);
      const merged = await this.mergeAndPersistWorktreeRoots(discovered);
      if (this.host.panels.analysis && isPanelOpen(this.host.panels.analysis)) {
        await this.host.panels.analysis.webview.postMessage({ command: "worktreeRootsDiscovered", roots: merged });
      }
    } catch (err) {
      this.host.warn(`Could not derive worktree scan roots: ${err}`);
    }
  }
}
