/**
 * The single template file for every user-facing string the action posts to GitHub.
 *
 * Localized-by-convention: all comment text lives here (and only here), as a Markdown template
 * with {{PLACEHOLDER}} tokens, so consuming repositories can vendor this one file and translate
 * or reword it without touching the code. The marker line makes the comment discoverable and
 * idempotent: the action updates the one existing comment that carries it instead of spamming.
 */

import { finiteOrZero } from './outputs.js';
import { commentText, escapeMarkdown } from './sanitize.js';

export const COMMENT_MARKER = '<!-- ai-engineering-fluency:pr-ai-cost:v1 -->';

const TEMPLATE = `${COMMENT_MARKER}
### 🤖 AI cost of this PR — AI Engineering Fluency

| Metric | This runner (local sessions) | Sharing server (team reports) | Cloud agent (agents API) |
|---|---:|---:|---:|
| Agent sessions | {{localSessions}} | {{serverSessions}} | — |
| Tokens | {{localTokens}} | {{serverTokens}} | — |
| Interactions | {{localInteractions}} | {{serverInteractions}} | — |
| Estimated cost | {{localCost}} | {{serverCost}} | — |
| Copilot AI credits | {{localCredits}} | {{serverCredits}} | {{cloudCredits}} |
| Corrections detected | {{localCorrections}} | {{serverCorrections}} | — |

{{workItemsSection}}
_Sources: local = the {{cliPackage}} CLI run on this runner (work-items --json, last {{windowDays}} days, filtered to {{repository}}#{{prNumber}}); server = aggregates uploaded to the sharing server; cloud agent = gh api agents-repos tasks (AI credits, nano-credits/1e9). Costs are estimates from the bundled public price list, not your bill._

_Updated {{updatedAt}} · [docs](https://github.com/rajbos/ai-engineering-fluency/blob/main/docs/specs/pr-ai-cost-action.md)_
`;

const WORK_ITEMS_TEMPLATE = `#### Work items linked to #{{prNumber}} ({{count}})

{{rows}}
`;

const WORK_ITEM_ROW = '- **{{title}}** — {{sessions}} session(s), {{tokens}} tokens{{cost}}{{credits}}{{corrections}} ({{editors}})';

const EMPTY_WORK_ITEMS = '_No agent sessions linked to #{{prNumber}} were found in the scanned window._';

/** Format a token count compactly: 812000 → "812K", 2500000 → "2.5M". */
export function formatTokens(n) {
	if (!Number.isFinite(n) || n <= 0) { return '0'; }
	if (n >= 1_000_000) { return `${trimNum(n / 1_000_000)}M`; }
	if (n >= 1_000) { return `${trimNum(n / 1_000)}K`; }
	return String(Math.round(n));
}

function trimNum(x) {
	return String(Math.round(x * 10) / 10);
}

/** Format a USD estimate: 0 → "$0", 2.5 → "$2.50", 1234.5 → "$1,234.50". */
export function formatUsd(n) {
	if (!Number.isFinite(n) || n <= 0) { return '$0'; }
	return `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/** Format AI credits: 2.5 → "2.50". */
export function formatCredits(n) {
	if (!Number.isFinite(n) || n <= 0) { return '0'; }
	return n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function cell(value, formatted) {
	return Number.isFinite(value) && value > 0 ? formatted : '—';
}

function fill(template, values) {
	return template.replace(/\{\{(\w+)\}\}/g, (all, key) => (key in values ? String(values[key]) : all));
}

/**
 * Build the PR comment body. `data`:
 *   local/server: { sessions, tokens, interactions, costUsd, copilotCredits, corrections } totals
 *   cloudCredits: number, items: WorkItem[], repository, prNumber, windowDays, cliPackage, updatedAt
 * Work items come from session files on the runner, so every free-text field (title, id,
 * editors) is sanitized and Markdown-escaped here and every number is coerced, whatever the
 * caller already did: nothing from the CLI payload reaches the comment as raw Markdown.
 */
export function buildCommentBody(data) {
	const rows = (data.items ?? []).slice(0, 10).map((item) => {
		const corrections = finiteOrZero(item.corrections);
		return fill(WORK_ITEM_ROW, {
			title: commentText(item.title || (typeof item.id === 'string' ? item.id : '')),
			sessions: Array.isArray(item.sessions) ? item.sessions.length : 0,
			tokens: formatTokens(item.tokens ?? 0),
			cost: finiteOrZero(item.costUsd) > 0 ? `, ${formatUsd(item.costUsd)} est.` : '',
			credits: finiteOrZero(item.copilotCredits) > 0 ? `, ${formatCredits(item.copilotCredits)} AI credits` : '',
			corrections: corrections > 0 ? `, ${corrections} corrections` : '',
			editors: (Array.isArray(item.editors) ? item.editors : []).map((e) => commentText(e, 40)).filter(Boolean).join(', '),
		});
	});
	const workItemsSection = rows.length > 0
		? fill(WORK_ITEMS_TEMPLATE, { prNumber: data.prNumber, count: rows.length, rows: rows.join('\n') })
		: fill(EMPTY_WORK_ITEMS, { prNumber: data.prNumber });

	return fill(TEMPLATE, {
		localSessions: cell(data.local.sessions, String(data.local.sessions)),
		localTokens: cell(data.local.tokens, formatTokens(data.local.tokens)),
		localInteractions: cell(data.local.interactions, String(data.local.interactions)),
		localCost: cell(data.local.costUsd, formatUsd(data.local.costUsd)),
		localCredits: cell(data.local.copilotCredits, formatCredits(data.local.copilotCredits)),
		localCorrections: cell(data.local.corrections, String(data.local.corrections)),
		serverSessions: cell(data.server.sessions, String(data.server.sessions)),
		serverTokens: cell(data.server.tokens, formatTokens(data.server.tokens)),
		serverInteractions: cell(data.server.interactions, String(data.server.interactions)),
		serverCost: cell(data.server.costUsd, formatUsd(data.server.costUsd)),
		serverCredits: cell(data.server.copilotCredits, formatCredits(data.server.copilotCredits)),
		serverCorrections: cell(data.server.corrections, String(data.server.corrections)),
		cloudCredits: cell(data.cloudCredits, formatCredits(data.cloudCredits)),
		workItemsSection,
		repository: data.repository,
		prNumber: data.prNumber,
		windowDays: data.windowDays,
		cliPackage: escapeMarkdown(String(data.cliPackage ?? '')),
		updatedAt: data.updatedAt,
	});
}
