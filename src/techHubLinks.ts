/**
 * Every Tech Hub (https://tech.hub.ms) page the product links to, in one place.
 *
 * Insights and fluency tips refer to a page by key. `fluencyLevelData.json` cannot: the
 * JetBrains and Visual Studio hosts read that file as plain JSON, so it holds the finished
 * URLs. `src/test/techHubLinks.test.ts` fails when a URL there is not one of these pages.
 *
 * Keep the URLs as complete literals: the `check-urls` skill finds links by scanning `*.ts`.
 */

export interface TechHubPage {
	readonly url: string;
	/** The page's own title (shortened where it is long). A title, so it is not translated. */
	readonly title: string;
}

export const TECH_HUB_PAGES = {
	// ── Basics ──────────────────────────────────────────────────────────────
	chatInIde: { url: 'https://tech.hub.ms/github-copilot/videos/chat-in-ide', title: 'Chat in IDE' },
	agentMode: { url: 'https://tech.hub.ms/github-copilot/videos/agent-mode', title: 'Agent Mode' },
	planMode: { url: 'https://tech.hub.ms/github-copilot/videos/introducing-plan-mode-build-better-plans-with-github-copilot', title: 'Introducing Plan Mode' },

	// ── Agents ──────────────────────────────────────────────────────────────
	moreFromAgents: { url: 'https://tech.hub.ms/github-copilot/videos/get-more-from-your-agents-in-vs-code', title: 'Get more from your agents' },
	subagents: { url: 'https://tech.hub.ms/github-copilot/videos/subagents-in-vs-code-parallel-execution-and-context-isolation-explained', title: 'Subagents in VS Code' },
	automateRecurringTasks: { url: 'https://tech.hub.ms/github-copilot/videos/automate-recurring-developer-tasks-with-the-github-copilot-app-tutorial-for-beginners', title: 'Automate recurring developer tasks' },

	// ── Models and cost ─────────────────────────────────────────────────────
	modelSelection: { url: 'https://tech.hub.ms/github-copilot/videos/model-selection', title: 'Model selection' },
	autoModel: { url: 'https://tech.hub.ms/github-copilot/videos/how-copilot-auto-mode-selects-the-best-ai-model-github-checkout', title: 'How Copilot auto mode selects the best AI model' },
	bringYourOwnModel: { url: 'https://tech.hub.ms/github-copilot/videos/bring-your-own-ai-models-to-github-copilot-in-vs-code', title: 'Bring your own AI models' },
	tokenBilling: { url: 'https://tech.hub.ms/github-copilot/videos/github-copilot-token-based-billing', title: 'Token-based billing' },
	reduceTokenUsage: { url: 'https://tech.hub.ms/github-copilot/videos/reduce-github-copilot-token-usage-in-visual-studio-code', title: 'Reduce GitHub Copilot token usage' },

	// ── Context ─────────────────────────────────────────────────────────────
	betterResultsFewerTokens: { url: 'https://tech.hub.ms/github-copilot/videos/optimizing-github-copilot-better-results-fewer-tokens', title: 'Better results, fewer tokens' },
	contextEngineering: { url: 'https://tech.hub.ms/github-copilot/videos/your-codebase-your-rules-customizing-copilot-with-context-engineering', title: 'Customizing Copilot with context engineering' },
	memoryAndDreaming: { url: 'https://tech.hub.ms/github-copilot/videos/inside-github-copilot-memory-and-dreaming-how-copilot-curates-context', title: 'Copilot Memory and Dreaming' },

	// ── Tools and customization ─────────────────────────────────────────────
	mcpWithAzureAndGitHub: { url: 'https://tech.hub.ms/github-copilot/videos/mcp-with-azure-and-github', title: 'MCP with Azure and GitHub' },
	dailyMcpServers: { url: 'https://tech.hub.ms/github-copilot/videos/3-mcp-servers-i-use-daily-in-vs-code', title: '3 MCP servers I use daily' },
	customInstructions: { url: 'https://tech.hub.ms/github-copilot/videos/custom-instructions-how-i-really-made-copilot-listen-ep-2-of-8', title: 'Custom Instructions' },
	customizationCompared: { url: 'https://tech.hub.ms/github-copilot/videos/instructions-vs-skills-vs-hooks-more-explained-by-copilot-itself-ep-7-of-8', title: 'Instructions vs skills vs hooks' },
	agentSkills: { url: 'https://tech.hub.ms/github-copilot/videos/agent-skills-explained-in-5-minutes-ep-3-of-8', title: 'Agent Skills in 5 minutes' },

	// ── Pages that stay current ─────────────────────────────────────────────
	features: { url: 'https://tech.hub.ms/github-copilot/features', title: 'GitHub Copilot features' },
	vscodeUpdates: { url: 'https://tech.hub.ms/github-copilot/vscode-updates', title: 'VS Code updates' },
	roundups: { url: 'https://tech.hub.ms/github-copilot/roundups', title: 'Weekly roundups' },
	mcpServer: { url: 'https://tech.hub.ms/mcp', title: 'Tech Hub MCP server' },
} as const satisfies Record<string, TechHubPage>;

export type TechHubPageKey = keyof typeof TECH_HUB_PAGES;

/**
 * Where in the product a link is shown. It is the only thing the link reports besides the
 * product name: never add anything about the user, their usage or their score.
 */
export type TechHubPlacement = 'insight' | 'fluency-tip' | 'scoring-guide' | 'fluency-score';

/** The page's URL with the UTM tags that let Tech Hub count visits per place in the product. */
export function techHubUrl(page: TechHubPageKey, placement: TechHubPlacement): string {
	return `${TECH_HUB_PAGES[page].url}?utm_source=ai-engineering-fluency&utm_medium=${placement}`;
}

/** The markdown video link that ends a fluency tip: `[▶ Agent Mode video](https://…)`. */
export function techHubTipVideo(page: TechHubPageKey): string {
	return `[▶ ${TECH_HUB_PAGES[page].title} video](${techHubUrl(page, 'fluency-tip')})`;
}
