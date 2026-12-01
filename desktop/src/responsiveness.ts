/**
 * Pure helpers behind the desktop app's responsiveness measurements, free of Electron imports so
 * they are unit-testable and the preload can bundle the renderer-side part.
 *
 * A click reaches the main process only between event-loop ticks, and a page handles its own
 * input only between its own tasks. Three numbers tell the two apart:
 *  - event-loop stalls on the main process (src/utils/eventLoopMonitor.ts), tagged with the work
 *    that was running (the busy tracker below);
 *  - click-to-handler latency: the preload stamps each click's message, the IPC handler compares;
 *  - renderer input delay: how long the page itself took to start handling an input event.
 */

// ---------------------------------------------------------------------------
// What was the main process busy with?
// ---------------------------------------------------------------------------

interface BusyInterval { label: string; start: number; end?: number }

export interface BusyTracker {
    /** Runs `fn`, recording `label` as busy from now until it settles (sync throws included). */
    track<T>(label: string, fn: () => Promise<T> | T): Promise<T>;
    /** Distinct labels whose work overlapped [from, to], in the order they started. */
    labelsDuring(from: number, to: number): string[];
}

/**
 * Records when named pieces of main-process work ran, so a stall report (which arrives up to a
 * report interval after the stall) can say what was running while it happened. Intervals older
 * than `retainMs` are dropped. Concurrent work is listed together: the labels are a lead, not proof
 * of which one blocked the loop.
 */
export function createBusyTracker(now: () => number = Date.now, retainMs = 60_000): BusyTracker {
    let intervals: BusyInterval[] = [];
    const prune = (): void => {
        const cutoff = now() - retainMs;
        intervals = intervals.filter(i => i.end === undefined || i.end >= cutoff);
    };
    return {
        async track<T>(label: string, fn: () => Promise<T> | T): Promise<T> {
            const interval: BusyInterval = { label, start: now() };
            intervals.push(interval);
            try {
                return await fn();
            } finally {
                interval.end = now();
                prune();
            }
        },
        labelsDuring(from: number, to: number): string[] {
            const labels: string[] = [];
            for (const i of intervals) {
                if (i.start <= to && (i.end ?? Number.POSITIVE_INFINITY) >= from && !labels.includes(i.label)) { labels.push(i.label); }
            }
            return labels;
        },
    };
}

// ---------------------------------------------------------------------------
// Click-to-handler latency (main process)
// ---------------------------------------------------------------------------

/** A click message handled later than this is logged. */
export const CLICK_LATENCY_LOG_THRESHOLD_MS = 200;

/**
 * Milliseconds between the preload stamping a click's message and the main process handling it, or
 * null when the stamp is missing or malformed. Both ends read the same machine clock; a small
 * negative difference (clock adjustment) counts as 0.
 */
export function clickLatencyMs(meta: unknown, receivedAt: number): number | null {
    if (typeof meta !== 'object' || meta === null) { return null; }
    const sentAt = (meta as { sentAt?: unknown }).sentAt;
    if (typeof sentAt !== 'number' || !Number.isFinite(sentAt)) { return null; }
    return Math.max(0, Math.round(receivedAt - sentAt));
}

// ---------------------------------------------------------------------------
// Renderer input delay (page)
// ---------------------------------------------------------------------------

/** An input event whose handling started later than this after the event happened is reported. */
export const INPUT_DELAY_REPORT_THRESHOLD_MS = 100;

/** The fields of a PerformanceEventTiming entry that are used, so no DOM type is needed. */
export interface InputTimingEntry {
    name: string;
    startTime: number;
    processingStart: number;
    duration: number;
}

export interface InputDelayReport {
    /** Event type, such as `click` or `pointerdown`. */
    name: string;
    /** From the event happening to its handlers starting: the page (renderer main thread) was busy. */
    delayMs: number;
    /** From the event happening to the next paint. */
    durationMs: number;
}

/** The report for an input event that waited at least `thresholdMs` before being handled, else null. */
export function toInputDelayReport(entry: InputTimingEntry, thresholdMs = INPUT_DELAY_REPORT_THRESHOLD_MS): InputDelayReport | null {
    const delayMs = Math.round(entry.processingStart - entry.startTime);
    if (!Number.isFinite(delayMs) || delayMs < thresholdMs) { return null; }
    return { name: String(entry.name).slice(0, 40), delayMs, durationMs: Math.round(entry.duration) };
}

/** Whether the page's input-delay observer is running; without it "no slow input" would look the same as "not measured". */
export type InputObserverStatus =
    | { state: 'running' }
    | { state: 'unsupported' }
    | { state: 'failed'; message: string };

/** The status for a renderer whose Event Timing entry types are `supportedTypes` (undefined: no PerformanceObserver). */
export function inputObserverStatusFor(supportedTypes: readonly string[] | undefined): InputObserverStatus {
    return supportedTypes?.includes('event') ? { state: 'running' } : { state: 'unsupported' };
}

/** Validates a status that arrived over IPC from a page; anything malformed is dropped. */
export function parseInputObserverStatus(value: unknown): InputObserverStatus | null {
    if (typeof value !== 'object' || value === null) { return null; }
    const { state, message } = value as Record<string, unknown>;
    if (state === 'running' || state === 'unsupported') { return { state }; }
    if (state === 'failed' && typeof message === 'string') { return { state, message: message.slice(0, 200) }; }
    return null;
}

/** Validates a report that arrived over IPC from a page; anything malformed is dropped. */
export function parseInputDelayReport(value: unknown): InputDelayReport | null {
    if (typeof value !== 'object' || value === null) { return null; }
    const { name, delayMs, durationMs } = value as Record<string, unknown>;
    if (typeof name !== 'string' || typeof delayMs !== 'number' || typeof durationMs !== 'number') { return null; }
    if (!Number.isFinite(delayMs) || !Number.isFinite(durationMs) || delayMs < 0 || durationMs < 0) { return null; }
    return { name: name.slice(0, 40), delayMs: Math.round(delayMs), durationMs: Math.round(durationMs) };
}

// ---------------------------------------------------------------------------
// What the app remembers, for the Diagnostics report
// ---------------------------------------------------------------------------

export interface StallRecord { at: number; maxMs: number; p99Ms: number; windowMs: number; busy: string[] }
export interface ClickRecord { at: number; command: string; latencyMs: number }
export interface InputDelayRecord extends InputDelayReport { at: number; panel: string }

export interface ResponsivenessStats {
    recordStall(stall: StallRecord): void;
    recordClick(command: string, latencyMs: number, at?: number): void;
    recordInputDelay(report: InputDelayReport, panel: string, at?: number): void;
    /** The latest page's observer status; an observer that is not running is stated in the report. */
    recordInputObserverStatus(status: InputObserverStatus): void;
    /** Plain-text lines for the Diagnostics report. */
    describe(now?: number): string[];
}

/** How an event's age reads in the report, such as "12 s ago". */
function ago(at: number, now: number): string {
    const seconds = Math.max(0, Math.round((now - at) / 1000));
    if (seconds < 90) { return `${seconds} s ago`; }
    const minutes = Math.round(seconds / 60);
    return minutes < 90 ? `${minutes} min ago` : `${Math.round(minutes / 60)} h ago`;
}

export function formatStall(stall: StallRecord): string {
    const busy = stall.busy.length > 0 ? `; running: ${stall.busy.join(', ')}` : '';
    return `worst tick ${stall.maxMs} ms (p99 ${stall.p99Ms} ms over ${stall.windowMs} ms)${busy}`;
}

function describeInputDelay(status: InputObserverStatus | undefined, worst: InputDelayRecord | undefined, count: number, now: number): string {
    if (status?.state === 'failed') { return `  Page input delay: not measured — the observer failed to start (${status.message})`; }
    if (status?.state === 'unsupported') { return '  Page input delay: not measured — this renderer has no Event Timing support'; }
    if (!worst) { return `  Page input delay: none at or above ${INPUT_DELAY_REPORT_THRESHOLD_MS} ms`; }
    return `  Page input delay: worst ${worst.delayMs} ms for ${worst.name} on ${worst.panel} (${ago(worst.at, now)}); ${count} at or above ${INPUT_DELAY_REPORT_THRESHOLD_MS} ms`;
}

/** Keeps the worst and the most recent of each measurement since the app started. */
export function createResponsivenessStats(): ResponsivenessStats {
    let worstStall: StallRecord | undefined;
    let lastStall: StallRecord | undefined;
    let worstClick: ClickRecord | undefined;
    let worstInput: InputDelayRecord | undefined;
    let observerStatus: InputObserverStatus | undefined;
    let stalls = 0;
    let slowClicks = 0;
    let slowInputs = 0;
    return {
        recordStall(stall) {
            stalls++;
            lastStall = stall;
            if (!worstStall || stall.maxMs > worstStall.maxMs) { worstStall = stall; }
        },
        recordClick(command, latencyMs, at = Date.now()) {
            if (latencyMs >= CLICK_LATENCY_LOG_THRESHOLD_MS) { slowClicks++; }
            if (!worstClick || latencyMs > worstClick.latencyMs) { worstClick = { at, command, latencyMs }; }
        },
        recordInputDelay(report, panel, at = Date.now()) {
            slowInputs++;
            if (!worstInput || report.delayMs > worstInput.delayMs) { worstInput = { ...report, at, panel }; }
        },
        recordInputObserverStatus(status) { observerStatus = status; },
        describe(now = Date.now()) {
            const lines = ['Responsiveness (since the app started):'];
            lines.push(worstStall
                ? `  Main process stalls: ${stalls}; ${formatStall(worstStall)} (${ago(worstStall.at, now)})`
                : '  Main process stalls: none');
            if (lastStall && lastStall !== worstStall) { lines.push(`  Latest stall: ${formatStall(lastStall)} (${ago(lastStall.at, now)})`); }
            lines.push(worstClick
                ? `  Click to handler: worst ${worstClick.latencyMs} ms for "${worstClick.command}" (${ago(worstClick.at, now)}); ${slowClicks} at or above ${CLICK_LATENCY_LOG_THRESHOLD_MS} ms`
                : '  Click to handler: no clicks measured yet');
            lines.push(describeInputDelay(observerStatus, worstInput, slowInputs, now));
            return lines;
        },
    };
}
