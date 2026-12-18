import test from 'node:test';
import * as assert from 'node:assert/strict';

import * as vscode from 'vscode';
import { t } from '../../src/l10n';

const mock = (vscode as any).__mock;

// Tests for only the Efficiency view. Other views, and tests spanning views, are in l10n.test.ts.

test('l10n: efficiency Value empty-state keys resolve in English', () => {
	// These back the Value tab's empty state: the explanation and the "Open Repository PRs"
	// button beside it. A missing key would render a raw `efficiency.value.*` in the panel.
	assert.equal(t('efficiency.value.openRepositoryPrs'), 'Open Repository PRs');
	assert.equal(t('efficiency.value.prsHintDestination'), 'Usage Analysis → Repository PRs');
	assert.equal(
		t('efficiency.value.prsHint', '<b>Usage Analysis → Repository PRs</b>'),
		'💡 Connect GitHub and open <b>Usage Analysis → Repository PRs</b> once to add pull-request metrics here — merged PRs are a far better value signal than lines of code.',
	);
});

test('l10n: the edit retry share and retries per edit turn have distinct labels (en + zh-cn)', () => {
	// One label per number (#2816): a share of edit turns vs. a ratio that can exceed 1.
	assert.equal(t('efficiency.metric.retryShare'), 'Edit retry share');
	assert.equal(t('efficiency.metric.retriesPerEditTurn'), 'Retries per edit turn');
	assert.equal(t('efficiency.detail.metric.retry-rate'), 'Edit retry share');
	mock.setLanguage('zh-cn');
	try {
		assert.equal(t('efficiency.metric.retryShare'), '编辑重试占比');
		assert.equal(t('efficiency.metric.retriesPerEditTurn'), '每个编辑轮次的重试次数');
		assert.equal(t('efficiency.detail.metric.retry-rate'), '编辑重试占比');
		assert.notEqual(t('efficiency.metric.retryShare'), t('efficiency.metric.retriesPerEditTurn'));
	} finally {
		mock.setLanguage('en');
	}
});

test('l10n: efficiency Value empty-state keys resolve in zh-cn', () => {
	mock.setLanguage('zh-cn');
	try {
		assert.equal(t('efficiency.value.openRepositoryPrs'), '打开仓库 PR');
		assert.equal(t('efficiency.value.prsHintDestination'), '使用分析 → 仓库 PR');
		// The Chinese phrasing puts the destination after the verb rather than before "once",
		// so the placeholder is not positional in the same way as English.
		assert.equal(
			t('efficiency.value.prsHint', '<b>使用分析 → 仓库 PR</b>'),
			'💡 连接 GitHub 并打开一次 <b>使用分析 → 仓库 PR</b>，即可在此处添加拉取请求指标——已合并的 PR 是比代码行数更好的价值信号。',
		);
	} finally {
		mock.setLanguage('en');
	}
});

test('l10n: efficiency Cost Attribution labels resolve in English', () => {
	const expected: Record<string, string> = {
		'efficiency.attribution.costEffect': 'Estimated cost effect',
		'efficiency.attribution.costEffectLine': 'Estimated cost effect: {0}',
		'efficiency.attribution.change': 'Change',
		'efficiency.attribution.periodSub': '{0} · {1} sessions · {2} tokens',
		'efficiency.attribution.blendedRate': 'blended rate {0} → {1} per M tokens',
		'efficiency.attribution.tooltip.volume': 'Session count: {0} → {1} sessions',
		'efficiency.attribution.tooltip.size': 'Tokens per session: {0} → {1} tokens/session',
		'efficiency.attribution.tooltip.mix': 'Blended price: {0} → {1} per M tokens',
	};
	for (const [key, english] of Object.entries(expected)) {
		assert.equal(t(key), english, `English value for ${key}`);
	}
});

test('l10n: efficiency Cost Attribution labels resolve in zh-cn', () => {
	mock.setLanguage('zh-cn');
	try {
		const expected: Record<string, string> = {
			'efficiency.attribution.costEffect': '预计成本影响',
			'efficiency.attribution.costEffectLine': '预计成本影响：{0}',
			'efficiency.attribution.change': '变化',
			'efficiency.attribution.periodSub': '{0} · {1} 个会话 · {2} 个令牌',
			'efficiency.attribution.blendedRate': '混合费率 {0} → {1} 每百万令牌',
			'efficiency.attribution.tooltip.volume': '会话数：{0} → {1} 个会话',
			'efficiency.attribution.tooltip.size': '每会话令牌数：{0} → {1} 令牌/会话',
			'efficiency.attribution.tooltip.mix': '混合单价：{0} → {1} 每百万令牌',
		};
		for (const [key, chinese] of Object.entries(expected)) {
			assert.equal(t(key), chinese, `zh-cn value for ${key}`);
		}
	} finally {
		mock.setLanguage('en');
	}
});

test('l10n: efficiency loading step labels resolve in English', () => {
	const expected: Record<string, string> = {
		'loading.efficiency.dailyActivity': 'Aggregating daily activity…',
		'loading.efficiency.usageAnalysis': 'Analysing usage patterns…',
		'loading.efficiency.sessionSignals': 'Reading session signals…',
		'loading.efficiency.buildingTrends': 'Building efficiency trends…',
		'efficiency.error.title': 'Could not build the Efficiency view',
		'efficiency.error.retry': 'Try again',
		'efficiency.error.staleAfterClear': 'The cached data was cleared while this view was being built.',
	};
	for (const [key, english] of Object.entries(expected)) {
		assert.equal(t(key), english, `English value for ${key}`);
	}
});

test('l10n: Cost Attribution model-mix table labels resolve in English', () => {
	const expected: Record<string, string> = {
		'efficiency.modelMix.heading': 'Model mix movement',
		'efficiency.modelMix.caption': 'Token share per model, {0} compared with {1}',
		'efficiency.modelMix.model': 'Model',
		'efficiency.modelMix.previous': 'Previous',
		'efficiency.modelMix.current': 'Current',
		'efficiency.modelMix.shift': 'Shift',
		'efficiency.modelMix.shiftPoints': '{0} pt',
		'efficiency.modelMix.canonicalId': 'Model ID: {0}',
	};
	for (const [key, english] of Object.entries(expected)) {
		assert.equal(t(key), english, `English value for ${key}`);
	}
});

test('l10n: Cost Attribution model-mix table labels resolve in zh-cn', () => {
	mock.setLanguage('zh-cn');
	try {
		const expected: Record<string, string> = {
			'efficiency.modelMix.heading': '模型组合变化',
			'efficiency.modelMix.caption': '各模型的令牌占比，{0} 与 {1} 对比',
			'efficiency.modelMix.model': '模型',
			'efficiency.modelMix.previous': '上一期',
			'efficiency.modelMix.current': '本期',
			'efficiency.modelMix.shift': '变化',
			'efficiency.modelMix.shiftPoints': '{0} 个百分点',
			'efficiency.modelMix.canonicalId': '模型 ID：{0}',
		};
		for (const [key, chinese] of Object.entries(expected)) {
			assert.equal(t(key), chinese, `zh-cn value for ${key}`);
		}
	} finally {
		mock.setLanguage('en');
	}
});

test('l10n: efficiency loading step labels resolve in zh-cn', () => {
	mock.setLanguage('zh-cn');
	try {
		const expected: Record<string, string> = {
			'loading.efficiency.dailyActivity': '正在汇总每日活动…',
			'loading.efficiency.usageAnalysis': '正在分析使用模式…',
			'loading.efficiency.sessionSignals': '正在读取会话信号…',
			'loading.efficiency.buildingTrends': '正在构建效率趋势…',
			'efficiency.error.title': '无法构建效率视图',
			'efficiency.error.retry': '重试',
			'efficiency.error.staleAfterClear': '构建此视图时缓存数据已被清除。',
		};
		for (const [key, chinese] of Object.entries(expected)) {
			assert.equal(t(key), chinese, `zh-cn value for ${key}`);
		}
	} finally {
		mock.setLanguage('en');
	}
});

// Efficiency view — Models tab empty states. These explain why a window cannot
// form a comparison, so they must not surface in English for zh-CN users.
test('l10n: Efficiency Models tab empty states resolve in English', () => {
	mock.setLanguage('en');
	const expected: Record<string, string> = {
		'efficiency.models.noPairInWindow': 'Only one model was used in {0} ({1}), so there is no pair to compare. Pick a wider window, or switch to \u201cOne model, two periods\u201d.',
		'efficiency.models.noModelsInWindow': 'No model was used in {0} ({1}). Pick a wider window.',
		'efficiency.models.noSharedModel': 'No model was used in both {0} ({1}) and {2} ({3}), so there is no model to follow across those periods. Pick different periods, or switch to \u201cCompare two models\u201d.',
		'efficiency.models.noSecondModel': '\u2014 no second model in this window \u2014',
		'efficiency.models.search.placeholder': 'Search models\u2026',
		'efficiency.models.search.empty': 'No matching models',
	};
	for (const [key, english] of Object.entries(expected)) {
		assert.equal(t(key), english, `English value for ${key}`);
	}
});

test('l10n: Efficiency Models tab empty states resolve in zh-cn', () => {
	mock.setLanguage('zh-cn');
	try {
		const expected: Record<string, string> = {
			'efficiency.models.noPairInWindow': '{0}\uff08{1}\uff09\u5185\u53ea\u4f7f\u7528\u4e86\u4e00\u4e2a\u6a21\u578b\uff0c\u65e0\u6cd5\u7ec4\u6210\u5bf9\u6bd4\u3002\u8bf7\u9009\u62e9\u66f4\u5927\u7684\u65f6\u95f4\u7a97\u53e3\uff0c\u6216\u5207\u6362\u5230\u201c\u5355\u4e2a\u6a21\u578b\uff0c\u4e24\u4e2a\u65f6\u6bb5\u201d\u3002',
			'efficiency.models.noModelsInWindow': '{0}\uff08{1}\uff09\u5185\u672a\u4f7f\u7528\u4efb\u4f55\u6a21\u578b\u3002\u8bf7\u9009\u62e9\u66f4\u5927\u7684\u65f6\u95f4\u7a97\u53e3\u3002',
			'efficiency.models.noSecondModel': '\u2014 \u6b64\u65f6\u95f4\u7a97\u53e3\u5185\u6ca1\u6709\u7b2c\u4e8c\u4e2a\u6a21\u578b \u2014',
			'efficiency.models.search.placeholder': '\u641c\u7d22\u6a21\u578b\u2026',
			'efficiency.models.search.empty': '\u6ca1\u6709\u5339\u914d\u7684\u6a21\u578b',
		};
		for (const [key, chinese] of Object.entries(expected)) {
			assert.equal(t(key), chinese, `zh-cn value for ${key}`);
		}
		// The two-window message is the only one carrying four placeholders.
		const shared = t('efficiency.models.noSharedModel');
		assert.equal(
			shared,
			'\u6ca1\u6709\u6a21\u578b\u540c\u65f6\u5728{0}\uff08{1}\uff09\u548c{2}\uff08{3}\uff09\u5185\u4f7f\u7528\u8fc7\uff0c\u56e0\u6b64\u65e0\u6cd5\u8de8\u8fd9\u4e24\u4e2a\u65f6\u6bb5\u8ddf\u8e2a\u540c\u4e00\u4e2a\u6a21\u578b\u3002\u8bf7\u9009\u62e9\u5176\u4ed6\u65f6\u6bb5\uff0c\u6216\u5207\u6362\u5230\u201c\u5bf9\u6bd4\u4e24\u4e2a\u6a21\u578b\u201d\u3002',
			'zh-cn value for efficiency.models.noSharedModel',
		);
	} finally {
		mock.setLanguage('en');
	}
});

test('l10n: Efficiency Models tab "not enough data" verdict resolves in English and zh-cn', () => {
	mock.setLanguage('en');
	try {
		assert.equal(
			t('efficiency.models.verdict.notEnoughData'),
			'⚖️ Not enough data to compare: fewer than {0} metrics could be measured on both sides, or one side has no sessions left after the filters.',
		);
		assert.equal(
			t('efficiency.models.verdict.harnessHint'),
			'Try “Include mixed-model sessions”, a wider window, or a different pair of harnesses.',
		);
		mock.setLanguage('zh-cn');
		assert.ok(t('efficiency.models.verdict.notEnoughData').includes('{0}'));
		assert.ok(/[一-鿿]/.test(t('efficiency.models.verdict.harnessHint')));
	} finally {
		mock.setLanguage('en');
	}
});

test('l10n: Efficiency Models tab control labels resolve in English and zh-cn', () => {
	mock.setLanguage('en');
	const english: Record<string, string> = {
		'efficiency.models.controls.mode': 'Mode',
		'efficiency.models.controls.modelA': 'Model A',
		'efficiency.models.controls.modelB': 'Model B',
		'efficiency.models.controls.model': 'Model',
		'efficiency.models.controls.baseline': 'Baseline',
		'efficiency.models.controls.comparedWith': 'Compared with',
		'efficiency.models.controls.window': 'Window',
		'efficiency.models.mode.models': 'Compare two models',
		'efficiency.models.mode.periods': 'One model, two periods',
		'efficiency.models.mode.harnesses': 'One model, two harnesses',
		'efficiency.models.controls.harnessA': 'Harness A',
		'efficiency.models.controls.harnessB': 'Harness B',
	};
	for (const [key, value] of Object.entries(english)) {
		assert.equal(t(key), value, `English value for ${key}`);
	}

	mock.setLanguage('zh-cn');
	try {
		const chinese: Record<string, string> = {
			'efficiency.models.controls.mode': '\u6a21\u5f0f',
			'efficiency.models.controls.modelA': '\u6a21\u578b A',
			'efficiency.models.controls.modelB': '\u6a21\u578b B',
			'efficiency.models.controls.model': '\u6a21\u578b',
			'efficiency.models.controls.baseline': '\u57fa\u51c6\u65f6\u6bb5',
			'efficiency.models.controls.comparedWith': '\u5bf9\u6bd4\u65f6\u6bb5',
			'efficiency.models.controls.window': '\u65f6\u95f4\u7a97\u53e3',
			'efficiency.models.mode.models': '\u5bf9\u6bd4\u4e24\u4e2a\u6a21\u578b',
			'efficiency.models.mode.periods': '\u5355\u4e2a\u6a21\u578b\uff0c\u4e24\u4e2a\u65f6\u6bb5',
			'efficiency.models.mode.harnesses': '\u5355\u4e2a\u6a21\u578b\uff0c\u4e24\u79cd\u5de5\u5177',
			'efficiency.models.controls.harnessA': '\u5de5\u5177 A',
			'efficiency.models.controls.harnessB': '\u5de5\u5177 B',
		};
		for (const [key, value] of Object.entries(chinese)) {
			assert.equal(t(key), value, `zh-cn value for ${key}`);
		}
	} finally {
		mock.setLanguage('en');
	}
});

// Efficiency scope toolbar (issue #1965) — the time presets, resolution,
// drill-down and editor/vendor filters. Guards against raw keys surfacing in
// the toolbar, and against the zh-CN bundle drifting away from the English one.
test('l10n: efficiency scope toolbar labels resolve in English', () => {
	const expected: Record<string, string> = {
		'efficiency.scope.timeRangeGroup': 'Time range',
		'efficiency.range.last30d': '30 days',
		'efficiency.range.last12w': '12 weeks',
		'efficiency.range.last6m': '6 months',
		'efficiency.range.last1y': '1 year',
		'efficiency.resolution.label': 'Resolution',
		'efficiency.resolution.auto': 'Auto ({0})',
		'efficiency.resolution.daily': 'Daily',
		'efficiency.resolution.weekly': 'Weekly',
		'efficiency.resolution.monthly': 'Monthly',
		'efficiency.scope.editorLabel': 'Editor',
		'efficiency.scope.allEditors': 'All editors',
		'efficiency.scope.vendorLabel': 'Model vendor',
		'efficiency.scope.allVendors': 'All vendors',
		'efficiency.scope.back': '↩ Back',
		'efficiency.scope.backAria': 'Back to the previous range',
		'efficiency.scope.drillHintWeekly': 'Click a week on a chart, or choose one under “Selected period”, to see its details',
		'efficiency.scope.drillHintMonthly': 'Click a month on a chart, or choose one under “Selected period”, to see its details',
		'efficiency.scope.announce': 'Showing {0}.',
		'efficiency.scope.behaviorGap': '⚠️ Session-derived metrics (active minutes, retry rate, apply rate, skills) are only collected for the last {0} weeks, so earlier buckets in this range show gaps rather than zeros.',
		'efficiency.scope.editorScoped': 'Scoped to {0}. Sessions whose editor could not be determined are excluded from this view.',
		'efficiency.scope.noDataFor': 'No data for {0}',
		'efficiency.trends.bucketIntro': '{0} ratios over {1} ({2}).',
		'efficiency.trends.bucketsDaily': '{0} days',
		'efficiency.trends.bucketsWeekly': '{0} weeks',
		'efficiency.trends.bucketsMonthly': '{0} months',
		'efficiency.trends.badges': 'Badges compare the recent half of the window against the earlier half; green means the ratio moved in the efficient direction.',
		'efficiency.trends.partialDaily': 'The current day is partial.',
		'efficiency.trends.partialWeekly': 'The current week is partial.',
		'efficiency.trends.partialMonthly': 'The current month is partial.',
		'efficiency.loc.and': 'and',
		'efficiency.loc.notMeasured': 'Not measured.',
		'efficiency.loc.notMeasuredShort': 'Not measured',
		'efficiency.loc.noneMeasured': 'Lines changed are not recorded for {0}, so this cannot be computed.',
		'efficiency.loc.noneMeasuredGeneric': 'None of your editors record lines changed, so this cannot be computed.',
		'efficiency.loc.partial': 'Based on {0} only; lines changed are not measured for {1}.',
		'efficiency.loc.measuredNoChanges': 'No lines changed in the measured sessions for this period.',
		'efficiency.loc.valueBasis': '{0} lines over ~{1} of spend in the last 30 days.',
		'efficiency.loc.valueNeedsCost': 'Needs a non-zero estimated cost from editors that measure lines.',
		'efficiency.loc.combinedPrefix': 'Lines changed:',
	};
	for (const [key, english] of Object.entries(expected)) {
		assert.equal(t(key), english, `English value for ${key}`);
	}
});

test('l10n: efficiency scope toolbar labels resolve in zh-cn', () => {
	mock.setLanguage('zh-cn');
	try {
		const expected: Record<string, string> = {
			'efficiency.range.last30d': '30 天',
			'efficiency.range.last12w': '12 周',
			'efficiency.range.last6m': '6 个月',
			'efficiency.range.last1y': '1 年',
			'efficiency.resolution.label': '粒度',
			'efficiency.resolution.auto': '自动（{0}）',
			'efficiency.resolution.daily': '按天',
			'efficiency.resolution.weekly': '按周',
			'efficiency.resolution.monthly': '按月',
			'efficiency.scope.editorLabel': '编辑器',
			'efficiency.scope.allEditors': '所有编辑器',
			'efficiency.scope.vendorLabel': '模型厂商',
			'efficiency.scope.allVendors': '所有厂商',
			'efficiency.scope.back': '↩ 返回',
			'efficiency.scope.backAria': '返回上一个范围',
			'efficiency.scope.announce': '当前显示：{0}。',
			'efficiency.scope.timeRangeGroup': '时间范围',
			'efficiency.scope.drillHintWeekly': '点击图表中的某一周或在“所选周期”中选择，可查看其详情',
			'efficiency.scope.drillHintMonthly': '点击图表中的某一月或在“所选周期”中选择，可查看其详情',
			'efficiency.scope.behaviorGap': '⚠️ 会话派生指标（活跃分钟数、重试率、应用率、技能）仅收集最近 {0} 周的数据，因此该范围内较早的分桶显示为缺口而非零值。',
			'efficiency.scope.editorScoped': '已限定为 {0}。无法确定所属编辑器的会话不计入此视图。',
			'efficiency.scope.noDataFor': '{0}（无数据）',
			'efficiency.trends.bucketIntro': '{1}的{0}比率（{2}）。',
			'efficiency.trends.bucketsDaily': '{0} 天',
			'efficiency.trends.bucketsWeekly': '{0} 周',
			'efficiency.trends.bucketsMonthly': '{0} 个月',
			'efficiency.trends.badges': '徽章将窗口的近半段与前半段进行比较；绿色表示比率朝更高效的方向变化。',
			'efficiency.trends.partialDaily': '当前这一天尚未结束。',
			'efficiency.trends.partialWeekly': '当前这一周尚未结束。',
			'efficiency.trends.partialMonthly': '当前这一月尚未结束。',
			'efficiency.loc.and': '和',
			'efficiency.loc.notMeasured': '未测量。',
			'efficiency.loc.notMeasuredShort': '未测量',
			'efficiency.loc.noneMeasured': '{0} 不记录更改行数，因此无法计算。',
			'efficiency.loc.noneMeasuredGeneric': '您使用的编辑器均不记录更改行数，因此无法计算。',
			'efficiency.loc.partial': '仅基于 {0}；{1} 不测量更改行数。',
			'efficiency.loc.measuredNoChanges': '此期间已测量的会话中没有更改行数。',
			'efficiency.loc.valueBasis': '最近 30 天内，约 {1} 的花费对应 {0} 行。',
			'efficiency.loc.valueNeedsCost': '需要来自测量行数的编辑器的非零估算成本。',
			'efficiency.loc.combinedPrefix': '更改行数：',
		};
		for (const [key, chinese] of Object.entries(expected)) {
			assert.equal(t(key), chinese, `zh-cn value for ${key}`);
		}
	} finally {
		mock.setLanguage('en');
	}
});

test('l10n: efficiency placeholder templates keep their {0} slot for localizeFormat', () => {
	for (const key of ['efficiency.resolution.auto', 'efficiency.scope.announce', 'efficiency.scope.behaviorGap', 'efficiency.scope.editorScoped', 'efficiency.scope.noDataFor', 'efficiency.trends.bucketsDaily', 'efficiency.trends.bucketsWeekly', 'efficiency.trends.bucketsMonthly']) {
		assert.ok(t(key).includes('{0}'), `${key} must carry a {0} placeholder`);
	}
	// The trends intro fills three slots — resolution, range and bucket count.
	for (const slot of ['{0}', '{1}', '{2}']) {
		assert.ok(t('efficiency.trends.bucketIntro').includes(slot), `efficiency.trends.bucketIntro must carry a ${slot} placeholder`);
	}
});

// Efficiency Models tab section labels, and the toolbar drill picker they outlived.
test('l10n: efficiency Models section labels resolve in English and zh-CN', () => {
	const en: Record<string, string> = {
		'efficiency.models.filtersNote': 'These filters apply to both the comparison and the drift chart below.',
		'efficiency.models.headToHead.title': 'Head-to-head comparison',
		'efficiency.models.headToHead.note': 'Compared over the periods you pick in this section. The time range under Drift over time does not change it.',
		'efficiency.models.drift.title': 'Drift over time',
		'efficiency.models.drift.note': "{0} values for each side's model over {1}, so a model getting better — or quietly getting worse — is visible. Gaps are buckets where the model was not used. This range only drives this chart and its selected period; the head-to-head comparison above keeps its own window pickers.",
	};
	for (const [key, english] of Object.entries(en)) {
		assert.equal(t(key), english, `en value for ${key}`);
	}
	mock.setLanguage('zh-cn');
	try {
		const zh: Record<string, string> = {
			'efficiency.models.filtersNote': '这些筛选条件同时作用于下方的对比和漂移图。',
			'efficiency.models.headToHead.title': '正面对比',
			'efficiency.models.headToHead.note': '按你在本节选择的时段进行对比。“随时间的漂移”下的时间范围不会改变它。',
			'efficiency.models.drift.title': '随时间的漂移',
			'efficiency.models.drift.note': '{1}内双方模型的{0}数值，便于看出模型是在变好，还是在悄悄变差。空缺表示该模型在对应时间段内未被使用。此范围只影响这张图表及其所选周期；上方的正面对比保留各自的时间窗口选择器。',
		};
		for (const [key, chinese] of Object.entries(zh)) {
			assert.equal(t(key), chinese, `zh-cn value for ${key}`);
		}
	} finally {
		mock.setLanguage('en');
	}
});

test('l10n: the efficiency hint names the Selected period control by its label, in both languages', () => {
	assert.ok(t('efficiency.scope.drillHintWeekly').includes(t('efficiency.detail.pickerLabel')));
	assert.ok(t('efficiency.scope.drillHintMonthly').includes(t('efficiency.detail.pickerLabel')));
	mock.setLanguage('zh-cn');
	try {
		assert.ok(t('efficiency.scope.drillHintWeekly').includes(t('efficiency.detail.pickerLabel')));
		assert.ok(t('efficiency.scope.drillHintMonthly').includes(t('efficiency.detail.pickerLabel')));
	} finally {
		mock.setLanguage('en');
	}
});

// Efficiency selected-period drill-down (issue #1974).
test('l10n: efficiency selected-period drill-down strings resolve in English and zh-CN', () => {
	const en: Record<string, string> = {
		'efficiency.detail.pickerLabel': 'Selected period',
		'efficiency.detail.showDays': 'Show the days in this period',
		'efficiency.detail.down': 'down {0}%',
		'efficiency.detail.unavailable.few-edit-turns': 'Too few edit turns for a reliable rate.',
		'efficiency.detail.models.lowSample': 'Below the sample floor of {0} session equivalents: ratios are hidden rather than shown unreliable.',
		'efficiency.context.viewTrend': 'View trend',
		'efficiency.context.viewModel': 'View in Models',
	};
	for (const [key, english] of Object.entries(en)) {
		assert.equal(t(key), english, `en value for ${key}`);
	}
	mock.setLanguage('zh-cn');
	try {
		assert.equal(t('efficiency.detail.pickerLabel'), '所选周期');
		assert.equal(t('efficiency.detail.showDays'), '显示该周期内的每一天');
		assert.equal(t('efficiency.context.viewTrend'), '查看趋势');
		assert.equal(t('efficiency.context.viewModel'), '在模型中查看');
	} finally {
		mock.setLanguage('en');
	}
});

test('l10n: efficiency Skills tab label resolves in English and zh-cn', () => {
	assert.equal(t('efficiency.tab.skills'), '🛠️ Skills');
	mock.setLanguage('zh-cn');
	try {
		assert.equal(t('efficiency.tab.skills'), '🛠️ 技能');
	} finally {
		mock.setLanguage('en');
	}
});

test('l10n: efficiency Compare tab strings resolve in English and zh-cn, with placeholders kept', () => {
	assert.equal(t('efficiency.tab.compare'), '⚖️ Compare');
	assert.equal(t('efficiency.compare.notMeasured'), 'Not measured');
	assert.equal(t('efficiency.compare.kind.desktop'), 'Desktop app');
	assert.equal(t('efficiency.compare.noLinesChanged'), 'No lines changed');
	assert.notEqual(t('efficiency.compare.noLinesChanged'), t('efficiency.compare.notMeasured'));
	assert.equal(
		t('efficiency.compare.linesScope', 'Copilot CLI', 'Claude Desktop'),
		'Cost per 1K lines covers only the editors that record lines changed: Copilot CLI. Not measured, and left out of it: Claude Desktop.',
	);
	mock.setLanguage('zh-cn');
	try {
		assert.equal(t('efficiency.tab.compare'), '⚖️ 对比');
		assert.equal(t('efficiency.compare.notMeasured'), '未测量');
		assert.equal(t('efficiency.compare.noLinesChanged'), '无变更行');
		assert.match(t('efficiency.compare.linesScope', 'Copilot CLI', 'Claude Desktop'), /Copilot CLI.*Claude Desktop/);
		assert.equal(t('efficiency.compare.kind.cli'), '命令行');
	} finally {
		mock.setLanguage('en');
	}
});
