/**
 * Extracted from usageAnalysis.ts (behaviour-preserving split).
 */
import { isCopilotFusionAutoSession, resolveCopilotRouterModel } from './hydrafusion';
import * as fs from 'fs';
import type { SessionUsageAnalysis, ModelPricing } from './types';
import { isJsonlContent, isUuidPointerFile, getModelFromRequest, getModelTier, getModelCostBucket } from './tokenEstimation';
import { getModelBillingProvider } from './chartDataBuilder';
import { JsonlEventRaw, ParsedSessionJson, SessionRequestRaw, UsageAnalysisDeps, isParsedSessionJson } from './usageAnalysisTypes';
import { getModelUsageFromSession } from './sessionModelUsage';

export type SelectedModelMetadataRaw = {
	identifier?: string;
	metadata?: {
		id?: string;
		family?: string;
		vendor?: string;
		extension?: { value?: string };
		modelPickerCategory?: { label?: string };
	};
};

export function _cmsNormalizeText(value: unknown): string {
	return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

export function _cmsGetSelectedModelCandidate(event: CmsEvent): SelectedModelMetadataRaw | undefined {
	const v = event.v as { selectedModel?: SelectedModelMetadataRaw; inputState?: { selectedModel?: SelectedModelMetadataRaw } } | undefined;
	return v?.selectedModel ?? v?.inputState?.selectedModel;
}

export function _cmsIsAutoModel(normalizedId: string, family: string): boolean {
	return normalizedId === 'auto' || family === 'auto' || family.includes('auto') || normalizedId.includes('/auto');
}

export function _cmsIsFoundryModel(normalizedId: string, vendor: string, family: string, extension: string, category: string): boolean {
	const looksFoundry = family.includes('foundry') || family.includes('local') || extension.includes('foundry') || extension.includes('windows') || category.includes('foundry') || category.includes('windows') || normalizedId.includes('foundry');
	const looksFoundryById = normalizedId.includes('foundry') && (normalizedId.includes('microsoft') || normalizedId.includes('aitk'));
	return looksFoundryById || (vendor.includes('microsoft') && looksFoundry);
}

export interface CmsModelMetaFields { family: string; vendor: string; extension: string; category: string; rawExtension: string | undefined }

export function _cmsExtractModelMetaFields(modelInfo: SelectedModelMetadataRaw | undefined): CmsModelMetaFields {
	const meta = modelInfo?.metadata;
	const ext = meta?.extension;
	return {
		family: _cmsNormalizeText(meta?.family),
		vendor: _cmsNormalizeText(meta?.vendor),
		extension: _cmsNormalizeText(ext?.value),
		category: _cmsNormalizeText(meta?.modelPickerCategory?.label),
		rawExtension: ext?.value,
	};
}

export function _cmsTrackModelSelectionSignals(modelId: string | undefined, modelInfo: SelectedModelMetadataRaw | undefined, analysis: SessionUsageAnalysis): void {
	const normalizedId = (modelId ?? '').replace(/^copilot\//, '');
	if (!normalizedId) { return; }
	const { family, vendor, extension, category, rawExtension } = _cmsExtractModelMetaFields(modelInfo);
	if (_cmsIsAutoModel(normalizedId, family)) { analysis.modelSwitching.autoSessions = 1; }
	if (_cmsIsFoundryModel(normalizedId, vendor, family, extension, category)) { analysis.modelSwitching.foundryWindowsSessions = 1; }
	const provider = getModelBillingProvider(normalizedId);
	if (provider === 'Other') {
		analysis.modelSwitching.unknownProviderSessions = 1;
		if (!analysis.modelSwitching.unknownProviderModels.includes(normalizedId)) { analysis.modelSwitching.unknownProviderModels.push(normalizedId); }
	}
	if (rawExtension && !analysis.modelSwitching.selectedModelExtensions.includes(rawExtension)) {
		analysis.modelSwitching.selectedModelExtensions.push(rawExtension);
	}
}

export function _cmsTrackSelectionSignalsFromEvent(event: CmsEvent, analysis: SessionUsageAnalysis): void {
	if (event.type === 'session.start' && typeof event.data?.selectedModel === 'string') {
		_cmsTrackModelSelectionSignals(event.data.selectedModel, _cmsGetSelectedModelCandidate(event), analysis);
		return;
	}
	if (event.type === 'session.model_change' && typeof event.data?.newModel === 'string') {
		_cmsTrackModelSelectionSignals(event.data.newModel, _cmsGetSelectedModelCandidate(event), analysis);
		return;
	}
	const id0 = _cmsGetKind0ModelId(event);
	if (id0) {
		_cmsTrackModelSelectionSignals(id0, _cmsGetSelectedModelCandidate(event), analysis);
		return;
	}
	const id2 = _cmsGetKind2ModelId(event);
	if (id2) {
		_cmsTrackModelSelectionSignals(id2, _cmsGetSelectedModelCandidate(event), analysis);
		return;
	}
	// Also check for model field in event (for events that might have model/resolvedModel pattern)
	if (typeof event.model === 'string') {
		_cmsTrackModelSelectionSignals(event.model, _cmsGetSelectedModelCandidate(event), analysis);
		// Also detect Foundry from event model field
		_cmsDetectFoundryFromRequest(event as any, analysis);
	}
}

// eslint-disable-next-line sonarjs/cognitive-complexity
export function applyModelTierClassification(
	modelPricing: { [key: string]: ModelPricing },
	uniqueModels: string[],
	allModelRequests: string[],
	analysis: SessionUsageAnalysis
): void {
	const standard: string[] = [];
	const premium: string[] = [];
	const unknown: string[] = [];
	for (const model of uniqueModels) {
		const tier = getModelTier(model, modelPricing);
		if (tier === 'standard') { standard.push(model); }
		else if (tier === 'premium') { premium.push(model); }
		else { unknown.push(model); }
	}
	analysis.modelSwitching.tiers = { standard, premium, unknown };
	analysis.modelSwitching.hasMixedTiers = standard.length > 0 && premium.length > 0;
	const costBuckets = { low: [] as string[], medium: [] as string[], high: [] as string[], unknown: [] as string[] };
	for (const model of uniqueModels) {
		const bucket = getModelCostBucket(model, modelPricing);
		if (bucket === 'low') { costBuckets.low.push(model); }
		else if (bucket === 'medium') { costBuckets.medium.push(model); }
		else if (bucket === 'high') { costBuckets.high.push(model); }
		else { costBuckets.unknown.push(model); }
	}
	analysis.modelSwitching.costBuckets = costBuckets;
	const nonUnknownBuckets = [costBuckets.low, costBuckets.medium, costBuckets.high].filter(b => b.length > 0).length;
	analysis.modelSwitching.hasMixedCosts = nonUnknownBuckets >= 2;
	let stdReq = 0, premReq = 0, unkReq = 0;
	let lowReq = 0, medReq = 0, highReq = 0;
	for (const model of allModelRequests) {
		const tier = getModelTier(model, modelPricing);
		if (tier === 'standard') { stdReq++; }
		else if (tier === 'premium') { premReq++; }
		else { unkReq++; }
		const bucket = getModelCostBucket(model, modelPricing);
		if (bucket === 'low') { lowReq++; }
		else if (bucket === 'medium') { medReq++; }
		else if (bucket === 'high') { highReq++; }
	}
	analysis.modelSwitching.standardRequests = stdReq;
	analysis.modelSwitching.premiumRequests = premReq;
	analysis.modelSwitching.unknownRequests = unkReq;
	analysis.modelSwitching.lowCostRequests = lowReq;
	analysis.modelSwitching.mediumCostRequests = medReq;
	analysis.modelSwitching.highCostRequests = highReq;
}

export type TierCounts = { standard: number; premium: number; unknown: number };
export type CostCounts = { low: number; medium: number; high: number; unknown: number };

export function _cmsIncrementTierCount(model: string, tierCounts: TierCounts, modelPricing: { [key: string]: ModelPricing }): void {
	const tier = getModelTier(model, modelPricing);
	if (tier === 'standard') { tierCounts.standard++; }
	else if (tier === 'premium') { tierCounts.premium++; }
	else { tierCounts.unknown++; }
}

export function _cmsIncrementCostCount(model: string, costCounts: CostCounts, modelPricing: { [key: string]: ModelPricing }): void {
	const bucket = getModelCostBucket(model, modelPricing);
	if (bucket === 'low') { costCounts.low++; }
	else if (bucket === 'medium') { costCounts.medium++; }
	else if (bucket === 'high') { costCounts.high++; }
	else { costCounts.unknown++; }
}

export function _cmsApplyTierCounts(tierCounts: TierCounts, analysis: SessionUsageAnalysis): void {
	analysis.modelSwitching.standardRequests = tierCounts.standard;
	analysis.modelSwitching.premiumRequests = tierCounts.premium;
	analysis.modelSwitching.unknownRequests = tierCounts.unknown;
	analysis.modelSwitching.totalRequests = tierCounts.standard + tierCounts.premium + tierCounts.unknown;
}

export function _cmsApplyCostCounts(costCounts: CostCounts, analysis: SessionUsageAnalysis): void {
	analysis.modelSwitching.lowCostRequests = costCounts.low;
	analysis.modelSwitching.mediumCostRequests = costCounts.medium;
	analysis.modelSwitching.highCostRequests = costCounts.high;
	analysis.modelSwitching.totalRequests = costCounts.low + costCounts.medium + costCounts.high + costCounts.unknown;
}

export function _cmsClassifyModels(uniqueModels: string[], modelPricing: { [key: string]: ModelPricing }): { standard: string[]; premium: string[]; unknown: string[] } {
	const standard: string[] = [], premium: string[] = [], unknown: string[] = [];
	for (const model of uniqueModels) {
		const tier = getModelTier(model, modelPricing);
		if (tier === 'standard') { standard.push(model); }
		else if (tier === 'premium') { premium.push(model); }
		else { unknown.push(model); }
	}
	return { standard, premium, unknown };
}

/**
 * Detect Auto model usage from a request object by checking for the pattern:
 * - model field equals "auto", or
 * - both model and resolvedModel fields are present (indicating Auto was used and resolved to a specific model)
 */
export function _cmsDetectAutoFromRequest(request: SessionRequestRaw | any, analysis: SessionUsageAnalysis): void {
	// Check for explicit model === "auto" at request level
	if (request.model === 'auto') {
		analysis.modelSwitching.autoSessions = 1;
		return;
	}
	// Check for pattern: both model and resolvedModel (auto resolution indicator)
	if (request.model && request.resolvedModel && request.model !== request.resolvedModel) {
		// If there's a different resolved model than requested model, Auto was used
		analysis.modelSwitching.autoSessions = 1;
		return;
	}
	// Also check in result.metadata
	if (request.result?.metadata) {
		if (request.result.metadata.model === 'auto') {
			analysis.modelSwitching.autoSessions = 1;
			return;
		}
		if (request.result.metadata.model && request.result.metadata.resolvedModel && 
		    request.result.metadata.model !== request.result.metadata.resolvedModel) {
			analysis.modelSwitching.autoSessions = 1;
			return;
		}
	}
}

/**
 * Detect Foundry/local model usage from request object by checking model field patterns
 */
export function _cmsDetectFoundryFromRequest(request: SessionRequestRaw | any, analysis: SessionUsageAnalysis): void {
	if (!request.model) { return; }
	const modelStr = String(request.model).toLowerCase();
	// Check for patterns like "aitk-foundry-local/..." or "Microsoft Foundry on Windows"
	if (modelStr.includes('foundry') && (modelStr.includes('microsoft') || modelStr.includes('aitk'))) {
		analysis.modelSwitching.foundryWindowsSessions = 1;
	}
}

export function _cmsCountJsonRequests(sessionContent: ParsedSessionJson, analysis: SessionUsageAnalysis, modelPricing: { [key: string]: ModelPricing }): void {
	if (!sessionContent.requests || !Array.isArray(sessionContent.requests)) { return; }
	let previousModel: string | null = null;
	let switchCount = 0;
	const tierCounts: TierCounts = { standard: 0, premium: 0, unknown: 0 };
	const costCounts: CostCounts = { low: 0, medium: 0, high: 0, unknown: 0 };
	for (const requestRaw of sessionContent.requests) {
		const currentModel = getModelFromRequest(requestRaw as SessionRequestRaw, modelPricing);
		if (previousModel && currentModel !== previousModel) { switchCount++; }
		previousModel = currentModel;
		_cmsIncrementTierCount(currentModel, tierCounts, modelPricing);
		_cmsIncrementCostCount(currentModel, costCounts, modelPricing);
		// Track Auto model usage: when 'model' field equals 'auto' or when both 'model' and 'resolved model' exist
		_cmsDetectAutoFromRequest(requestRaw as SessionRequestRaw, analysis);
		// Track Foundry model usage from request-level model field
		_cmsDetectFoundryFromRequest(requestRaw as SessionRequestRaw, analysis);
	}
	analysis.modelSwitching.switchCount = switchCount;
	_cmsApplyTierCounts(tierCounts, analysis);
	_cmsApplyCostCounts(costCounts, analysis);
}

export function _cmsTrackSelectionSignalsFromParsedJson(sessionContent: ParsedSessionJson, analysis: SessionUsageAnalysis): void {
	_cmsTrackModelSelectionSignals(sessionContent.selectedModel?.identifier || sessionContent.selectedModel?.metadata?.id, sessionContent.selectedModel, analysis);
	_cmsTrackModelSelectionSignals(sessionContent.inputState?.selectedModel?.identifier || sessionContent.inputState?.selectedModel?.metadata?.id, sessionContent.inputState?.selectedModel, analysis);
}

export type CmsEvent = JsonlEventRaw & { type?: string; data?: { selectedModel?: string; newModel?: string }; model?: string };

export function _cmsGetKind0ModelId(event: CmsEvent): string | null {
	if (event.kind !== 0) { return null; }
	const v = event.v as { selectedModel?: { identifier?: string; metadata?: { id?: string } }; inputState?: { selectedModel?: { identifier?: string; metadata?: { id?: string } } } } | undefined;
	if (!v) { return null; }
	const sm = v.selectedModel;
	const ism = v.inputState?.selectedModel;
	const id = sm?.identifier || sm?.metadata?.id || ism?.identifier || ism?.metadata?.id;
	if (!id) { return null; }
	return id.replace(/^copilot\//, '');
}

export function _cmsGetKind2ModelId(event: CmsEvent): string | null {
	if (event.kind !== 2 || event.k?.[0] !== 'selectedModel') { return null; }
	const v = event.v as { identifier?: string; metadata?: { id?: string } } | undefined;
	const id = v?.identifier || v?.metadata?.id;
	if (!id) { return null; }
	return id.replace(/^copilot\//, '');
}

export function _cmsExtractDefaultModel(event: CmsEvent, currentDefault: string): string {
	const id0 = _cmsGetKind0ModelId(event);
	if (id0) { return id0; }
	const id2 = _cmsGetKind2ModelId(event);
	if (id2) { return id2; }
	if (event.type === 'session.start' && typeof event.data?.selectedModel === 'string') { return event.data.selectedModel; }
	if (event.type === 'session.model_change' && typeof event.data?.newModel === 'string') { return event.data.newModel; }
	return currentDefault;
}

export function _cmsGetJsonlRequestModel(request: unknown, defaultModel: string, modelPricing: { [key: string]: ModelPricing }): string {
	return getModelFromRequest(request as SessionRequestRaw, modelPricing, defaultModel);
}

export function _cmsCountEventRequests(event: CmsEvent, tierCounts: TierCounts, costCounts: CostCounts, defaultModel: string, modelPricing: { [key: string]: ModelPricing }): void {
	if (event.type === 'user.message') {
		const model = event.model || defaultModel;
		_cmsIncrementTierCount(model, tierCounts, modelPricing);
		_cmsIncrementCostCount(model, costCounts, modelPricing);
		return;
	}
	if (event.kind !== 2 || event.k?.[0] !== 'requests' || !Array.isArray(event.v)) { return; }
	for (const request of event.v as unknown[]) {
		const model = _cmsGetJsonlRequestModel(request, defaultModel, modelPricing);
		_cmsIncrementTierCount(model, tierCounts, modelPricing);
		_cmsIncrementCostCount(model, costCounts, modelPricing);
	}
}

export function _cmsCountJsonlRequests(lines: string[], analysis: SessionUsageAnalysis, modelPricing: { [key: string]: ModelPricing }): void {
	const tierCounts: TierCounts = { standard: 0, premium: 0, unknown: 0 };
	const costCounts: CostCounts = { low: 0, medium: 0, high: 0, unknown: 0 };
	let defaultModel = 'unknown';
	const fusionAuto = isCopilotFusionAutoSession(lines);
	for (const line of lines) {
		if (!line.trim()) { continue; }
		try {
			const event = JSON.parse(line) as CmsEvent;
			defaultModel = resolveCopilotRouterModel(_cmsExtractDefaultModel(event, defaultModel), fusionAuto);
			_cmsTrackSelectionSignalsFromEvent(event, analysis);
			_cmsCountEventRequests(event, tierCounts, costCounts, defaultModel, modelPricing);
		} catch { /* skip malformed lines */ }
	}
	_cmsApplyTierCounts(tierCounts, analysis);
	_cmsApplyCostCounts(costCounts, analysis);
}

/**
 * Calculate model switching statistics for a session file.
 * This method updates the analysis.modelSwitching field in place.
 */
// eslint-disable-next-line complexity, sonarjs/cognitive-complexity
export async function calculateModelSwitching(deps: Pick<UsageAnalysisDeps, 'warn' | 'modelPricing' | 'tokenEstimators' | 'ecosystems'>, sessionFile: string, analysis: SessionUsageAnalysis, preloadedContent?: string, preloadedParsedJson?: unknown): Promise<void> {
	try {
		// Use non-cached method to avoid circular dependency
		// (getSessionFileDataCached -> analyzeSessionUsage -> getModelUsageFromSessionCached -> getSessionFileDataCached)
		const modelUsage = await getModelUsageFromSession(deps, sessionFile, preloadedContent, preloadedParsedJson);
		const modelCount = modelUsage ? Object.keys(modelUsage).length : 0;
		if (!modelUsage || modelCount === 0) { return; }
		const uniqueModels = Object.keys(modelUsage);
		analysis.modelSwitching.uniqueModels = uniqueModels;
		analysis.modelSwitching.modelCount = uniqueModels.length;
		const tiers = _cmsClassifyModels(uniqueModels, deps.modelPricing);
		analysis.modelSwitching.tiers = tiers;
		analysis.modelSwitching.hasMixedTiers = tiers.standard.length > 0 && tiers.premium.length > 0;
		const costBuckets = { low: [] as string[], medium: [] as string[], high: [] as string[], unknown: [] as string[] };
		for (const model of uniqueModels) {
			const bucket = getModelCostBucket(model, deps.modelPricing);
			if (bucket === 'low') { costBuckets.low.push(model); }
			else if (bucket === 'medium') { costBuckets.medium.push(model); }
			else if (bucket === 'high') { costBuckets.high.push(model); }
			else { costBuckets.unknown.push(model); }
		}
		analysis.modelSwitching.costBuckets = costBuckets;
		const nonUnknownBuckets = [costBuckets.low, costBuckets.medium, costBuckets.high].filter(b => b.length > 0).length;
		analysis.modelSwitching.hasMixedCosts = nonUnknownBuckets >= 2;
		const fileContent = preloadedContent ?? await fs.promises.readFile(sessionFile, 'utf8');
		// Check if this is a UUID-only file (new Copilot CLI format)
		if (isUuidPointerFile(fileContent)) {
			return;
		}
		const isJsonl = sessionFile.endsWith('.jsonl') || isJsonlContent(fileContent);
		if (!isJsonl) {
			const parsed: unknown = preloadedParsedJson !== undefined ? preloadedParsedJson : JSON.parse(fileContent);
			if (!isParsedSessionJson(parsed)) { deps.warn(`Unexpected session format in ${sessionFile}`); return; }
			_cmsTrackSelectionSignalsFromParsedJson(parsed, analysis);
			_cmsCountJsonRequests(parsed, analysis, deps.modelPricing);
		} else {
			_cmsCountJsonlRequests(fileContent.trim().split('\n'), analysis, deps.modelPricing);
		}
	} catch (error) {
		deps.warn(`Error calculating model switching for ${sessionFile}: ${error}`);
	}
}
