/**
 * A map of everything the extension can show you: every view you can open
 * directly, its tabs (and tab groups), and the sections on each tab, each with
 * a short description. The Session Log Viewer is the one panel left out as a
 * view of its own: it only opens on a specific session, so it is listed where
 * you open it from (Recent Sessions, Diagnostics › Session Files).
 *
 * Rendered as the **View index** tab of Diagnostics › About, where it can be
 * fuzzy-searched and every line can open its surface — the view, the right
 * tab, scrolled to the right section.
 *
 * Pure data, no `vscode` import: the Diagnostics webview bundles it directly
 * (so the index costs nothing in the panel's initial payload), and the host
 * imports it to resolve an entry id back into somewhere to navigate to.
 *
 * ## Keeping it honest
 *
 * Navigation is declared, not inferred, so it can rot. `viewIndex.test.ts`
 * checks the structure (unique ids, a description on every line) and that
 * every tab and anchor named here still appears in that view's webview
 * sources. When you add a tab or section to a panel, add it here too — a
 * feature that is not in the index is one fewer thing a user can find.
 *
 * - `tab` is the tab button's `data-tab` value. The group a tab sits in is
 *   found from the DOM at navigation time, so it is never declared here.
 * - `anchor` is an element id to scroll to; give a section an id rather than
 *   reach for `selector` (a CSS selector, first match wins) where you can.
 * - Navigation is inherited: a section only declares its own `anchor`, the
 *   tab comes from its parent.
 */
import type { FeatureViewId } from './catalog';

export interface ViewIndexNavigation {
	/** `data-tab` of the tab to open. */
	readonly tab?: string;
	/** `data-subtab` of a sub-tab within that tab. */
	readonly subtab?: string;
	/** Element id to scroll to. */
	readonly anchor?: string;
	/** CSS selector to scroll to, for a section with no id. */
	readonly selector?: string;
}

export interface ViewIndexNode {
	/** Stable, unique id. The webview posts it back to open the entry. */
	readonly id: string;
	readonly title: string;
	/** One or two sentences: what it shows and why you'd look. */
	readonly description: string;
	/** Extra search terms that appear in neither the title nor the description. */
	readonly keywords?: readonly string[];
	/** Navigation this node adds on top of its ancestors'. */
	readonly nav?: ViewIndexNavigation;
	/** Shown only under some condition (e.g. data present, a backend configured). */
	readonly condition?: string;
	readonly children?: readonly ViewIndexNode[];
}

export interface ViewIndexView extends ViewIndexNode {
	readonly view: FeatureViewId;
}

/** A node with its navigation fully resolved against its ancestors. */
export interface ViewIndexEntry {
	readonly id: string;
	readonly view: FeatureViewId;
	readonly nav: ViewIndexNavigation;
	/** Titles from the view down to this node. */
	readonly path: readonly string[];
	readonly node: ViewIndexNode;
}

export const VIEW_INDEX: readonly ViewIndexView[] = [
	{
		id: 'details',
		view: 'details',
		title: 'AI Engineering Fluency (Details)',
		description: 'The at-a-glance overview: tokens, estimated cost and sessions for today, this month and the projected year.',
		keywords: ['overview', 'home', 'summary', 'status bar'],
		children: [
			{
				id: 'details.cost-by-provider',
				title: 'Cost by Provider',
				description: 'Estimated spend per AI provider. Click a provider to include or exclude it from the totals below.',
				keywords: ['spend', 'price', 'filter'],
				nav: { anchor: 'section-cost-by-provider' },
				condition: 'When two or more providers have cost this month',
			},
			{
				id: 'details.key-metrics',
				title: 'Key Metrics',
				description: 'A Tokens, Cost and Activity table across Today, Last 30 Days, Current Month, Previous Month and Projected Year.',
				keywords: ['tokens', 'cost', 'activity', 'projection'],
				nav: { anchor: 'section-key-metrics' },
			},
			{
				id: 'details.editor-usage',
				title: 'Usage by Editor',
				description: 'Token usage per editor or CLI (VS Code, Visual Studio, JetBrains, Copilot CLI, Claude Code…).',
				keywords: ['ide', 'cli', 'tools'],
				nav: { anchor: 'section-editor-usage' },
			},
			{
				id: 'details.model-usage',
				title: 'Model Usage (Tokens)',
				description: 'Which models consumed your tokens, per period.',
				keywords: ['gpt', 'claude', 'gemini', 'llm'],
				nav: { anchor: 'section-model-usage' },
			},
		],
	},
	{
		id: 'chart',
		view: 'chart',
		title: 'Token Usage Over Time (Chart)',
		description: 'Daily, weekly or monthly charts of tokens, output, cost or sessions, split by model, editor, provider, repository, language or task.',
		keywords: ['graph', 'trend', 'history', 'timeline'],
		children: [
			{
				id: 'chart.summary',
				title: 'Summary cards',
				description: 'Period count, total and average tokens and sessions for the selected window, plus a per-editor breakdown.',
				keywords: ['totals', 'by editor'],
				nav: { anchor: 'summary-cards' },
			},
			{
				id: 'chart.chart',
				title: 'Chart & controls',
				description: 'The chart itself with period, metric and split toggles, a rolling average and a time-window picker. Output split by language shows a heatmap.',
				keywords: ['split', 'rolling average', 'heatmap', 'cost by model', 'repository', 'language'],
				nav: { anchor: 'token-chart' },
			},
		],
	},
	{
		id: 'usage',
		view: 'usage',
		title: 'AI Usage Analysis',
		description: 'The deep dive: how you use AI, which tools and models, workspace setup, GitHub activity and coaching tips.',
		keywords: ['analysis', 'dashboard'],
		children: [
			{
				id: 'usage.group.usage',
				title: 'Usage',
				description: 'Your own activity: interaction modes, spend, models and context, plus every recent session.',
				nav: { tab: 'activity' },
				children: [
					{
						id: 'usage.activity',
						title: 'My Activity',
						description: 'How you work with AI: modes, spend, models and context use over the recent periods.',
						nav: { tab: 'activity' },
						children: [
							{ id: 'usage.activity.sessions-summary', title: 'Sessions Summary', description: 'Session counts for today, the last 30 days, this month and last month.', nav: { anchor: 'section-sessions-summary' } },
							{ id: 'usage.activity.interaction-modes', title: 'Interaction Modes', description: 'How often you use Ask, Agent, Plan and CLI modes, today and over the last 30 days.', keywords: ['ask', 'agent', 'plan'], nav: { anchor: 'section-interaction-modes' } },
							{ id: 'usage.activity.custom-agents', title: 'Custom Agents', description: 'Which custom agents you used, today and over the last 30 days.', keywords: ['agent', 'mode'], nav: { anchor: 'section-custom-agents' }, condition: 'When a custom agent was used today or in the last 30 days' },
							{ id: 'usage.activity.model-cost', title: 'Model Cost Usage', description: 'Share of requests on low, medium and high cost models, and mixed-cost sessions, for three periods.', keywords: ['tier', 'expensive', 'mixed cost'], nav: { anchor: 'section-model-cost' } },
							{ id: 'usage.activity.task-category-cost', title: 'Cost by Task Category', description: 'What each kind of work, such as coding, debugging or delegation, cost you, next to its share of the tokens.', keywords: ['spend', 'task type'], nav: { anchor: 'section-task-category-cost' }, condition: 'When a period has sessions with a recognized task category' },
							{ id: 'usage.activity.multi-model', title: 'Multi-Model Usage', description: 'How many models you use and how often you switch between them within a conversation.', keywords: ['switching'], nav: { anchor: 'section-multi-model' } },
							{ id: 'usage.activity.model-leaderboard', title: 'Local Model Leaderboard', description: 'Efficiency frontier and a per-model table: one-shot edit rate, cost, tokens and tool steps.', keywords: ['model efficiency', 'compare models'], nav: { anchor: 'section-model-efficiency' } },
							{ id: 'usage.activity.thinking-effort', title: 'Thinking Effort (Reasoning)', description: 'Requests per reasoning-effort level for three periods.', keywords: ['reasoning'], nav: { anchor: 'section-thinking-effort' }, condition: 'When effort data exists' },
							{ id: 'usage.activity.context-references', title: 'Context References', description: 'How often you attach #file, @workspace and other references, and which files you reference most.', keywords: ['#file', '@workspace'], nav: { anchor: 'section-context-references' } },
							{ id: 'usage.activity.context-window', title: 'Context Window & Long-Context Pricing', description: 'Your largest requests against the long-context price line, context tiers and automatic compactions.', keywords: ['compaction', 'tokens limit'], nav: { anchor: 'section-context-window' } },
						],
					},
					{
						id: 'usage.sessions',
						title: 'Recent Sessions',
						description: 'Every recent session in a filterable table. Open a session to read it turn by turn in the Session Log Viewer.',
						keywords: ['history', 'conversations', 'chats', 'session log viewer', 'turns', 'columns'],
						nav: { tab: 'sessions' },
					},
				],
			},
			{
				id: 'usage.group.workspace',
				title: 'Workspace',
				description: 'How your workspaces are set up for AI: tools and integrations, customization files, readiness and worktrees.',
				nav: { tab: 'tools' },
				children: [
					{
						id: 'usage.tools',
						title: 'Tools & Integrations',
						description: 'Which tools and MCP servers the agent calls, and how reliable and fast they are.',
						keywords: ['mcp'],
						nav: { tab: 'tools' },
						children: [
							{ id: 'usage.tools.tool-usage', title: 'Tool Usage', description: 'Tool calls per tool for today, the last 30 days and last month.', nav: { anchor: 'section-tool-usage' } },
							{ id: 'usage.tools.reliability', title: 'Tool execution reliability', description: 'Success and failure counts per tool over the last 30 days.', keywords: ['errors', 'failures'], nav: { anchor: 'section-tool-reliability' } },
							{ id: 'usage.tools.latency', title: 'Tool latency profile', description: 'p50 and p95 duration per tool.', keywords: ['slow', 'duration', 'performance'], nav: { anchor: 'section-tool-latency' } },
							{ id: 'usage.tools.mcp-health', title: 'MCP server health', description: 'Calls and failure share per MCP server.', nav: { anchor: 'section-mcp-health' } },
							{ id: 'usage.tools.cost-speed', title: 'Cost vs speed map', description: 'Bubble chart of tool latency against the tokens each tool returns.', nav: { anchor: 'section-tool-cost-speed' } },
							{ id: 'usage.tools.tool-families', title: 'Output tokens by tool family', description: 'Tokens per completed call for each tool, grouped by family and compared with the built-in baseline.', keywords: ['tool families', 'tool analysis', 'built-in'], nav: { anchor: 'section-tool-families' } },
							{ id: 'usage.tools.mcp-tools', title: 'MCP Tools', description: 'MCP calls by server and by tool for three periods, and any unknown tools you can report.', keywords: ['unknown tools'], nav: { anchor: 'section-mcp-tools' } },
						],
					},
					{
						id: 'usage.health',
						title: 'Workspace Health',
						description: 'Customization files per workspace, missed potential from other AI tools, memories, tools you could drop, and repository hygiene checks.',
						nav: { tab: 'health' },
						children: [
							{ id: 'usage.health.customization', title: 'Copilot Customization Files', description: 'Which workspaces have instructions, prompts, agents and skills set up for Copilot.', keywords: ['instructions', 'agents.md', 'copilot-instructions'], nav: { anchor: 'section-customization-files' } },
							{ id: 'usage.health.missed-potential', title: 'Missed Potential', description: 'Workspaces with instruction files for other AI tools but no Copilot equivalent.', keywords: ['claude.md', 'cursor rules'], nav: { anchor: 'section-missed-potential' } },
							{ id: 'usage.tools.memory-files', title: 'Copilot Memory Files', description: 'Memory files per workspace with size, stale entries and last update.', keywords: ['memories', 'hygiene'], nav: { anchor: 'section-memory-files' }, condition: 'When memory files exist' },
							{ id: 'usage.tools.server-memories', title: 'Copilot Repository Memories', description: 'Server-side agent memories for this repository and candidates to promote into instructions.', nav: { anchor: 'section-server-memories' }, condition: 'When the workspace is a GitHub repository' },
							{ id: 'usage.health.copilot-dreaming', title: 'Copilot Dreaming', description: 'On request, whether Copilot Dreaming runs for you and your repositories, why runs fail, and the pull requests it opened.', keywords: ['dreams', 'memory curation', 'sso'], nav: { anchor: 'section-copilot-dreaming' }, condition: 'VS Code only, after you click a check button' },
							{ id: 'usage.tools.curation', title: 'Tool Curation', description: 'Available versus used tools, the prompt overhead they cost, and unused MCP servers, plugins, built-ins and skills.', keywords: ['unused', 'overhead', 'trim'], nav: { anchor: 'section-tool-curation' }, condition: 'When tool definitions were captured' },
							{ id: 'usage.health.repo-hygiene', title: 'Repository Hygiene Analysis', description: 'Per-repository checks for the setup that helps agents do good work.', nav: { anchor: 'section-repo-hygiene' } },
						],
					},
					{
						id: 'usage.readiness',
						title: 'AI Readiness',
						description: 'How ready each repository is for autonomous agents, stage by stage, with what is missing.',
						keywords: ['dark factory', 'readiness', 'controls'],
						nav: { tab: 'readiness' },
						condition: 'When a readiness scan is available',
					},
					{
						id: 'usage.worktrees',
						title: 'Worktrees',
						description: 'Finds git worktrees under the folders you choose, grouped by repository with their disk usage.',
						keywords: ['disk space', 'cleanup'],
						nav: { tab: 'worktrees' },
						children: [
							{ id: 'usage.worktrees.roots', title: 'Root Folders', description: 'Choose which folders to scan and start the scan.', nav: { anchor: 'worktree-controls' } },
							{ id: 'usage.worktrees.results', title: 'Results', description: 'Worktrees grouped by repository, with disk usage and status.', nav: { anchor: 'worktree-results' } },
						],
					},
				],
			},
			{
				id: 'usage.group.github',
				title: 'GitHub',
				description: 'AI activity on GitHub itself: pull requests, cloud agent sessions and AI billing.',
				nav: { tab: 'repos' },
				children: [
					{ id: 'usage.repos', title: 'Repository PRs', description: 'Pull requests from the last 30 days that AI authored or was asked to review.', keywords: ['pull requests', 'review'], nav: { tab: 'repos' } },
					{ id: 'usage.agent', title: 'Cloud Agent', description: 'Copilot cloud agent tasks and sessions from the last 30 days, with credits and premium requests.', keywords: ['coding agent', 'copilot agent'], nav: { tab: 'agent' } },
					{ id: 'usage.billing', title: 'AI Billing Coverage', description: 'Copilot API credit balance and per-account budgets against locally tracked Copilot cost.', keywords: ['budget', 'credits', 'premium requests'], nav: { tab: 'billing' }, children: [
						{ id: 'usage.billing.credit-ledger', title: 'Daily gap ledger', description: 'Per day, the AI Credits GitHub counted against what this machine used, and what the difference was spent on.', keywords: ['ai credits', 'gap', 'unexplained', 'code review'], nav: { anchor: 'credit-ledger' }, condition: 'VS Code only, once a credit ledger exists' },
					] },
				],
			},
			{
				id: 'usage.group.coaching',
				title: 'Coaching',
				description: 'Personal tips based on your usage, repeated prompts worth turning into skills, and the moments where you had to correct the AI.',
				nav: { tab: 'insights' },
				children: [
					{
						id: 'usage.insights',
						title: 'Insights',
						description: 'New tips picked for you, the full list of tips, and prompts worth turning into skills.',
						keywords: ['tips', 'recommendations', 'for you'],
						nav: { tab: 'insights' },
						children: [
							{ id: 'usage.tools.skill-suggestions', title: 'Skill Suggestions', description: 'Prompts you keep repeating that would make good reusable skills.', keywords: ['repeated prompts'], nav: { anchor: 'section-skill-suggestions' }, condition: 'When repeated prompts are found' },
							{ id: 'usage.insights.scheduled-automations', title: 'Scheduled automations', description: 'Claude Code scheduled tasks and Copilot automations on this machine: schedule, last run, success rate and what failed runs cost.', keywords: ['cron', 'recurring'], nav: { anchor: 'section-scheduled-automations' }, condition: 'When scheduled automations are found' },
							{ id: 'usage.insights.copilot-projects', title: 'Copilot projects', description: 'Long-running GitHub Copilot app projects and the sessions they started, with active days, tokens, cost and context compactions.', keywords: ['coordinator', 'child sessions', 'vibe'], nav: { anchor: 'section-copilot-projects' }, condition: 'When a project session was found' },
							{ id: 'usage.insights.optimization', title: 'Optimization', description: 'Suggested clean-ups you can preview and apply: skills for repeated tasks, unused MCP servers and skills, and Copilot memories worth keeping.', keywords: ['backlog', 'clean up'], nav: { anchor: 'section-optimization-backlog' } },
						],
					},
					{ id: 'usage.corrections', title: 'Corrections', description: 'Moments where you corrected the AI, per repository and session, with filters.', keywords: ['mistakes', 'retries'], nav: { tab: 'corrections' } },
				],
			},
		],
	},
	{
		id: 'efficiency',
		view: 'efficiency',
		title: 'AI Efficiency Trends',
		description: 'Is AI getting cheaper and more effective for you? Trends, month-on-month changes, cost attribution and model comparisons.',
		keywords: ['roi', 'value', 'productivity'],
		children: [
			{
				id: 'efficiency.trends',
				title: 'Trends',
				description: 'Cost per 1K lines, session size, retry and apply rate and lines per dollar, over a time range, resolution and editor you choose.',
				keywords: ['filter', 'resolution', 'time range'],
				nav: { tab: 'trends' },
				children: [
					{ id: 'efficiency.trends.selected-period', title: 'Selected period', description: 'One week, month or day in detail: raw volumes and each ratio against the period before. Also on Skills, Combined and Models.', keywords: ['drill down', 'bucket', 'show the days'], nav: { anchor: 'eff-bucket-detail' } },
				],
			},
			{ id: 'efficiency.skills', title: 'Skills', description: 'Skill use over time, invocations and descriptions per skill, and whether skill-assisted sessions run differently.', keywords: ['skill usage'], nav: { tab: 'skills' } },
			{ id: 'efficiency.ttft', title: 'TTFT', description: 'Time to first token per model, as a chart and a table.', keywords: ['latency', 'time to first token', 'speed'], nav: { tab: 'ttft' }, condition: 'In VS Code, for sessions with the Copilot debug log on' },
			{ id: 'efficiency.deltas', title: 'Month vs Month', description: 'Each efficiency metric for this month against last month.', keywords: ['compare', 'delta'], nav: { tab: 'deltas' } },
			{
				id: 'efficiency.attribution',
				title: 'Cost Attribution',
				description: 'What moved your cost between the last two 30-day windows: volume, session size or model mix.',
				nav: { tab: 'attribution' },
				children: [
					{ id: 'efficiency.attribution.model-mix', title: 'Model mix movement', description: 'Which models gained or lost share between the periods, and what that did to cost.', nav: { anchor: 'attr-shift-heading' }, condition: 'When the model mix shifted' },
				],
			},
			{ id: 'efficiency.cache', title: 'Prompt Cache', description: 'How often the prompt cache breaks, the re-write factor and the likely causes.', keywords: ['caching', 'cache breaks'], nav: { tab: 'cache' }, condition: 'When cache data is available' },
			{
				id: 'efficiency.models',
				title: 'Models',
				description: 'Compare two models, one model across two periods, or one model across two harnesses, with outlier, mixed-session and cost-basis options.',
				keywords: ['head-to-head', 'harness', 'editor', 'outliers', 'exact cost', 'task mix'],
				nav: { tab: 'models' },
				children: [
					{ id: 'efficiency.models.shape', title: 'Shape of each side', description: 'Radar chart of how each side behaves across the comparison metrics.', nav: { anchor: 'model-radar' }, condition: 'When both sides of the comparison have data' },
					{ id: 'efficiency.models.drift', title: 'Drift over time', description: 'How one metric moved for each side\'s model, over a time range of its own that the head-to-head does not use.', nav: { anchor: 'model-trend' } },
				],
			},
			{ id: 'efficiency.value', title: 'Value', description: 'What your AI use produced: apply rate and lines changed per dollar, plus merged PRs, cost per merged PR and agent-opened PRs once PR data has loaded.', keywords: ['pull requests', 'roi'], nav: { tab: 'value' } },
			{ id: 'efficiency.combined', title: 'Combined', description: 'Several efficiency metrics on one chart.', nav: { tab: 'combined' } },
		],
	},
	{
		id: 'environmental',
		view: 'environmental',
		title: 'Environmental Impact',
		description: 'Your AI usage expressed as estimated CO₂, water and tree equivalents.',
		keywords: ['carbon', 'sustainability', 'green'],
		children: [
			{ id: 'environmental.impact', title: 'Impact at a Glance', description: 'Tokens, CO₂, water and tree equivalents for today, the last 30 days, last month and the projected year.', nav: { anchor: 'section-impact' } },
			{ id: 'environmental.methodology', title: 'Calculation & Estimates', description: 'How the estimates are calculated and the assumptions behind them.', keywords: ['methodology'], nav: { anchor: 'section-methodology' } },
		],
	},
	{
		id: 'maturity',
		view: 'maturity',
		title: 'AI Engineering Fluency Score',
		description: 'Your last 30 days mapped onto a four-stage fluency model across six categories, with next steps to level up.',
		keywords: ['maturity', 'level', 'stage'],
		children: [
			{ id: 'maturity.overall', title: 'Overall fluency', description: 'Your overall stage and what it means.', nav: { selector: '.stage-banner' } },
			{ id: 'maturity.radar', title: 'Radar chart', description: 'Your stage per category on one chart, with the stage reference.', nav: { selector: '.radar-wrapper' } },
			{ id: 'maturity.categories', title: 'Categories', description: 'Prompt engineering, context engineering, agentic, tool usage, customization and workflow integration, each with evidence and next steps.', keywords: ['next steps', 'tips'], nav: { selector: '.category-grid' } },
			{ id: 'maturity.share', title: 'Share your score', description: 'Copy a summary, share to social media, or export your score as an image, PDF or presentation.', keywords: ['export', 'png', 'pdf', 'pptx', 'copy'], nav: { anchor: 'share-panel-score' } },
			{ id: 'maturity.toolbox', title: 'Share your AI coding toolbox', description: 'A shareable card of the editors you use, with sessions, interactions and tokens for today, the last 30 days, this month or last month. Copy a summary, share it, or export it as an image.', keywords: ['social', 'image', 'editors', 'share card', 'png', 'copy'], nav: { selector: '.toolbox-section' } },
		],
	},
	{
		id: 'fluency-level-viewer',
		view: 'fluency-level-viewer',
		title: 'Scoring Guide',
		description: 'What each fluency stage requires, per category, and how to reach the next one.',
		keywords: ['levels', 'requirements', 'how is my score calculated'],
		children: [
			{ id: 'fluency-level-viewer.categories', title: 'Category picker', description: 'Choose a category to see its stages.', nav: { selector: '.category-selector' } },
			{ id: 'fluency-level-viewer.levels', title: 'Stages', description: 'Requirements and next steps for stages 1 to 4 of the selected category.', nav: { selector: '.level-grid' } },
		],
	},
	{
		id: 'dashboard',
		view: 'dashboard',
		title: 'Team Dashboard',
		description: 'Usage synced across your devices and your team, from Azure Storage or a team server.',
		keywords: ['team', 'sharing', 'leaderboard'],
		condition: 'When a backend is configured',
		children: [
			{
				id: 'dashboard.azure',
				title: 'Azure Dashboard',
				description: 'Usage synced through Azure Storage: your own totals and how the team compares.',
				keywords: ['azure storage'],
				// No `tab`: with only Azure configured there is no tab bar. Scrolling to a
				// section inside the hidden Azure panel switches to its tab when there is one.
				nav: { anchor: 'section-personal-summary' },
				condition: 'When Azure Storage is configured',
				children: [
					{ id: 'dashboard.personal', title: 'Your Summary', description: 'Your synced tokens, interactions, cost, devices and workspaces, with a model breakdown.', nav: { anchor: 'section-personal-summary' } },
					{ id: 'dashboard.team', title: 'Team Comparison', description: 'Team totals and a leaderboard with each member\'s fluency score breakdown.', keywords: ['leaderboard'], nav: { anchor: 'section-team-comparison' } },
				],
			},
			{ id: 'dashboard.team-server', title: 'Team Server', description: 'A launch card for the team server\'s own web dashboard.', nav: { anchor: 'section-team-server' }, condition: 'When a team server is configured' },
		],
	},
	{
		id: 'diagnostics',
		view: 'diagnostics',
		title: 'Diagnostic Report',
		description: 'Everything about how the extension sees your machine: session files, cache, accuracy checks and settings.',
		keywords: ['debug', 'troubleshoot', 'settings'],
		children: [
			{
				id: 'diagnostics.group.diagnostics',
				title: 'Diagnostics',
				description: 'The report itself and the files behind it.',
				nav: { tab: 'report' },
				children: [
					{ id: 'diagnostics.report', title: 'Report', description: 'A plain-text diagnostic report (no code or conversation content) to copy into an issue, plus the session folders per editor.', keywords: ['issue', 'bug report'], nav: { tab: 'report' } },
					{ id: 'diagnostics.sessions', title: 'Session Files', description: 'Every session file found, per editor, with interactions and tokens. Open one in the Session Log Viewer.', keywords: ['logs', 'files', 'session log viewer'], nav: { tab: 'sessions' } },
					{ id: 'diagnostics.environments', title: 'Environments', description: "Usage and sessions of your other machines and containers next to this one, from your private sync repository. Set up the sync here, and turn on uploading this machine's usage.", keywords: ['sync', 'remote', 'container', 'codespace', 'machine'], nav: { tab: 'environments' } },
					{ id: 'diagnostics.cache', title: 'Session Cache', description: "The extension's own session-parse cache: size, age and location, and buttons to clear or reset it (not LLM prompt caching).", nav: { tab: 'cache' } },
					{ id: 'diagnostics.path-analyzer', title: 'Path Analyzer', description: 'Point at a folder to see which session files the extension finds there and how it reads them.', keywords: ['folder', 'scan'], nav: { tab: 'path-analyzer' } },
					{ id: 'diagnostics.model-usage', title: 'Pricing Check', description: 'The tokens per price tier and estimated cost behind a total, for a chosen editor and time range. Spots model and pricing mismatches.', keywords: ['model usage', 'cost', 'unexpected cost'], nav: { tab: 'model-usage' } },
					{ id: 'diagnostics.otel-delta', title: 'Usage Sources', description: 'Which exact record each Copilot CLI token count comes from: billing table, OpenTelemetry export or the session file.', keywords: ['opentelemetry', 'otel', 'accuracy'], nav: { tab: 'otel-delta' } },
				],
			},
			{
				id: 'diagnostics.group.settings',
				title: 'Settings',
				description: 'Display options, sync backends and GitHub sign-in.',
				nav: { tab: 'display' },
				children: [
					{
						id: 'diagnostics.display',
						title: 'Display',
						description: 'Status bar, monthly budget, API quota, editor discovery notifications and number formatting.',
						nav: { tab: 'display' },
						children: [
							{ id: 'diagnostics.display.quota', title: 'API Quota Information', description: 'Your Copilot premium request quota and account budgets.', keywords: ['budget', 'premium requests'], nav: { anchor: 'diag-quota-card' } },
						],
					},
					{
						id: 'diagnostics.backend',
						title: 'Backend Storage',
						description: 'Sync your usage to Azure Storage or a team server.',
						keywords: ['sync', 'sharing'],
						nav: { tab: 'backend' },
						children: [
							{ id: 'diagnostics.backend.azure', title: 'Azure Storage', description: 'Set up or review the Azure Storage backend and its local statistics.', nav: { subtab: 'backend-azure' } },
							{ id: 'diagnostics.backend.team-server', title: 'Team Server', description: 'Connect to a self-hosted team server and check its status.', keywords: ['sharing server'], nav: { subtab: 'backend-teamserver' } },
						],
					},
					{ id: 'diagnostics.github', title: 'GitHub Auth', description: 'Sign in to GitHub for PR and cloud agent data, or disconnect.', keywords: ['login', 'token'], nav: { tab: 'github' } },
					{ id: 'diagnostics.debug', title: 'Debug', description: 'Global state counters and dismissed flags, for working on the extension itself.', keywords: ['global state', 'notifications'], nav: { tab: 'debug' }, condition: 'Only while debugging the extension' },
				],
			},
			{
				id: 'diagnostics.group.about',
				title: 'About',
				description: 'The version you are running, where the project lives, what changed recently and this index.',
				nav: { tab: 'about' },
				children: [
					{ id: 'diagnostics.about', title: 'About', description: 'What the extension does, the installed version and its release date, and links to the repository, issues and changelog.', keywords: ['version', 'release date', 'repository', 'github', 'license'], nav: { tab: 'about' } },
					{ id: 'diagnostics.whats-new', title: "What's New", description: 'The last few releases in plain English, with a button to go and look at each new thing.', keywords: ['changelog', 'releases'], nav: { tab: 'whats-new' } },
					{ id: 'diagnostics.view-index', title: 'View index', description: 'Every view, tab and section, searchable — you are here.', keywords: ['map', 'search', 'find'], nav: { tab: 'view-index' } },
				],
			},
		],
	},
];

/** Every node with its navigation resolved, in tree order. */
export function flattenViewIndex(views: readonly ViewIndexView[] = VIEW_INDEX): ViewIndexEntry[] {
	const entries: ViewIndexEntry[] = [];
	const walk = (node: ViewIndexNode, view: FeatureViewId, inherited: ViewIndexNavigation, path: readonly string[]): void => {
		const own = node.nav ?? {};
		// A new tab resets the sub-tab and scroll target; a section only adds its own.
		const nav: ViewIndexNavigation = own.tab !== undefined && own.tab !== inherited.tab
			? { ...own }
			: { tab: inherited.tab, subtab: own.subtab ?? inherited.subtab, anchor: own.anchor, selector: own.selector };
		const cleaned = Object.fromEntries(Object.entries(nav).filter(([, v]) => v !== undefined)) as ViewIndexNavigation;
		const nodePath = [...path, node.title];
		entries.push({ id: node.id, view, nav: cleaned, path: nodePath, node });
		node.children?.forEach((child) => walk(child, view, { tab: cleaned.tab, subtab: cleaned.subtab }, nodePath));
	};
	views.forEach((view) => walk(view, view.view, {}, []));
	return entries;
}

/** Looks up an entry by id. Returns `null` for an unknown id. */
export function findViewIndexEntry(id: string): ViewIndexEntry | null {
	return flattenViewIndex().find((entry) => entry.id === id) ?? null;
}
