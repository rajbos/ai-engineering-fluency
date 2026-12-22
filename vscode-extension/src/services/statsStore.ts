/**
 * The computed statistics every view shares, and the generation that says whether they still count.
 *
 * Computations are slow and overlap with clears. One that was running when the caches were cleared
 * finishes afterwards with pre-clear data, so having a value proves nothing about it being usable.
 * Each value is therefore recorded with the generation its computation *started* in, and is only
 * readable while that generation is still the current one.
 */
import type { EfficiencySessionInput } from '../../../src/efficiencyAnalysis';
import type { DailyTokenStats, DetailedStats, MemoryFilesAnalysis, UsageAnalysisStats } from '../../../src/types';
import { type EfficiencySessionSource, isComputedStatsCurrent } from '../refreshPolicy';

/** What the store can hold. */
export interface StatsValues {
	detailed: DetailedStats;
	daily: DailyTokenStats[];
	/** Full-year daily stats (up to 365 days) for the chart Week/Month period views. */
	fullDaily: DailyTokenStats[];
	usage: UsageAnalysisStats;
	/**
	 * The Efficiency view's per-session inputs, with the parsed session files they were derived from:
	 * a refresh splices its own (shorter) window into those instead of discarding the sample.
	 */
	sessionSample: { inputs: EfficiencySessionInput[]; sources: EfficiencySessionSource[] };
	/** `analysis` is null when the scan found no memory files, or failed. */
	memoryFiles: { analysis: MemoryFilesAnalysis | null; scannedAt: number };
}

export type StatsKey = keyof StatsValues;

export class StatsStore {
	private _generation = 0;
	private entries: { [K in StatsKey]?: { value: StatsValues[K]; generation: number } } = {};

	/**
	 * Goes up on every invalidation. A computation captures it before its first `await` and hands
	 * that capture to {@link record}; reading it again at the write would make stale data look current.
	 */
	get generation(): number { return this._generation; }

	/** Whether work that started in `generation` has not been overtaken by an invalidation. */
	isCurrent(generation: number | undefined): boolean {
		return isComputedStatsCurrent(generation, this._generation);
	}

	get detailed(): DetailedStats | undefined { return this.read('detailed'); }
	get daily(): DailyTokenStats[] | undefined { return this.read('daily'); }
	get fullDaily(): DailyTokenStats[] | undefined { return this.read('fullDaily'); }
	get usage(): UsageAnalysisStats | undefined { return this.read('usage'); }
	get sessionSample(): StatsValues['sessionSample'] | undefined { return this.read('sessionSample'); }
	get memoryFiles(): StatsValues['memoryFiles'] | undefined { return this.read('memoryFiles'); }

	/**
	 * Keeps a result under the generation its computation started in. A result that was overtaken in
	 * the meantime is ignored, so it cannot replace a newer one; returns whether it was kept.
	 */
	record<K extends StatsKey>(key: K, value: StatsValues[K], startedAtGeneration: number): boolean {
		if (!this.isCurrent(startedAtGeneration)) { return false; }
		const entries: { [P in K]?: { value: StatsValues[P]; generation: number } } = this.entries;
		entries[key] = { value, generation: startedAtGeneration };
		return true;
	}

	/** Drops one value, so the next reader computes it again. Running computations are unaffected. */
	forget(key: StatsKey): void {
		delete this.entries[key];
	}

	/** Drops every value, and the results of every computation still running. */
	invalidate(): void {
		this.invalidateExcept([]);
	}

	/** Like {@link invalidate}, but the values in `keep` that are current stay readable. */
	invalidateExcept(keep: readonly StatsKey[]): void {
		this._generation++;
		for (const key of Object.keys(this.entries) as StatsKey[]) {
			const entry = this.entries[key];
			if (entry && keep.includes(key)) { entry.generation = this._generation; } else { this.forget(key); }
		}
	}

	private read<K extends StatsKey>(key: K): StatsValues[K] | undefined {
		const entry: { value: StatsValues[K]; generation: number } | undefined = this.entries[key];
		return entry && this.isCurrent(entry.generation) ? entry.value : undefined;
	}
}
