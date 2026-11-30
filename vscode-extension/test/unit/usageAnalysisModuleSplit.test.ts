import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as facade from '../../../src/usageAnalysis';
import * as merge from '../../../src/usageAnalysisMerge';
import * as contextReferences from '../../../src/contextReferences';
import * as modelSwitching from '../../../src/modelSwitching';
import * as enhancedMetrics from '../../../src/enhancedMetrics';
import * as sessionModelUsage from '../../../src/sessionModelUsage';
import { createEmptyContextRefs } from '../../../src/tokenEstimation';

// usageAnalysis.ts was split into cohesive modules; it must keep re-exporting
// the same functions so existing importers (extension, CLI) are unaffected.

test('usageAnalysis facade re-exports the functions moved into split modules', () => {
    assert.equal(facade.mergeUsageAnalysis, merge.mergeUsageAnalysis);
    assert.equal(facade.mergeModelEfficiencyTokens, merge.mergeModelEfficiencyTokens);
    assert.equal(facade.analyzeContextReferences, contextReferences.analyzeContextReferences);
    assert.equal(facade.analyzeRequestContext, contextReferences.analyzeRequestContext);
    assert.equal(facade.deriveConversationPatterns, contextReferences.deriveConversationPatterns);
    assert.equal(facade.applyModelTierClassification, modelSwitching.applyModelTierClassification);
    assert.equal(facade.calculateModelSwitching, modelSwitching.calculateModelSwitching);
    assert.equal(facade.trackEnhancedMetrics, enhancedMetrics.trackEnhancedMetrics);
    assert.equal(facade.getModelUsageFromSession, sessionModelUsage.getModelUsageFromSession);
});

test('analyzeContextReferences (via facade) counts #file and @workspace references', () => {
    const refs = createEmptyContextRefs();
    facade.analyzeContextReferences('see #file and #file plus @workspace', refs);
    assert.equal(refs.file, 2);
    assert.equal(refs.workspace, 1);
});
