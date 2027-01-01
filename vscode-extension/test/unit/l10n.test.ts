import test from 'node:test';
import * as assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import * as vscode from 'vscode';
import { t } from '../../src/l10n';
import { ENGLISH_BUNDLE, resolvedLocale } from '../../src/l10nCore';
import { INSIGHT_CATALOG, evaluateInsights } from '../../../src/insightsEngine';
import { insightFixtureContexts } from './fixtures/insightContexts';
import { WHATS_NEW_RELEASES } from '../../src/whatsNew/catalog';

const mock = (vscode as any).__mock;

// Tests for only the Efficiency view go in l10nEfficiency.test.ts; tests spanning views stay here.

test('l10n: Corrections actions, sampling and failure feedback resolve in English and zh-cn', () => {
	try {
		mock.setLanguage('en');
		assert.equal(t('usage.corrections.ask'), 'Discuss improvements in Copilot');
		assert.equal(t('usage.corrections.filteredStatus', 1, 2, 'Tool errors'), 'Showing 1 of 2 listed correction moments — filtered by Tool errors');
		assert.match(t('usage.corrections.copyFailed'), /Could not copy.*Try again/);
		mock.setLanguage('zh-cn');
		assert.equal(t('usage.corrections.ask'), '在 Copilot 中讨论改进');
		assert.equal(t('usage.corrections.filteredStatus', 1, 2, '工具错误'), '显示 2 个已列出的纠正时刻中的 1 个 — 筛选条件：工具错误');
		assert.match(t('usage.corrections.copyFailed'), /无法复制.*重试/);
		assert.match(t('usage.corrections.empty'), /并不意味着/);
	} finally {
		mock.setLanguage('en');
	}
});

test('l10n: Copilot Fusion view labels resolve in English and zh-cn', () => {
	const translations = [
		['logviewer.hydrafusion.title', 'Copilot Fusion Routing', 'Copilot Fusion 路由'],
		['logviewer.hydrafusion.intro',
			'Copilot Fusion answers one prompt with several models — drafting, reviewing and escalating — then hands back a single answer and a single credit figure. The chat above shows that answer; this section shows the legs behind it, reconstructed from the routing decisions the CLI records for its own resume and rewind.',
			'Copilot Fusion 使用多个模型回答一个提示词，完成起草、评审和升级处理，然后返回一个答案和一个积分数值。上方的聊天显示该答案；本节根据 CLI 为恢复和回退会话而记录的路由决策，还原答案背后的各个环节。'],
		['usage.sessions.fusion.label', 'Copilot Fusion', 'Copilot Fusion'],
		['usage.sessions.fusion.filterTooltip', 'Show only sessions that used Copilot Fusion', '仅显示使用了 Copilot Fusion 的会话'],
		['usage.sessions.fusion.badgeTooltip', 'This session used Copilot Fusion', '此会话使用了 Copilot Fusion'],
	];
	try {
		for (const [language, column] of [['en', 1], ['zh-cn', 2]] as const) {
			mock.setLanguage(language);
			for (const entry of translations) {
				assert.equal(t(entry[0]), entry[column]);
			}
		}
	} finally {
		mock.setLanguage('en');
	}
});

test('l10n: Billing tab gap ledger strings resolve in English and zh-cn', () => {
	try {
		mock.setLanguage('en');
		assert.equal(t('usage.billing.ledger.title'), 'Daily gap ledger');
		assert.equal(t('usage.billing.ledger.col.unexplained'), 'Unexplained');
		assert.equal(t('usage.billing.ledger.readings', 3, 'Dec 21, 2026'), '3 quota readings, the last on Dec 21, 2026.');
		assert.equal(t('usage.billing.ledger.summary', 'December 2026', '1,000', '750', '75', '250'),
			'December 2026: a gap of 1,000 credits, of which GitHub reported 750 (75%) for code review, agent sessions and AI scans; 250 credits unexplained.');
		assert.match(t('usage.billing.ledger.empty'), /credit-ledger command once a day/);
		assert.equal(t('usage.billing.ledger.month.current'), 'This month');
		assert.equal(t('usage.billing.ledger.month.previous'), 'Previous month');
		assert.match(t('usage.billing.ledger.noMonthData', 'November 2026'), /^No ledger days for November 2026\..*--days 60/);
		mock.setLanguage('zh-cn');
		assert.equal(t('usage.billing.ledger.title'), '每日差额账本');
		assert.equal(t('usage.billing.ledger.col.unexplained'), '无法解释');
		assert.equal(t('usage.billing.ledger.spanDays', 2), '2 天');
		assert.equal(t('usage.billing.ledger.month.previous'), '上个月');
		assert.equal(t('usage.billing.ledger.summary', '2026年12月', '1,000', '750', '75', '250'), '2026年12月：差额 1,000 积分，其中 GitHub 为代码审查、代理会话和 AI 扫描报告了 750（75%）；250 积分无法解释。');
	} finally {
		mock.setLanguage('en');
	}
});

// The shim's default l10n.t returns the raw key — exactly what real VS Code
// does for key-based calls on the default (English) display language.

test('l10n: VS Code-provided bundle translation takes precedence', () => {
	mock.setL10nBundle({ 'statusBar.loadingText': 'Chargement…' });
	assert.equal(t('statusBar.loadingText'), 'Chargement…');
	mock.setL10nBundle(null);
});

test('l10n: VS Code bundle args are passed through', () => {
	mock.setL10nBundle({ 'statusBar.analyzingLogs': 'Analyse: {0}%' });
	assert.equal(t('statusBar.analyzingLogs', '42'), 'Analyse: 42%');
	mock.setL10nBundle(null);
});

test('l10n: resolves English from the inlined package.nls.json when VS Code returns the raw key', () => {
	const value = t('statusBar.loadingText');
	assert.notEqual(value, 'statusBar.loadingText');
	assert.ok(value.includes('AI Fluency'), `expected English text, got: ${value}`);
});

test('l10n: inlined fallback formats {0} placeholders', () => {
	assert.equal(t('statusBar.analyzingLogs', '42'), '$(loading~spin) Analyzing Logs: 42%');
});

test('l10n: resolves zh-cn strings when the display language is zh-cn', () => {
	mock.setLanguage('zh-cn');
	assert.equal(t('nav.btnRefresh'), '刷新');
	mock.setLanguage('en');
});

test('l10n: missing-instructions insight is tool-neutral in English and zh-cn', () => {
	const enOne = "1 active workspace (repo) uses other AI tools but has no shared agent instructions file (`AGENTS.md`, `CLAUDE.md` or `.github/copilot-instructions.md`). `AGENTS.md` is the open standard read by most coding agents, including Copilot; adding one gives them project-specific context, reducing back-and-forth and improving response quality.";
	const enOther = "2 active workspaces (a, b) use other AI tools but have no shared agent instructions file (`AGENTS.md`, `CLAUDE.md` or `.github/copilot-instructions.md`). `AGENTS.md` is the open standard read by most coding agents, including Copilot; adding one gives them project-specific context, reducing back-and-forth and improving response quality.";
	const zhOne = '有 1 个活跃工作区（repo）使用了其他 AI 工具，但没有共享的智能体说明文件（`AGENTS.md`、`CLAUDE.md` 或 `.github/copilot-instructions.md`）。`AGENTS.md` 是大多数编码智能体（包括 Copilot）都支持的开放标准，添加后可提供项目专属上下文，减少反复沟通并提升回答质量。';
	const zhOther = '有 2 个活跃工作区（a, b）使用了其他 AI 工具，但没有共享的智能体说明文件（`AGENTS.md`、`CLAUDE.md` 或 `.github/copilot-instructions.md`）。`AGENTS.md` 是大多数编码智能体（包括 Copilot）都支持的开放标准，添加后可提供项目专属上下文，减少反复沟通并提升回答质量。';
	assert.equal(t('insight.missingInstructions.title'), '🗒️ Add an AGENTS.md to your repos');
	assert.equal(t('insight.missingInstructions.body.one', 1, 'repo', ''), enOne);
	assert.equal(t('insight.missingInstructions.body.other', 2, 'a, b', ''), enOther);
	mock.setLanguage('zh-cn');
	assert.equal(t('insight.missingInstructions.title'), '🗒️ 为你的仓库添加 AGENTS.md');
	assert.equal(t('insight.missingInstructions.body.one', 1, 'repo', ''), zhOne);
	assert.equal(t('insight.missingInstructions.body.other', 2, 'a, b', ''), zhOther);
	mock.setLanguage('en');
});

test('l10n: paged curation table controls resolve in English and zh-cn', () => {
	assert.equal(t('dataTable.previous'), 'Previous');
	assert.equal(t('dataTable.next'), 'Next');
	assert.equal(t('dataTable.page', 2, 3, 11, 20, 25), 'Page 2 of 3 · Showing 11–20 of 25');
	assert.equal(t('dataTable.showing', 1, 10, 10), 'Showing 1–10 of 10');
	assert.equal(t('dataTable.sortBy', 'Server'), 'Sort by Server');
	assert.equal(t('dataTable.sortedAscending'), 'Sorted ascending');
	assert.equal(t('dataTable.sortedDescending'), 'Sorted descending');
	assert.equal(t('dataTable.announcement.sort', 'Server', 'Sorted ascending'), 'Server: Sorted ascending');
	assert.equal(t('dataTable.noRows'), 'No rows to display.');
	mock.setLanguage('zh-cn');
	try {
		assert.equal(t('dataTable.previous'), '上一页');
		assert.equal(t('dataTable.next'), '下一页');
		assert.equal(t('dataTable.page', 2, 3, 11, 20, 25), '第 2/3 页 · 显示 11–20 条，共 25 条');
		assert.equal(t('dataTable.showing', 1, 10, 10), '显示 1–10 条，共 10 条');
		assert.equal(t('dataTable.sortBy', 'Server'), '按Server排序');
		assert.equal(t('dataTable.sortedAscending'), '当前按升序排列');
		assert.equal(t('dataTable.sortedDescending'), '当前按降序排列');
		assert.equal(t('dataTable.announcement.sort', '服务器', '当前按升序排列'), '服务器：当前按升序排列');
		assert.equal(t('dataTable.noRows'), '没有可显示的行。');
	} finally {
		mock.setLanguage('en');
	}
});

test('l10n: customization files table controls resolve in English and zh-cn', () => {
	const translations: Array<[string, string, string]> = [
		['usage.customization.column.workspace', '📂 Workspace', '📂 工作区'],
		['usage.customization.column.sessions', 'Sessions', '会话'],
		['usage.customization.column.interactions', 'Interactions', '交互'],
		['usage.customization.aria.table', 'Copilot customization files by workspace', '按工作区列出的 Copilot 自定义文件'],
		['usage.customization.filter.noCustomizationOnly', 'Only workspaces without customization files', '仅显示没有自定义文件的工作区'],
		['usage.customization.status.fresh', "Present and fresh", "存在且最新"],
		['usage.customization.status.stale', "Present but stale", "存在但已过时"],
		['usage.customization.status.missing', "Missing", "缺失"],
		['usage.customization.status.unknown', "Status unknown", "状态未知"],
		['usage.customization.status.error', "Error", "错误"],
		['usage.customization.badge.noCustomization', "No customization files", "没有自定义文件"],
		['badge.preview.title', 'Chart preview', '图表预览'],
		['badge.preview.chartLabel', 'Daily tokens over the last {0} days', '最近 {0} 天的每日令牌数'],
		['badge.preview.summary', 'Last {0} days · {1} tokens · {2} sessions', '最近 {0} 天 · {1} 个令牌 · {2} 次会话'],
		['badge.range.label', 'History', '历史范围'],
		['badge.range.days', '{0} days', '{0} 天'],
		['usage.customization.legend.fresh', "= Present & Fresh", "= 存在且最新"],
		['usage.customization.legend.stale', "= Present but Stale", "= 存在但已过时"],
		['usage.customization.legend.missing', "= Missing", "= 缺失"],
		['usage.customization.title', "Copilot Customization Files", "Copilot 自定义文件"],
		['usage.customization.emptySubtitle', "Showing workspace customization status for active workspaces", "显示活跃工作区的自定义状态"],
		['usage.customization.empty', "No workspaces with customization files detected in the last 30 days.", "过去 30 天内未检测到包含自定义文件的工作区。"],
		['usage.customization.summary.allGood', "All workspaces have up-to-date customizations.", "所有工作区的自定义文件均为最新。"],
	];
	for (const [key, english] of translations) {
		assert.equal(t(key), english);
	}
	assert.equal(t('usage.customization.summary', 26), 'Showing 26 workspace(s) with Copilot activity in the last 30 days.');
	assert.equal(t('usage.customization.summary.issues', 6), '6 workspace(s) have no customization files.');
	mock.setLanguage('zh-cn');
	try {
		for (const [key, , chinese] of translations) {
			assert.equal(t(key), chinese);
		}
		assert.equal(t('usage.customization.summary', 26), '显示过去 30 天内有 Copilot 活动的 26 个工作区。');
		assert.equal(t('usage.customization.summary.issues', 6), '6 个工作区没有自定义文件。');
	} finally {
		mock.setLanguage('en');
	}
});

test('l10n: cost by task category strings resolve in English and zh-cn', () => {
	const translations: Array<[string, string, string]> = [
		['usage.taskCost.title', 'Cost by Task Category', '按任务类别的成本'],
		['usage.taskCost.col.category', 'Task', '任务'],
		['usage.taskCost.col.cost', 'Est. cost', '估算成本'],
		['usage.taskCost.col.costShare', 'Cost share', '成本占比'],
		['usage.taskCost.col.tokens', 'Tokens', 'Token'],
		['usage.taskCost.col.tokenShare', 'Token share', 'Token 占比'],
		['usage.taskCost.col.sessions', 'Sessions', '会话'],
		['usage.taskCost.col.sessions.title', 'Weighted: a session split 60/40 across two categories counts 0.6 and 0.4.', '加权：按 60/40 拆分到两个类别的会话分别计为 0.6 和 0.4。'],
		['usage.taskCost.col.costPerSession', 'Cost / session', '每会话成本'],
		['usage.taskCost.total', 'Total', '合计'],
		['usage.taskCost.empty', 'No classified sessions in this period.', '此期间没有已分类的会话。'],
	];
	for (const [key, english] of translations) {
		assert.equal(t(key), english, key);
	}
	assert.match(t('usage.taskCost.subtitle'), /exact Copilot billing/);
	assert.equal(t('usage.taskCost.gapNote', 'Delegation', '40%', '20%'), 'Delegation takes 40% of the cost but only 20% of the tokens: it runs on more expensive models.');
	mock.setLanguage('zh-cn');
	try {
		for (const [key, , chinese] of translations) {
			assert.equal(t(key), chinese, key);
		}
		assert.equal(t('usage.taskCost.gapNote', 'Delegation', '40%', '20%'), 'Delegation 占成本的 40%，但只占 token 的 20%：它运行在更昂贵的模型上。');
	} finally {
		mock.setLanguage('en');
	}
});

test('l10n: tool × period table strings resolve in English and zh-cn', () => {
	const translations: Array<[string, string, string]> = [
		['usage.toolPeriod.colTool', 'Tool', '工具'],
		['usage.toolPeriod.colServer', 'Server', '服务器'],
		['usage.toolPeriod.colToday', 'Today', '今天'],
		['usage.toolPeriod.colLast30', 'Last 30 Days', '最近 30 天'],
		['usage.toolPeriod.colPreviousMonth', 'Previous Month', '上月'],
		['usage.toolPeriod.totalToolCalls', 'Total tool calls', '工具调用总数'],
		['usage.toolPeriod.totalMcpCalls', 'Total MCP calls', 'MCP 调用总数'],
		['usage.toolPeriod.byServer', 'By Server', '按服务器'],
		['usage.toolPeriod.byTool', 'By Tool', '按工具'],
		['usage.toolPeriod.mcpViewAria', 'MCP breakdown', 'MCP 细分'],
		['usage.toolPeriod.emptyTools', 'No tools used yet', '尚未使用任何工具'],
		['usage.toolPeriod.emptyToolsHidden', 'No purposeful tools used yet (automatic tool calls are hidden)', '尚未使用任何有目的的工具（已隐藏自动工具调用）'],
		['usage.toolPeriod.emptyMcp', 'No MCP tools used yet', '尚未使用任何 MCP 工具'],
		['usage.toolPeriod.autoBadge', 'auto', '自动'],
		['usage.toolPeriod.ariaToolUsage', 'Tool usage by period', '按时间段的工具使用情况'],
		['usage.toolPeriod.ariaMcpServers', 'MCP calls by server and period', '按服务器和时间段的 MCP 调用'],
		['usage.toolPeriod.ariaMcpTools', 'MCP calls by tool and period', '按工具和时间段的 MCP 调用'],
		['usage.toolPeriod.autoBadgeTitle', 'Automatic tool — Copilot uses this internally and it does not count toward fluency scoring', '自动工具 — Copilot 在内部使用，不计入熟练度评分'],
	];
	for (const [key, english] of translations) {
		assert.equal(t(key), english, key);
	}
	mock.setLanguage('zh-cn');
	try {
		for (const [key, , chinese] of translations) {
			assert.equal(t(key), chinese, key);
		}
	} finally {
		mock.setLanguage('en');
	}
});

test('l10n: skill suggestion UI strings resolve in English and zh-cn', () => {
	const translations: Array<[string, string, string]> = [
		["usage.skillSuggestions.title", "Skill Suggestions ({0})", "技能建议（{0}）"],
		["usage.skillSuggestions.subtitle", "Tasks you keep prompting for across sessions (first prompt per session, {0} sessions scanned). A repeated task is a good candidate for a reusable skill, prompt file, or custom agent.", "你在多个会话中反复提出的任务（取每个会话的第一条提示，共扫描 {0} 个会话）。重复的任务很适合做成可复用的技能、提示文件或自定义智能体。"],
		["usage.skillSuggestions.repeated", "{0}× repeated", "重复 {0} 次"],
		["usage.skillSuggestions.sessions", "Sessions ({0})", "会话（{0}）"],
		["usage.skillSuggestions.createSkill", "🤖 Create skill with Copilot", "🤖 用 Copilot 创建技能"],
		["usage.skillSuggestions.createSkillTooltip", "Draft a Copilot Chat prompt that turns this task into a reusable skill. The prompt is not sent until you review it.", "起草一条 Copilot Chat 提示，将此任务做成可复用的技能。提示在你检查之前不会发送。"],
		["usage.skillSuggestions.copyPrompt", "📋 Copy prompt", "📋 复制提示"],
		["usage.skillSuggestions.copyPromptTooltip", "Copy the skill prompt to paste into Copilot Chat in another workspace", "复制技能提示，以便粘贴到其他工作区的 Copilot Chat 中"],
		["usage.skillSuggestions.copied", "✅ Copied!", "✅ 已复制！"],
		["usage.skillSuggestions.target.workspace", "Target: workspace skill in {0}", "目标：{0} 中的工作区技能"],
		["usage.skillSuggestions.target.user", "Target: user-level skill (not tied to exactly one repository)", "目标：用户级技能（不只属于一个仓库）"],
		["usage.skillSuggestions.openRepoFirst", "⚠️ Open \"{0}\" in VS Code first, then paste this prompt into Copilot Chat:", "⚠️ 请先在 VS Code 中打开“{0}”，然后将此提示粘贴到 Copilot Chat："],
		["usage.skillSuggestions.column.session", "Session", "会话"],
		["usage.skillSuggestions.column.date", "Date", "日期"],
		["usage.skillSuggestions.column.repository", "Repository", "仓库"],
		["usage.skillSuggestions.column.actions", "Actions", "操作"],
		["usage.skillSuggestions.openSession", "Open", "打开"],
		["usage.skillSuggestions.openSessionTooltip", "Open this session in the session viewer", "在会话查看器中打开此会话"],
		["usage.skillSuggestions.sessionsTableLabel", "Sessions for this suggestion", "此建议的会话"],
		["usage.skillSuggestions.pagerLabel", "Skill suggestion pages", "技能建议分页"],
		["usage.scheduledAutomations.failedRuns.title", "Failed runs ({0}) — {1} tokens, {2}", "失败的运行（{0}）— {1} 个令牌，{2}"],
		["usage.scheduledAutomations.failedRuns.subtitle", "Recent scheduled runs that failed, with the session each one started and what it cost. Open a session to see where the run went wrong.", "最近失败的计划运行，以及每次运行启动的会话及其成本。打开会话即可查看运行在哪里出错。"],
		["usage.scheduledAutomations.failedRuns.tableLabel", "Failed scheduled runs", "失败的计划运行"],
		["usage.scheduledAutomations.failedRuns.column.run", "Run", "运行"],
		["usage.scheduledAutomations.failedRuns.column.tokens", "Tokens", "令牌"],
		["usage.scheduledAutomations.failedRuns.column.cost", "Cost", "成本"],
		["usage.scheduledAutomations.title", "Scheduled automations ({0})", "计划自动化（{0}）"],
		["usage.scheduledAutomations.titleAtRisk", "Scheduled automations ({0}, {1} at risk)", "计划自动化（{0}，{1} 个有风险）"],
		["usage.scheduledAutomations.subtitle", "Claude Code scheduled tasks and GitHub Copilot automations configured on this machine. An enabled task with no run for {0} days is stale; one that failed most of its recent runs is failing. Their runs are left out of Skill Suggestions.", "在本机配置的 Claude Code 计划任务和 GitHub Copilot 自动化。已启用但 {0} 天内没有运行的任务为“已停滞”；最近多数运行失败的任务为“持续失败”。它们的运行不会出现在技能建议中。"],
		["usage.scheduledAutomations.tableLabel", "Scheduled automations", "计划自动化"],
		["usage.scheduledAutomations.column.name", "Automation", "自动化"],
		["usage.scheduledAutomations.column.platform", "Runs in", "运行于"],
		["usage.scheduledAutomations.column.repository", "Repository", "仓库"],
		["usage.scheduledAutomations.column.schedule", "Schedule", "计划"],
		["usage.scheduledAutomations.column.lastRun", "Last run", "上次运行"],
		["usage.scheduledAutomations.column.success", "Recent success", "最近成功率"],
		["usage.scheduledAutomations.column.health", "Status", "状态"],
		["usage.scheduledAutomations.platform.claude", "Claude Code", "Claude Code"],
		["usage.scheduledAutomations.platform.copilot", "GitHub Copilot", "GitHub Copilot"],
		["usage.scheduledAutomations.success", "{0}/{1} runs", "{0}/{1} 次"],
		["usage.scheduledAutomations.health.healthy", "✅ Healthy", "✅ 正常"],
		["usage.scheduledAutomations.health.stale", "⚠️ Stale", "⚠️ 已停滞"],
		["usage.scheduledAutomations.health.failing", "❌ Failing", "❌ 持续失败"],
		["usage.scheduledAutomations.health.disabled", "⏸ Disabled", "⏸ 已停用"],
		["usage.scheduledAutomations.health.one-off", "1× One-off", "1× 一次性"],
		["usage.scheduledAutomations.health.manual", "▶ Manual", "▶ 手动"],
		["usage.scheduledAutomations.health.never-run", "🕒 Not run yet", "🕒 尚未运行"],
		["insight.scheduledAutomationAtRisk.title", "⚠️ A scheduled automation needs attention", "⚠️ 有计划自动化需要处理"],
		["insight.scheduledAutomationAtRisk.body.one", "{0} scheduled automation stopped running: {1}. Unattended work that stops goes unnoticed — fix or retire it. (Stale means enabled with no run for {2} days.)", "{0} 个计划自动化已停止运行：{1}。无人值守的工作停止时很难被发现——请修复或停用它。（“已停滞”指已启用但 {2} 天内没有运行。）"],
		["insight.scheduledAutomationAtRisk.body.other", "{0} scheduled automations stopped running: {1}. Unattended work that stops goes unnoticed — fix or retire them. (Stale means enabled with no run for {2} days.)", "{0} 个计划自动化已停止运行：{1}。无人值守的工作停止时很难被发现——请修复或停用它们。（“已停滞”指已启用但 {2} 天内没有运行。）"],
		["insight.scheduledAutomationAtRisk.stale", "\"{0}\" has not run for {1} days", "“{0}”已有 {1} 天没有运行"],
		["insight.scheduledAutomationAtRisk.neverRan", "\"{0}\" has never run", "“{0}”从未运行"],
		["insight.scheduledAutomationFailing.title", "⚠️ A scheduled automation keeps failing", "⚠️ 有计划自动化持续失败"],
		["insight.scheduledAutomationFailing.body.one", "{1}. Each failed run still spends tokens without finishing the job — open its failed runs to see what went wrong, then fix or pause it.", "{1}。每次失败的运行仍会消耗令牌却没有完成任务——请打开失败的运行查看原因，然后修复或暂停它。"],
		["insight.scheduledAutomationFailing.body.other", "{0} scheduled automations keep failing: {1}. Each failed run still spends tokens without finishing the job — open the failed runs to see what went wrong, then fix or pause them.", "{0} 个计划自动化持续失败：{1}。每次失败的运行仍会消耗令牌却没有完成任务——请打开失败的运行查看原因，然后修复或暂停它们。"],
		["insight.scheduledAutomationFailing.task", "\"{0}\" failed {1} of its last {2} runs", "“{0}”最近 {2} 次运行中失败了 {1} 次"],
		["insight.scheduledAutomationFailing.taskCost", "\"{0}\" failed {1} of its last {2} runs, using {3} tokens (about ${4})", "“{0}”最近 {2} 次运行中失败了 {1} 次，消耗 {3} 个令牌（约 ${4}）"],
		["usage.skillSuggestions.scheduledExcluded", "⏰ Already on a schedule, so left out of these suggestions: {0}", "⏰ 已按计划运行，因此未列入这些建议：{0}"],
		["usage.skillSuggestions.spawnedExcluded", "🤖 {0} session(s) started by another session (an orchestrator's brief or a subagent's task) left out: their prompts were written by an agent, not typed by you.", "🤖 已排除 {0} 个由其他会话启动的会话（编排器的任务说明或子代理的任务）：这些提示由代理编写，而不是你输入的。"],
		["usage.skillSuggestions.scheduledTask", "{0} ({1} runs)", "{0}（{1} 次运行）"],
		["insight.scheduledTasksRunning.title", "⏰ You already run tasks on a schedule", "⏰ 你已经在按计划运行任务了"],
		["insight.scheduledTasksRunning.body.one", "{0} scheduled task ran {1} times in this period: {2}. Its runs are left out of Skill Suggestions, since they are already automated.", "在此期间，{0} 个计划任务共运行了 {1} 次：{2}。这些运行已经自动化，因此不会出现在技能建议中。"],
		["insight.scheduledTasksRunning.body.other", "{0} scheduled tasks ran {1} times in this period: {2}. Their runs are left out of Skill Suggestions, since they are already automated.", "在此期间，{0} 个计划任务共运行了 {1} 次：{2}。这些运行已经自动化，因此不会出现在技能建议中。"],
		["insight.scheduledTasksRunning.task.claude", "\"{0}\" (Claude Code, {1}×)", "“{0}”（Claude Code，{1} 次）"],
		["insight.scheduledTasksRunning.task.copilot", "\"{0}\" (GitHub Copilot automation, {1}×)", "“{0}”（GitHub Copilot 自动化，{1} 次）"],
		["insight.scheduledTasksRunning.more", "and {0} more", "另有 {0} 个"],
		["usage.skillSuggestions.column.editor", "Editor", "编辑器"],
		["usage.skillSuggestions.recurring.daily", "🔁 Recurs about daily ({0} days)", "🔁 大约每天重复（{0} 天）"],
		["usage.skillSuggestions.recurring.weekly", "🔁 Recurs about weekly ({0} days)", "🔁 大约每周重复（{0} 天）"],
		["usage.skillSuggestions.recurring.regular", "🔁 Recurs about every {0} days ({1} days)", "🔁 大约每 {0} 天重复（{1} 天）"],
		["usage.skillSuggestions.automate.intro", "This task comes back on a rhythm. Beyond making it a skill, automate it so it runs without you starting it:", "这个任务会定期出现。除了把它做成技能，还可以将其自动化，让它无需你手动启动就能运行："],
		["usage.skillSuggestions.automate.claude", "Claude Code: create a scheduled task (Scheduled in the Claude desktop app, or /schedule for a cloud routine) that runs the skill.", "Claude Code：创建一个运行该技能的计划任务（在 Claude 桌面应用的“Scheduled”中，或使用 /schedule 创建云端例程）。"],
		["usage.skillSuggestions.automate.copilot", "GitHub Copilot: set up an automation that runs the skill on a schedule.", "GitHub Copilot：设置一个按计划运行该技能的自动化（automation）。"],
		["usage.skillSuggestions.automate.other", "Other agents: run the agent's CLI non-interactively from a scheduled job (cron, Task Scheduler or a scheduled CI workflow).", "其他智能体：通过计划作业（cron、任务计划程序或定时 CI 工作流）以非交互方式运行该智能体的 CLI。"],
		["insight.repeatedTaskAutomationCandidate.title", "🔁 A repeated task comes back on a schedule — automate it", "🔁 一个重复任务会按固定节奏出现——把它自动化吧"],
		["insight.repeatedTaskAutomationCandidate.body", "You start the same task {0} (\"{1}\", on {2} different days). A skill saves re-explaining it, but a scheduled run saves starting it at all: use {3}. See Insights → Skill Suggestions.", "你{0}都会开始同一个任务（“{1}”，共 {2} 天）。技能能省去反复解释，而定时运行连手动启动都省了：可以使用{3}。详情请查看洞察 → 技能建议。"],
		["insight.repeatedTaskAutomationCandidate.cadence.daily", "about daily", "大约每天"],
		["insight.repeatedTaskAutomationCandidate.cadence.weekly", "about weekly", "大约每周"],
		["insight.repeatedTaskAutomationCandidate.cadence.regular", "about every {0} days", "大约每 {0} 天"],
		["insight.repeatedTaskAutomationCandidate.platform.claude", "Claude Code scheduled tasks", "Claude Code 计划任务"],
		["insight.repeatedTaskAutomationCandidate.platform.copilot", "GitHub Copilot automations", "GitHub Copilot 自动化"],
		["insight.repeatedTaskAutomationCandidate.platform.other", "a scheduled job that runs your agent's CLI", "运行智能体 CLI 的计划作业"],
		["insight.repeatedTaskAutomationCandidate.platformJoin", " or ", "或"],
	];
	for (const [key, english] of translations) {
		assert.equal(t(key), english, key);
	}
	assert.equal(t('usage.skillSuggestions.title', 7), 'Skill Suggestions (7)');
	assert.equal(t('usage.skillSuggestions.repeated', 3), '3× repeated');
	assert.equal(t('usage.skillSuggestions.openRepoFirst', 'app'), '⚠️ Open "app" in VS Code first, then paste this prompt into Copilot Chat:');
	mock.setLanguage('zh-cn');
	try {
		for (const [key, , chinese] of translations) {
			assert.equal(t(key), chinese, key);
		}
		assert.equal(t('usage.skillSuggestions.title', 7), '技能建议（7）');
		assert.equal(t('usage.skillSuggestions.repeated', 3), '重复 3 次');
	} finally {
		mock.setLanguage('en');
	}
});

test('l10n: optimization backlog UI strings resolve in English and zh-cn', () => {
	const translations: Array<[string, string, string]> = [
		["usage.optimization.title", "Optimization", "优化"],
		["usage.optimization.subtitle", "Reviewable changes proposed from your usage patterns. Preview the exact file edits first — applying writes only inside this workspace.", "根据你的使用模式提出的可审查变更。先预览将要修改的具体文件——应用只会写入当前工作区内的文件。"],
		["usage.optimization.empty", "Nothing actionable right now — no repeated tasks, unused tools or promotable memories found.", "暂时没有可操作的事项——没有发现重复任务、未使用的工具或可提升的记忆。"],
		["usage.optimization.kind.create-skill", "Create skill", "创建技能"],
		["usage.optimization.kind.remove-unused-mcp", "Remove unused MCP server", "移除未使用的 MCP 服务器"],
		["usage.optimization.kind.remove-unused-skill", "Disable unused skill", "停用未使用的技能"],
		["usage.optimization.kind.promote-memory", "Promote memories", "提升记忆"],
		["usage.optimization.preview", "Preview", "预览"],
		["usage.optimization.previewTooltip", "Show the planned file changes (dry run — nothing is written)", "显示计划的文件变更（试运行——不会写入任何内容）"],
		["usage.optimization.apply", "Apply…", "应用…"],
		["usage.optimization.applyTooltip", "Review the preview first, then write the changes inside this workspace", "先查看预览，再将变更写入当前工作区"],
		["usage.optimization.confirmApply", "Apply changes", "应用变更"],
		["usage.optimization.confirmHint", "Dry run passed — writing these changes now, inside this workspace only.", "试运行已通过——现在写入这些变更，仅限当前工作区内。"],
		["usage.optimization.plannedChanges", "Planned changes (dry run)", "计划的变更（试运行）"],
		["usage.optimization.dryRunSummary", "{0} change(s) would be written, {1} would be skipped.", "将写入 {0} 项变更，跳过 {1} 项。"],
		["usage.optimization.skippedList", "Skipped: {0}", "已跳过：{0}"],
		["usage.optimization.applied", "Applied {0} change(s). Review with git diff.", "已应用 {0} 项变更。请用 git diff 查看。"],
		["usage.optimization.applyRefused", "Not applied — {0} change(s) failed the safety checks: {1}", "未应用——{0} 项变更未通过安全检查：{1}"],
		["usage.optimization.notFound", "That item is no longer in the backlog. Refresh to see the current list.", "该事项已不在待办列表中。刷新以查看最新列表。"],
		["usage.optimization.error", "Could not plan this change: {0}", "无法规划此变更：{0}"],
		["usage.optimization.contentHidden", "File contents are hidden in this preview (enable \"Include prompt content in backlog previews\" to show them).", "此预览中隐藏了文件内容（启用“在待办预览中包含提示内容”可显示）。"],
		["config.optimizationBacklog.includePromptContent.description", "Show prompt-derived file contents in the Optimization backlog preview instead of redacted placeholders.", "在优化待办列表的预览中显示源自提示的文件内容，而不是已脱敏的占位符。"],
	];
	for (const [key, english] of translations) {
		assert.equal(t(key), english, key);
	}
	assert.equal(t('usage.optimization.dryRunSummary', 2, 1), '2 change(s) would be written, 1 would be skipped.');
	assert.equal(t('usage.optimization.applied', 3), 'Applied 3 change(s). Review with git diff.');
	mock.setLanguage('zh-cn');
	try {
		for (const [key, , chinese] of translations) {
			assert.equal(t(key), chinese, key);
		}
		assert.equal(t('usage.optimization.dryRunSummary', 2, 1), '将写入 2 项变更，跳过 1 项。');
	} finally {
		mock.setLanguage('en');
	}
});

test('l10n: tool curation UI strings resolve in English and zh-cn', () => {
	const translations: Array<[string, string, string]> = [
		['usage.toolCuration.column.server', 'Server', '服务器'],
		['usage.toolCuration.column.source', 'Source', '来源'],
		['usage.toolCuration.column.available', 'Tools Available', '可用工具'],
		['usage.toolCuration.column.used', 'Tools Used', '已使用工具'],
		['usage.toolCuration.column.overhead', 'Est. Overhead', '估算开销'],
		['usage.toolCuration.column.action', 'Action', '操作'],
		['usage.toolCuration.column.skill', 'Skill', '技能'],
		['usage.toolCuration.column.description', 'Description', '描述'],
		['usage.toolCuration.column.view', 'View', '查看'],
		['usage.toolCuration.column.tool', 'Tool', '工具'],
		['usage.toolCuration.aria.mcp', 'MCP servers', 'MCP 服务器'],
		['usage.toolCuration.aria.skills', 'Unused skills', '未使用的技能'],
		['usage.toolCuration.aria.builtin', 'Built-in VS Code tools', '内置 VS Code 工具'],
		['usage.toolCuration.source.plugin', 'Plugin: {0}', '插件：{0}'],
		['usage.toolCuration.source.workspaceGithub', 'Workspace (.github)', '工作区 (.github)'],
		['usage.toolCuration.source.workspaceClaude', 'Workspace (.claude)', '工作区 (.claude)'],
		['usage.toolCuration.source.workspaceAgents', 'Workspace (.agents)', '工作区 (.agents)'],
		['usage.toolCuration.source.user', 'User (~)', '用户 (~)'],
		['usage.toolCuration.source.extension', 'Extension', '扩展'],
		['usage.toolCuration.source.settings', 'Settings', '设置'],
		['usage.toolCuration.source.workspace', 'Workspace', '工作区'],
		['usage.toolCuration.source.workspaceVisualStudio', 'Workspace (VS)', '工作区 (VS)'],
		['usage.toolCuration.source.workspaceCursor', 'Workspace (Cursor)', '工作区 (Cursor)'],
		['usage.toolCuration.source.configFile', 'Config file', '配置文件'],
		['usage.toolCuration.action.open', 'open', '打开'],
		['usage.toolCuration.action.openFileTitle', 'Open {0}', '打开 {0}'],
		['usage.toolCuration.action.openExtensionsFor', 'Open Extensions view for {0}', '打开适用于 {0} 的扩展视图'],
		['usage.toolCuration.action.browseMcp', 'Browse MCP extensions in the marketplace', '在市场中浏览 MCP 扩展'],
		['usage.toolCuration.action.manageExtensionTitle', 'Open the Extensions view for {0} (disable or uninstall to reclaim prompt budget)', '打开 {0} 的扩展视图（禁用或卸载以回收提示词预算）'],
		['usage.toolCuration.action.manageExtension', 'Manage Extension', '管理扩展'],
		['usage.toolCuration.action.openToolPickerTitle', 'Open VS Code tool selection menu', '打开 VS Code 工具选择菜单'],
		['usage.toolCuration.action.changeTools', 'Change Tools', '更改工具'],
		['usage.toolCuration.action.definedInFiles', 'Defined in {0} config files', '定义于 {0} 个配置文件'],
		['usage.toolCuration.action.managePluginsTitle', 'Open Extensions view filtered to agent plugins', '打开按智能体插件筛选的扩展视图'],
		['usage.toolCuration.action.manage', 'manage', '管理'],
		['usage.toolCuration.action.viewSkill', 'View skill', '查看技能'],
		['usage.toolCuration.status.notConnected', 'not connected', '未连接'],
		['usage.toolCuration.summary.mcp', '🔌 MCP Servers in Last {0} Days ({1})', '🔌 MCP 服务器（最近 {0} 天）（{1}）'],
		['usage.toolCuration.filter.hideServersWithUsage', 'Hide servers with usage', '隐藏有使用记录的服务器'],
		['usage.toolCuration.summary.mcpCounts', '{0} with no usage · {1} with usage', '{0} 个无使用记录 · {1} 个有使用记录'],
		['usage.toolCuration.help.mcp', '💡 Open {0} to disable file-configured servers, or use <em>{1}</em> to disable or uninstall an MCP-providing extension. (VS Code does not expose per-server picker state to extensions, so servers you disabled in the chat tool picker may still appear here.)', '💡 打开 {0} 以禁用由文件配置的服务器，或使用 <em>{1}</em> 禁用或卸载提供 MCP 的扩展。（VS Code 不会向扩展公开每个服务器的工具选择器状态，因此你在聊天工具选择器中禁用的服务器仍可能显示在此处。）'],
		['usage.toolCuration.summary.unusedSkills', '📚 Unused Skills ({0})', '📚 未使用的技能（{0}）'],
		['usage.toolCuration.help.unusedSkills', '💡 Est. overhead is per agent interaction. For plugin skills, click <em>{0}</em> to open the agent plugins view where you can uninstall the plugin. For workspace skills, update the description or remove the SKILL.md.', '💡 估算开销按每次智能体交互计算。对于插件技能，点击 <em>{0}</em> 打开智能体插件视图并卸载插件。对于工作区技能，请更新说明或移除 SKILL.md。'],
		['usage.toolCuration.summary.builtin', '🔧 Built-in VS Code Tools ({0}) — {1} tokens overhead, not actionable', '🔧 内置 VS Code 工具（{0}）— {1} 个令牌开销，不可操作'],
		['usage.toolCuration.help.builtin', '💡 These tools are provided by VS Code itself and cannot be disabled. They are excluded from the actionable overhead total above.', '💡 这些工具由 VS Code 自身提供，无法禁用。它们不计入上方可操作的开销总量。'],
	];
	for (const [key, english, chinese] of translations) {
		assert.equal(t(key), english, `${key} English`);
	}
	mock.setLanguage('zh-cn');
	try {
		for (const [key, , chinese] of translations) {
			assert.equal(t(key), chinese, `${key} zh-cn`);
		}
		assert.equal(t('usage.toolCuration.source.plugin', 'demo'), '插件：demo');
		assert.equal(t('usage.toolCuration.summary.mcp', 30, 3), '🔌 MCP 服务器（最近 30 天）（3）');
	} finally {
		mock.setLanguage('en');
	}
});

test('l10n: AI Readiness command and navigation labels resolve in both languages', () => {
	assert.equal(t('command.showReadiness.title'), 'Show AI Readiness (Usage Analysis)');
	assert.equal(t('usage.tab.readiness'), 'AI Readiness');
	assert.equal(t('readiness.loading'), 'Scanning repository controls…');
	assert.equal(t('readiness.refreshing'), 'Showing the last scan while a fresh one runs…');
	assert.equal(t('readiness.scanFailed'), 'Could not scan repository readiness. Check the AI Engineering Fluency output for details, then try Refresh.');
	assert.equal(t('whatsNew.release.0.18.1.headline'), 'A maintenance release: friendly tool names, localization groundwork, and a Mistral Vibe cost-attribution fix. No new screens.');
	assert.equal(t('whatsNew.release.0.18.2.headline'), 'See which repository controls are in place, and which still need evidence, in the new AI Readiness tab.');
	assert.equal(t('whatsNew.release.0.18.3.headline'), 'A maintenance release: the AI Readiness tab now collapses each repository to one row and can draft a Copilot Chat prompt for the controls you pick, plus friendlier MCP tool names. No new screens.');
	assert.equal(t('whatsNew.release.0.19.2.headline'), 'A maintenance release: Badge Setup now previews your fluency chart with a 30/90-day range and guides you to install the badge app before syncing. No new screens.');
	assert.equal(t('whatsNew.release.0.20.0.headline'), 'AI Readiness shows the full stage ladder, the Chart view can filter by editor, and companion extensions can open session logs.');
	assert.equal(t('whatsNew.release.0.21.0.headline'), 'See how your scheduled automations are doing and what their failed runs cost, find the files agents keep re-reading in the Repository Heatmap, and keep usage of deleted session logs in your totals.');
	assert.equal(t('whatsNew.feature.usage.scheduled-automations.title'), 'Scheduled automations');
	assert.equal(t('whatsNew.feature.usage.readiness-tab.title'), 'AI Readiness');
	assert.equal(t('whatsNew.feature.usage.readiness-tab.description'), "In Usage Analysis, scan each repository's delivery and governance controls to see what blocks its next stage and what could not be checked. Separate from your personal Fluency Score.");
	assert.equal(t('whatsNew.release.0.19.0.headline'), "Usage Analysis is now organized into Usage, Workspace, GitHub and Coaching groups, with banded sections, official editor logos in the Chart view and Copilot budget for every signed-in GitHub account.");
	assert.equal(t('whatsNew.feature.usage.group-tabs.title'), "Grouped tabs");
	assert.equal(t('whatsNew.feature.usage.group-tabs.description'), "The ten Usage Analysis tabs now sit under four group tabs (Usage, Workspace, GitHub, Coaching), and My Activity is split into Overview, Spend & models and Context bands.");
	mock.setLanguage('zh-cn');
	try {
		assert.equal(t('command.showReadiness.title'), '显示 AI 就绪度（使用分析）');
		assert.equal(t('usage.tab.readiness'), 'AI 就绪度');
		assert.equal(t('readiness.loading'), '正在扫描仓库控制措施…');
		assert.equal(t('readiness.refreshing'), '正在显示上次扫描结果，同时重新扫描…');
		assert.equal(t('readiness.scanFailed'), '无法扫描仓库就绪度。请查看 AI 工程熟练度输出中的详细信息，然后重试刷新。');
		assert.equal(t('whatsNew.release.0.18.1.headline'), '一个维护版本：友好的工具名称、本地化基础工作，以及一个 Mistral Vibe 成本归因修复。没有新增界面。');
		assert.equal(t('whatsNew.release.0.18.2.headline'), '在新的 AI 就绪度标签页中，查看仓库已具备的控制措施以及仍需核实的证据。');
		assert.equal(t('whatsNew.release.0.18.3.headline'), '一个维护版本：AI 就绪度标签页现在将每个仓库折叠为一行，并可为你选中的控制措施起草 Copilot Chat 提示，另外 MCP 工具名称更友好。没有新增界面。');
		assert.equal(t('whatsNew.release.0.19.2.headline'), '一个维护版本：徽章设置现在可预览你的熟练度图表（30/90 天范围），并引导你先安装徽章应用再同步。没有新增界面。');
		assert.equal(t('whatsNew.release.0.20.0.headline'), 'AI 就绪度显示完整的阶段阶梯，图表视图可以按编辑器筛选，配套扩展可以打开会话日志。');
		assert.equal(t('whatsNew.release.0.21.0.headline'), '查看你的定时自动化运行情况及失败运行的成本，在仓库热力图中找出智能体反复读取的文件，并让已删除会话日志的用量继续计入总计。');
		assert.equal(t('whatsNew.feature.usage.scheduled-automations.title'), '定时自动化');
		assert.equal(t('whatsNew.feature.usage.readiness-tab.title'), 'AI 就绪度');
		assert.equal(t('whatsNew.feature.usage.readiness-tab.description'), '在使用分析中逐个扫描仓库的交付与治理控制措施，查看进入下一阶段的阻碍和无法核实的项目。与个人熟练度评分分开显示。');
		assert.equal(t('whatsNew.release.0.19.0.headline'), "使用分析现在按“使用”“工作区”“GitHub”“辅导”分组，各部分按区块排列；图表视图显示官方编辑器图标，并为每个已登录的 GitHub 账户显示 Copilot 预算。");
		assert.equal(t('whatsNew.feature.usage.group-tabs.title'), "分组标签页");
		assert.equal(t('whatsNew.feature.usage.group-tabs.description'), "使用分析的十个标签页现在归入四个分组标签（使用、工作区、GitHub、辅导），“我的活动”则分为概览、支出与模型、上下文三个区块。");
	} finally {
		mock.setLanguage('en');
	}
});

test('l10n: What\'s New Wrapped and Work view features resolve in English and zh-cn', () => {
	assert.equal(t('whatsNew.feature.wrapped.view.title'), 'Wrapped');
	assert.match(t('whatsNew.feature.wrapped.view.description'), /^Your year, last 90 days or last 30 days as a story of animated slides/);
	assert.equal(t('whatsNew.feature.work-items.view.title'), 'Work view');
	assert.match(t('whatsNew.feature.work-items.view.description'), /^Groups the agent sessions of the last 30 days into work items/);
	mock.setLanguage('zh-cn');
	try {
		assert.equal(t('whatsNew.feature.wrapped.view.title'), '年度回顾 (Wrapped)');
		assert.match(t('whatsNew.feature.wrapped.view.description'), /^以动画幻灯片故事的形式回顾你的一年/);
		assert.equal(t('whatsNew.feature.work-items.view.title'), '工作视图');
		assert.match(t('whatsNew.feature.work-items.view.description'), /^将最近 30 天的智能体会话/);
	} finally {
		mock.setLanguage('en');
	}
});

test('l10n: What\'s New 0.22.2 entry resolves in English and zh-cn', () => {
	assert.match(t('whatsNew.release.0.22.2.headline'), /^See what each kind of work costs you, save your Wrapped story as a PDF/);
	assert.equal(t('whatsNew.feature.usage.task-category-cost.title'), 'Cost by Task Category');
	assert.match(t('whatsNew.feature.usage.task-category-cost.description'), /^Shows what each kind of work, such as coding, debugging or delegation, cost you/);
	mock.setLanguage('zh-cn');
	try {
		assert.match(t('whatsNew.release.0.22.2.headline'), /^查看每类工作的成本，将 Wrapped 故事保存为 PDF/);
		assert.equal(t('whatsNew.feature.usage.task-category-cost.title'), '按任务类别的成本');
		assert.match(t('whatsNew.feature.usage.task-category-cost.description'), /^显示每类工作（例如编码、调试或委派）/);
	} finally {
		mock.setLanguage('en');
	}
});

test('l10n: What\'s New 0.22.3 headline resolves in English and zh-cn', () => {
	assert.match(t('whatsNew.release.0.22.3.headline'), /^A maintenance release: cost estimates for the Kimi K3\.1 Pro model/);
	mock.setLanguage('zh-cn');
	try {
		assert.match(t('whatsNew.release.0.22.3.headline'), /^一个维护版本：新增 Kimi K3\.1 Pro 模型的成本估算/);
	} finally {
		mock.setLanguage('en');
	}
});

test('l10n: What\'s New 0.23.0 entries resolve in English and zh-cn', () => {
	assert.match(t('whatsNew.release.0.23.0.headline'), /^See the usage of your other machines and containers/);
	assert.equal(t('whatsNew.feature.diagnostics.environments.title'), 'Environments');
	assert.match(t('whatsNew.feature.diagnostics.environments.description'), /private GitHub repository you own/);
	assert.equal(t('whatsNew.feature.usage.credit-ledger.title'), 'Daily gap ledger');
	assert.match(t('whatsNew.feature.usage.credit-ledger.description'), /still unexplained/);
	assert.equal(t('whatsNew.feature.usage.copilot-projects.title'), 'Copilot projects');
	assert.match(t('whatsNew.feature.usage.copilot-projects.description'), /including the sessions it started/);
	assert.equal(t('whatsNew.feature.usage.copilot-dreaming.title'), 'Copilot Dreaming');
	assert.match(t('whatsNew.feature.usage.copilot-dreaming.description'), /which need SSO approval/);
	mock.setLanguage('zh-cn');
	try {
		assert.match(t('whatsNew.release.0.23.0.headline'), /^将其他机器和容器的用量与本机并排查看/);
		assert.equal(t('whatsNew.feature.diagnostics.environments.title'), '环境');
		assert.match(t('whatsNew.feature.diagnostics.environments.description'), /GitHub 私有仓库/);
		assert.equal(t('whatsNew.feature.usage.credit-ledger.title'), '每日差额账本');
		assert.match(t('whatsNew.feature.usage.credit-ledger.description'), /仍无法解释/);
		assert.equal(t('whatsNew.feature.usage.copilot-projects.title'), 'Copilot 项目');
		assert.match(t('whatsNew.feature.usage.copilot-projects.description'), /包括它启动的会话/);
		assert.match(t('whatsNew.feature.usage.copilot-dreaming.description'), /SSO 授权/);
	} finally {
		mock.setLanguage('en');
	}
});

test('l10n: Dark Factory Readiness overview and Copilot action strings resolve in both languages', () => {
	assert.equal(t('readiness.summary.missingForStage', 3, 1), '3 missing for Stage 1');
	assert.equal(t('readiness.summary.unchecked', 9), '9 unchecked');
	assert.equal(t('readiness.summary.antiPattern', 1), '1 anti-pattern');
	assert.equal(t('readiness.summary.antiPatterns', 2), '2 anti-patterns');
	assert.equal(t('readiness.overview.scannedOne', 1), '1 repository scanned');
	assert.equal(t('readiness.overview.scannedMany', 4), '4 repositories scanned');
	assert.equal(t('readiness.overview.atStage', 2, 0), '2 at Stage 0');
	assert.equal(t('readiness.overview.withAntiPatterns', 1), '1 with anti-patterns');
	assert.equal(t('readiness.overview.hint'), 'Click a repository to see every stage and its checks.');
	assert.equal(t('readiness.disclaimer.headline'), 'A checklist, not a green light.');
	assert.equal(t('readiness.disclaimer.body'), 'For each repository this shows which safeguards are already in place (reviews, CI checks, agent instructions) and what is still missing for the next stage. It never says a repo is ready to run without people watching, so Stage 5 is never given out.');
	assert.equal(t('readiness.about.title'), '📋 What this measures');
	assert.equal(t('readiness.about.weakEvidence'), 'A green build from an unbounded agent is weak evidence.');
	assert.equal(t('readiness.about.stage5'), 'Stage 5 is never awarded: its defining evidence is not machine-detectable.');
	assert.equal(t('readiness.action.hint'), 'Pick the items above, then open a new Copilot Chat with a prompt to implement them. Nothing is sent until you press Enter.');
	assert.equal(t('readiness.action.draft'), '🤖 Draft Copilot Chat prompt');
	assert.equal(t('readiness.action.selectFirst'), '🤖 Select at least one item first');
	assert.equal(t('readiness.action.includeItem', 'CI workflows'), 'Include CI workflows in the Copilot prompt');
	assert.equal(t('readiness.ladder.title'), 'All stages and their checks');
	assert.equal(t('readiness.stage.progress', 2, 5), '2 of 5 in place');
	assert.equal(t('readiness.stage.missing', 1), '1 missing');
	assert.equal(t('readiness.stage.next'), 'Next stage');
	assert.equal(t('readiness.stage.notAssessed'), 'Not assessed by this scan');
	assert.equal(t('readiness.state.present'), 'In place');
	assert.equal(t('readiness.state.absent'), 'Missing');
	assert.equal(t('readiness.state.unknown'), 'Not checked');
	assert.equal(t('readiness.state.notApplicable'), 'Not applicable');
	assert.equal(t('readiness.tag.recommended'), 'Recommended');
	assert.equal(t('readiness.tag.recommendedHint'), 'Good practice, but it does not block this stage.');
	assert.equal(t('readiness.repo.otherHost'), 'remote is not on GitHub, so GitHub-specific checks are not run');
	mock.setLanguage('zh-cn');
	try {
		assert.equal(t('readiness.summary.missingForStage', 3, 1), '进入第 1 阶段还缺 3 项');
		assert.equal(t('readiness.summary.unchecked', 9), '9 项未检查');
		assert.equal(t('readiness.summary.antiPatterns', 2), '2 个反模式');
		assert.equal(t('readiness.overview.scannedMany', 4), '已扫描 4 个仓库');
		assert.equal(t('readiness.overview.atStage', 2, 0), '2 个处于第 0 阶段');
		assert.equal(t('readiness.overview.withAntiPatterns', 1), '1 个存在反模式');
		assert.equal(t('readiness.overview.hint'), '点击仓库，查看每个阶段及其检查项。');
		assert.equal(t('readiness.disclaimer.headline'), '这是一份检查清单，而不是绿灯。');
		assert.equal(t('readiness.about.title'), '📋 衡量内容');
		assert.equal(t('readiness.about.stage5'), '第 5 阶段永远不会被授予：其决定性证据无法由机器检测。');
		assert.equal(t('readiness.action.draft'), '🤖 起草 Copilot Chat 提示词');
		assert.equal(t('readiness.action.selectFirst'), '🤖 请先至少选择一项');
		assert.equal(t('readiness.action.includeItem', 'CI workflows'), '在 Copilot 提示词中包含 CI workflows');
		assert.equal(t('readiness.ladder.title'), '所有阶段及其检查项');
		assert.equal(t('readiness.stage.progress', 2, 5), '已具备 2/5 项');
		assert.equal(t('readiness.stage.missing', 1), '缺少 1 项');
		assert.equal(t('readiness.stage.next'), '下一阶段');
		assert.equal(t('readiness.stage.notAssessed'), '本次扫描不评估');
		assert.equal(t('readiness.state.present'), '已具备');
		assert.equal(t('readiness.state.absent'), '缺失');
		assert.equal(t('readiness.state.unknown'), '未检查');
		assert.equal(t('readiness.state.notApplicable'), '不适用');
		assert.equal(t('readiness.tag.recommended'), '建议');
		assert.equal(t('readiness.tag.recommendedHint'), '良好实践，但不会阻碍此阶段。');
		assert.equal(t('readiness.repo.otherHost'), '远程仓库不在 GitHub 上，因此不运行 GitHub 专属检查');
	} finally {
		mock.setLanguage('en');
	}
});

test('l10n: bare language tag zh matches the zh-cn bundle', () => {
	mock.setLanguage('zh');
	assert.equal(t('nav.btnRefresh'), '刷新');
	mock.setLanguage('en');
});

test('l10n: zh-tw does not get the Simplified Chinese bundle', () => {
	mock.setLanguage('zh-tw');
	assert.equal(t('nav.btnRefresh'), 'Refresh');
	mock.setLanguage('en');
});

test('l10n: unknown key returns the key itself and warns once', () => {
	const warnings: string[] = [];
	const originalWarn = console.warn;
	console.warn = (msg: unknown) => { warnings.push(String(msg)); };
	try {
		assert.equal(t('no.such.key.exists'), 'no.such.key.exists');
		t('no.such.key.exists');
	} finally {
		console.warn = originalWarn;
	}
	assert.equal(warnings.length, 1);
	assert.ok(warnings[0].includes('No localization found for key "no.such.key.exists"'));
});

// Keys added for the dialog/toast buttons and insights status bar name
// (PR #1876 follow-up) — guards against raw keys resurfacing in the UI.
test('l10n: dialog button and insights status bar keys resolve in English', () => {
	const expected: Record<string, string> = {
		'statusBar.nameInsights': 'AI Engineering Fluency — Insights',
		'button.openSettings': 'Open Settings',
		'button.openUsageAnalysis': 'Open Usage Analysis',
		'button.openInsightsTab': 'Open Insights tab',
		'button.removeOldExtension': 'Remove Old Extension',
		'button.dismiss': 'Dismiss',
	};
	for (const [key, english] of Object.entries(expected)) {
		assert.equal(t(key), english, `English value for ${key}`);
	}
});

test('l10n: dialog button and insights status bar keys resolve in zh-cn', () => {
	mock.setLanguage('zh-cn');
	try {
		const expected: Record<string, string> = {
			'statusBar.nameInsights': 'AI 工程熟练度 —— 洞察',
			'button.openSettings': '打开设置',
			'button.openUsageAnalysis': '打开使用分析',
			'button.openInsightsTab': '打开洞察标签页',
			'button.removeOldExtension': '删除旧扩展',
			'button.dismiss': '忽略',
		};
		for (const [key, chinese] of Object.entries(expected)) {
			assert.equal(t(key), chinese, `zh-cn value for ${key}`);
		}
	} finally {
		mock.setLanguage('en');
	}
});

test('l10n: worktree force-delete dialog resolves in both languages', () => {
	assert.equal(t('worktree.forceDelete'), 'Force Delete');
	assert.equal(
		t('worktree.submoduleForcePrompt', 'C:\\repo\\worktree'),
		'"C:\\repo\\worktree" contains initialized submodules that Git cannot remove without force.',
	);
	assert.equal(
		t('worktree.submoduleForceDetail'),
		'Force-deleting will permanently remove this working copy. Uncommitted or unpushed changes in the worktree or its submodules can be lost.',
	);
	mock.setLanguage('zh-cn');
	try {
		assert.equal(t('worktree.forceDelete'), '强制删除');
		assert.equal(
			t('worktree.submoduleForcePrompt', 'C:\\repo\\worktree'),
			'“C:\\repo\\worktree”包含已初始化的子模块，Git 无法在不强制执行的情况下删除它。',
		);
		assert.equal(
			t('worktree.submoduleForceDetail'),
			'强制删除将永久移除此工作副本。工作树或其子模块中未提交或未推送的更改可能会丢失。',
		);
	} finally {
		mock.setLanguage('en');
	}
});

test('l10n: clipboard-failure keys resolve in English', () => {
	// Added with the `copyFailed` handler: before it existed the webview posted
	// this and nothing on the extension side listened, so a failed copy was
	// completely silent.
	const expected: Record<string, string> = {
		'usage.copyFailed': 'Could not copy the path to the clipboard.',
		'usage.copyFailed.retry': 'Copy Again',
	};
	for (const [key, english] of Object.entries(expected)) {
		assert.equal(t(key), english, `English value for ${key}`);
	}
});

test('l10n: clipboard-failure keys resolve in zh-cn', () => {
	mock.setLanguage('zh-cn');
	try {
		const expected: Record<string, string> = {
			'usage.copyFailed': '无法将路径复制到剪贴板。',
			'usage.copyFailed.retry': '重新复制',
		};
		for (const [key, chinese] of Object.entries(expected)) {
			assert.equal(t(key), chinese, `zh-cn value for ${key}`);
		}
	} finally {
		mock.setLanguage('en');
	}
});

// Keys rendered into the share-card PNG export (PR #2035) — guards against raw
// keys resurfacing in the exported image for every locale.
test('l10n: share-card export keys resolve in English', () => {
	const expected: Record<string, string> = {
		'share.exportTitle': 'AI Engineering Fluency Score',
		'share.exportReportLabel': 'Report',
	};
	for (const [key, english] of Object.entries(expected)) {
		assert.equal(t(key), english, `English value for ${key}`);
	}
});

test('l10n: share-card export keys resolve in zh-cn', () => {
	mock.setLanguage('zh-cn');
	try {
		const expected: Record<string, string> = {
			'share.exportTitle': 'AI 工程熟练度评分',
			'share.exportReportLabel': '报告',
		};
		for (const [key, chinese] of Object.entries(expected)) {
			assert.equal(t(key), chinese, `zh-cn value for ${key}`);
		}
	} finally {
		mock.setLanguage('en');
	}
});

test('l10n: usage context-pressure keys resolve in English', () => {
	// These back the two context-pressure rows in the Usage view's Context
	// Window section. A missing key would render a raw
	// `usage.contextPressure.compactedLabel` as the row label.
	const expected: Record<string, string> = {
		'usage.contextPressure.compactedLabel': '🗜️ Sessions compacted',
		'usage.contextPressure.noneCompacted': 'No session ran out of context window in this period',
		'usage.contextPressure.nearLimitLabel': '⚠️ Sessions near the limit',
	};
	for (const [key, english] of Object.entries(expected)) {
		assert.equal(t(key), english, `English value for ${key}`);
	}
	assert.equal(t('usage.contextPressure.ofCount', '3', '12'), '3 of 12');
	assert.equal(t('usage.contextPressure.worstFill', '94'), 'Fullest session reached 94% of its window');
	assert.equal(
		t('usage.contextPressure.compactedShare', '25'),
		'25% of sessions with context data lost earlier turns to automatic compaction',
	);
	assert.match(t('usage.contextPressure.nearLimitTooltip', '80'), /at least 80% of their context window/);
	assert.match(t('usage.contextPressure.compactedTooltip'), /counted per session rather than per compaction event/);
});

test('l10n: usage context-pressure keys resolve in zh-cn', () => {
	mock.setLanguage('zh-cn');
	try {
		const expected: Record<string, string> = {
			'usage.contextPressure.compactedLabel': '🗜️ 已压缩的会话',
			'usage.contextPressure.noneCompacted': '本期间没有会话耗尽上下文窗口',
			'usage.contextPressure.nearLimitLabel': '⚠️ 接近上限的会话',
		};
		for (const [key, chinese] of Object.entries(expected)) {
			assert.equal(t(key), chinese, `zh-cn value for ${key}`);
		}
		// The Chinese phrasing reorders the two counts, so the placeholders are
		// not positional in the same way as English — a plain concatenation
		// would silently produce "3 个中的 12 个".
		assert.equal(t('usage.contextPressure.ofCount', '3', '12'), '12 个中的 3 个');
		assert.equal(t('usage.contextPressure.worstFill', '94'), '最满的会话达到了其窗口的 94%');
	} finally {
		mock.setLanguage('en');
	}
});

test('l10n: usage tab-group, band and context-reference keys resolve in English', () => {
	// These back the Usage view's group tab strip, the Activity tab's band headings, and the
	// collapsed context-reference long tail. A missing key renders the raw key as a tab label
	// or section heading.
	const expected: Record<string, string> = {
		'usage.group.usage': 'Usage',
		'usage.group.workspace': 'Workspace',
		'usage.group.github': 'GitHub',
		'usage.group.coaching': 'Coaching',
		// The leaf tab labels. They render through `localize()` on every strip render, so a
		// missing key shows up as a tab titled "usage.tab.repos".
		'usage.tab.activity': 'My Activity',
		'usage.tab.sessions': 'Recent Sessions',
		'usage.tab.tools': 'Tools & Integrations',
		'usage.tab.health': 'Workspace Health',
		'usage.tab.repos': 'Repository PRs',
		'usage.tab.agent': 'Cloud Agent',
		'usage.tab.billing': 'Billing',
		'usage.modelCost.tier.low': 'Low cost',
		'usage.modelCost.tier.medium': 'Medium cost',
		'usage.modelCost.tier.high': 'High cost',
		'usage.modelCost.tier.unknown': 'Unknown',
		'usage.billing.title': 'AI Billing Coverage',
		'usage.billing.subtitle': 'Compare what the GitHub Copilot API reports across all channels with what the extension can track from local IDE session logs.',
		'usage.billing.providerCostsHint': 'Estimated costs per provider are in the Details view.',
		'usage.billing.openDetails': 'Open Cost by Provider',
		'usage.billing.signInRequired': 'GitHub authentication required',
		'usage.billing.signInHint': 'Sign in with GitHub (Diagnostics › Settings › GitHub Auth) to see your Copilot AI credit balance and budgets.',
		'usage.tab.worktrees': 'Worktrees',
		'usage.tab.insights': 'Insights',
		'usage.tab.corrections': 'Corrections',
		'usage.customAgents.title': 'Custom Agents',
		'usage.efficiency.freshInput.label': 'Fresh in',
		'usage.customAgents.none': 'No custom agent used',
		'usage.band.overview.title': 'Overview',
		'usage.band.spend.title': 'Spend & models',
		'usage.band.context.title': 'Context',
		'usage.contextWindow.compactionHeading': 'Context compaction',
		'usage.contextRefs.noneRecent': 'No context references recorded today or in the last 30 days.',
		'usage.contextRefs.totalTooltip': 'Total across the reference kinds (#file, #selection, @workspace, instructions files and so on). The Images, Prompt Files, Custom Prompts and Code Lines rows are separate metrics and are not included in this total.',
		// The table's own head and footer labels. They render through `localize()` on every
		// render rather than from a module constant, so a missing key shows up as a column
		// titled "usage.contextRefs.colToday".
		'usage.contextRefs.colReference': 'Reference',
		'usage.contextRefs.colToday': 'Today',
		'usage.contextRefs.colThisMonth': 'This Month',
		'usage.contextRefs.colLastMonth': 'Last Month',
		'usage.contextRefs.colLast30': 'Last 30 Days',
		'usage.contextRefs.colTrend': 'Trend',
		'usage.contextRefs.colTrendTooltip': 'Trend: Last Month → This Month → Today',
		'usage.contextRefs.totalRow': '📊 Total References',
	};
	for (const [key, english] of Object.entries(expected)) {
		assert.equal(t(key), english, `English value for ${key}`);
	}
	assert.match(t('usage.band.overview.subtitle'), /interaction modes/);
	assert.match(t('usage.band.spend.subtitle'), /how hard they were asked to think/);
	assert.match(t('usage.band.context.subtitle'), /what gets compacted away/);
	// The count is a placeholder, not concatenated, so a locale can reposition it.
	assert.equal(
		t('usage.contextRefs.otherSummary', '4'),
		'Other references (4, no usage today or in the last 30 days)',
	);
});

test('l10n: usage tab-group, band and context-reference keys resolve in zh-cn', () => {
	mock.setLanguage('zh-cn');
	try {
		const expected: Record<string, string> = {
			'usage.group.usage': '使用情况',
			'usage.group.workspace': '工作区',
			'usage.group.coaching': '改进建议',
			'usage.tab.activity': '我的活动',
			'usage.tab.sessions': '最近会话',
			'usage.tab.tools': '工具与集成',
			'usage.tab.health': '工作区健康度',
			'usage.tab.repos': '仓库 PR',
			'usage.tab.agent': '云端代理',
			'usage.tab.billing': '计费',
			'usage.modelCost.tier.low': '低成本',
			'usage.modelCost.tier.medium': '中等成本',
			'usage.modelCost.tier.high': '高成本',
			'usage.modelCost.tier.unknown': '未知',
			'usage.billing.title': 'AI 计费覆盖',
			'usage.billing.subtitle': '比较 GitHub Copilot API 报告的所有渠道用量与扩展可从本地 IDE 会话日志跟踪的用量。',
			'usage.billing.providerCostsHint': '各提供商的估算费用位于“详细信息”视图中。',
			'usage.billing.openDetails': '打开“按提供商划分的费用”',
			'usage.billing.signInRequired': '需要 GitHub 身份验证',
			'usage.billing.signInHint': '通过 GitHub 登录（Diagnostics › Settings › GitHub Auth）以查看 Copilot AI 额度余额和预算。',
			'usage.tab.worktrees': '工作树',
			'usage.tab.insights': '洞察',
			'usage.tab.corrections': '纠正',
			'usage.customAgents.title': '自定义代理',
			'usage.efficiency.freshInput.label': '新输入',
			'usage.customAgents.none': '未使用自定义代理',
			'usage.band.overview.title': '概览',
			'usage.band.spend.title': '花费与模型',
			'usage.band.context.title': '上下文',
			'usage.contextWindow.compactionHeading': '上下文压缩',
			'usage.contextRefs.colReference': '引用',
			'usage.contextRefs.colToday': '今天',
			'usage.contextRefs.colThisMonth': '本月',
			'usage.contextRefs.colLastMonth': '上月',
			'usage.contextRefs.colLast30': '最近 30 天',
			'usage.contextRefs.colTrend': '趋势',
			'usage.contextRefs.colTrendTooltip': '趋势：上月 → 本月 → 今天',
		};
		for (const [key, chinese] of Object.entries(expected)) {
			assert.equal(t(key), chinese, `zh-cn value for ${key}`);
		}
		// "GitHub" is a proper noun and stays untranslated — asserted so a future bulk
		// translation pass doesn't quietly localize a product name.
		assert.equal(t('usage.group.github'), 'GitHub');
		assert.equal(t('usage.contextRefs.otherSummary', '4'), '其他引用（4 个，今天和最近 30 天均未使用）');
		// The band subtitles and the two context-reference strings are the longest prose in this
		// set, so they are the likeliest to be dropped or half-translated in a bulk edit.
		assert.equal(t('usage.band.overview.subtitle'), "你使用 AI 助手的总量，以及使用了哪些交互模式。", 'zh-cn value for usage.band.overview.subtitle');
		assert.equal(t('usage.band.spend.subtitle'), "这些使用产生的成本、运行在哪些模型上，以及它们被要求思考的深度。", 'zh-cn value for usage.band.spend.subtitle');
		assert.equal(t('usage.band.context.subtitle'), "你提供给模型的内容：附加的引用、请求与窗口上限的接近程度，以及被压缩掉的部分。", 'zh-cn value for usage.band.context.subtitle');
		assert.equal(t('usage.contextRefs.noneRecent'), "今天和最近 30 天均未记录到上下文引用。", 'zh-cn value for usage.contextRefs.noneRecent');
		assert.equal(t('usage.contextRefs.totalTooltip'), "各引用类型的合计（#file、#selection、@workspace、说明文件等）。图片、提示文件、自定义提示和代码行数这几行属于独立指标，不计入此合计。", 'zh-cn value for usage.contextRefs.totalTooltip');
		// The emoji is part of the label, not decoration added at render time, so it has to
		// survive translation along with the words after it.
		assert.equal(t('usage.contextRefs.totalRow'), "📊 引用合计", 'zh-cn value for usage.contextRefs.totalRow');
	} finally {
		mock.setLanguage('en');
	}
});

test('l10n: Recent Sessions context-fill keys resolve in English', () => {
	// These back the Recent Sessions "Context" column and the "near context
	// limit" filter pill the context-pressure insight links to. A missing key
	// would put a raw `usage.sessions.contextFill.nearLimitFilter` on the pill.
	assert.equal(t('usage.sessions.contextFill.columnLabel'), 'Context');
	assert.equal(t('usage.sessions.contextFill.nearLimitFilter'), '🧠 Near context limit');
	assert.equal(
		t('usage.sessions.contextFill.nearLimitFilterTooltip', '80'),
		'Show only sessions that reached at least 80% of their context window without compacting',
	);
	assert.equal(t('usage.sessions.contextFill.used', '120,000', '200,000'), '120,000 of 200,000 context tokens used');
	assert.equal(
		t('usage.sessions.contextFill.usedNearLimit', '190,000', '200,000', '80'),
		'190,000 of 200,000 context tokens used — at or past 80% of the window',
	);
	assert.match(t('usage.sessions.contextFill.noData'), /only GitHub Copilot CLI sessions report one/);
});

test('l10n: Recent Sessions context-fill keys resolve in zh-cn', () => {
	mock.setLanguage('zh-cn');
	try {
		assert.equal(t('usage.sessions.contextFill.columnLabel'), '上下文');
		assert.equal(t('usage.sessions.contextFill.nearLimitFilter'), '🧠 接近上下文上限');
		// The Chinese phrasing reorders the reached/limit counts, so a plain
		// concatenation would report the two numbers the wrong way round.
		assert.equal(t('usage.sessions.contextFill.used', '120,000', '200,000'), '已使用 200,000 个上下文 token 中的 120,000 个');
		assert.equal(
			t('usage.sessions.contextFill.usedNearLimit', '190,000', '200,000', '80'),
			'已使用 200,000 个上下文 token 中的 190,000 个——达到或超过窗口的 80%',
		);
		assert.match(t('usage.sessions.contextFill.nearLimitFilterTooltip', '80'), /至少 80%/);
	} finally {
		mock.setLanguage('en');
	}
});

test('l10n: Repository PRs on-demand CCR activity keys resolve in English', () => {
	// Back the "Check actual CCR activity" button and its result rendering on the
	// Repository PRs tab. A missing key would put a raw
	// `usage.repoPrs.ccrCheckButton` on the button.
	assert.equal(t('usage.repoPrs.ccrCheckButton'), 'Check actual CCR activity');
	assert.equal(t('usage.repoPrs.ccrChecking'), 'Checking…');
	assert.equal(t('usage.repoPrs.ccrFailedToLoad'), 'Failed to load');
	assert.equal(t('usage.repoPrs.ccrNoReviews'), 'No completed Copilot reviews found on this PR yet.');
	assert.equal(t('usage.repoPrs.ccrReviewCount', '5'), '5 completed review(s)');
	assert.equal(t('usage.repoPrs.ccrRequestedBy', 'rajbos'), ' — requested by rajbos');
	assert.match(t('usage.repoPrs.ccrInfoTooltip'), /Not the AI-credit dollar cost/);
	assert.equal(t('usage.repoPrs.ccrNotSignedIn'), 'Not signed in to GitHub');
	assert.equal(t('usage.repoPrs.aiDetailAuthored'), 'authored');
	assert.equal(t('usage.repoPrs.aiDetailReviewRequested'), 'review requested');
});

test('l10n: Repository PRs on-demand CCR activity keys resolve in zh-cn', () => {
	mock.setLanguage('zh-cn');
	try {
		assert.equal(t('usage.repoPrs.ccrCheckButton'), '检查实际的 CCR 活动');
		assert.equal(t('usage.repoPrs.ccrChecking'), '正在检查…');
		assert.equal(t('usage.repoPrs.ccrFailedToLoad'), '加载失败');
		assert.equal(t('usage.repoPrs.ccrNoReviews'), '此 PR 尚未发现已完成的 Copilot 审查。');
		assert.equal(t('usage.repoPrs.ccrReviewCount', '5'), '5 次已完成的审查');
		assert.equal(t('usage.repoPrs.ccrRequestedBy', 'rajbos'), ' — 由 rajbos 请求');
		assert.equal(t('usage.repoPrs.ccrNotSignedIn'), '尚未登录 GitHub');
		assert.equal(t('usage.repoPrs.aiDetailAuthored'), '已创建');
		assert.equal(t('usage.repoPrs.aiDetailReviewRequested'), '已请求审查');
	} finally {
		mock.setLanguage('en');
	}
});

test("l10n: what's-new notification keys resolve in English", () => {
	// The two buttons on the one-a-day new-feature notification. A missing key
	// here would put a raw `whatsNew.takeMeThere` on the button, which is the
	// kind of thing nobody notices until a user reports it.
	const expected: Record<string, string> = {
		'whatsNew.takeMeThere': 'Take me there',
		'whatsNew.seeAll': 'See what else is new',
	};
	for (const [key, english] of Object.entries(expected)) {
		assert.equal(t(key), english, `English value for ${key}`);
	}
});

test("l10n: what's-new notification keys resolve in zh-cn", () => {
	mock.setLanguage('zh-cn');
	try {
		const expected: Record<string, string> = {
			'whatsNew.takeMeThere': '带我去看看',
			'whatsNew.seeAll': '查看其他新增内容',
		};
		for (const [key, chinese] of Object.entries(expected)) {
			assert.equal(t(key), chinese, `zh-cn value for ${key}`);
		}
	} finally {
		mock.setLanguage('en');
	}
});

test('l10n: environmental methodology keys resolve in English', () => {
	mock.setLanguage('en');
	try {
		const expected: Record<string, string> = {
			'environmental.intro': 'All figures are estimates. CO₂ and water are derived from a published benchmark of LLM inference energy, weighted by token type and scaled per model; analogies use average reference values. Treat these as order-of-magnitude indicators, not precise measurements.',
			'environmental.methodology.heading': 'Calculation & Estimates',
			'environmental.methodology.co2Paper': 'CO₂: Jegham et al. estimate 5.671 Wh for one Claude 3.7 Sonnet request with 10,000 input and 1,500 output tokens; at 0.287 kg CO₂e/kWh (AWS) that is about 1.63 g CO₂e. Counting an input token as 1/20 of an output token, that request is 2,000 output-equivalent tokens, giving ~814 g (range 770–857 g) per 1M output-equivalent tokens, rounded up to 840 g.',
			'environmental.methodology.co2Weights': 'Token weights (output = 1.0, uncached input = 0.05, cache write = 0.0625, cache read = 0.0005) are approximations adopted from neuland/tokendashboard-backend, not values from the paper. The paper does not model prompt caching, and the cache-read weight in particular is a rough guess. Tokens without a per-model breakdown are counted with the reference request\'s input/output mix.',
			'environmental.methodology.modelScaling': 'Other models are scaled from the Claude Sonnet baseline by the ratio of their output-token price (for example Haiku ⅓×, Opus 1⅔×). Price stands in for model size here; it is not a measurement. Models without a known price use the Sonnet baseline.',
			'environmental.methodology.cost': 'Cost (UBB) uses GitHub Copilot AI Credit rates (1 credit = $0.01) under Usage Based Billing.',
			'environmental.methodology.water': 'Water uses the paper\'s formula: on-site cooling (energy ÷ PUE × 0.18 L/kWh) plus off-site electricity generation (energy × 5.11 L/kWh), with AWS\'s PUE of 1.14. That is about 30 mL for the reference request, or ~15 L per 1M output-equivalent tokens for Claude Sonnet, scaled per model like CO₂.',
			'environmental.methodology.tree': 'Tree equivalent represents the fraction of a single mature tree\'s annual CO₂ absorption (~21 kg/year).',
			'environmental.methodology.co2Analogies': 'CO₂ analogies: petrol car ≈ 120 g/km · intercity train ≈ 41 g/km · economy flight ≈ 180 g/km (ICAO avg.) · smartphone charge ≈ 8 g · LED bulb ≈ 3 g/hr (10 W, EU grid) · kettle boil ≈ 20 g.',
			'environmental.methodology.waterAnalogies': 'Water analogies: shower ≈ 8 L/min · washing machine ≈ 50 L · standard bathtub ≈ 150 L · dishwasher ≈ 12 L · mug of tea ≈ 250 mL · daily drinking water ≈ 2 L/person.',
			'environmental.methodology.caveat': 'All analogies are order-of-magnitude estimates. Actual values depend on your region\'s energy mix, hardware, model implementation, and caching behavior.',
			'environmental.methodology.sources': 'Sources:',
			'environmental.methodology.paperLink': 'Jegham et al., "How Hungry is AI?" (arXiv:2505.09598)',
			'environmental.methodology.neulandLink': 'neuland/tokendashboard-backend — CO₂ methodology',
		};
		for (const [key, english] of Object.entries(expected)) {
			assert.equal(t(key), english, `English value for ${key}`);
		}
	} finally {
		mock.setLanguage('en');
	}
});

// Log viewer summary card labels (PR #2045 follow-up) — guards against raw
// keys resurfacing in the log viewer summary cards for every locale.
test('l10n: log viewer summary card labels resolve in English', () => {
	const expected: Record<string, string> = {
		'logviewer.summary.interactions': 'Interactions',
		'logviewer.turn.delegatedInstruction': 'Delegated instruction (automated)',
		'logviewer.turn.user': 'User',
		'logviewer.summary.editorMode': 'Editor Mode',
		'logviewer.summary.estimatedTokens': 'Estimated Tokens',
		'logviewer.summary.actualTokens': 'Actual Tokens',
		'logviewer.summary.modelTurns': 'Model Turns',
		'logviewer.summary.inputTokens': 'Input Tokens',
		'logviewer.summary.outputTokens': 'Output Tokens',
		'logviewer.summary.cachedInput': 'Cached Input',
		'logviewer.summary.estimatedCost': 'Estimated Cost',
		'logviewer.summary.estimatedCostSub': 'Summed across all turns',
		'logviewer.summary.estimatedCostTooltip': 'Estimated USD cost of this session, summed from the per-turn costs. Based on model pricing; may differ from your actual bill.',
		'logviewer.summary.thinkingTokens': 'Thinking Tokens',
		'logviewer.summary.thinkingEffort': 'Thinking Effort',
		'logviewer.summary.subAgents': 'Sub-Agents',
		'logviewer.summary.contextTruncated': 'Context Truncated',
		'logviewer.summary.sessionHierarchy': 'Session Hierarchy',
		'logviewer.summary.toolCalls': 'Tool Calls',
		'logviewer.summary.mcpTools': 'MCP Tools',
		'logviewer.summary.contextRefs': 'Context Refs',
		'logviewer.summary.fileName': 'File Name',
		'logviewer.summary.editor': 'Editor',
		'logviewer.summary.editorSource': 'Source',
		'logviewer.summary.mcpAndContextRefs': 'MCP Tools & Context Refs',
		'logviewer.summary.noModeData': 'No mode data',
		'logviewer.summary.noneShort': 'None',
		'logviewer.summary.otherCount': 'Other: {0}',
		'logviewer.summary.contextRefsBreakdown': 'implicit {0}, explicit {1}',
		'logviewer.summary.fileSize': 'File Size',
		'logviewer.summary.modified': 'Modified',
		'logviewer.summary.timeline': 'Timeline',
		'logviewer.summary.started': 'Started',
		'logviewer.summary.lastActivity': 'Last activity',
	};
	for (const [key, english] of Object.entries(expected)) {
		assert.equal(t(key), english, `English value for ${key}`);
	}
});

test('l10n: environmental methodology keys resolve in zh-cn', () => {
	mock.setLanguage('zh-cn');
	try {
		const expected: Record<string, string> = {
			'environmental.intro': '所有数据均为估算值。CO₂ 和用水量基于一项已发表的 LLM 推理能耗基准，按令牌类型加权并按模型缩放；类比值使用平均参考值。请将其视为数量级指标，而非精确测量。',
			'environmental.methodology.heading': '计算与估算',
			'environmental.methodology.co2Paper': 'CO₂：Jegham 等人估算，一次包含 10,000 个输入令牌和 1,500 个输出令牌的 Claude 3.7 Sonnet 请求耗能 5.671 Wh；按 0.287 kg CO₂e/kWh（AWS）计算约为 1.63 g CO₂e。将一个输入令牌计为输出令牌的 1/20，该请求相当于 2,000 个输出当量令牌，即每 100 万输出当量令牌约 814 g（范围 770–857 g），向上取整为 840 g。',
			'environmental.methodology.co2Weights': '令牌权重（输出 = 1.0，未缓存输入 = 0.05，缓存写入 = 0.0625，缓存读取 = 0.0005）是采用自 neuland/tokendashboard-backend 的近似值，并非论文中的数值。论文未对提示缓存建模，尤其是缓存读取权重只是粗略估计。没有按模型拆分明细的令牌按参考请求的输入/输出比例计算。',
			'environmental.methodology.modelScaling': '其他模型以 Claude Sonnet 为基线，按其输出令牌价格之比进行缩放（例如 Haiku ⅓×，Opus 1⅔×）。这里用价格代表模型规模，并非实测值。价格未知的模型使用 Sonnet 基线。',
			'environmental.methodology.cost': '成本（UBB）在按量计费下使用 GitHub Copilot AI Credit 费率（1 个 credit = $0.01）。',
			'environmental.methodology.water': '用水量采用论文中的公式：现场冷却（能耗 ÷ PUE × 0.18 L/kWh）加上场外发电（能耗 × 5.11 L/kWh），AWS 的 PUE 为 1.14。参考请求约为 30 mL，即 Claude Sonnet 每 100 万输出当量令牌约 15 L，并像 CO₂ 一样按模型缩放。',
			'environmental.methodology.tree': '树木当量表示一棵成熟树一年吸收 CO₂ 的占比（约 21 kg/年）。',
			'environmental.methodology.co2Analogies': 'CO₂ 类比：汽油车 ≈ 120 g/km · 城际列车 ≈ 41 g/km · 经济舱短途航班 ≈ 180 g/km（ICAO 平均）· 智能手机充满电 ≈ 8 g · LED 灯 ≈ 3 g/小时（10 W，欧盟电网）· 烧开一壶水 ≈ 20 g。',
			'environmental.methodology.waterAnalogies': '用水类比：淋浴 ≈ 8 L/分钟 · 洗衣机 ≈ 50 L · 标准浴缸 ≈ 150 L · 洗碗机 ≈ 12 L · 一杯茶 ≈ 250 mL · 每人每日饮水 ≈ 2 L。',
			'environmental.methodology.caveat': '所有类比都只是数量级估算。实际数值取决于你所在地区的能源结构、硬件、模型实现和缓存行为。',
			'environmental.methodology.sources': '来源：',
			'environmental.methodology.paperLink': 'Jegham 等人，《How Hungry is AI?》（arXiv:2505.09598）',
			'environmental.methodology.neulandLink': 'neuland/tokendashboard-backend — CO₂ 方法说明',
		};
		for (const [key, chinese] of Object.entries(expected)) {
			assert.equal(t(key), chinese, `zh-cn value for ${key}`);
		}
	} finally {
		mock.setLanguage('en');
	}
});

test('l10n: log viewer summary card labels resolve in zh-cn', () => {
	mock.setLanguage('zh-cn');
	try {
		const expected: Record<string, string> = {
			'logviewer.summary.interactions': '交互次数',
			'logviewer.turn.delegatedInstruction': '委派指令（自动生成）',
			'logviewer.turn.user': '用户',
			'logviewer.summary.editorMode': '编辑器模式',
			'logviewer.summary.estimatedTokens': '预计令牌数',
			'logviewer.summary.actualTokens': '实际令牌数',
			'logviewer.summary.modelTurns': '模型轮次',
			'logviewer.summary.inputTokens': '输入令牌',
			'logviewer.summary.outputTokens': '输出令牌',
			'logviewer.summary.cachedInput': '缓存输入',
			'logviewer.summary.estimatedCost': '预估费用',
			'logviewer.summary.estimatedCostSub': '所有轮次合计',
			'logviewer.summary.estimatedCostTooltip': '本会话的预估美元费用，由各轮次费用汇总而成。基于模型定价，可能与实际账单有所不同。',
			'logviewer.summary.thinkingTokens': '思考令牌',
			'logviewer.summary.thinkingEffort': '思考强度',
			'logviewer.summary.subAgents': '子代理',
			'logviewer.summary.contextTruncated': '上下文截断',
			'logviewer.summary.sessionHierarchy': '会话层级',
			'logviewer.summary.toolCalls': '工具调用',
			'logviewer.summary.mcpTools': 'MCP 工具',
			'logviewer.summary.contextRefs': '上下文引用',
			'logviewer.summary.fileName': '文件名',
			'logviewer.summary.editor': '编辑器',
			'logviewer.summary.editorSource': '来源',
			'logviewer.summary.mcpAndContextRefs': 'MCP 工具与上下文引用',
			'logviewer.summary.noModeData': '无模式数据',
			'logviewer.summary.noneShort': '无',
			'logviewer.summary.otherCount': '其他：{0}',
			'logviewer.summary.contextRefsBreakdown': '隐式 {0}，显式 {1}',
			'logviewer.summary.fileSize': '文件大小',
			'logviewer.summary.modified': '修改时间',
			'logviewer.summary.timeline': '时间线',
			'logviewer.summary.started': '开始',
			'logviewer.summary.lastActivity': '最后活动',
		};
		for (const [key, chinese] of Object.entries(expected)) {
			assert.equal(t(key), chinese, `zh-cn value for ${key}`);
		}
	} finally {
		mock.setLanguage('en');
	}
});

test('l10n: main refresh loading step labels resolve in English', () => {
	const expected: Record<string, string> = {
		'loading.refresh.calculatingStats': 'Calculating usage statistics…',
	};
	for (const [key, english] of Object.entries(expected)) {
		assert.equal(t(key), english, `English value for ${key}`);
	}
});


// Copilot Fusion Routing section + Session Steps Overview leg toggle (PR #2059
// follow-up) — guards against raw keys resurfacing in the new cost/leg UI.
test('l10n: Copilot Fusion routing keys resolve in English', () => {
	const expected: Record<string, string> = {
		'logviewer.hydrafusion.cost': 'Cost',
		'logviewer.hydrafusion.costForTurn': 'Cost for this turn',
		'logviewer.hydrafusion.jumpToStepTitle': 'Jump to step #{0} in the Session Steps Overview below',
		'logviewer.hydrafusion.jumpToStepLabel': 'step #{0}',
		'logviewer.hydrafusion.turnDetailIntro': 'Expand a turn to see each leg, what it decided, and what it cost. ● marks the leg whose output you actually received; ✗ marks a leg a judge rejected. The same legs also appear under their step in the Session Steps Overview below.',
		'logviewer.hydrafusion.toggleLegsAriaLabel': 'Toggle Copilot Fusion legs for step #{0}',
		'logviewer.hydrafusion.showLegsTitle': 'Show the Copilot Fusion legs behind this step',
		'logviewer.hydrafusion.legsCaptionTotal': '⚡ Copilot Fusion legs for step #{0} — total',
		'logviewer.hydrafusion.modelChangedTitle': 'Model changed from the previous step',
		'logviewer.hydrafusion.expandStepNote': '⚡ expand a step to see the Copilot Fusion legs behind it',
	};
	for (const [key, english] of Object.entries(expected)) {
		assert.equal(t(key), english, `English value for ${key}`);
	}
});

test('l10n: cache-clear epoch-not-persisted warning resolves in English and zh-cn', () => {
	assert.equal(t('cacheClear.epochNotPersistedWarning'),
		'Cache cleared, but could not confirm the clear to other open windows — they may still show stale data until you clear the cache again. Reloading statistics...');

	mock.setLanguage('zh-cn');
	try {
		assert.equal(t('cacheClear.epochNotPersistedWarning'),
			'缓存已清除，但无法确认其他打开的窗口已收到清除通知——在再次清除缓存之前，它们可能仍显示旧数据。正在重新加载统计数据……');
	} finally {
		mock.setLanguage('en');
	}
});

test('l10n: main refresh loading step labels resolve in zh-cn', () => {
	mock.setLanguage('zh-cn');
	try {
		const expected: Record<string, string> = {
			'loading.refresh.calculatingStats': '正在计算使用统计…',
		};
		for (const [key, chinese] of Object.entries(expected)) {
			assert.equal(t(key), chinese, `zh-cn value for ${key}`);
		}
	} finally {
		mock.setLanguage('en');
	}
});

test('l10n: Copilot Fusion routing keys resolve in zh-cn', () => {
	mock.setLanguage('zh-cn');
	try {
		const expected: Record<string, string> = {
			'logviewer.hydrafusion.cost': '费用',
			'logviewer.hydrafusion.costForTurn': '本轮费用',
			'logviewer.hydrafusion.jumpToStepTitle': '跳转到下方会话步骤概览中的第 {0} 步',
			'logviewer.hydrafusion.jumpToStepLabel': '第 {0} 步',
			'logviewer.hydrafusion.turnDetailIntro': '展开一轮以查看每个环节、它做出的决定以及它的花费。● 标记你实际收到输出的环节；✗ 标记被评审拒绝的环节。相同的环节也会出现在下方会话步骤概览中对应的步骤下。',
			'logviewer.hydrafusion.toggleLegsAriaLabel': '切换第 {0} 步的 Copilot Fusion 环节',
			'logviewer.hydrafusion.showLegsTitle': '显示此步骤背后的 Copilot Fusion 环节',
			'logviewer.hydrafusion.legsCaptionTotal': '⚡ 第 {0} 步的 Copilot Fusion 环节 — 总计',
			'logviewer.hydrafusion.modelChangedTitle': '模型较上一步已更改',
			'logviewer.hydrafusion.expandStepNote': '⚡ 展开某一步以查看其背后的 Copilot Fusion 环节',
		};
		for (const [key, chinese] of Object.entries(expected)) {
			assert.equal(t(key), chinese, `zh-cn value for ${key}`);
		}
	} finally {
		mock.setLanguage('en');
	}
});



test('l10n: Team Server diagnostics card strings resolve in English and zh-cn', () => {
	mock.setLanguage('en');
	const english: Record<string, string> = {
		'diagnostics.teamServer.configDetails': 'Configuration Details',
		'diagnostics.teamServer.serverUrl': 'Server URL',
		'diagnostics.teamServer.localSessionStats': 'Local Session Statistics',
		'diagnostics.teamServer.totalSessions': 'Total Sessions',
		'diagnostics.teamServer.localSessionFiles': 'Local session files',
		'diagnostics.teamServer.usageData': 'Usage Data',
		'diagnostics.teamServer.lastRollupUpload': 'Last rollup upload',
		'diagnostics.teamServer.fluencyScore': 'Fluency Score',
		'diagnostics.teamServer.uploadedSeparately': 'Uploaded separately',
		'diagnostics.teamServer.status': 'Status',
		'diagnostics.teamServer.sharingProfile': 'Sharing Profile',
		'diagnostics.teamServer.usageSync': 'Usage Sync',
		'diagnostics.teamServer.rollupUploadOnly': 'Rollup upload only',
		'diagnostics.teamServer.never': 'Never',
	};
	for (const [key, value] of Object.entries(english)) {
		assert.equal(t(key), value, `English value for ${key}`);
	}

	mock.setLanguage('zh-cn');
	try {
		const chinese: Record<string, string> = {
			'diagnostics.teamServer.configDetails': '\u914d\u7f6e\u8be6\u60c5',
			'diagnostics.teamServer.serverUrl': '\u670d\u52a1\u5668 URL',
			'diagnostics.teamServer.localSessionStats': '\u672c\u5730\u4f1a\u8bdd\u7edf\u8ba1',
			'diagnostics.teamServer.totalSessions': '\u4f1a\u8bdd\u603b\u6570',
			'diagnostics.teamServer.localSessionFiles': '\u672c\u5730\u4f1a\u8bdd\u6587\u4ef6',
			'diagnostics.teamServer.usageData': '\u4f7f\u7528\u6570\u636e',
			'diagnostics.teamServer.lastRollupUpload': '\u4e0a\u6b21\u6c47\u603b\u4e0a\u4f20',
			'diagnostics.teamServer.fluencyScore': '\u719f\u7ec3\u5ea6\u8bc4\u5206',
			'diagnostics.teamServer.uploadedSeparately': '\u5355\u72ec\u4e0a\u4f20',
			'diagnostics.teamServer.status': '\u72b6\u6001',
			'diagnostics.teamServer.sharingProfile': '\u5171\u4eab\u914d\u7f6e',
			'diagnostics.teamServer.usageSync': '\u4f7f\u7528\u6570\u636e\u540c\u6b65',
			'diagnostics.teamServer.rollupUploadOnly': '\u4ec5\u6c47\u603b\u4e0a\u4f20',
			'diagnostics.teamServer.never': '\u4ece\u4e0d',
		};
		for (const [key, value] of Object.entries(chinese)) {
			assert.equal(t(key), value, `zh-cn value for ${key}`);
		}
		// The two labels that carry the fix: the card was misleading because it did
		// not say which upload it measured, so a translated host losing that
		// distinction would reintroduce the ambiguity this change removes.
		assert.notEqual(t('diagnostics.teamServer.usageSync'), t('diagnostics.teamServer.fluencyScore'), 'The two Team Server timestamps must stay distinguishable in zh-cn');
	} finally {
		mock.setLanguage('en');
	}
});

test('l10n: Copilot Memory Files section strings resolve in English and zh-cn', () => {
	mock.setLanguage('en');
	const english: Record<string, string> = {
		'memoryFiles.sectionTitle': 'Copilot Memory Files',
		'memoryFiles.sectionSubtitle': 'Agent-written memory notes on disk (project conventions, decisions, scratch plans) \u2014 metadata only, content is never read',
		'memoryFiles.summary': '{0} files \u00b7 {1} total',
		'memoryFiles.staleSummary': '{0} stale (>{1}d)',
		'memoryFiles.largeSummary': '{0} unusually large (>{1}KB)',
		'memoryFiles.table.workspace': 'Workspace',
		'memoryFiles.table.repo': 'Repo',
		'memoryFiles.table.session': 'Session',
		'memoryFiles.table.global': 'Global',
		'memoryFiles.table.size': 'Size',
		'memoryFiles.table.stale': 'Stale',
		'memoryFiles.table.lastUpdated': 'Last updated',
		'memoryFiles.unknownWorkspace': 'Unknown workspace',
		'memoryFiles.globalWorkspaceLabel': 'User (global)',
		'memoryFiles.renderError': 'Memory files are temporarily unavailable due to a rendering error. Try Refresh.',
	};
	for (const [key, value] of Object.entries(english)) {
		assert.equal(t(key), value, `English value for ${key}`);
	}
	assert.equal(t('memoryFiles.summary', '4', '24 KB'), '4 files \u00b7 24 KB total');
	assert.equal(t('memoryFiles.staleSummary', '2', '90'), '2 stale (>90d)');
	assert.equal(t('memoryFiles.largeSummary', '1', '10'), '1 unusually large (>10KB)');

	mock.setLanguage('zh-cn');
	try {
		const chinese: Record<string, string> = {
			'memoryFiles.sectionTitle': 'Copilot \u8bb0\u5fc6\u6587\u4ef6',
			'memoryFiles.sectionSubtitle': '\u4ee3\u7406\u5199\u5165\u78c1\u76d8\u7684\u8bb0\u5fc6\u7b14\u8bb0\uff08\u9879\u76ee\u7ea6\u5b9a\u3001\u51b3\u7b56\u3001\u8349\u7a3f\u8ba1\u5212\uff09\u2014 \u4ec5\u5143\u6570\u636e\uff0c\u4ece\u4e0d\u8bfb\u53d6\u6587\u4ef6\u5185\u5bb9',
			'memoryFiles.summary': '{0} \u4e2a\u6587\u4ef6 \u00b7 \u5171 {1}',
			'memoryFiles.staleSummary': '{0} \u4e2a\u8fc7\u671f\uff08\u8d85\u8fc7 {1} \u5929\uff09',
			'memoryFiles.largeSummary': '{0} \u4e2a\u5f02\u5e38\u5927\uff08\u8d85\u8fc7 {1}KB\uff09',
			'memoryFiles.table.workspace': '\u5de5\u4f5c\u533a',
			'memoryFiles.table.repo': '\u4ed3\u5e93',
			'memoryFiles.table.session': '\u4f1a\u8bdd',
			'memoryFiles.table.global': '\u5168\u5c40',
			'memoryFiles.table.size': '\u5927\u5c0f',
			'memoryFiles.table.stale': '\u8fc7\u671f',
			'memoryFiles.table.lastUpdated': '\u6700\u8fd1\u66f4\u65b0',
			'memoryFiles.unknownWorkspace': '\u672a\u77e5\u5de5\u4f5c\u533a',
			'memoryFiles.globalWorkspaceLabel': '\u7528\u6237\uff08\u5168\u5c40\uff09',
			'memoryFiles.renderError': '\u7531\u4e8e\u6e32\u67d3\u9519\u8bef\uff0c\u8bb0\u5fc6\u6587\u4ef6\u6682\u65f6\u4e0d\u53ef\u7528\u3002\u8bf7\u5c1d\u8bd5\u5237\u65b0\u3002',
		};
		for (const [key, value] of Object.entries(chinese)) {
			assert.equal(t(key), value, `zh-cn value for ${key}`);
		}
	} finally {
		mock.setLanguage('en');
	}
});

test('l10n: Copilot Repository Memories section strings resolve in English and zh-cn', () => {
	mock.setLanguage('en');
	const english: Record<string, string> = {
		'serverMemories.sectionTitle': 'Copilot Repository Memories',
		'serverMemories.sectionSubtitle': 'Facts the Copilot coding agent has stored server-side for this repository (GitHub Settings \u2192 Copilot \u2192 Memory)',
		'serverMemories.summary': '{0} memories \u00b7 {1} subjects',
		'serverMemories.documentedSummary': '{0} already cite an instruction or documentation file',
		'serverMemories.staleSummary': '{0} cite only files that no longer exist',
		'serverMemories.promoteHeading': 'Worth adding to AGENTS.md',
		'serverMemories.promoteHint': 'The agent learned these from code alone, so it re-derives them every run. Writing them into an instruction file makes them free.',
		'serverMemories.repeatBadge': 're-learned {0}\u00d7',
		'serverMemories.table.subject': 'Subject',
		'serverMemories.table.fact': 'Fact',
		'serverMemories.table.sources': 'Sources',
		'serverMemories.disabled': 'Memory is turned off for this repository.',
		'serverMemories.unavailable': 'Repository memories could not be read: {0}',
		'serverMemories.renderError': 'Repository memories are temporarily unavailable due to a rendering error. Try Refresh.',
		'serverMemories.truncated': 'Partial — more may exist',
		'serverMemories.truncatedTooltip': 'The server returned a full page of memories, so the counts above describe what was read, not the whole store. These routes have no pagination, so the rest cannot be fetched.',
	};
	for (const [key, value] of Object.entries(english)) {
		assert.equal(t(key), value, `English value for ${key}`);
	}
	// The placeholder-bearing keys are the ones a typo silently breaks: a wrong index leaves
	// a literal "{0}" in the rendered section rather than failing anywhere visible.
	assert.equal(t('serverMemories.summary', '340', '191'), '340 memories \u00b7 191 subjects');
	assert.equal(t('serverMemories.documentedSummary', '99'), '99 already cite an instruction or documentation file');
	assert.equal(t('serverMemories.staleSummary', '4'), '4 cite only files that no longer exist');
	assert.equal(t('serverMemories.repeatBadge', '12'), 're-learned 12\u00d7');
	assert.equal(t('serverMemories.unavailable', 'HTTP 403'), 'Repository memories could not be read: HTTP 403');

	mock.setLanguage('zh-cn');
	try {
		const chinese: Record<string, string> = {
			'serverMemories.sectionTitle': 'Copilot \u4ed3\u5e93\u8bb0\u5fc6',
			'serverMemories.sectionSubtitle': 'Copilot \u7f16\u7801\u4ee3\u7406\u4e3a\u672c\u4ed3\u5e93\u5b58\u50a8\u5728\u670d\u52a1\u7aef\u7684\u4e8b\u5b9e\uff08GitHub \u8bbe\u7f6e \u2192 Copilot \u2192 \u8bb0\u5fc6\uff09',
			'serverMemories.summary': '{0} \u6761\u8bb0\u5fc6 \u00b7 {1} \u4e2a\u4e3b\u9898',
			'serverMemories.documentedSummary': '{0} \u6761\u5df2\u5f15\u7528\u6307\u4ee4\u6216\u6587\u6863\u6587\u4ef6',
			'serverMemories.staleSummary': '{0} \u6761\u4ec5\u5f15\u7528\u4e86\u5df2\u4e0d\u5b58\u5728\u7684\u6587\u4ef6',
			'serverMemories.promoteHeading': '\u5efa\u8bae\u5199\u5165 AGENTS.md',
			'serverMemories.repeatBadge': '\u91cd\u590d\u5b66\u4e60 {0} \u6b21',
			'serverMemories.table.subject': '\u4e3b\u9898',
			'serverMemories.table.fact': '\u4e8b\u5b9e',
			'serverMemories.table.sources': '\u6765\u6e90',
			'serverMemories.disabled': '\u672c\u4ed3\u5e93\u5df2\u5173\u95ed\u8bb0\u5fc6\u529f\u80fd\u3002',
			'serverMemories.unavailable': '\u65e0\u6cd5\u8bfb\u53d6\u4ed3\u5e93\u8bb0\u5fc6\uff1a{0}',
			'serverMemories.renderError': '\u7531\u4e8e\u6e32\u67d3\u9519\u8bef\uff0c\u4ed3\u5e93\u8bb0\u5fc6\u6682\u65f6\u4e0d\u53ef\u7528\u3002\u8bf7\u5c1d\u8bd5\u5237\u65b0\u3002',
			'serverMemories.truncated': '部分结果 — 可能还有更多',
			'serverMemories.truncatedTooltip': '服务器返回了整页记忆，因此上述计数只反映已读取的部分，而非全部。该接口不支持分页，因此无法获取剩余内容。',
		};
		for (const [key, value] of Object.entries(chinese)) {
			assert.equal(t(key), value, `zh-cn value for ${key}`);
		}
		assert.equal(t('serverMemories.summary', '340', '191'), '340 \u6761\u8bb0\u5fc6 \u00b7 191 \u4e2a\u4e3b\u9898');
	} finally {
		mock.setLanguage('en');
	}
});

test('l10n: Copilot Repository Memories scope, action and documented-list strings resolve in English and zh-cn', () => {
	mock.setLanguage('en');
	assert.equal(t('serverMemories.scope', 'o/n', '/repo'), 'Memories GitHub stores for o/n, the repository checked out at /repo. Shared by everyone working on this repository — not specific to this VS Code workspace.');
	assert.equal(t('serverMemories.scopeNoPath', 'o/n'), 'Memories GitHub stores for o/n. Shared by everyone working on this repository — not specific to this VS Code workspace.');
	assert.equal(t('serverMemories.multiRootNote', '3'), 'This workspace has 3 folders; only the first folder backed by a GitHub repository is shown.');
	assert.equal(t('serverMemories.localVsServer'), 'Unlike Copilot Memory Files (local notes, per machine and workspace), these live on GitHub, per repository.');
	assert.equal(t('serverMemories.targetExisting', 'AGENTS.md'), 'Suggested file: AGENTS.md.');
	assert.equal(t('serverMemories.targetNew', 'AGENTS.md'), 'Suggested file: AGENTS.md (does not exist yet; Copilot will be asked to create it).');
	assert.equal(t('serverMemories.table.action'), 'Action');
	assert.equal(t('serverMemories.askCopilot'), 'Ask Copilot');
	assert.equal(t('serverMemories.askCopilotTooltip', 'AGENTS.md'), 'Drafts a Copilot Chat prompt to verify this fact against its sources and add it to AGENTS.md. Nothing is sent until you press Enter.');
	assert.equal(t('serverMemories.documentedHeading'), 'Already documented');
	assert.equal(t('serverMemories.documentedHint'), 'These memories cite an instruction or documentation file (AGENTS.md, .github/instructions, skills, agents or docs/). Check that the cited file still states the fact before deleting the memory from the repository\'s Settings → Copilot → Memory page on GitHub. Keep memories whose cited file is marked missing: they may be the only remaining copy.');
	assert.equal(t('serverMemories.table.citedFile'), 'Cited file');
	assert.equal(t('serverMemories.openFile'), 'Open file');
	assert.equal(t('serverMemories.showingOf', '10', '99'), 'showing 10 of 99');

	mock.setLanguage('zh-cn');
	try {
		assert.equal(t('serverMemories.scope', 'o/n', '/repo'), 'GitHub 为 o/n 存储的记忆，该仓库检出于 /repo。由所有参与本仓库的人共享，并非特定于此 VS Code 工作区。');
		assert.equal(t('serverMemories.multiRootNote', '3'), '此工作区有 3 个文件夹；仅显示第一个由 GitHub 仓库支持的文件夹。');
		assert.equal(t('serverMemories.askCopilot'), '询问 Copilot');
		assert.equal(t('serverMemories.documentedHeading'), '已记录');
		assert.equal(t('serverMemories.openFile'), '打开文件');
		assert.equal(t('serverMemories.table.action'), '操作');
		assert.equal(t('serverMemories.table.citedFile'), '引用的文件');
		assert.equal(t('serverMemories.scopeNoPath', 'o/n'), 'GitHub 为 o/n 存储的记忆。由所有参与本仓库的人共享，并非特定于此 VS Code 工作区。');
		assert.equal(t('serverMemories.localVsServer'), '与 Copilot 记忆文件（本地笔记，按机器和工作区）不同，这些记忆按仓库存储在 GitHub 上。');
		assert.equal(t('serverMemories.targetExisting', 'AGENTS.md'), '建议文件：AGENTS.md。');
		assert.equal(t('serverMemories.targetNew', 'AGENTS.md'), '建议文件：AGENTS.md（尚不存在；将请 Copilot 创建）。');
		assert.equal(t('serverMemories.askCopilotTooltip', 'AGENTS.md'), '起草一条 Copilot Chat 提示，先对照来源验证此事实，再将其添加到 AGENTS.md。在您按 Enter 之前不会发送任何内容。');
		assert.equal(t('serverMemories.documentedHint'), '这些记忆引用了指令或文档文件（AGENTS.md、.github/instructions、skills、agents 或 docs/）。在 GitHub 仓库的 设置 → Copilot → 记忆 页面中删除记忆之前，请先确认引用的文件仍然包含该事实。引用文件标记为缺失的记忆请保留：它们可能是唯一剩下的副本。');
		// The zh-CN template puts the total first, so this catches a swapped placeholder.
		assert.equal(t('serverMemories.showingOf', '10', '99'), '显示 99 条中的 10 条');
	} finally {
		mock.setLanguage('en');
	}
});

test('l10n: server-memory summary counts agree with their verb in English, and resolve in zh-cn', () => {
	mock.setLanguage('en');
	assert.equal(t('serverMemories.documentedSummaryOne', '1'), '1 already cites an instruction or documentation file');
	assert.equal(t('serverMemories.staleSummaryOne', '1'), '1 cites only files that no longer exist');
	mock.setLanguage('zh-cn');
	try {
		assert.equal(t('serverMemories.documentedSummaryOne', '1'), '1 条已引用指令或文档文件');
		assert.equal(t('serverMemories.staleSummaryOne', '1'), '1 条仅引用了已不存在的文件');
	} finally {
		mock.setLanguage('en');
	}
});

test('l10n: server-memory stale-row, open-refusal and missing-file strings resolve in English and zh-cn', () => {
	mock.setLanguage('en');
	assert.equal(t('serverMemories.citedFileMissing'), 'missing');
	assert.equal(t('serverMemories.draftRowChanged'), 'Not drafting a prompt: the repository memories changed since this list was shown. The section has been refreshed.');
	assert.equal(t('serverMemories.openRefused', 'docs/x.md'), 'Not opening docs/x.md: it is no longer a cited file inside this checkout.');
	mock.setLanguage('zh-cn');
	try {
		assert.equal(t('serverMemories.citedFileMissing'), '缺失');
		assert.equal(t('serverMemories.draftRowChanged'), '未起草提示：自显示此列表以来仓库记忆已更改。该板块已刷新。');
		assert.equal(t('serverMemories.openRefused', 'docs/x.md'), '未打开 docs/x.md：它已不再是此检出中被引用的文件。');
	} finally {
		mock.setLanguage('en');
	}
});

test('l10n: server-memory draft refusals resolve in English and zh-cn', () => {
	mock.setLanguage('en');
	assert.equal(t('serverMemories.draftBlocked', 'AGENTS.md'), 'Not drafting a prompt: AGENTS.md is not a regular file inside this checkout.');
	assert.equal(t('serverMemories.draftNoTarget'), 'Not drafting a prompt: no safe instruction file was found in this checkout.');
	assert.equal(t('serverMemories.draftNoLiveSource'), "Not drafting a prompt: none of this memory's cited files exists in this checkout any more. The section will refresh.");
	assert.equal(t('serverMemories.openContextChanged'), "Not opening the file: the workspace now points at a different repository than these memories were read for. The section will refresh.");
	assert.equal(t('serverMemories.draftContextChanged'), 'Not drafting a prompt: the workspace now points at a different repository than these memories were read for. The section will refresh.');
	mock.setLanguage('zh-cn');
	try {
		assert.equal(t('serverMemories.draftBlocked', 'AGENTS.md'), '未起草提示：AGENTS.md 不是此检出中的常规文件。');
		assert.equal(t('serverMemories.draftNoLiveSource'), "未起草提示：此记忆引用的文件在此检出中均已不存在。该板块将刷新。");
		assert.equal(t('serverMemories.openContextChanged'), "未打开文件：工作区现在指向的仓库与读取这些记忆时的仓库不同。该板块将刷新。");
		assert.equal(t('serverMemories.draftContextChanged'), '未起草提示：工作区现在指向的仓库与读取这些记忆时的仓库不同。该板块将刷新。');
		assert.equal(t('serverMemories.draftNoTarget'), '未起草提示：在此检出中未找到安全的指令文件。');
	} finally {
		mock.setLanguage('en');
	}
});

test('l10n: Copilot Budget gauge keys resolve in English', () => {
	// Back the "🎯 Copilot Budget" tooltip row, which folds untracked (other
	// devices/cloud) usage into the headline total so it agrees with the bar's
	// percentage, plus its sub-rows: the tracked/untracked split on one line each
	// and remaining budget on its own. A missing key would put a raw key like
	// `tooltip.budgetRemaining` in the hover tooltip.
	assert.equal(t('tooltip.copilotBudgetLabel'), 'Copilot Budget');
	assert.equal(t('tooltip.budgetRemaining', '$40.79'), '$40.79 left');
	assert.equal(t('tooltip.budgetOverBy', '$12.34'), '$12.34 over');
	assert.equal(t('tooltip.budgetTrackedHere', '$556.61'), '$556.61 tracked here');
	assert.equal(t('tooltip.budgetUntracked', '$202.60'), '$202.60 untracked (other devices/cloud)');
});

test('l10n: Copilot Budget gauge keys resolve in zh-cn', () => {
	mock.setLanguage('zh-cn');
	try {
		assert.equal(t('tooltip.copilotBudgetLabel'), 'Copilot 预算');
		assert.equal(t('tooltip.budgetRemaining', '$40.79'), '剩余 $40.79');
		assert.equal(t('tooltip.budgetOverBy', '$12.34'), '超出 $12.34');
		assert.equal(t('tooltip.budgetTrackedHere', '$556.61'), '本设备跟踪 $556.61');
		assert.equal(t('tooltip.budgetUntracked', '$202.60'), '未跟踪(其他设备/云端) $202.60');
	} finally {
		mock.setLanguage('en');
	}
});

test('l10n: Claude Desktop coverage keys resolve in English', () => {
	// Back the Recent Sessions banner that explains why Claude Desktop lists more
	// sessions than this machine can measure. The three summary variants exist
	// because both counts drive agreement independently.
	assert.equal(
		t('usage.claudeDesktopCoverage.summary.oneOfOne', '1', '1'),
		'1 of 1 Claude Desktop session known to this machine has no local transcript left, so it cannot be measured here',
	);
	assert.equal(
		t('usage.claudeDesktopCoverage.summary.singular', '1', '12'),
		'1 of 12 Claude Desktop sessions known to this machine has no local transcript left, so it cannot be measured here',
	);
	assert.equal(
		t('usage.claudeDesktopCoverage.summary.plural', '69', '145'),
		'69 of 145 Claude Desktop sessions known to this machine have no local transcript left, so they cannot be measured here',
	);
	assert.match(t('usage.claudeDesktopCoverage.tooltip'), /cleanupPeriodDays/);
	assert.match(t('usage.claudeDesktopCoverage.tooltip'), /never write a transcript to this machine/);
});

test('l10n: Claude Desktop coverage keys resolve in zh-cn', () => {
	mock.setLanguage('zh-cn');
	try {
		// Chinese has no verb agreement, so all three variants share one phrasing —
		// but each key must still resolve, or the banner renders a raw key.
		for (const key of ['oneOfOne', 'singular', 'plural']) {
			assert.equal(
				t(`usage.claudeDesktopCoverage.summary.${key}`, '69', '145'),
				'此计算机已知的 145 个 Claude Desktop 会话中，有 69 个已没有本地记录，因此无法在此处统计',
				`zh-cn value for summary.${key}`,
			);
		}
		assert.match(t('usage.claudeDesktopCoverage.tooltip'), /cleanupPeriodDays/);
	} finally {
		mock.setLanguage('en');
	}
});

// ---------------------------------------------------------------------------
// Personalized Insights catalog (issue #2081)
//
// insightsEngine.ts holds 50+ user-facing insights whose titles, bodies and
// action labels all resolve through injected `ctx.translate`. Per AGENTS.md's
// "Localization changes require test coverage" rule, that whole surface needs
// English + zh-CN coverage — table-driven over the catalog and the bundle
// rather than one assertion per key, because there are ~180 of them.
// ---------------------------------------------------------------------------

const INSIGHT_PREFIX = 'insight.';

/** Every `insight.*` key shipped in the English bundle. */
function insightKeys(): string[] {
	return Object.keys(ENGLISH_BUNDLE).filter(k => k.startsWith(INSIGHT_PREFIX));
}

/** The `{0}`, `{1}` … indices a template uses, as a sorted array. */
function placeholders(template: string): string[] {
	return [...new Set([...template.matchAll(/\{(\d+)\}/g)].map(m => m[1]))].sort();
}

test('insights l10n: the catalog actually has keys to cover', () => {
	// Guards the tests below against silently passing on an empty set if the
	// catalog is ever refactored to a different key prefix.
	assert.ok(insightKeys().length > 150, `expected the insight catalog's keys, got ${insightKeys().length}`);
	assert.equal(INSIGHT_CATALOG.length, 56, 'catalog size changed — update the expected count deliberately');
});

test('insights l10n: every catalog title and action label resolves in English', () => {
	for (const def of INSIGHT_CATALOG) {
		for (const key of [def.titleKey, def.actionLabelKey, def.secondaryActionLabelKey]) {
			if (key === undefined) { continue; }
			const value = t(key);
			assert.notEqual(value, key, `${def.id}: "${key}" has no entry in package.nls.json`);
			assert.ok(value.length > 0, `${def.id}: "${key}" resolved to an empty string`);
		}
	}
});

test('insights l10n: every catalog title and action label resolves in zh-cn', () => {
	mock.setLanguage('zh-cn');
	try {
		for (const def of INSIGHT_CATALOG) {
			for (const key of [def.titleKey, def.actionLabelKey, def.secondaryActionLabelKey]) {
				if (key === undefined) { continue; }
				const value = t(key);
				assert.notEqual(value, key, `${def.id}: "${key}" missing from package.nls.zh-cn.json`);
				// Not asserting the text differs from English: a few labels are
				// product names or command names that correctly stay identical.
				assert.ok(value.length > 0, `${def.id}: "${key}" resolved to an empty string in zh-cn`);
			}
		}
	} finally {
		mock.setLanguage('en');
	}
});

test('insights l10n: every insight key has a zh-cn translation', () => {
	mock.setLanguage('zh-cn');
	try {
		const untranslated = insightKeys().filter(k => t(k) === ENGLISH_BUNDLE[k]);
		// Every insight string is prose, so unlike the two known product-name keys
		// elsewhere in the bundle, none of these may fall back to English.
		assert.deepEqual(untranslated, [], 'these insight keys fall back to English on a zh-cn install');
	} finally {
		mock.setLanguage('en');
	}
});

test('insights l10n: zh-cn templates use exactly the English placeholder set', () => {
	// Order may differ — zh-CN deliberately reorders clauses in several of these
	// (e.g. lowContextDiversity puts the session count before the percentage) —
	// but a *missing* index silently drops a live number from the sentence, and
	// an *extra* one renders a literal "{3}" to the user.
	const mismatches: string[] = [];
	for (const key of insightKeys()) {
		mock.setLanguage('zh-cn');
		const zh = t(key);
		mock.setLanguage('en');
		const en = t(key);
		const a = placeholders(en).join(','), b = placeholders(zh).join(',');
		if (a !== b) { mismatches.push(`${key}: en={${a}} zh-cn={${b}}`); }
	}
	mock.setLanguage('en');
	assert.deepEqual(mismatches, []);
});

test('insights l10n: the bundle carries no orphaned insight keys', () => {
	// A key nobody references is dead weight a translator still pays for. Keys
	// are built dynamically (`plural()` appends `.one`/`.other`, and a couple of
	// insights compose `.oneSession.otherEvents`-style suffixes), so a key counts
	// as referenced when it — or the prefix it is derived from — appears in the
	// engine's source.
	// Tests run compiled out of `out/`, so __dirname does not sit next to the
	// real source tree — same hop the other source-reading tests use.
	const source = readFileSync(join(__dirname, '../../../../../src/insightsEngine.ts'), 'utf8');
	const orphans = insightKeys().filter(key => {
		const parts = key.split('.');
		// Try the full key, then progressively shorter prefixes, down to the two
		// dynamic suffix segments this file actually builds.
		for (let drop = 0; drop <= 2; drop++) {
			const candidate = parts.slice(0, parts.length - drop).join('.');
			if (candidate.length <= INSIGHT_PREFIX.length) { continue; }
			// Either a plain `'insight.x.y'` literal or the fixed head of a
			// template literal whose suffix is computed (`` `insight.x.${form}` ``).
			// Anchoring on the opening quote character keeps a key from matching a
			// longer, unrelated key that merely starts with the same text.
			// Every quote style, not just the one insightsEngine.ts happens to use
			// today — matching one silently turns a style change into false orphans.
			if (["'", '\"', '`'].some((q) => source.includes(q + candidate))) { return false; }
		}
		return true;
	});
	assert.deepEqual(orphans, [], 'these insight keys are in the bundle but never referenced');
});

test('insights l10n: evaluated insights never leak a raw key into the UI', () => {
	// The end-to-end guard the per-key tests cannot give: t() falls back to
	// returning the key itself for an unknown key, so a typo inside buildBody
	// ships "insight.foo.body" as the visible body text rather than throwing.
	const seen: string[] = [];
	for (const lang of ['en', 'zh-cn']) {
		mock.setLanguage(lang);
		try {
			for (const ctx of insightFixtureContexts(t)) {
				for (const insight of evaluateInsights(ctx, {}, 7, null)) {
					for (const text of [insight.title, insight.body, insight.actionLabel, insight.secondaryActionLabel, insight.learnMoreLabel]) {
						if (text && text.includes(INSIGHT_PREFIX)) {
							seen.push(`${lang}/${insight.id}: ${text}`);
						}
					}
				}
			}
		} finally {
			mock.setLanguage('en');
		}
	}
	assert.deepEqual(seen, [], 'unresolved localization keys rendered as insight text');
});

test('insights l10n: the fixtures render every insight in the catalog', () => {
	// The guarantee the "never leak a raw key" test above depends on: it can only
	// catch a bad key inside an insight that actually fires. Without this, adding
	// an insight with no matching fixture would quietly shrink that test's reach
	// instead of failing.
	const fired = new Set<string>();
	for (const ctx of insightFixtureContexts(t)) {
		for (const insight of evaluateInsights(ctx, {}, 7, null)) { fired.add(insight.id); }
	}
	const never = INSIGHT_CATALOG.map(d => d.id).filter(id => !fired.has(id));
	assert.deepEqual(never, [], 'add a fixture context to test/unit/fixtures/insightContexts.ts for these');
});
// ---------------------------------------------------------------------------
// Locale resolution across script and region variants
//
// Raised in review on #2138: the native hosts (and resolveLocaleId itself) only
// tried the full tag and its bare language, so `zh-Hans` — Simplified Chinese
// with a script but no region — fell through to English even though a zh-cn
// bundle ships. Matching on language + script after Intl maximization fixes the
// whole family at once, while keeping Traditional Chinese out.
// ---------------------------------------------------------------------------

test('l10n: Simplified Chinese tags all resolve to the zh-cn bundle', () => {
	for (const tag of ['zh', 'zh-cn', 'zh-CN', 'zh-Hans', 'zh-Hans-CN', 'zh-SG']) {
		assert.equal(resolvedLocale(tag), 'zh-cn', `${tag} should get Simplified Chinese`);
	}
});

test('l10n: Traditional Chinese tags never get the Simplified bundle', () => {
	// The regression this guards is worse than showing English: Traditional
	// readers would be served Simplified text as if it were their language.
	for (const tag of ['zh-TW', 'zh-Hant', 'zh-Hant-TW', 'zh-HK', 'zh-MO']) {
		assert.equal(resolvedLocale(tag), 'en', `${tag} must not get Simplified Chinese`);
	}
});

test('l10n: unshipped and malformed tags fall back to English', () => {
	// `constructor`/`__proto__` also cover the prototype-pollution guard: a
	// lowercase prototype key must not read back as a shipped locale.
	for (const tag of ['fr', 'de-DE', 'pt-BR', 'constructor', '__proto__', 'not a tag', '']) {
		assert.equal(resolvedLocale(tag), 'en', `${tag || '(empty)'} should fall back to English`);
	}
});

test('l10n: zh-Hans actually renders Chinese strings, not just resolves', () => {
	mock.setLanguage('zh-Hans');
	try {
		assert.equal(t('nav.btnRefresh'), '刷新');
	} finally {
		mock.setLanguage('en');
	}
});

// ---------------------------------------------------------------------------
// What's New catalog (step 5 of the localization ADR)
//
// catalog.ts is a pure module holding nls keys rather than prose; extension.ts
// resolves them at the render boundary. These keys reach two surfaces — the
// What's New view and the one-a-day toast — so an unresolved one is doubly
// visible.
// ---------------------------------------------------------------------------

test('whats-new l10n: every catalog key resolves in English and zh-cn', () => {
	const keys: string[] = [];
	for (const release of WHATS_NEW_RELEASES) {
		keys.push(release.headlineKey);
		for (const feature of release.features) {
			keys.push(feature.titleKey, feature.descriptionKey);
		}
	}
	assert.ok(keys.length > 20, `expected the whole catalog's keys, got ${keys.length}`);

	for (const key of keys) {
		assert.notEqual(t(key), key, `${key} has no package.nls.json entry`);
	}

	mock.setLanguage('zh-cn');
	try {
		const untranslated = keys.filter(k => t(k) === ENGLISH_BUNDLE[k]);
		// Release headlines and feature copy are prose; none may fall back.
		assert.deepEqual(untranslated, [], 'these What\'s New keys fall back to English on zh-cn');
	} finally {
		mock.setLanguage('en');
	}
});

test('l10n: backend Sync Now warnings resolve in English and zh-cn', () => {
	assert.equal(t('backend.syncNow.profileOff'), 'Backend sync is off because the sharing profile is set to Off. Choose another profile to upload data.');
	assert.equal(t('backend.syncNow.notConfigured'), 'Backend is not fully configured. Run "Configure Backend" for Azure Storage or "Configure Team Server Backend" for the Team Server.');
	mock.setLanguage('zh-cn');
	try {
		assert.equal(t('backend.syncNow.profileOff'), '后端同步已关闭，因为共享配置文件设置为“关闭”。请选择其他配置文件以上传数据。');
		assert.equal(t('backend.syncNow.notConfigured'), '后端尚未完全配置。请运行“配置后端”以设置 Azure 存储，或运行“配置团队服务器后端”以设置团队服务器。');
	} finally {
		mock.setLanguage('en');
	}
});

test('l10n: backend Sync Now progress and success text resolve in English and zh-cn', () => {
	assert.equal(t('backend.syncNow.synced', t('backend.syncNow.target.teamServer')), 'Synced to Team Server successfully');
	assert.equal(t('backend.syncNow.synced', t('backend.syncNow.target.azure')), 'Synced to Azure successfully');
	assert.equal(t('backend.syncNow.progress', t('backend.syncNow.target.both')), 'Syncing to Azure and Team Server...');
	mock.setLanguage('zh-cn');
	try {
		assert.equal(t('backend.syncNow.synced', t('backend.syncNow.target.teamServer')), '已成功同步到团队服务器');
		assert.equal(t('backend.syncNow.progress', t('backend.syncNow.target.both')), '正在同步到Azure 和团队服务器...');
	} finally {
		mock.setLanguage('en');
	}
});

test('l10n: backend Sync Now failure and nothing-sent text resolve in English and zh-cn', () => {
	assert.equal(t('backend.syncNow.failed', 'Team Server'), 'Upload to Team Server failed. See the AI Engineering Fluency output channel for details.');
	assert.equal(t('backend.syncNow.nothingSent', 'Team Server'), 'Nothing was uploaded to Team Server. Another VS Code window may be syncing, or the Team Server needs a GitHub sign-in. See the output channel for details.');
	mock.setLanguage('zh-cn');
	try {
		assert.equal(t('backend.syncNow.failed', '团队服务器'), '上传到团队服务器失败。有关详细信息，请查看 AI Engineering Fluency 输出通道。');
		assert.equal(t('backend.syncNow.nothingSent', '团队服务器'), '未向团队服务器上传任何数据。可能有另一个 VS Code 窗口正在同步，或者团队服务器需要登录 GitHub。有关详细信息，请查看输出通道。');
	} finally {
		mock.setLanguage('en');
	}
});

test('l10n: per-account budget strings resolve in English and zh-cn', () => {
	mock.setLanguage('en');
	const english: Record<string, string> = {
		'accountBudgets.title': 'GitHub accounts in VS Code',
		'accountBudgets.usedLeft': '{0} / {1} used · {2}% left',
		'accountBudgets.resets': 'resets {0}',
		'accountBudgets.noQuota': 'No metered budget on this plan',
		'accountBudgets.unavailable': 'Budget unavailable',
		'accountBudgets.noSession': 'Sign in with this account from the Accounts menu to see its budget',
		'accountBudgets.lookupFailed': 'Copilot plan lookup failed ({0})',
	};
	for (const [key, value] of Object.entries(english)) {
		assert.equal(t(key), value, `English value for ${key}`);
	}

	mock.setLanguage('zh-cn');
	try {
		const chinese: Record<string, string> = {
			'accountBudgets.title': 'VS Code 中的 GitHub 帐户',
			'accountBudgets.usedLeft': '已使用 {0} / {1} · 剩余 {2}%',
			'accountBudgets.resets': '{0} 重置',
			'accountBudgets.noQuota': '此计划没有计量预算',
			'accountBudgets.unavailable': '预算不可用',
			'accountBudgets.noSession': '请从“帐户”菜单使用此帐户登录以查看其预算',
			'accountBudgets.lookupFailed': 'Copilot 计划查询失败（{0}）',
		};
		assert.deepEqual(Object.keys(chinese).sort(), Object.keys(english).sort(), 'every new key has a zh-cn assertion');
		for (const [key, value] of Object.entries(chinese)) {
			assert.equal(t(key), value, `zh-cn value for ${key}`);
		}
	} finally {
		mock.setLanguage('en');
	}
});

test('l10n: Diagnostics API-driven budget hint strings resolve in English and zh-cn', () => {
	mock.setLanguage('en');
	assert.equal(t('diagnostics.apiBudgetHint.label'), "ℹ️ API-driven budget:");
	assert.equal(t('diagnostics.apiBudgetHint.body'), "Your premium_interactions quota entitlement is {0}/month. If the budget above is 0 or empty, this API value will be used as your effective budget.");
	mock.setLanguage('zh-cn');
	try {
		assert.equal(t('diagnostics.apiBudgetHint.label'), "ℹ️ API 驱动的预算：");
		assert.equal(t('diagnostics.apiBudgetHint.body'), "您的 premium_interactions 配额权益为 {0}/月。如果上方预算为 0 或为空，将使用此 API 值作为有效预算。");
	} finally {
		mock.setLanguage('en');
	}
});

test('l10n: the repeated-task insight names the Insights tab as Skill Suggestions\' location', () => {
	assert.equal(t('insight.repeatedTaskSkillCandidate.more.one', 1), '1 more repeated task found — see Insights → Skill Suggestions.');
	assert.equal(t('insight.repeatedTaskSkillCandidate.more.other', 2), '2 more repeated tasks found — see Insights → Skill Suggestions.');
	assert.equal(t('insight.repeatedTaskSkillCandidate.seeDetails'), 'See Insights → Skill Suggestions for details.');
	mock.setLanguage('zh-cn');
	try {
		assert.equal(t('insight.repeatedTaskSkillCandidate.more.one', 1), '另外还发现 1 个重复任务——请查看洞察 → 技能建议。');
		assert.equal(t('insight.repeatedTaskSkillCandidate.more.other', 2), '另外还发现 2 个重复任务——请查看洞察 → 技能建议。');
		assert.equal(t('insight.repeatedTaskSkillCandidate.seeDetails'), '详情请查看洞察 → 技能建议。');
	} finally {
		mock.setLanguage('en');
	}
});

test('l10n: Tools & Integrations tool-execution section strings resolve in both languages', () => {
	assert.equal(t('usage.toolExec.reliability.title'), 'Tool execution reliability');
	assert.equal(t('usage.toolExec.latency.title'), 'Tool latency profile');
	assert.equal(t('usage.toolExec.mcp.title'), 'MCP server health');
	assert.equal(t('usage.toolExec.costSpeed.title'), 'Cost vs speed map');
	assert.equal(t('usage.toolExec.costSpeed.hint'), 'top-right = heavy & slow');
	assert.equal(t('usage.toolExec.mcpLabel', '1,211', '6%'), '1,211 · 6% fail');
	assert.equal(t('usage.toolExec.legend.failure'), 'Failure');
	assert.equal(t('usage.toolExec.empty.mcp'), 'No MCP server calls with a recorded outcome in this period.');
	mock.setLanguage('zh-cn');
	try {
		assert.equal(t('usage.toolExec.reliability.title'), '工具执行可靠性');
		assert.equal(t('usage.toolExec.latency.title'), '工具延迟分布');
		assert.equal(t('usage.toolExec.mcp.title'), 'MCP 服务器健康度');
		assert.equal(t('usage.toolExec.costSpeed.title'), '成本与速度图');
		assert.equal(t('usage.toolExec.mcpLabel', '1,211', '6%'), '1,211 · 6% 失败');
		assert.equal(t('usage.toolExec.legend.failure'), '失败');
	} finally {
		mock.setLanguage('en');
	}
});

test('l10n: tool-execution tooltips, table headers and the 0.19.1 What\'s New entry resolve in both languages', () => {
	assert.equal(t('usage.toolExec.tip.reliability', 'View', '30', '10'), 'View: 30 succeeded, 10 failed');
	assert.equal(t('usage.toolExec.tip.latency', 'Bash', '3.3s', '55s', '451'), 'Bash: p50 3.3s, p95 55s, 451 calls');
	assert.equal(t('usage.toolExec.table.show'), 'Show as table');
	assert.equal(t('usage.toolExec.col.completed'), 'Completed calls');
	assert.equal(t('usage.toolExec.empty.latency'), 'No tool latency data yet. It is recorded from Copilot CLI, JetBrains, Claude Code and Claude Desktop sessions.');
	assert.equal(t('whatsNew.release.0.19.1.headline'), 'The Tools & Integrations tab now shows how reliable and how slow each tool is, which MCP servers fail, and a cost-vs-speed map of your built-in, subagent and skill tools.');
	assert.equal(t('whatsNew.feature.usage.tool-execution-stats.title'), 'Tool reliability, latency and MCP health');
	assert.ok(t('whatsNew.feature.usage.tool-execution-stats.description').includes('cost-vs-speed map'));
	assert.equal(t('whatsNew.feature.whatsnew.view-index.title'), 'View index');
	assert.equal(t('whatsNew.logviewerHint'), 'Open a session from this list to see it in the Session Log Viewer.');
	assert.equal(t('viewIndex.navigationFailed', 'boom'), 'Could not open that view: boom');
	assert.ok(t('whatsNew.feature.whatsnew.view-index.description').startsWith('A searchable map of every view, tab and section'));
	assert.equal(t('whatsNew.footer', '0.19.1'), 'Running version 0.19.1. The full changelog, including fixes, ships with the extension.');
	assert.equal(t('viewIndex.summary', '97', '10'), '97 entries across 10 views');
	assert.equal(t('viewIndex.matchMany', '3'), '3 matches');
	assert.equal(t('viewIndex.noMatchStatus', 'xyz'), 'Nothing matches “xyz”. Try fewer or shorter words.');
	assert.equal(t('viewIndex.searchPlaceholder'), 'Search views, tabs and sections…');
	assert.equal(t('viewIndex.searchLabel'), 'Search the view index');
	assert.equal(t('viewIndex.treeLabel'), 'View index');
	assert.equal(t('viewIndex.expand', 'Usage'), 'Expand Usage');
	assert.equal(t('viewIndex.collapse', 'Usage'), 'Collapse Usage');
	assert.equal(t('viewIndex.open', 'Usage › Tools'), 'Open Usage › Tools');
	assert.equal(t('viewIndex.matchOne'), '1 match');
	assert.equal(t('viewIndex.noMatch'), 'No matching views, tabs or sections.');
	assert.ok(t('viewIndex.intro').startsWith('Every view you can open, with its tabs and sections.'));
	assert.equal(t('about.group'), 'ℹ️ About');
	assert.equal(t('about.tab.about'), 'ℹ️ About');
	assert.equal(t('about.tab.whatsNew'), "📣 What's New");
	assert.equal(t('about.tab.viewIndex'), '🧭 View index');
	assert.equal(t('about.version'), 'Version');
	assert.equal(t('about.releaseDate'), 'Released');
	assert.equal(t('about.releaseDateUnknown'), 'Not released yet');
	assert.equal(t('about.linksLabel'), 'Project links');
	assert.equal(t('about.link.repository'), 'Source code on GitHub');
	assert.equal(t('about.link.issues'), 'Report an issue or request a feature');
	assert.equal(t('about.link.changelog'), 'Full changelog');
	assert.equal(t('about.link.marketplace'), 'Visual Studio Marketplace');
	assert.equal(t('whatsNew.kind.view'), 'New view');
	assert.equal(t('whatsNew.kind.tab'), 'New tab');
	assert.equal(t('whatsNew.kind.section'), 'New section');
	assert.equal(t('whatsNew.kind.other'), 'New');
	assert.equal(t('whatsNew.notOpenedYet'), 'Not opened yet');
	assert.equal(t('whatsNew.releaseVersion', '0.21.0'), 'Version 0.21.0');
	assert.equal(t('whatsNew.youAreHere'), 'You are here');
	assert.equal(t('whatsNew.releaseEmpty'), 'Fixes and maintenance only — nothing new to go and look at.');
	assert.equal(t('whatsNew.unreleased'), 'Unreleased');
	assert.ok(t('whatsNew.introOne').startsWith('The last release, in plain English.'));
	assert.ok(t('whatsNew.introMany', '5').startsWith('The last 5 releases, in plain English.'));
	mock.setLanguage('zh-cn');
	try {
		assert.equal(t('usage.toolExec.tip.reliability', 'View', '30', '10'), 'View：成功 30 次，失败 10 次');
		assert.equal(t('usage.toolExec.table.show'), '以表格显示');
		assert.equal(t('usage.toolExec.col.completed'), '已完成调用');
		assert.equal(t('usage.toolExec.empty.latency'), '暂无工具延迟数据。该数据来自 Copilot CLI、JetBrains、Claude Code 和 Claude Desktop 会话。');
		assert.equal(t('whatsNew.feature.usage.tool-execution-stats.title'), '工具可靠性、延迟与 MCP 健康度');
		assert.equal(t('whatsNew.feature.whatsnew.view-index.title'), '视图索引');
		assert.equal(t('whatsNew.logviewerHint'), '从此列表中打开一个会话，即可在会话日志查看器中查看。');
		assert.equal(t('viewIndex.navigationFailed', 'boom'), '无法打开该视图：boom');
		assert.ok(t('whatsNew.feature.whatsnew.view-index.description').startsWith('“新增功能”中的一个新标签页'));
		assert.equal(t('viewIndex.summary', '97', '10'), '10 个视图中共 97 个条目');
		assert.equal(t('viewIndex.matchMany', '3'), '3 个匹配项');
		assert.equal(t('about.group'), 'ℹ️ 关于');
		assert.equal(t('about.tab.whatsNew'), '📣 新增功能');
		assert.equal(t('about.tab.viewIndex'), '🧭 视图索引');
		assert.equal(t('about.version'), '版本');
		assert.equal(t('about.releaseDate'), '发布日期');
		assert.equal(t('about.link.repository'), 'GitHub 上的源代码');
		assert.equal(t('whatsNew.kind.tab'), '新标签页');
		assert.equal(t('whatsNew.notOpenedYet'), '尚未打开');
		assert.equal(t('whatsNew.releaseVersion', '0.21.0'), '版本 0.21.0');
		assert.equal(t('whatsNew.unreleased'), '未发布');
		assert.ok(t('whatsNew.introMany', '5').startsWith('最近 5 个版本的通俗说明。'));
		assert.equal(t('whatsNew.footer', '0.19.1'), '当前运行版本 0.19.1。包含修复内容的完整更新日志随扩展一起提供。');
		assert.equal(t('viewIndex.searchPlaceholder'), '搜索视图、标签页和部分…');
		assert.equal(t('viewIndex.searchLabel'), '搜索视图索引');
		assert.equal(t('viewIndex.treeLabel'), '视图索引');
		assert.equal(t('viewIndex.expand', 'X'), '展开 X');
		assert.equal(t('viewIndex.collapse', 'X'), '折叠 X');
		assert.equal(t('viewIndex.open', 'X'), '打开 X');
		assert.equal(t('viewIndex.matchOne'), '1 个匹配项');
		assert.equal(t('viewIndex.noMatchStatus', 'xyz'), '没有与“xyz”匹配的内容。请尝试更少或更短的词。');
		assert.equal(t('viewIndex.noMatch'), '没有匹配的视图、标签页或部分。');
		assert.ok(t('viewIndex.intro').startsWith('你可以打开的每个视图及其标签页和部分。'));
		assert.equal(t('whatsNew.release.0.19.1.headline'), '工具与集成标签页现在可以显示每个工具的可靠性和速度、哪些 MCP 服务器会失败，以及内置、子代理与技能工具的成本与速度图。');
	} finally {
		mock.setLanguage('en');
	}
});

const WORKTREE_CLEANUP_KEYS: Record<string, { en: string; zh: string }> = {
	'usage.worktreeCleanup.sizeChip': { en: 'Size: {0}', zh: '大小：{0}' },
	'usage.worktreeCleanup.sizeChipTitle': { en: '{0} bytes on disk', zh: '磁盘占用 {0} 字节' },
	'usage.worktreeCleanup.deleting': { en: '⏳ Deleting worktree{0}…', zh: '⏳ 正在删除工作树{0}…' },
	'usage.worktreeCleanup.deleted': { en: '✅ Deleted', zh: '✅ 已删除' },
	'usage.worktreeCleanup.deleteFailed': { en: '❌ Delete failed: {0}', zh: '❌ 删除失败：{0}' },
	'usage.worktreeCleanup.recovered': { en: '{0} recovered', zh: '已回收 {0}' },
	'usage.worktreeCleanup.copyPrompt': { en: '📋 Copy prompt', zh: '📋 复制提示词' },
	'usage.worktreeCleanup.copyPromptTitle': { en: 'Copy a starter prompt: open this worktree in VS Code, start a chat session there and paste it to learn what the diff contains', zh: '复制起始提示词：在 VS Code 中打开此工作树，开始聊天会话并粘贴，以了解其中的差异' },
	'usage.worktreeCleanup.copied': { en: '✅ Copied!', zh: '✅ 已复制！' },
	'usage.worktreeCleanup.starterPrompt': { en: 'This git worktree (branch "{0}") could not be deleted automatically. Inspect its current state: run git status and git diff against its upstream or base branch, summarize what changed and why, and tell me whether the work is already merged or pushed elsewhere, so I can decide whether it is safe to delete this worktree.', zh: '此 git 工作树（分支“{0}”）无法自动删除。请检查其当前状态：运行 git status，并对比其上游或基础分支运行 git diff，总结改动内容及原因，并告诉我这些工作是否已合并或已推送到别处，以便我判断是否可以安全删除此工作树。' },
	'usage.worktreeCleanup.unknownError': { en: 'unknown error', zh: '未知错误' },
	'usage.worktreeCleanup.revealMissing': { en: '"{0}" no longer exists on disk.', zh: '“{0}”在磁盘上已不存在。' },
	'usage.worktreeCleanup.open': { en: "📂 Open", zh: "📂 打开" },
	'usage.worktreeCleanup.openTitle': { en: "Show this folder in the OS file explorer", zh: "在系统文件管理器中显示此文件夹" },
	'usage.worktreeCleanup.deleteBtn': { en: "🗑️ Delete", zh: "🗑️ 删除" },
	'usage.worktreeCleanup.deleteBtnTitle': { en: "Remove via git worktree remove (asks for confirmation)", zh: "通过 git worktree remove 移除（需要确认）" },
	'usage.worktreeCleanup.deletingBtn': { en: "⏳ Deleting…", zh: "⏳ 正在删除…" },
	'usage.worktreeCleanup.queuedBtn': { en: "⏱ Queued", zh: "⏱ 已排队" },
	'usage.worktreeCleanup.queuedBtnTitle': { en: "Part of the running cleanup", zh: "属于正在运行的清理" },
	'usage.worktreeCleanup.badgeCleaning': { en: "⏳ Cleaning…", zh: "⏳ 正在清理…" },
	'usage.worktreeCleanup.badgeQueued': { en: "⏱ Queued ({0})", zh: "⏱ 已排队（{0}）" },
	'usage.worktreeCleanup.nowDeleting': { en: "⏳ Now deleting {0} in {1}{2}", zh: "⏳ 正在删除 {1} 中的 {0}{2}" },
	'usage.worktreeCleanup.unknownRepo': { en: "unknown repository", zh: "未知仓库" },
	'usage.worktreeCleanup.progress': { en: "{0} / {1} processed", zh: "已处理 {0} / {1}" },
	'usage.worktreeCleanup.progressWaiting': { en: "{0} / {1} processed · {2} waiting in the queue", zh: "已处理 {0} / {1} · 队列中还有 {2} 个等待" },
};

test('worktree cleanup delete-feedback keys resolve to their English text', () => {
	for (const [key, { en }] of Object.entries(WORKTREE_CLEANUP_KEYS)) {
		assert.equal(t(key), en, `en value for ${key}`);
	}
});

test('worktree cleanup delete-feedback keys resolve in zh-cn', () => {
	mock.setLanguage('zh-cn');
	try {
		for (const [key, { zh }] of Object.entries(WORKTREE_CLEANUP_KEYS)) {
			assert.equal(t(key), zh, `zh-cn value for ${key}`);
		}
	} finally {
		mock.setLanguage('en');
	}
});

// Fluency Score "My AI Coding Toolbox" card (moved from Diagnostics) — guards raw keys
// resurfacing in the panel and in the copied summary for every locale.
const TOOLBOX_KEYS_EN: Record<string, string> = {
	'share.summaryCopied': 'Summary copied to clipboard',
	'share.toolbox.cardTitle': 'My AI Coding Toolbox',
	'share.toolbox.period': 'Period:',
	'share.toolbox.editorsDetectedOne': '1 editor detected',
	'share.toolbox.editorsDetected': '{0} editors detected',
	'share.toolbox.copy': '📋 Copy Summary Text',
	'share.toolbox.phrase.today': 'today',
	'share.toolbox.phrase.last30': 'in the last 30 days',
	'share.linkedin': 'Share on LinkedIn',
	'share.bluesky': 'Share on Bluesky',
	'share.mastodon': 'Share on Mastodon',
};

test('l10n: toolbox card keys resolve in English', () => {
	for (const [key, english] of Object.entries(TOOLBOX_KEYS_EN)) {
		assert.equal(t(key), english, `English value for ${key}`);
	}
});

test('l10n: toolbox card keys resolve in zh-cn and differ from English', () => {
	mock.setLanguage('zh-cn');
	try {
		const expected: Record<string, string> = {
			'share.summaryCopied': '摘要已复制到剪贴板',
			'share.toolbox.cardTitle': '我的 AI 编码工具箱',
			'share.toolbox.period': '时间段：',
			'share.toolbox.phrase.today': '今天',
			'share.linkedin': '在 LinkedIn 上分享',
		};
		for (const [key, chinese] of Object.entries(expected)) {
			assert.equal(t(key), chinese, `zh-cn value for ${key}`);
		}
	} finally {
		mock.setLanguage('en');
	}
});

// Fluency Score Share section: the score block's strings used to be hard-coded English.
const SHARE_SECTION_KEYS: Record<string, [string, string]> = {
	'share.section.title': ['Share Your AI Engineering Fluency', '分享您的 AI 工程熟练度'],
	'share.section.switchLabel': ['What to share', '要分享的内容'],
	'share.kind.score': ['Fluency Score', '熟练度评分'],
	'share.kind.toolbox': ['AI Coding Toolbox', 'AI 编码工具箱'],
	'share.score.description': ['Share your progress with the community and inspire others to level up their AI engineering skills!', '与社区分享您的进展，激励他人提升 AI 工程技能！'],
	'share.score.overallLabel': ['Overall AI Engineering Fluency', '总体 AI 工程熟练度'],
	'share.score.tagline': ['Track your AI usage with AI Engineering Fluency', '使用 AI Engineering Fluency 跟踪您的 AI 使用情况'],
	'share.score.summary': ['My AI Engineering Fluency Score — {0}. {1}. Based on the last 30 days. #AIEngineeringFluency', '我的 AI 工程熟练度评分 — {0}。{1}。基于最近 30 天的数据。#AIEngineeringFluency'],
	'share.export.button': ['Export', '导出'],
	'share.export.png': ['Export as PNG Image', '导出为 PNG 图片'],
	'share.export.pdf': ['Export as PDF Report', '导出为 PDF 报告'],
	'share.export.pptx': ['Export as PowerPoint', '导出为 PowerPoint'],
	'share.toolbox.saveImageTitle': ['Save AI Coding Toolbox Card', '保存 AI 编码工具箱卡片'],
};

test('l10n: Share section keys resolve in English', () => {
	for (const [key, [english]] of Object.entries(SHARE_SECTION_KEYS)) {
		assert.equal(t(key), english, `English value for ${key}`);
	}
});

test('l10n: Share section keys resolve in zh-cn', () => {
	mock.setLanguage('zh-cn');
	try {
		for (const [key, [, chinese]] of Object.entries(SHARE_SECTION_KEYS)) {
			assert.equal(t(key), chinese, `zh-cn value for ${key}`);
		}
	} finally {
		mock.setLanguage('en');
	}
});

test('l10n: Diagnostics Session Cache strings resolve in English and zh-cn and stay distinct from Prompt Cache', () => {
	mock.setLanguage('en');
	try {
		assert.equal(t('diagnostics.cache.tab'), 'Session Cache');
		assert.equal(t('diagnostics.cache.infoTitle'), 'Session Cache Information');
		assert.equal(t('diagnostics.cache.management'), 'Session Cache Management');
		assert.ok(t('diagnostics.cache.storedIncludes').includes('on-disk snapshot'));
		assert.ok(t('diagnostics.cache.infoBody').includes('not LLM prompt caching'), 'English body must disambiguate from prompt caching');
		assert.ok(t('diagnostics.cache.infoBody').includes('on-disk snapshot'), 'English body must describe the on-disk snapshot, not globalState');

		mock.setLanguage('zh-cn');
		assert.equal(t('diagnostics.cache.tab'), '会话缓存');
		assert.equal(t('diagnostics.cache.infoTitle'), '会话缓存信息');
		assert.equal(t('diagnostics.cache.management'), '会话缓存管理');
		assert.ok(t('diagnostics.cache.infoBody').includes('LLM'), 'zh-cn body must still mention LLM prompt caching');
	} finally {
		mock.setLanguage('en');
	}
});

test('l10n: workspace grouping strings in the Customization Files matrix resolve in English and zh-cn', () => {
	mock.setLanguage('en');
	assert.equal(t('customizationMatrix.mergedFolders', '3'), '3 folders merged');
	assert.equal(t('customizationMatrix.ungroupedBadge'), 'Ungrouped workspace names');
	assert.equal(t('customizationMatrix.ungroupedSummary', '2'), '2 workspace name(s) look like ungrouped worktrees or clones');
	assert.equal(t('customizationMatrix.worktreesIncluded', '85'), 'Also includes 85 worktree(s) of this repository');
	mock.setLanguage('zh-cn');
	try {
		assert.equal(t('customizationMatrix.mergedFolders', '3'), '已合并 3 个文件夹');
		assert.equal(t('customizationMatrix.ungroupedBadge'), '未分组的工作区名称');
		assert.equal(t('customizationMatrix.ungroupedSummary', '2'), '2 个工作区名称看起来像未分组的工作树或克隆');
		assert.equal(t('customizationMatrix.worktreesIncluded', '85'), '还包含此仓库的 85 个工作树');
	} finally {
		mock.setLanguage('en');
	}
});

// Usage view — the GitHub activity freshness banner shared by the Repository PRs and Cloud Agent
// tabs. These are rendered webview-side through localize()/localizeFormat(), so a missing or
// mistranslated key silently shows English to zh-CN users instead of failing anywhere.
test('l10n: GitHub activity freshness banner labels resolve in English', () => {
	const expected: Record<string, string> = {
		'usage.githubActivity.refreshNow': '🔄 Refresh now',
		'usage.githubActivity.refreshNowTooltip': 'Revalidate the cached GitHub data now instead of waiting for the next hourly refresh',
		'usage.githubActivity.notFetchedTitle': 'Not fetched yet.',
		'usage.githubActivity.notFetchedBody': 'The snapshot is refreshed hourly by whichever VS Code window takes it on — it will appear here once that first refresh completes.',
		'usage.githubActivity.revalidatingTitle': 'Revalidating.',
		'usage.githubActivity.revalidatingBody': 'Showing the cached snapshot from {0} while it is refreshed.',
		'usage.githubActivity.updated': '🕒 Updated {0} · next refresh after {1}.',
		'usage.githubActivity.unknownNextRefresh': 'unknown',
		'usage.githubActivity.cachePolicy': 'Automatically revalidated at most once an hour, by a single VS Code window, to keep GitHub API usage low — Refresh now asks for one straight away.',
		'usage.githubActivity.partialTitle': 'Partial data — the figures below are a lower bound.',
		'usage.githubActivity.retryHint': 'Use Refresh now above to retry — details are in the extension Output channel.',
		'usage.githubActivity.partialRepoPrs': 'At least one repository listing did not complete (an error, a timeout, or the page cap), so some pull requests in the window are not counted.',
		'usage.githubActivity.partialAgentTasks': 'Some tasks were not detailed this pass — the task-detail budget was exhausted, or a task listing did not complete.',
		'usage.githubActivity.tasksScannedTooltip': 'Showing {0} of {1} tasks — the rest could not be counted this pass, so these figures are a lower bound',
		'usage.githubActivity.tasksScannedLabel': '({0}/{1} tasks scanned)',
		'usage.githubActivity.lowerBoundNote': 'Note: some figures could not be counted this pass — a listing did not complete, a detail call failed, or the detail budget ran out — so these totals are lower bounds.',
		'usage.githubActivity.accountTasksIncomplete': 'The account-wide task listing stopped early ({0}) — tasks outside your workspace repositories may be missing.',
		'usage.githubActivity.accountTasksUnavailable': 'Account-wide tasks unavailable ({0}) — only workspace repositories are shown.',
		'usage.githubActivity.accountTasksUnknownReason': 'the /agents/tasks endpoint could not be read',
	};
	for (const [key, english] of Object.entries(expected)) {
		assert.equal(t(key), english, `English value for ${key}`);
	}
});

test('l10n: GitHub activity freshness banner labels resolve in zh-cn', () => {
	mock.setLanguage('zh-cn');
	try {
		const expected: Record<string, string> = {
			'usage.githubActivity.refreshNow': '🔄 立即刷新',
			'usage.githubActivity.refreshNowTooltip': '立即重新校验已缓存的 GitHub 数据，无需等待下一次每小时刷新',
			'usage.githubActivity.notFetchedTitle': '尚未获取。',
			'usage.githubActivity.notFetchedBody': '快照由取得刷新权的任一 VS Code 窗口每小时刷新一次 — 首次刷新完成后会显示在这里。',
			'usage.githubActivity.revalidatingTitle': '正在重新校验。',
			'usage.githubActivity.revalidatingBody': '刷新期间显示 {0} 的缓存快照。',
			'usage.githubActivity.updated': '🕒 更新于 {0} · 下次刷新在 {1} 之后。',
			'usage.githubActivity.unknownNextRefresh': '未知',
			'usage.githubActivity.cachePolicy': '由单个 VS Code 窗口最多每小时自动重新校验一次，以降低 GitHub API 用量 —「立即刷新」会马上请求一次。',
			'usage.githubActivity.partialTitle': '数据不完整 — 下方数字为下限值。',
			'usage.githubActivity.retryHint': '使用上方的「立即刷新」重试 — 详细信息见扩展的输出通道。',
			'usage.githubActivity.partialRepoPrs': '至少有一个仓库的列表未能完整枚举（出错、超时或达到分页上限），因此时间窗口内的部分拉取请求未被计入。',
			'usage.githubActivity.partialAgentTasks': '本次未获取全部任务的明细 — 任务明细预算已用尽，或任务列表未能完整枚举。',
			'usage.githubActivity.tasksScannedTooltip': '显示 {1} 个任务中的 {0} 个 — 其余任务本次无法统计，因此以下数字为下限',
			'usage.githubActivity.tasksScannedLabel': '(已扫描 {0}/{1} 个任务)',
			'usage.githubActivity.lowerBoundNote': '注意：本次有部分数据无法统计 — 列表未能完整枚举、明细调用失败，或明细预算已用尽 — 因此以下合计为下限值。',
			'usage.githubActivity.accountTasksIncomplete': '账户级任务列表提前中断（{0}）— 工作区仓库之外的任务可能缺失。',
			'usage.githubActivity.accountTasksUnavailable': '无法获取账户级任务（{0}）— 仅显示工作区仓库。',
			'usage.githubActivity.accountTasksUnknownReason': '无法读取 /agents/tasks 接口',
		};
		for (const [key, chinese] of Object.entries(expected)) {
			assert.equal(t(key), chinese, `zh-cn value for ${key}`);
		}
	} finally {
		mock.setLanguage('en');
	}
});

test('l10n: the banner\'s placeholder templates keep their {0}/{1} slots in both languages', () => {
	// localizeFormat() fills these webview-side; a translation that drops a slot would silently
	// swallow the snapshot age or the next-refresh time.
	for (const key of ['usage.githubActivity.revalidatingBody', 'usage.githubActivity.updated', 'usage.githubActivity.tasksScannedTooltip', 'usage.githubActivity.tasksScannedLabel', 'usage.githubActivity.accountTasksIncomplete', 'usage.githubActivity.accountTasksUnavailable']) {
		assert.match(t(key), /\{0\}/, `English ${key} keeps its {0} slot`);
	}
	for (const key of ['usage.githubActivity.updated', 'usage.githubActivity.tasksScannedTooltip', 'usage.githubActivity.tasksScannedLabel']) {
		assert.match(t(key), /\{1\}/, `English ${key} keeps its {1} slot`);
	}
	mock.setLanguage('zh-cn');
	try {
		for (const key of ['usage.githubActivity.revalidatingBody', 'usage.githubActivity.updated', 'usage.githubActivity.tasksScannedTooltip', 'usage.githubActivity.tasksScannedLabel', 'usage.githubActivity.accountTasksIncomplete', 'usage.githubActivity.accountTasksUnavailable']) {
			assert.match(t(key), /\{0\}/, `zh-cn ${key} keeps its {0} slot`);
		}
		for (const key of ['usage.githubActivity.updated', 'usage.githubActivity.tasksScannedTooltip', 'usage.githubActivity.tasksScannedLabel']) {
			assert.match(t(key), /\{1\}/, `zh-cn ${key} keeps its {1} slot`);
		}
	} finally {
		mock.setLanguage('en');
	}
});

test('l10n: cost-basis switch and Router card strings resolve in English and zh-cn', () => {
	mock.setLanguage('en');
	const english: Record<string, string> = {
		'efficiency.models.controls.costBasis': 'Cost basis',
		'efficiency.models.costBasis.provider': 'Provider rates',
		'efficiency.models.costBasis.exact': 'Exact Copilot billing',
		'usage.router.title': 'Copilot Fusion Router',
		'usage.router.stat.compoundRate': 'Compound rate',
		'usage.router.stat.judgeRejection': 'Judge rejection rate',
		'usage.router.stat.aiuPerTurn': 'AIU per turn',
		'usage.router.period.last30Days': 'Last 30 days',
		'usage.router.aria.table': 'Copilot Fusion routing metrics by period',
	};
	for (const [key, value] of Object.entries(english)) {
		assert.equal(t(key), value, `English value for ${key}`);
	}
	assert.match(t('efficiency.models.costBasis.exactNote'), /exact Copilot billing/);
	assert.equal(t('efficiency.models.sideStats', '1', '2', '3K', '$4.00'), '1 sessions · 2 edit turns · 3K tokens · $4.00');
	assert.match(t('efficiency.models.costBasis.providerNote'), /provider\/API rates/);

	mock.setLanguage('zh-cn');
	try {
		const chinese: Record<string, string> = {
			'efficiency.models.controls.costBasis': '\u6210\u672c\u57fa\u51c6',
			'efficiency.models.costBasis.provider': '\u63d0\u4f9b\u5546\u8d39\u7387',
			'usage.router.title': 'Copilot Fusion \u8def\u7531\u5668',
			'usage.router.stat.compoundRate': '\u590d\u5408\u7387',
			'usage.router.aria.table': '\u6309\u65f6\u95f4\u6bb5\u5212\u5206\u7684 Copilot Fusion \u8def\u7531\u6307\u6807',
		};
		for (const [key, value] of Object.entries(chinese)) {
			assert.equal(t(key), value, `zh-cn value for ${key}`);
		}
	} finally {
		mock.setLanguage('en');
	}
});

test('l10n: Usage Analysis month labels name the period their data covers', () => {
	mock.setLanguage('en');
	assert.equal(t('usage.toolPeriod.colPreviousMonth'), 'Previous Month');
	assert.equal(t('usage.router.period.month'), 'This month');
	assert.equal(t('usage.router.period.lastMonth'), 'Last month');
	mock.setLanguage('zh-cn');
	try {
		assert.equal(t('usage.toolPeriod.colPreviousMonth'), '上月');
		assert.equal(t('usage.router.period.month'), '本月');
		assert.equal(t('usage.router.period.lastMonth'), '上个月');
	} finally {
		mock.setLanguage('en');
	}
});

test('l10n: the skill suggestions path in the insight names the real tab and section', () => {
	const sectionTitle = (): string => t('usage.skillSuggestions.title', '').replace(/\s*[(（].*$/, '');
	const assertPath = (): void => {
		const expected = `${t('usage.tab.insights')} → ${sectionTitle()}`;
		assert.ok(t('insight.repeatedTaskSkillCandidate.seeDetails').includes(expected), `seeDetails names ${expected}`);
		assert.ok(t('insight.repeatedTaskSkillCandidate.more.one', 1).includes(expected), `more.one names ${expected}`);
		assert.ok(t('insight.repeatedTaskSkillCandidate.more.other', 2).includes(expected), `more.other names ${expected}`);
	};
	mock.setLanguage('en');
	assert.equal(sectionTitle(), 'Skill Suggestions');
	assertPath();
	mock.setLanguage('zh-cn');
	try {
		assertPath();
	} finally {
		mock.setLanguage('en');
	}
});

test('l10n: Badge setup strings resolve in English and zh-cn', () => {
	mock.setLanguage('en');
	const english: Record<string, string> = {
		'command.showBadgeSetup.title': 'Show Badge Setup',
		'badge.button.label': 'Universe Badge',
		'badge.title': 'Badge Setup',
		'badge.status.never': 'Not synced yet.',
		'badge.action.syncUsb': 'Sync over USB',
		'badge.action.install': 'Install app on badge',
		'badge.sync.cancelled': 'Sync cancelled.',
		'badge.install.title': 'Step 1: install the app',
		'badge.status.title': 'Step 2: sync your data',
		'badge.action.skipInstall': 'Already installed',
		'badge.sync.needsInstall': 'Install the app first. Sync unlocks once the app is on the badge.',
		'badge.theme.title': 'Badge colours',
		'badge.theme.source.label': 'Palette',
		'badge.theme.source.universe': 'GitHub Universe',
		'badge.theme.source.editor': 'My VS Code theme',
		'badge.link.badgewareDocs': 'Badgeware docs',
		'command.hideBadgeSetup.title': 'Hide Badge Button',
		'command.restoreBadgeSetup.title': 'Show Badge Button',
		'badge.action.hide': 'Hide this view (I have no badge)',
		'badge.image.alt': 'The GitHub Universe 2026 badge',
	};
	for (const [key, value] of Object.entries(english)) {
		assert.equal(t(key), value, `English value for ${key}`);
	}
	assert.equal(t('badge.status.last', 'Oct 23, 2026', '1,024', 'COM5'), 'Last synced Oct 23, 2026 · 1,024 bytes · COM5');
	assert.equal(t('badge.sync.ok', '1,024', 'COM5'), 'Synced 1,024 bytes over COM5. The badge app restarts while it loads the new data.');
	assert.equal(t('badge.sync.failed', 'boom'), 'Sync failed: boom');
	assert.equal(t('badge.install.copied', 'E:\\apps\\fluency'), 'Copied the app to E:\\apps\\fluency. Eject the drive, then open Fluency from the badge menu.');
	assert.equal(t('badge.install.failed', 'denied'), 'Install failed: denied');
	assert.match(t('badge.install.noDrive'), /No BADGER drive found/);
	assert.match(t('badge.sync.mpremoteMissing'), /pip install mpremote/);
	assert.match(t('badge.hide.notice'), /Show Badge Button/);

	mock.setLanguage('zh-cn');
	try {
		assert.equal(t('badge.title'), '徽章设置');
		assert.equal(t('badge.action.syncUsb'), '通过 USB 同步');
		assert.equal(t('command.restoreBadgeSetup.title'), '显示徽章按钮');
		assert.equal(t('badge.action.hide'), '隐藏此视图（我没有徽章）');
		assert.equal(t('badge.theme.source.label'), '配色');
		assert.equal(t('badge.theme.source.editor'), '我的 VS Code 主题');
		assert.equal(t('badge.status.last', 'Oct 23, 2026', '1,024', 'COM5'), '上次同步 Oct 23, 2026 · 1,024 字节 · COM5');
		assert.equal(t('badge.sync.ok', '1,024', 'COM5'), '已通过 COM5 同步 1,024 字节。徽章应用在加载新数据时会重新启动。');
		assert.match(t('badge.sync.mpremoteMissing'), /pip install mpremote/);
	} finally {
		mock.setLanguage('en');
	}
});

test('l10n: strings for the tabs moved out of Diagnostics Research resolve in both languages', () => {
	assert.equal(t('usage.toolExec.families.title'), 'Output tokens by tool family');
	assert.equal(t('usage.toolExec.families.configure'), 'Configure tool families ↗');
	assert.equal(t('usage.toolExec.families.other'), 'Other Tools');
	assert.equal(t('usage.toolExec.families.builtIn'), 'built-in');
	assert.equal(t('usage.toolExec.families.alternative'), 'alt');
	assert.equal(t('usage.toolExec.families.baseline'), 'baseline');
	assert.equal(t('usage.toolExec.families.col.total'), 'Total output tokens');
	assert.equal(t('usage.toolExec.families.col.vsBuiltIn'), 'vs Built-in');
	assert.equal(t('usage.toolExec.empty.families'), 'No tools with output-token data and a recorded outcome in this period.');
	assert.match(t('usage.toolExec.families.subtitle'), /per completed call/);
	assert.equal(t('efficiency.tab.ttft'), '⏱️ TTFT');
	assert.equal(t('efficiency.ttft.bucketBy'), 'Bucket by:');
	assert.equal(t('efficiency.ttft.range.180d'), 'Last 6 months');
	assert.equal(t('efficiency.ttft.empty.title'), '📭 No TTFT data found');
	assert.match(t('efficiency.ttft.empty.body', '3'), /^Checked 3 session file/);
	assert.equal(t('efficiency.ttft.legend.toggle', 'GPT'), 'Click to hide/show GPT');
	assert.equal(t('efficiency.skills.table.heading'), 'Invocations per skill');
	assert.equal(t('efficiency.skills.col.skill'), 'Skill');
	assert.equal(t('efficiency.skills.col.description'), 'Description');
	assert.equal(t('efficiency.skills.col.invocations'), 'Invocations');
	assert.equal(t('diagnostics.pricingCheck.tab'), 'Pricing Check');
	assert.equal(t('diagnostics.pricingCheck.title'), '🧮 Pricing Check');
	assert.match(t('diagnostics.pricingCheck.body'), /Local Model Leaderboard/);
	assert.match(t('diagnostics.pricingCheck.scope'), /every session file/);
	assert.equal(t('diagnostics.pricingCheck.scanProgress', 3, 9), '⏳ Scanning session files… (3/9)');
	assert.equal(t('diagnostics.pricingCheck.unreadable.title'), 'Some session files are not counted');
	assert.equal(t('diagnostics.pricingCheck.unreadable.body', 2), '2 session file(s) could not be read, so the total may be too low.');
	assert.equal(t('diagnostics.pricingCheck.scanFailed.title'), 'Could not scan session files');
	assert.match(t('diagnostics.pricingCheck.scanFailed.body'), /no total is shown/);
	assert.equal(t('diagnostics.skippedFiles.title', 2, '100 MB'), '2 session file(s) skipped: larger than 100 MB');
	assert.match(t('stats.stillLoading'), /^Still loading session data/);
	assert.match(t('details.skippedSessionFiles', 2), /^2 session file\(s\) were skipped/);
	assert.equal(t('whatsNew.feature.diagnostics.ttft-tab.title'), 'Efficiency → TTFT');
	mock.setLanguage('zh-cn');
	try {
		assert.equal(t('usage.toolExec.families.title'), '按工具系列统计输出令牌');
		assert.equal(t('usage.toolExec.families.configure'), '配置工具系列 ↗');
		assert.equal(t('usage.toolExec.families.other'), '其他工具');
		assert.equal(t('usage.toolExec.families.col.vsBuiltIn'), '与内置比较');
		assert.equal(t('usage.toolExec.empty.families'), '此期间没有同时具备输出令牌数据和已记录结果的工具。');
		assert.equal(t('efficiency.tab.ttft'), '⏱️ 首字延迟');
		assert.equal(t('efficiency.ttft.bucketBy'), '分组方式：');
		assert.equal(t('efficiency.ttft.range.180d'), '最近 6 个月');
		assert.equal(t('efficiency.ttft.empty.title'), '📭 未找到首字延迟数据');
		assert.match(t('efficiency.ttft.empty.body', '3'), /已检查所选范围内的 3 个会话文件/);
		assert.equal(t('efficiency.ttft.legend.toggle', 'GPT'), '单击以隐藏或显示 GPT');
		assert.equal(t('efficiency.skills.table.heading'), '各技能调用次数');
		assert.equal(t('efficiency.skills.col.description'), '说明');
		assert.equal(t('diagnostics.pricingCheck.tab'), '定价检查');
		assert.equal(t('diagnostics.pricingCheck.title'), '🧮 定价检查');
		assert.match(t('diagnostics.pricingCheck.scope'), /所有会话文件/);
		assert.equal(t('diagnostics.pricingCheck.scanProgress', 3, 9), '⏳ 正在扫描会话文件…（3/9）');
		assert.equal(t('diagnostics.pricingCheck.unreadable.title'), '部分会话文件未计入');
		assert.equal(t('diagnostics.pricingCheck.unreadable.body', 2), '有 2 个会话文件无法读取，因此总额可能偏低。');
		assert.equal(t('diagnostics.pricingCheck.scanFailed.title'), '无法扫描会话文件');
		assert.match(t('diagnostics.pricingCheck.scanFailed.body'), /不显示总额/);
		assert.equal(t('diagnostics.skippedFiles.title', 2, '100 MB'), '已跳过 2 个会话文件：大于 100 MB');
		assert.equal(t('whatsNew.feature.diagnostics.ttft-tab.title'), '效率 → 首字延迟');
	} finally {
		mock.setLanguage('en');
	}
});

test('l10n: Session Cache rename resolves in English and zh-cn', () => {
	mock.setLanguage('en');
	assert.equal(t('command.clearCache.title'), 'Clear Session Cache');
	assert.equal(t('diagnostics.cache.clearButton'), 'Clear Session Cache');
	assert.equal(t('diagnostics.cache.clearedButton'), 'Session Cache Cleared');
	mock.setLanguage('zh-cn');
	try {
		assert.equal(t('command.clearCache.title'), '清除会话缓存');
		assert.equal(t('diagnostics.cache.clearButton'), '清除会话缓存');
		assert.equal(t('diagnostics.cache.clearedButton'), '会话缓存已清除');
	} finally {
		mock.setLanguage('en');
	}
});

test('l10n: GitHub sign-in, About and Team Server text resolves in English and zh-cn', () => {
	mock.setLanguage('en');
	const signInPath = 'Sign in with GitHub (Diagnostics › Settings › GitHub Auth)';
	assert.equal(t('usage.repos.signInHint'), `${signInPath} to see AI PR activity across your repositories.`);
	assert.equal(t('usage.agent.signInHint'), `${signInPath} to see Copilot cloud agent session data.`);
	assert.match(t('usage.about.body'), /GitHub Copilot and Claude Code/);
	assert.equal(t('diagnostics.teamServer.getStartedTitle'), 'Get Started with Team Server');
	assert.equal(t('diagnostics.teamServer.getStartedBody'), 'Deploy the sharing server and configure its URL in the Team Server panel.');
	assert.equal(t('diagnostics.teamServer.getStartedDeployStep'), 'Deploy the sharing server (see the sharing-server/ folder in the repository)');
	assert.equal(t('diagnostics.teamServer.getStartedSyncStep'), 'Data syncs automatically every 5 minutes once configured');
	assert.equal(t('diagnostics.teamServer.getStartedUrlStep'), "Enter the server's base URL in the Team Server panel");
	assert.equal(t('diagnostics.teamServer.configureButton'), 'Configure Team Server');
	assert.equal(t('diagnostics.teamServer.manageButton'), 'Manage Team Server');
	assert.equal(t('diagnostics.githubAuth.intro'), 'Sign in with GitHub to connect the features below to your account.');
	assert.equal(t('diagnostics.githubAuth.signedInLead'), 'You are signed in with GitHub, which enables:');
	assert.match(t('diagnostics.githubAuth.signedOutLead'), /built-in authentication/);
	assert.match(t('diagnostics.githubAuth.featureRepoPrs'), /Repository PRs/);
	assert.match(t('diagnostics.githubAuth.featureCloudAgent'), /Cloud Agent/);
	assert.match(t('diagnostics.githubAuth.featureBilling'), /Billing/);
	assert.equal(t('diagnostics.githubAuth.featureTeamServer'), 'Syncing your usage to a team server');

	mock.setLanguage('zh-cn');
	try {
		assert.equal(t('usage.repos.signInHint'), '通过 GitHub 登录（Diagnostics › Settings › GitHub Auth）以查看各仓库中的 AI PR 活动。');
		assert.equal(t('usage.agent.signInHint'), '通过 GitHub 登录（Diagnostics › Settings › GitHub Auth）以查看 Copilot 云代理会话数据。');
		assert.match(t('usage.about.body'), /本地会话日志/);
		assert.equal(t('diagnostics.teamServer.getStartedTitle'), '开始使用团队服务器');
		assert.equal(t('diagnostics.teamServer.getStartedBody'), '部署共享服务器，并在团队服务器面板中配置其 URL。');
		assert.equal(t('diagnostics.teamServer.getStartedDeployStep'), '部署共享服务器（请参阅仓库中的 sharing-server/ 文件夹）');
		assert.equal(t('diagnostics.teamServer.getStartedSyncStep'), '配置后，数据每 5 分钟自动同步一次');
		assert.equal(t('diagnostics.teamServer.configureButton'), '配置团队服务器');
		assert.equal(t('diagnostics.teamServer.manageButton'), '管理团队服务器');
		assert.equal(t('diagnostics.githubAuth.intro'), '使用 GitHub 登录，将以下功能连接到你的账户。');
		assert.equal(t('diagnostics.githubAuth.featureTeamServer'), '将你的使用情况同步到团队服务器');
	} finally {
		mock.setLanguage('en');
	}
});

test('l10n: aligned command titles resolve in English and zh-cn', () => {
	mock.setLanguage('en');
	assert.equal(t('command.generateDiagnosticReport.title'), 'Show Diagnostics');
	assert.equal(t('command.showFluencyLevelViewer.title'), 'Show Scoring Guide');
	assert.equal(t('command.showEfficiency.title'), 'Show Efficiency');
	assert.equal(t('command.resetInsightsState.title'), 'Reset Insights Dismissals');
	mock.setLanguage('zh-cn');
	try {
		assert.equal(t('command.generateDiagnosticReport.title'), '显示诊断');
		assert.equal(t('command.showFluencyLevelViewer.title'), '显示评分指南');
		assert.equal(t('command.showEfficiency.title'), '显示效率');
		assert.equal(t('command.resetInsightsState.title'), '重置已忽略的洞察');
	} finally {
		mock.setLanguage('en');
	}
});

test('l10n: usage history command strings resolve in English and zh-cn', () => {
	mock.setLanguage('en');
	assert.equal(t('command.clearUsageHistory.title'), 'Clear Usage History');
	assert.equal(t('usageHistory.clear.empty'), 'There is no kept usage history to clear.');
	assert.equal(t('usageHistory.clear.confirm', 3), 'Clear the usage of 3 session(s) whose files are no longer on disk? Their usage leaves your totals and cannot be read back.');
	assert.equal(t('usageHistory.clear.confirmButton'), 'Clear History');
	assert.equal(t('usageHistory.clear.done'), 'Usage history cleared. Statistics were reloaded.');
	mock.setLanguage('zh-cn');
	try {
		assert.equal(t('command.clearUsageHistory.title'), '清除使用历史');
		assert.equal(t('usageHistory.clear.empty'), '没有可清除的已保留使用历史。');
		assert.equal(t('usageHistory.clear.confirm', 3), '要清除 3 个文件已不在磁盘上的会话的使用数据吗？这些数据将从统计中移除，且无法重新读取。');
		assert.equal(t('usageHistory.clear.confirmButton'), '清除历史');
		assert.equal(t('usageHistory.clear.done'), '使用历史已清除，统计数据已重新加载。');
	} finally {
		mock.setLanguage('en');
	}
});

test('l10n: Wrapped strings resolve in English and zh-cn', () => {
	mock.setLanguage('en');
	assert.equal(t('command.showWrapped.title'), 'Show Wrapped (Your Year in Review)');
	assert.equal(t('wrapped.title'), 'Wrapped');
	assert.equal(t('wrapped.intro.title.year', 2026), 'Your 2026, wrapped');
	assert.equal(t('wrapped.nav.slide', 2, 11), 'Slide 2 of 11');
	assert.equal(t('wrapped.scale.novels', '828'), "That is roughly 828 novels' worth of text.");
	assert.equal(t('wrapped.skyline.peak', 'October 29'), 'Your biggest day was October 29');
	assert.equal(t('wrapped.tools.lead', '12K', 8), 'Your agents made 12K tool calls across 8 different tools.');
	assert.equal(t('wrapped.places.lead', 5, 7), '5 editors, 7 repositories');
	assert.equal(t('wrapped.journey.lead', 'January', 'December'), 'January versus December');
	assert.equal(t('wrapped.coverage', 430), 'Tool, style and moment figures cover the 430 sessions whose logs are still on this machine.');
	assert.equal(t('wrapped.summary.text.totals', 2026, '99.4M', 430, 168), 'My AI engineering wrapped for 2026: 99.4M tokens across 430 sessions on 168 active days.');
	assert.equal(t('wrapped.save.done', '/tmp/wrapped.png'), 'Saved your Wrapped image to /tmp/wrapped.png');
	assert.equal(t('wrapped.copy.done'), 'Summary copied to the clipboard.');
	assert.equal(t('wrapped.summary.card.footer', t('wrapped.intro.kicker')), 'Made with the AI Engineering Fluency VS Code extension');
	assert.equal(t('wrapped.summary.saveVideo'), 'Save video');
	assert.equal(t('wrapped.summary.feedback'), 'Report an issue or wish');
	assert.equal(t('wrapped.feedback.problem'), 'Something is wrong');
	assert.equal(t('wrapped.feedback.wish'), 'I have a wish');
	assert.match(t('wrapped.feedback.placeholder'), /Nothing from your Wrapped is included/);
	assert.match(t('wrapped.summary.privacy'), /The video and PDF leave out repository, skill and MCP server names/);
	assert.equal(t('wrapped.video.progress', 42), 'Creating your video: 42%. Keep this tab open.');
	assert.equal(t('wrapped.video.cancel'), 'Cancel video');
	assert.equal(t('wrapped.video.failed'), 'Could not create the video on this machine.');
	assert.equal(t('wrapped.video.dialogTitle'), 'Save Wrapped Video');
	assert.equal(t('wrapped.video.done', '/tmp/w.mp4'), 'Saved your Wrapped video to /tmp/w.mp4');
	assert.equal(t('wrapped.video.saveFailed'), 'Could not save the Wrapped video. Check the extension log for details.');
	assert.equal(t('wrapped.summary.savePdf'), 'Save PDF');
	assert.equal(t('wrapped.pdf.progress', 42), 'Creating your PDF: 42%. Keep this tab open.');
	assert.equal(t('wrapped.pdf.cancel'), 'Cancel PDF');
	assert.equal(t('wrapped.pdf.failed'), 'Could not create the PDF on this machine.');
	assert.equal(t('wrapped.pdf.dialogTitle'), 'Save Wrapped PDF');
	assert.equal(t('wrapped.pdf.done', '/tmp/w.pdf'), 'Saved your Wrapped PDF to /tmp/w.pdf');
	assert.equal(t('wrapped.pdf.saveFailed'), 'Could not save the Wrapped PDF. Check the extension log for details.');
	for (const id of ['delegator', 'terminalNative', 'toolsmith', 'contextCurator', 'conversationalist', 'pairProgrammer']) {
		assert.match(t(`wrapped.archetype.${id}.name`), /^The /, `archetype ${id} has a name`);
		assert.notEqual(t(`wrapped.archetype.${id}.body`), `wrapped.archetype.${id}.body`, `archetype ${id} has a description`);
	}
	assert.equal(t('wrapped.fluency.growth', 'Agentic'), 'Biggest growth: Agentic');
	assert.equal(t('wrapped.fluency.growth.body', 'Stage 1', 'Stage 3', 'Q1', 'Q4'), 'From Stage 1 to Stage 3 between Q1 and Q4.');
	assert.equal(t('wrapped.fluency.single', 'Stage 2', 'Q4'), 'Stage 2 at the end of Q4');
	assert.equal(t('wrapped.fluency.quarter', 3), 'Q3');
	assert.equal(t('wrapped.fluency.stage', 4), 'Stage 4');
	for (const id of ['promptEngineering', 'contextEngineering', 'agentic', 'toolUsage', 'customization', 'workflowIntegration']) {
		assert.notEqual(t(`wrapped.fluency.category.${id}`), `wrapped.fluency.category.${id}`, `fluency category ${id} has a name`);
	}
	assert.equal(t('wrapped.loading.progress', '1,200', '7,000'), 'Analyzing your sessions: 1,200 of 7,000');
	assert.equal(t('wrapped.moments.unpriced', '12%'), '12% of your tokens went through models without a known price, so the spend estimate leaves them out.');
	assert.equal(t('nav.btnWrapped'), 'Wrapped');
	assert.equal(t('wrapped.months.peak', 'October'), 'Your biggest month was October');
	assert.equal(t('wrapped.months.peak.body', '24.7M', '68'), '24.7M tokens across 68 sessions.');
	assert.equal(t('wrapped.coverage.title'), 'How this was counted');
	assert.equal(t('wrapped.coverage.intro', '7,012'), '7,012 session files were found on this machine.');
	assert.equal(t('wrapped.coverage.col.before', 'Jan 1, 2026'), 'Before Jan 1, 2026');
	assert.equal(t('wrapped.coverage.retained', '12', '3.4M'), '12 sessions (3.4M tokens) come from logs that are no longer on this machine: the extension kept their usage when it saw them.');
	assert.equal(t('wrapped.coverage.openChart'), 'Open in Chart, by month');
	for (const id of ['earlyBird', 'daytime', 'evening', 'nightOwl']) {
		assert.notEqual(t(`wrapped.chronotype.${id}.name`), `wrapped.chronotype.${id}.name`, `chronotype ${id} has a name`);
		assert.notEqual(t(`wrapped.chronotype.${id}.body`), `wrapped.chronotype.${id}.body`, `chronotype ${id} has a description`);
	}
	mock.setLanguage('zh-cn');
	try {
		assert.equal(t('command.showWrapped.title'), '显示年度回顾 (Wrapped)');
		assert.equal(t('wrapped.title'), '年度回顾');
		assert.equal(t('wrapped.intro.title.year', 2026), '你的 2026 年度回顾');
		assert.equal(t('wrapped.nav.slide', 2, 11), '第 2 页，共 11 页');
		assert.equal(t('wrapped.tools.lead', '12K', 8), '你的智能体使用 8 种不同的工具进行了 12K 次工具调用。');
		assert.equal(t('wrapped.archetype.toolsmith.name'), '工具匠');
		assert.equal(t('wrapped.fluency.growth', '智能体'), '成长最多：智能体');
		assert.equal(t('wrapped.fluency.growth.body', '阶段 1', '阶段 3', '第 1 季度', '第 4 季度'), '从 第 1 季度 到 第 4 季度，由阶段 1升至阶段 3。');
		assert.equal(t('wrapped.summary.saveVideo'), '保存视频');
		assert.equal(t('wrapped.summary.savePdf'), '保存 PDF');
		assert.equal(t('wrapped.pdf.done', '/tmp/w.pdf'), '已将年度回顾 PDF 保存到 /tmp/w.pdf');
		assert.equal(t('wrapped.summary.feedback'), '报告问题或提出建议');
		assert.equal(t('wrapped.months.peak', '十月'), '你最忙的月份是 十月');
		assert.equal(t('wrapped.coverage.col.before', '2026年1月1日'), '2026年1月1日 之前');
		assert.equal(t('wrapped.coverage.title'), '统计方式说明');
		assert.equal(t('wrapped.summary.text.totals', 2026, '99.4M', 430, 168), '我的 AI 工程回顾（2026）：168 个活跃日、430 次会话，共 99.4M 个 token。');
	} finally {
		mock.setLanguage('en');
	}
});

test('l10n: Wrapped "What to do differently" strings resolve in English and zh-cn', () => {
	const ids = ['cacheExpiry', 'corrections', 'repeatedPrompts', 'editRework', 'toolFailures', 'askOnly'];
	mock.setLanguage('en');
	assert.equal(t('wrapped.takeaway.kicker'), 'What to do differently');
	assert.equal(t('wrapped.takeaway.kicker.of', 2, 3), 'What to do differently · 2 of 3');
	assert.equal(t('wrapped.takeaway.tip'), 'Try this');
	assert.equal(t('wrapped.takeaway.private'), 'Only shown here: these slides are left out of the image, the video, the PDF and the copied summary.');
	assert.equal(t('wrapped.takeaway.cacheExpiry.title'), 'Sessions that went cold');
	assert.match(t('wrapped.takeaway.cacheExpiry.body.other', 312), /^In 312 sessions the prompt cache expired between two requests: after a break of yours, or a tool or sub-agent that ran longer than the cache lasts\./);
	assert.match(t('wrapped.takeaway.cacheExpiry.body.one'), /^In one session the prompt cache kept expiring between two requests: /);
	assert.equal(t('wrapped.takeaway.cacheExpiry.stat.breaks'), 'times the cache had expired');
	assert.match(t('wrapped.takeaway.cacheExpiry.tip'), /^Wrap a session up before a long break, and start long-running work from a fresh session/);
	assert.equal(t('wrapped.takeaway.notRecent'), 'Nothing like it in the last 30 days, which is all the dashboard for this shows.');
	assert.equal(t('wrapped.takeaway.cacheExpiry.stat.cost'), 'extra at API rates');
	assert.match(t('wrapped.takeaway.corrections.body', 339), /^You stepped in to correct the AI 339 times\./);
	assert.match(t('wrapped.takeaway.corrections.body.repository', 339, '54%', 'acme/shop'), /^You stepped in to correct the AI 339 times, 54% of them in acme\/shop\./);
	assert.equal(t('wrapped.takeaway.corrections.stat.escalated'), 'corrections you had to repeat or sharpen');
	assert.equal(t('wrapped.takeaway.repeatedPrompts.body', 354), '354 sessions opened with a request you made three times or more in this period.');
	assert.match(t('wrapped.takeaway.repeatedPrompts.body.recurring.one', 354), /One of those requests comes back on a regular rhythm\.$/);
	assert.match(t('wrapped.takeaway.repeatedPrompts.body.recurring.other', 354, 12), /12 of those requests come back on a regular rhythm\.$/);
	assert.equal(t('wrapped.takeaway.editRework.body', '38%'), 'In 38% of the turns where the AI edited a file, it went back to a file it had just changed.');
	assert.match(t('wrapped.takeaway.editRework.body.models', '38%', 'GPT', '85%', 'Claude Opus', '52%'), /GPT landed 85% of its edit turns in one go, Claude Opus landed 52%\.$/);
	assert.match(t('wrapped.takeaway.toolFailures.body', 'Web Fetch', 344, '1,369'), /^Web Fetch failed 344 of the 1,369 times the agent called it\./);
	assert.match(t('wrapped.takeaway.askOnly.body', '95%', 400), /^95% of your 400 prompts were questions in ask mode\./);
	assert.deepEqual(ids.map(id => t(`wrapped.takeaway.${id}.open`)), [
		'Open Prompt Cache', 'Open Corrections', 'Open Skill Suggestions', 'Open Model Leaderboard', 'Open Tool Reliability', 'Open Interaction Modes',
	]);
	for (const id of ids) {
		for (const part of ['title', 'tip', 'open']) {
			assert.notEqual(t(`wrapped.takeaway.${id}.${part}`), `wrapped.takeaway.${id}.${part}`, `${id} has a ${part}`);
		}
	}
	mock.setLanguage('zh-cn');
	try {
		assert.equal(t('wrapped.takeaway.kicker'), '下次可以换个做法');
		assert.equal(t('wrapped.takeaway.kicker.of', 2, 3), '下次可以换个做法 · 2/3');
		assert.equal(t('wrapped.takeaway.tip'), '试试这样');
		assert.equal(t('wrapped.takeaway.cacheExpiry.title'), '放凉了的会话');
		assert.match(t('wrapped.takeaway.cacheExpiry.body.other', 312), /^有 312 个会话的提示缓存在两次请求之间过期：可能是你中途离开，也可能是某个工具或子智能体运行的时间超过了缓存的有效期。/);
		assert.equal(t('wrapped.takeaway.cacheExpiry.stat.breaks'), '次缓存已过期');
		assert.equal(t('wrapped.takeaway.notRecent'), '最近 30 天没有出现这种情况，而对应的仪表板只显示这段时间。');
		assert.match(t('wrapped.takeaway.corrections.body.repository', 339, '54%', 'acme/shop'), /^你出手纠正 AI 339 次，其中 54% 发生在 acme\/shop。/);
		assert.equal(t('wrapped.takeaway.repeatedPrompts.body', 354), '有 354 个会话以你在此期间提过三次或更多的请求开场。');
		assert.match(t('wrapped.takeaway.editRework.body.models', '38%', 'GPT', '85%', 'Claude Opus', '52%'), /GPT 有 85% 的编辑轮次一次成功，Claude Opus 为 52%。$/);
		assert.match(t('wrapped.takeaway.toolFailures.body', 'Web Fetch', 344, '1,369'), /^智能体调用 Web Fetch 共 1,369 次，其中 344 次失败。/);
		assert.match(t('wrapped.takeaway.askOnly.body', '95%', 400), /^你的 400 条提示中有 95% 是 Ask 模式下的提问。/);
		assert.equal(t('wrapped.takeaway.repeatedPrompts.open'), '打开技能建议');
		for (const id of ids) {
			for (const part of ['title', 'tip', 'open']) {
				const key = `wrapped.takeaway.${id}.${part}`;
				assert.notEqual(t(key), key, `${id} has a ${part} in zh-cn`);
				assert.match(t(key), /[一-鿿]/, `${key} is translated`);
			}
		}
	} finally {
		mock.setLanguage('en');
	}
});

test('l10n: Work view strings resolve in English and zh-cn', () => {
	mock.setLanguage('en');
	assert.equal(t('command.showWorkItems.title'), 'Show Work Items');
	assert.equal(t('workItems.title'), 'Work');
	assert.equal(t('workItems.intro', 30), 'Agent sessions from the last 30 days, grouped by pull request, issue and branch across editors.');
	assert.equal(t('workItems.groupLabel.other', 'acme/widget', 3), 'acme/widget · 3 work items');
	assert.equal(t('workItems.groupLabel.one', 'acme/widget'), 'acme/widget · 1 work item');
	assert.equal(t('workItems.age.now'), '<1h ago');
	assert.equal(t('workItems.ref.pullRequest', 12), 'PR #12');
	assert.equal(t('workItems.tag.weak'), 'Weak');
	assert.equal(t('workItems.note.shown', 5, 9, 37), 'Showing 5 of 9 work items. 37 sessions have no pull request, issue or branch signal.');
	mock.setLanguage('zh-cn');
	try {
		assert.equal(t('command.showWorkItems.title'), '显示工作项');
		assert.equal(t('workItems.title'), '工作');
		assert.equal(t('workItems.groupLabel.other', 'acme/widget', 3), 'acme/widget · 3 个工作项');
		assert.equal(t('workItems.ref.issue', 12), '议题 #12');
		assert.equal(t('workItems.note.shown', 5, 9, 37), '显示 9 个工作项中的 5 个。37 个会话没有拉取请求、议题或分支信号。');
	} finally {
		mock.setLanguage('en');
	}
});

test('l10n: budget and anomaly alert strings (issue #2804) resolve in English and zh-cn', () => {
	mock.setLanguage('en');
	assert.equal(t('config.budget.monthlyTokens.description'), 'Monthly token budget. When set above 0, the status bar shows spent / budget for the current month and changes color at the warning and exceeded thresholds. Set to 0 to disable.');
	assert.equal(t('config.budget.monthlyCostUsd.description'), 'Monthly cost budget in USD, estimated at GitHub Copilot AI-Credit rates. When set above 0, the status bar shows spent / budget for the current month and changes color at the warning and exceeded thresholds. Set to 0 to disable.');
	assert.equal(t('config.budget.warningThresholdPct.description'), 'Percentage of the monthly budget at which the status bar enters the warning state (default 80).');
	assert.equal(t('config.budget.exceededThresholdPct.description'), 'Percentage of the monthly budget at which the status bar enters the exceeded state (default 100).');
	assert.equal(t('config.alerts.anomaliesEnabled.description'), 'Warn when today\'s token usage or a single session burns at a multiple of your own average (burn-rate anomaly detection). Local only — nothing is uploaded.');
	assert.equal(t('budget.kind.tokens'), 'tokens');
	assert.equal(t('budget.kind.cost'), 'cost (USD)');
	assert.equal(t('budget.state.ok'), 'ok');
	assert.equal(t('budget.state.warning'), 'warning');
	assert.equal(t('budget.state.exceeded'), 'exceeded');
	assert.equal(t('tooltip.budgetLine', 'cost (USD)', '$3.20/$10.00', '32.0', 'ok'), 'Budget (cost (USD)): $3.20/$10.00 (32.0%) — ok');
	assert.equal(t('tooltip.anomalyDay', '32.0M', '4.1', '30', '7.8M'), 'Day anomaly: 32.0M tokens today is 4.1x your 30-day average (7.8M/day)');
	assert.equal(t('tooltip.anomalySession', 'my session', '6', 'burn rate'), 'Session anomaly: my session — 6x your median burn rate');
	assert.equal(t('budget.anomaly.burnRate'), 'burn rate');
	assert.equal(t('budget.anomaly.total'), 'session total');
	assert.equal(t('budget.anomaly.dayNotification', '32.0M', '4.1', '30', '7.8M'), 'Today\'s token usage (32.0M) is 4.1x your 30-day average (7.8M tokens/day).');
	mock.setLanguage('zh-cn');
	try {
		assert.equal(t('config.budget.monthlyTokens.description'), '每月令牌预算。设置大于 0 时，状态栏会显示当月的 已用/预算，并在警告和超限阈值处变色。设置为 0 可禁用。');
		assert.equal(t('config.alerts.anomaliesEnabled.description'), '当今日令牌用量或单个会话的消耗速率达到自身平均值的数倍时发出警告（燃烧速率异常检测）。仅在本地计算，不会上传任何数据。');
		assert.equal(t('budget.state.warning'), '警告');
		assert.equal(t('budget.state.exceeded'), '超限');
		assert.equal(t('tooltip.budgetLine', '成本（USD）', '$3.20/$10.00', '32.0', '正常'), '预算（成本（USD））：$3.20/$10.00（32.0%）—— 正常');
		assert.equal(t('tooltip.anomalyDay', '32.0M', '4.1', '30', '7.8M'), '日异常：今日 32.0M 令牌是过去 30 天平均值（7.8M/天）的 4.1 倍');
		assert.equal(t('tooltip.anomalySession', 'my session', '6', '燃烧速率'), '会话异常：my session —— 是你中位数 燃烧速率 的 6 倍');
		assert.equal(t('budget.anomaly.dayNotification', '32.0M', '4.1', '30', '7.8M'), '今日令牌用量（32.0M）是过去 30 天平均值（7.8M 令牌/天）的 4.1 倍。');
	} finally {
		mock.setLanguage('en');
	}
});

test('l10n: Team Server panel practice-insights strings resolve in English and zh-cn', () => {
	mock.setLanguage('en');
	assert.equal(t('teamServer.fields.practiceName'), 'practice');
	assert.equal(
		t('teamServer.fields.practiceExample'),
		'aggregate-only practice insights: skill-candidate task hashes with session counts, correction counts per repository, and skill-call counts by skill name',
	);
	assert.equal(
		t('teamServer.practiceNote'),
		"Practice insights appear on the server's Team Insights page as team aggregates only — task hashes and counts, never prompts or per-person detail.",
	);
	mock.setLanguage('zh-cn');
	try {
		assert.equal(t('teamServer.fields.practiceName'), 'practice（实践洞察）');
		assert.equal(
			t('teamServer.fields.practiceExample'),
			'仅聚合的实践洞察：技能候选任务哈希及会话次数、每个仓库的纠正次数、按技能名称统计的调用次数',
		);
		assert.equal(
			t('teamServer.practiceNote'),
			'实践洞察在服务器的团队洞察页面上仅以团队聚合形式展示 — 任务哈希和计数，绝不包含提示词或个人详细信息。',
		);
	} finally {
		mock.setLanguage('en');
	}
});

test('l10n: cross-session search strings resolve in English and zh-cn', () => {
	const translations = [
		['search.placeholder', 'Search all sessions…', '搜索所有会话…'],
		['search.ariaLabel', 'Search across all sessions', '搜索所有会话'],
		['search.button', 'Search', '搜索'],
		['search.indexing', 'Searching… (the first search builds the local index)', '正在搜索……首次搜索会建立本地索引'],
		['search.resultsTitle', '{0} matches in {1} sessions', '{1} 个会话中共有 {0} 条匹配'],
		['search.noMatches', 'No matches in your session history.', '在你的会话历史中没有找到匹配项。'],
		['search.emptyIndex', 'The search index is empty — it builds automatically on the first search.', '搜索索引为空——首次搜索时会自动建立。'],
		['search.error', 'Search failed; the local index may be unreadable.', '搜索失败；本地索引可能无法读取。'],
		['search.inThisSession', 'In this session', '当前会话中'],
		['search.otherSessions', 'Other sessions', '其他会话'],
		['search.hitMeta', 'turn {0} · {1} · {2}', '第 {0} 轮 · {1} · {2}'],
		['search.score', 'score {0}', '得分 {0}'],
		['search.openHit', 'Open in session viewer at turn {0}', '在会话查看器中打开第 {0} 轮'],
	];
	try {
		for (const [language, column] of [['en', 1], ['zh-cn', 2]] as const) {
			mock.setLanguage(language);
			for (const entry of translations) {
				assert.equal(t(entry[0]), entry[column]);
			}
		}
		// Placeholders format in both locales.
		mock.setLanguage('en');
		assert.equal(t('search.resultsTitle', '7', '3'), '7 matches in 3 sessions');
		assert.equal(t('search.openHit', '4'), 'Open in session viewer at turn 4');
		mock.setLanguage('zh-cn');
		assert.equal(t('search.resultsTitle', '7', '3'), '3 个会话中共有 7 条匹配');
		assert.equal(t('search.hitMeta', '4', 'user', '2026-10-08T10:30:00.000Z'), '第 4 轮 · user · 2026-10-08T10:30:00.000Z');
	} finally {
		mock.setLanguage('en');
	}
});

test('l10n: the diagnostics Usage Sources tab resolves every string in English and zh-cn', () => {
	const english: Record<string, string> = {
		"tab": "Usage Sources",
		"title": "Where Copilot CLI Token Counts Come From",
		"intro": "Copilot CLI writes down a session's exact token usage in up to three places: its billing table, the OpenTelemetry (OTel) file export, and the session's own event log. Any one of them can hold only part of a session (a session resumed without the export switched on, a log that ends before a shutdown), so the extension reads all three and reports the fullest one.",
		"explain": "Below are the sessions found in your OTel export, with what each record holds. A dimmed number is a record that holds part of the session; the {0} column is what the rest of the extension shows. Nothing here needs action: it is a look at how the numbers are backed.",
		"counts": "{0} session(s) are in the OTel export; {1} of them match one of the {2} Copilot CLI session(s) found on this machine.",
		"detectingBody": "Once found, this tab shows which exact record each Copilot CLI session's token count comes from.",
		"dirMissing": "No {0} directory was found, so the export is not switched on.",
		"optional": "The export is optional: Copilot CLI token counts are already exact wherever its billing table or the session's own log has them. Switching the export on adds one more exact record per session, which this tab then lines up against the other two.",
		"howTo": "To switch it on, set these three environment variables before starting a Copilot CLI session, then run a session and reopen this tab:",
		"card.sessions": "Sessions In The OTel Export",
		"card.reported": "Reported Tokens",
		"card.reportedSub": "The fullest record of each session",
		"card.agree": "Records That Agree",
		"card.agreeValue": "{0} of {1}",
		"card.agreeSub": "Sessions with two or more records",
		"card.filledIn": "Filled In By The OTel Export",
		"card.filledInSub": "Tokens no other record has",
		"tokensTooltip": "{0} tokens",
		"noRecord": "This record has nothing for the session",
		"col.session": "Session",
		"col.models": "Model(s)",
		"col.store": "Billing Table",
		"col.otel": "OTel Export",
		"col.file": "Session File",
		"col.reported": "Reported",
		"col.source": "Reported From",
		"col.note": "Note",
		"source.store": "Billing table",
		"source.otel": "OTel export",
		"source.file": "Session file",
		"source.shutdown": "Session file (shutdown totals)",
		"source.usageRecords": "Session file (usage records)",
		"note.only": "Only record of this session",
		"note.agree": "Records agree",
		"note.partial": "{0} holds {1}% of this session",
		"note.partialFusion": "{0} holds {1}% of this session (Fusion calls carry no token counts there)",
		"tableNote": "Showing the {0} largest of {1} sessions. The cards above cover all of them.",
		"emptyPeriod": "No Copilot CLI sessions from the OTel export in this period. Try a wider range.",
		"tableLabel": "Copilot CLI token counts by record",
	};
	const chinese: Record<string, string> = {
		"tab": "用量来源",
		"title": "Copilot CLI 令牌计数的来源",
		"intro": "Copilot CLI 最多会在三个位置记录一次会话的精确令牌用量：计费表、OpenTelemetry (OTel) 文件导出，以及会话自身的事件日志。其中任何一处都可能只包含会话的一部分（例如恢复会话时未开启导出，或日志在关闭事件之前就结束了），因此扩展会读取全部三处，并采用最完整的一条记录。",
		"explain": "下面列出了在 OTel 导出中找到的会话，以及每条记录包含的内容。变暗的数字表示该记录只包含会话的一部分；“{0}”列是扩展其他位置显示的数值。这里无需任何操作：它只是展示这些数字的依据。",
		"counts": "OTel 导出中有 {0} 个会话；其中 {1} 个与本机找到的 {2} 个 Copilot CLI 会话相匹配。",
		"detectingBody": "找到后，此选项卡会显示每个 Copilot CLI 会话的令牌计数来自哪一条精确记录。",
		"dirMissing": "未找到 {0} 目录，因此导出尚未开启。",
		"optional": "导出是可选的：只要计费表或会话自身的日志中有数据，Copilot CLI 的令牌计数就已经是精确的。开启导出会为每个会话多提供一条精确记录，此选项卡会将它与另外两条记录并排对照。",
		"howTo": "要开启导出，请在启动 Copilot CLI 会话之前设置以下三个环境变量，然后运行一次会话并重新打开此选项卡：",
		"card.sessions": "OTel 导出中的会话",
		"card.reported": "已报告的令牌",
		"card.reportedSub": "每个会话最完整的记录",
		"card.agree": "一致的记录",
		"card.agreeValue": "{0} / {1}",
		"card.agreeSub": "拥有两条或更多记录的会话",
		"card.filledIn": "由 OTel 导出补全",
		"card.filledInSub": "其他记录中没有的令牌",
		"tokensTooltip": "{0} 个令牌",
		"noRecord": "此记录中没有该会话的数据",
		"col.session": "会话",
		"col.models": "模型",
		"col.store": "计费表",
		"col.otel": "OTel 导出",
		"col.file": "会话文件",
		"col.reported": "已报告",
		"col.source": "报告来源",
		"col.note": "说明",
		"source.store": "计费表",
		"source.otel": "OTel 导出",
		"source.file": "会话文件",
		"source.shutdown": "会话文件（关闭时的总计）",
		"source.usageRecords": "会话文件（用量记录）",
		"note.only": "该会话的唯一记录",
		"note.agree": "各记录一致",
		"note.partial": "{0}包含该会话的 {1}%",
		"note.partialFusion": "{0}包含该会话的 {1}%（Fusion 调用在其中没有令牌计数）",
		"tableNote": "显示 {1} 个会话中最大的 {0} 个。上方的卡片涵盖全部会话。",
		"emptyPeriod": "此时间段内没有来自 OTel 导出的 Copilot CLI 会话。请尝试更大的范围。",
		"tableLabel": "按记录列出的 Copilot CLI 令牌计数",
	};
	const placeholders = (text: string): string[] => (text.match(/\{\d+\}/g) ?? []).sort();
	mock.setLanguage('en');
	for (const [key, text] of Object.entries(english)) {
		assert.equal(t(`diagnostics.usageSources.${key}`), text);
	}
	mock.setLanguage('zh-cn');
	try {
		assert.deepEqual(Object.keys(chinese), Object.keys(english));
		for (const [key, text] of Object.entries(chinese)) {
			assert.equal(t(`diagnostics.usageSources.${key}`), text);
			assert.deepEqual(placeholders(text), placeholders(english[key]), `${key} keeps the same placeholders in zh-cn`);
		}
	} finally {
		mock.setLanguage('en');
	}
});

test('l10n: team skill candidate prompt resolves in English and zh-cn', () => {
	try {
		mock.setLanguage('en');
		assert.equal(t('teamSkillCandidate.prompt', 'fix the tests', 3),
			'You often start sessions with \u201cfix the tests\u201d, and 3 teammates repeat the same task. Turn it into a skill everyone can reuse?');
		assert.equal(t('teamSkillCandidate.draftSkill'), 'Draft skill');
		assert.equal(t('teamSkillCandidate.notThisOne'), 'Not this task');
		mock.setLanguage('zh-cn');
		assert.equal(t('teamSkillCandidate.prompt', 'fix the tests', 3),
			'您经常以\u201cfix the tests\u201d开始会话，另有 3 位队友重复执行相同的任务。要将其转换为大家都能复用的技能吗？');
		assert.equal(t('teamSkillCandidate.draftSkill'), '起草技能');
		assert.equal(t('teamSkillCandidate.notThisOne'), '不是这个任务');
	} finally {
		mock.setLanguage('en');
	}
});

test('l10n: chart By Model grouping toggle strings resolve in English and zh-cn', () => {
	mock.setLanguage('en');
	assert.equal(t('chart.modelGrouping.label'), 'Group:');
	assert.equal(t('chart.modelGrouping.model'), 'Model');
	assert.equal(t('chart.modelGrouping.family'), 'Family');
	assert.match(t('chart.modelGrouping.model.tooltip'), /^One series per model,/);
	assert.match(t('chart.modelGrouping.family.tooltip'), /^One series per model family,/);

	mock.setLanguage('zh-cn');
	try {
		assert.equal(t('chart.modelGrouping.label'), '分组：');
		assert.equal(t('chart.modelGrouping.model'), '模型');
		assert.equal(t('chart.modelGrouping.family'), '系列');
		assert.match(t('chart.modelGrouping.family.tooltip'), /Claude Opus/);
	} finally {
		mock.setLanguage('en');
	}
});

// Chart, details and log viewer — the Antigravity token-count note is rendered webview-side
// through localize(), so a missing key would show the raw key or English to zh-CN users.
test('l10n: Antigravity token-count note resolves in English and zh-cn', () => {
	try {
		mock.setLanguage('en');
		assert.equal(t('editor.antigravity.tokenNote'), 'Antigravity: older transcripts have no token counts, so these are estimated from transcript content. Newer transcripts record actual API counts.');
		mock.setLanguage('zh-cn');
		assert.equal(t('editor.antigravity.tokenNote'), 'Antigravity：旧版对话记录不含令牌计数，因此根据记录内容估算。新版对话记录会保存实际的 API 令牌计数。');
	} finally {
		mock.setLanguage('en');
	}
});

test('l10n: JetBrains token notes resolve in English and zh-cn', () => {
	try {
		mock.setLanguage('en');
		assert.equal(t('editor.jetbrains.tokenNote'), 'JetBrains partition logs provide text-based estimates, including thinking text when available. Actual API token counts are not stored.');
		assert.equal(t('editor.jetbrains.tokenNoteSub'), 'Estimated from session text (no API counts)');
		assert.equal(t('logviewer.turn.jetbrainsTokenNote'), 'JetBrains partition log: estimated from session text; actual API counts are not stored.');

		mock.setLanguage('zh-cn');
		assert.equal(t('editor.jetbrains.tokenNote'), 'JetBrains 分区日志提供基于文本的估算，并在可用时包含思考文本。日志不会保存实际的 API 令牌计数。');
		assert.equal(t('editor.jetbrains.tokenNoteSub'), '根据会话文本估算（无 API 计数）');
		assert.equal(t('logviewer.turn.jetbrainsTokenNote'), 'JetBrains 分区日志：根据会话文本估算；未保存实际的 API 计数。');
	} finally {
		mock.setLanguage('en');
	}
});

// The GitHub connection warning bar (Usage Analysis › GitHub) and the Billing empty-state
// variants. The bar must say "lookups are failing" for a signed-in user, never "sign in".
const GITHUB_CONNECTION_STRINGS: Record<string, [english: string, chinese: string]> = {
	'githubConnection.signedOut.title': ['Not signed in to GitHub', '未登录 GitHub'],
	'githubConnection.signedOut.detail': ['Repository PRs, Cloud Agent and Billing need a GitHub sign-in to load their data.', '仓库 PR、云端代理和计费需要登录 GitHub 才能加载数据。'],
	'githubConnection.failing.title': ['GitHub lookups are failing', 'GitHub 查询失败'],
	'githubConnection.failing.detail': ['You are signed in, but the data here may be missing or out of date. Check your network or proxy, or sign in again.', '你已登录，但此处的数据可能缺失或已过时。请检查网络或代理，或重新登录。'],
	'githubConnection.reason.timeout': ['Requests to GitHub are timing out.', '对 GitHub 的请求超时。'],
	'githubConnection.reason.network': ['The extension cannot connect to GitHub.', '扩展无法连接到 GitHub。'],
	'githubConnection.reason.unauthorized': ['GitHub rejected the sign-in (HTTP 401).', 'GitHub 拒绝了登录凭据 (HTTP 401)。'],
	'githubConnection.reason.forbidden': ['GitHub denied access (HTTP 403), for example because of organization SSO.', 'GitHub 拒绝访问 (HTTP 403)，例如由于组织 SSO。'],
	'githubConnection.openAuth': ['Open GitHub Auth', '打开 GitHub 身份验证'],
	'githubConnection.dismiss': ['Dismiss', '关闭'],
	'usage.billing.couldNotLoad': ['Could not load billing data from GitHub', '无法从 GitHub 加载计费数据'],
	'usage.billing.couldNotLoadHint': ['You are signed in, but the Copilot credit balance lookup returned no data. Try again later, or check the GitHub Auth settings.', '你已登录，但 Copilot 额度余额查询未返回数据。请稍后重试，或检查 GitHub 身份验证设置。'],
	'usage.billing.noDataYet': ['No billing data from GitHub yet', '尚无来自 GitHub 的计费数据'],
	'usage.billing.noDataYetHint': ['The Copilot plan lookup is still running, or your plan reports no AI credit balance.', 'Copilot 计划查询仍在进行中，或你的计划未报告 AI 额度余额。'],
};

test('l10n: GitHub connection warning and Billing empty-state keys resolve in English', () => {
	for (const [key, [english]] of Object.entries(GITHUB_CONNECTION_STRINGS)) {
		assert.equal(t(key), english, `English value for ${key}`);
	}
});

test('l10n: GitHub connection warning and Billing empty-state keys resolve in zh-cn', () => {
	mock.setLanguage('zh-cn');
	try {
		for (const [key, [, chinese]] of Object.entries(GITHUB_CONNECTION_STRINGS)) {
			assert.equal(t(key), chinese, `zh-cn value for ${key}`);
		}
	} finally {
		mock.setLanguage('en');
	}
});

test('l10n: GitHub connection warning keys are shipped to the webviews', () => {
	const webviewKeys = JSON.parse(readFileSync(join(__dirname, '../../../../src/webview/shared/webviewKeys.json'), 'utf8')) as string[];
	for (const key of Object.keys(GITHUB_CONNECTION_STRINGS)) {
		assert.ok(webviewKeys.includes(key), `${key} is in webviewKeys.json`);
	}
});

test('l10n: Copilot Dreaming section strings resolve in English and zh-cn', () => {
	mock.setLanguage('en');
	assert.equal(t('dreaming.sectionTitle'), 'Copilot Dreaming');
	assert.equal(t('dreaming.button.personal'), 'Check my Dreaming');
	assert.equal(t('dreaming.button.workspace'), 'Check this repository');
	assert.equal(t('dreaming.button.all'), 'Check all my repositories');
	assert.equal(t('dreaming.status.allFailed', '8', 'Nov 28, 2026'), 'All 8 runs since Nov 28, 2026 failed');
	assert.equal(t('dreaming.action.sso', 'octo'), 'Authorize SSO for octo');
	assert.equal(t('dreaming.withReason', 'a', 'b'), 'a: b');

	mock.setLanguage('zh-cn');
	try {
		assert.equal(t('dreaming.button.personal'), '\u68c0\u67e5\u6211\u7684 Dreaming');
		assert.equal(t('dreaming.status.allFailed', '8', '11\u670828\u65e5'), '\u81ea 11\u670828\u65e5 \u4ee5\u6765\u7684\u5168\u90e8 8 \u6b21\u8fd0\u884c\u5747\u5931\u8d25');
		assert.equal(t('dreaming.action.sso', 'octo'), '\u4e3a octo \u6388\u6743 SSO');
		assert.equal(t('dreaming.withReason', 'a', 'b'), 'a\uff1ab');
	} finally {
		mock.setLanguage('en');
	}
});

test('l10n: incomplete-cost strings resolve in English and zh-cn', () => {
	const translations: Array<[string, string[], string, string]> = [
		['tooltip.unpricedTokensLabel', [], 'Tokens left out of the cost', '未计入成本的令牌'],
		['details.unpricedTokens', [], 'Tokens left out of the cost', '未计入成本的令牌'],
		['details.unpricedTokensHint', [],
			'These tokens add $0 to the estimate, because their model has no known price or was not recorded. Counts all providers. A newer version may know the price.',
			'这些令牌在估算中按 $0 计算，因为其模型没有已知价格或未被记录。统计所有提供商。较新的版本可能包含该价格。'],
		['diagnostics.pricingCheck.noKnownPrice', [], 'No known price', '无已知价格'],
		['diagnostics.pricingCheck.modelNotRecorded', [], 'Model not recorded', '未记录模型'],
		['diagnostics.pricingCheck.leavesOut', ['2.4K'], 'Leaves out 2.4K tokens without a known price', '未计入 2.4K 个没有已知价格的令牌'],
	];
	const webviewKeys = JSON.parse(readFileSync(join(__dirname, '../../../../src/webview/shared/webviewKeys.json'), 'utf8')) as string[];
	try {
		for (const [key, args, english, chinese] of translations) {
			if (!key.startsWith('tooltip.')) { assert.ok(webviewKeys.includes(key), `${key} is in webviewKeys.json`); }
			mock.setLanguage('en');
			assert.equal(t(key, ...args), english, `English value for ${key}`);
			mock.setLanguage('zh-cn');
			assert.equal(t(key, ...args), chinese, `zh-cn value for ${key}`);
		}
		mock.setLanguage('en');
		assert.match(t('diagnostics.pricingCheck.body'), /API prices\. The dashboard uses Copilot rates or exact charges for Copilot/);
		mock.setLanguage('zh-cn');
		assert.match(t('diagnostics.pricingCheck.body'), /API 价格计算/);
	} finally {
		mock.setLanguage('en');
	}
});

test('l10n: Details untracked Copilot cost strings resolve in English and zh-cn', () => {
	// Key, arguments, English, zh-cn. The parts are formatted first, then joined into the caption.
	const translations: Array<[string, string[], string, string]> = [
		['details.provider.costThisMonth', [], 'Cost this month', '本月成本'],
		['details.provider.costThisMonthIncluding', ['$5.00, $20.00'], 'Cost this month (incl. $5.00, $20.00)', '本月成本（含 $5.00, $20.00）'],
		['details.provider.cloudAgentPart', ['$5.00'], '$5.00 cloud agent', '云端代理 $5.00'],
		['details.provider.untrackedPart', ['$20.00'], '$20.00 not in local sessions', '本地会话之外 $20.00'],
		['details.provider.untrackedHint', [],
			"Includes usage GitHub counted this month that this machine's sessions do not show: other devices, web chat, code review and other agents.",
			'包含 GitHub 本月计入、但本机会话中未显示的用量：其他设备、网页聊天、代码审查和其他代理。'],
		['details.copilotCostTooltip', [],
			'Based on GitHub Copilot AI Credit rates (1 credit = $0.01) — this is what Copilot will bill you. UBB = Usage Based Billing. The month also includes usage GitHub counted outside this machine, when a quota reading is available.',
			'基于 GitHub Copilot AI 积分费率（1 积分 = $0.01），即 Copilot 将向你收取的费用。UBB = 按使用量计费。如有可用的配额读数，本月数据还包含 GitHub 在本机之外计入的用量。'],
		['details.untrackedCopilotCost', [], 'of which not in local sessions', '其中本地会话之外的部分'],
	];
	const webviewKeys = JSON.parse(readFileSync(join(__dirname, '../../../../src/webview/shared/webviewKeys.json'), 'utf8')) as string[];
	try {
		for (const [key, args, english, chinese] of translations) {
			assert.ok(webviewKeys.includes(key), `${key} is in webviewKeys.json`);
			mock.setLanguage('en');
			assert.equal(t(key, ...args), english, `English value for ${key}`);
			mock.setLanguage('zh-cn');
			assert.equal(t(key, ...args), chinese, `zh-cn value for ${key}`);
		}
	} finally {
		mock.setLanguage('en');
	}
});

test('l10n: Details "Usage by Editor" link to Diagnostics resolves in English and zh-cn', () => {
	const translations: Array<[string, string, string]> = [
		['details.editorSection.diagnosticsHint', 'Not sure why an editor is listed?', '不确定为什么会列出某个编辑器？'],
		['details.editorSection.diagnosticsLink', 'See where its sessions were found in Diagnostics', '在诊断中查看其会话的来源位置'],
	];
	const webviewKeys = JSON.parse(readFileSync(join(__dirname, '../../../../src/webview/shared/webviewKeys.json'), 'utf8')) as string[];
	try {
		for (const [key, english, chinese] of translations) {
			assert.ok(webviewKeys.includes(key), `${key} is in webviewKeys.json`);
			mock.setLanguage('en');
			assert.equal(t(key), english, `English value for ${key}`);
			mock.setLanguage('zh-cn');
			assert.equal(t(key), chinese, `zh-cn value for ${key}`);
		}
	} finally {
		mock.setLanguage('en');
	}
});

test('l10n: Environments tab strings resolve in English and zh-cn', () => {
	// Shown by VS Code's own pickers and notifications, not by the webview.
	const HOST_ONLY = new Set(['setup.failed', 'setup.namePrompt', 'setup.pickPlaceholder', 'setup.pickTitle', 'setup.typeName']);
	const translations: Array<[key: string, english: string, chinese: string]> = [
		['config.usageSync.repository.description',
			'Private GitHub repository (<owner>/<repository>) with the usage of your machines and containers. The Environments tab of the Diagnostic Report then shows the usage and sessions of your other environments, and can also set this for you. Asks VS Code for a GitHub sign-in that can read the repository. This setting only reads: uploading is a separate setting. Empty (default) turns it off.',
			'存放您的计算机和容器使用情况的私有 GitHub 仓库（<所有者>/<仓库>）。设置后，诊断报告的“环境”选项卡会显示您其他环境的使用情况和会话；您也可以在该选项卡中进行此设置。会向 VS Code 请求可读取该仓库的 GitHub 登录。此设置仅用于读取：上传由单独的设置控制。留空（默认）即关闭。'],
		['config.usageSync.upload.description',
			'Upload this machine\'s usage to the private repository in aiEngineeringFluency.usageSync.repository, at most every 15 minutes while VS Code runs. Uploads numbers, kinds of task, models, editor, tool, MCP server and repository names, and Claude Code session titles, never prompts or file paths. Never asks you to sign in by itself. Off by default, and not shared with your other machines by Settings Sync.',
			'在 VS Code 运行期间，最多每 15 分钟将本机的使用情况上传到 aiEngineeringFluency.usageSync.repository 中的私有仓库。会上传数字、任务类型、模型、编辑器、工具、MCP 服务器和仓库的名称以及 Claude Code 会话标题，绝不上传提示词或文件路径。不会自行要求您登录。默认关闭，且不会通过设置同步共享到您的其他计算机。'],
		['config.usageSync.uploadTitles.description',
			'Include the titles of Claude Code sessions when this machine\'s usage is uploaded. A generated title can say what a prompt was about. Turning this off also leaves titles out of the command-line tool\'s sync on this machine.',
			'上传本机的使用情况时包含 Claude Code 会话的标题。自动生成的标题可能会透露提示词的内容。关闭后，本机上命令行工具的 sync 也不会上传标题。'],
		['diagnostics.environments.tab',
			'Environments',
			'环境'],
		['diagnostics.environments.title',
			'Usage on All Your Environments',
			'所有环境的使用情况'],
		['diagnostics.environments.intro',
			'This machine\'s usage together with that of your other machines and containers. Each of them uploads its usage to a private GitHub repository you own, from VS Code or with the command-line tool\'s sync command, and this tab reads it. Each session is counted once.',
			'本机以及您其他计算机和容器的使用情况。每台设备通过 VS Code 或命令行工具的 sync 命令将其使用情况上传到您拥有的私有 GitHub 仓库，此选项卡从中读取。每个会话只计算一次。'],
		['diagnostics.environments.uploadNote',
			'Choosing a repository uploads nothing. You can turn on uploading for this machine after that.',
			'选择仓库不会上传任何内容。之后您可以为本机开启上传。'],
		['diagnostics.environments.upload.off',
			'VS Code does not upload this machine\'s usage. If you turn it on, it uploads numbers, kinds of task, models, editor, tool, MCP server and repository names, and Claude Code session titles at most every 15 minutes, never prompts or file paths. A title can say what a prompt was about; the setting aiEngineeringFluency.usageSync.uploadTitles leaves titles out.',
			'VS Code 不会上传本机的使用情况。开启后，最多每 15 分钟上传一次数字、任务类型、模型、编辑器、工具、MCP 服务器和仓库的名称以及 Claude Code 会话标题，绝不上传提示词或文件路径。标题可能会透露提示词的内容；可通过设置 aiEngineeringFluency.usageSync.uploadTitles 不上传标题。'],
		['diagnostics.environments.upload.on',
			'VS Code uploads this machine\'s usage at most every 15 minutes, including Claude Code session titles.',
			'VS Code 最多每 15 分钟上传一次本机的使用情况，包括 Claude Code 会话标题。'],
		['diagnostics.environments.upload.onWithoutTitles',
			'VS Code uploads this machine\'s usage at most every 15 minutes, without session titles.',
			'VS Code 最多每 15 分钟上传一次本机的使用情况，不包括会话标题。'],
		['diagnostics.environments.upload.start',
			'Upload this machine\'s usage',
			'上传本机的使用情况'],
		['diagnostics.environments.upload.stop',
			'Stop uploading',
			'停止上传'],
		['diagnostics.environments.upload.failed',
			'The last upload failed and is tried again: {0}',
			'上次上传失败，将会重试：{0}'],
		['diagnostics.environments.setup.title',
			'Set up',
			'设置'],
		['diagnostics.environments.setup.stepCreate',
			'You need a private GitHub repository for your usage. It can be empty.',
			'准备一个用于存放使用情况的私有 GitHub 仓库。它可以是空的。'],
		['diagnostics.environments.setup.createLink',
			'Create one on GitHub',
			'在 GitHub 上创建'],
		['diagnostics.environments.setup.stepUpload',
			'Upload the usage of each machine and container you want to see here: run ai-engineering-fluency sync on it, or turn on uploading in this tab of its VS Code.',
			'上传您想在此处查看的每台计算机和每个容器的使用情况：在其上运行 ai-engineering-fluency sync，或在其 VS Code 的此选项卡中开启上传。'],
		['diagnostics.environments.setup.uploadLink',
			'How to set up the sync command',
			'如何设置 sync 命令'],
		['diagnostics.environments.setup.stepChoose',
			'Choose the repository here. VS Code asks for a GitHub sign-in that can access your private repositories. GitHub is not contacted before that, and the choice is saved in your user settings.',
			'在此处选择该仓库。VS Code 会请求可访问您的私有仓库的 GitHub 登录。在此之前不会连接 GitHub，您的选择会保存在用户设置中。'],
		['diagnostics.environments.setup.choose',
			'Choose repository…',
			'选择仓库…'],
		['diagnostics.environments.setup.pickTitle',
			'Repository with your synced usage',
			'存放已同步使用情况的仓库'],
		['diagnostics.environments.setup.pickPlaceholder',
			'Your private repositories, the last used first',
			'您的私有仓库，最近使用的在前'],
		['diagnostics.environments.setup.typeName',
			'Type another name…',
			'输入其他名称…'],
		['diagnostics.environments.setup.namePrompt',
			'Enter the private repository as <owner>/<repository>.',
			'请以 <所有者>/<仓库> 的格式输入私有仓库。'],
		['diagnostics.environments.setup.failed',
			'The repository was not set: {0}',
			'未设置仓库：{0}'],
		['diagnostics.environments.checkedAt',
			'Last checked with GitHub: {0}.',
			'上次与 GitHub 核对时间：{0}。'],
		['diagnostics.environments.refreshing',
			'Checking GitHub…',
			'正在检查 GitHub…'],
		['diagnostics.environments.checkAgain',
			'Check again',
			'重新检查'],
		['diagnostics.environments.allowAccess',
			'Allow access to the repository',
			'允许访问该仓库'],
		['diagnostics.environments.totalsTitle',
			'Totals since {0}',
			'自 {0} 起的总计'],
		['diagnostics.environments.totalsLabel',
			'Usage per environment',
			'每个环境的使用情况'],
		['diagnostics.environments.sessionsTitle',
			'Sessions on other environments',
			'其他环境中的会话'],
		['diagnostics.environments.noSessions',
			'No sessions on other environments in this period.',
			'此时间段内其他环境中没有会话。'],
		['diagnostics.environments.thisMachine',
			'{0} (this machine)',
			'{0}（本机）'],
		['diagnostics.environments.total',
			'Total',
			'总计'],
		['diagnostics.environments.noTitle',
			'(no title, {0})',
			'（无标题，{0}）'],
		['diagnostics.environments.subAgents',
			'Includes the usage of {0} sub-agent session(s)',
			'包含 {0} 个子代理会话的使用情况'],
		['diagnostics.environments.col.environment',
			'Environment',
			'环境'],
		['diagnostics.environments.col.type',
			'Type',
			'类型'],
		['diagnostics.environments.col.sessions',
			'Sessions',
			'会话'],
		['diagnostics.environments.col.turns',
			'Turns',
			'轮次'],
		['diagnostics.environments.col.tokens',
			'Tokens',
			'令牌'],
		['diagnostics.environments.col.cost',
			'Cost',
			'费用'],
		['diagnostics.environments.col.lastActivity',
			'Last active',
			'最近活动'],
		['diagnostics.environments.col.title',
			'Title',
			'标题'],
		['diagnostics.environments.col.repository',
			'Repository',
			'仓库'],
		['diagnostics.environments.col.editor',
			'Editor',
			'编辑器'],
		['diagnostics.environments.unknownTask',
			'(not uploaded)',
			'（未上传）'],
		['diagnostics.environments.tasksTitle',
			'Usage per kind of task',
			'按任务类型统计的使用情况'],
		['diagnostics.environments.toolsTitle',
			'Most used tools',
			'最常用的工具'],
		['diagnostics.environments.activityHint',
			'Counted on the last day of each session. Environments that sync with an older version do not upload this.',
			'计入每个会话的最后一天。使用旧版本同步的环境不会上传此信息。'],
		['diagnostics.environments.col.task',
			'Task',
			'任务'],
		['diagnostics.environments.col.tool',
			'Tool',
			'工具'],
		['diagnostics.environments.col.calls',
			'Calls',
			'调用次数'],
		['diagnostics.environments.col.lines',
			'Lines changed',
			'更改的行数'],
		['diagnostics.environments.col.toolCalls',
			'Tool calls',
			'工具调用'],
		['diagnostics.environments.problem.invalidRepository',
			'The setting aiEngineeringFluency.usageSync.repository must be <owner>/<repository>.',
			'设置 aiEngineeringFluency.usageSync.repository 必须为 <所有者>/<仓库>。'],
		['diagnostics.environments.problem.signedOut',
			'You disconnected GitHub from this extension. Connect again on the GitHub Auth tab to check for new usage.',
			'您已断开此扩展与 GitHub 的连接。请在“GitHub Auth”选项卡中重新连接，以检查新的使用情况。'],
		['diagnostics.environments.problem.noAccess',
			'VS Code has no GitHub sign-in that may read your private repository. Allow access to check for new usage.',
			'VS Code 中没有可读取您的私有仓库的 GitHub 登录。请允许访问以检查新的使用情况。'],
		['diagnostics.environments.problem.failed',
			'GitHub could not be checked, so newer usage can be missing.',
			'无法检查 GitHub，因此可能缺少较新的使用情况。'],
		['diagnostics.environments.unreadable',
			'{0} uploaded file(s) could not be read. They may need a newer version of this extension.',
			'{0} 个已上传的文件无法读取。它们可能需要此扩展的较新版本。'],
		['diagnostics.environments.saveFailed',
			'The local copy could not be saved, so this usage is not available offline.',
			'无法保存本地副本，因此离线时无法查看这些使用情况。'],
		['diagnostics.environments.scanning',
			'This machine\'s sessions are still being read, so its numbers can go up.',
			'仍在读取本机的会话，因此其数字可能会增加。'],
		['config.usageSync.includeInTotals.description',
			'Count the usage of your other machines and containers in the status bar, Details and Chart. It comes from the private repository in aiEngineeringFluency.usageSync.repository, which is then checked at most every 15 minutes while VS Code runs. Each session is counted once. Off: that usage is only shown in the Environments tab of the Diagnostic Report.',
			'在状态栏、详细信息和图表中计入您其他计算机和容器的使用情况。数据来自 aiEngineeringFluency.usageSync.repository 中的私有仓库，在 VS Code 运行期间最多每 15 分钟检查一次。每个会话只计算一次。关闭后，这些使用情况仅显示在诊断报告的“环境”选项卡中。'],
		['tooltip.syncedLabel',
			'of which on other environments',
			'其中来自其他环境'],
		['details.synced.label',
			'of which on other environments',
			'其中来自其他环境'],
		['details.synced.hint',
			'Sessions that are in your private usage repository but not on this machine. The setting aiEngineeringFluency.usageSync.includeInTotals leaves them out.',
			'存在于您的私有使用情况仓库中、但不在本机上的会话。可通过设置 aiEngineeringFluency.usageSync.includeInTotals 将其排除。'],
		['diagnostics.environments.totals.on',
			'The status bar, Details and Chart count the usage of your other environments too. Each session is counted once.',
			'状态栏、详细信息和图表也会计入您其他环境的使用情况。每个会话只计算一次。'],
		['diagnostics.environments.totals.off',
			'The status bar, Details and Chart count only this machine\'s usage.',
			'状态栏、详细信息和图表仅计入本机的使用情况。'],
		['diagnostics.environments.totals.include',
			'Count other environments too',
			'同时计入其他环境'],
		['diagnostics.environments.totals.exclude',
			'Count only this machine',
			'仅计入本机'],
		['diagnostics.environments.totals.failed',
			'This was not changed: {0}',
			'未能更改：{0}'],
		['diagnostics.environments.repositoriesTitle',
			'Usage per repository',
			'每个仓库的使用情况'],
		['diagnostics.environments.noRepositories',
			'No usage in this period.',
			'此时间段内没有使用情况。'],
		['diagnostics.environments.unknownRepository',
			'(unknown repository)',
			'（未知仓库）'],
		['diagnostics.environments.neverUploaded',
			'Never',
			'从未'],
		['diagnostics.environments.lastUploadHint',
			'An environment only uploads when it has new usage.',
			'环境仅在有新的使用情况时才会上传。'],
		['diagnostics.environments.col.environments',
			'Environments',
			'环境'],
		['diagnostics.environments.col.lastUpload',
			'Last upload',
			'上次上传'],
	];
	const webviewKeys = JSON.parse(readFileSync(join(__dirname, '../../../../src/webview/shared/webviewKeys.json'), 'utf8')) as string[];
	try {
		for (const [key, english, chinese] of translations) {
			assert.ok(/^(config|tooltip)\./.test(key) || HOST_ONLY.has(key.replace('diagnostics.environments.', '')) || webviewKeys.includes(key), `${key} is in webviewKeys.json`);
			const placeholders = english.includes('{0}') ? ['{0}'] : [];
			mock.setLanguage('en');
			assert.equal(t(key, ...placeholders), english, `English value for ${key}`);
			mock.setLanguage('zh-cn');
			assert.equal(t(key, ...placeholders), chinese, `zh-cn value for ${key}`);
		}
	} finally {
		mock.setLanguage('en');
	}
});
