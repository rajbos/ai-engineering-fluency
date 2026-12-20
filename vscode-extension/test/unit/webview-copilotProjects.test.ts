import test from 'node:test';
import * as assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

import { initializeWebviewLocalization } from '../../src/webview/shared/localization';
import {
	COPILOT_PROJECTS_SECTION_ID,
	buildCopilotProjectsSectionHtml,
	latestChildLinkHtml,
	projectBadgeHtml,
	projectDurationCell,
	projectFilterOptions,
	sanitizeCopilotProjects,
	sessionFilterProjects,
	sessionMatchesProjectFilter,
	wireCopilotProjects,
} from '../../src/webview/usage/copilotProjects';
import type { CopilotProjectInsight, TodaySessionSummary } from '../../../src/types';

initializeWebviewLocalization({});

function row(overrides: Partial<TodaySessionSummary> = {}): TodaySessionSummary {
	return {
		title: 'Session', filePath: '/s/a/events.jsonl', interactions: 13, toolCalls: 30, inputTokens: 4_600_000, outputTokens: 2600,
		thinkingTokens: 0, cachedTokens: 0, totalTokens: 4_602_600, estimatedCost: 0.6, editor: 'Copilot App', models: [],
		lastActivity: '2026-12-18T18:00:00Z', ...overrides,
	};
}

const coordinatorRow = row({
	project: { role: 'coordinator', projectSessionId: 'c1', projectName: 'AI Fluency <setup>' },
	periodSlice: { activeDays: 1, lifetimeActiveDays: 11, lifetimeInteractions: 97, lifetimeTotalTokens: 33_000_000, lifetimeCost: 4.49, firstActivity: '2026-11-24T08:00:00Z', lastActivity: '2026-12-18T18:00:00Z' },
	latestChild: { uuid: 'k1', name: 'Local tool <format>', sessionFile: '/s/k1/events.jsonl', lastActivity: '2026-12-18T18:07:00Z' },
});
const childRow = row({ filePath: '/s/k1/events.jsonl', project: { role: 'child', projectSessionId: 'c1', projectName: 'AI Fluency <setup>' } });
const plainRow = row({ filePath: '/s/p/events.jsonl' });

test('projectBadgeHtml: coordinator and child badges, escaped; nothing for other sessions', () => {
	const coord = projectBadgeHtml(coordinatorRow);
	assert.match(coord, /data-project-role="coordinator"/);
	assert.match(coord, /active on 1 of the session&#039;s 11 days/);
	assert.ok(!coord.includes('<setup>'), 'the project name is escaped');
	const child = projectBadgeHtml(childRow);
	assert.match(child, /data-project-role="child"/);
	assert.match(child, /↳ AI Fluency &lt;set…</, 'a long project name is shortened in the badge');
	assert.match(child, /title="[^"]*AI Fluency &lt;setup&gt;/, 'and kept whole in the tooltip');
	assert.equal(projectBadgeHtml(plainRow), '');
	assert.equal(projectBadgeHtml(row({ project: { role: 'boss', projectName: 'x' } as never })), '', 'malformed membership is ignored');
});

test('latestChildLinkHtml: links the latest child for coordinators only', () => {
	const html = latestChildLinkHtml(coordinatorRow);
	assert.match(html, /class="session-title-link copilot-project-latest-child" data-file="\/s\/k1\/events.jsonl"/);
	assert.match(html, /Local tool &lt;format&gt;/);
	assert.equal(latestChildLinkHtml(childRow), '');
	assert.equal(latestChildLinkHtml(row({ ...coordinatorRow, latestChild: { uuid: 'k', name: 'No file' } })).includes('<a '), false);
});

test('projectDurationCell: active days with lifetime in the tooltip, only for sliced rows', () => {
	const cell = projectDurationCell(coordinatorRow)!;
	assert.equal(cell.html, '1d active');
	assert.match(cell.title, /Whole session: 97 turns/);
	assert.match(cell.title, /spans/);
	assert.equal(projectDurationCell(childRow), null);
	assert.equal(projectDurationCell(row({ periodSlice: { activeDays: -1 } as never })), null);
});

test('project filter: options count coordinator and children together; filter keeps only that project', () => {
	assert.deepEqual(projectFilterOptions([coordinatorRow, childRow, plainRow]), [{ value: 'c1', label: 'AI Fluency <setup>', count: 2 }]);
	const sameName = row({ project: { role: 'coordinator', projectSessionId: 'c2', projectName: 'AI Fluency <setup>' } });
	assert.equal(projectFilterOptions([coordinatorRow, sameName]).length, 2, 'two projects with one name stay two pills');
	assert.equal(sessionMatchesProjectFilter(plainRow), true, 'no filter, everything matches');
	sessionFilterProjects.add('c1');
	try {
		assert.equal(sessionMatchesProjectFilter(coordinatorRow), true);
		assert.equal(sessionMatchesProjectFilter(childRow), true);
		assert.equal(sessionMatchesProjectFilter(plainRow), false);
		assert.equal(sessionMatchesProjectFilter(sameName), false, 'a same-named project is not selected');
	} finally {
		sessionFilterProjects.clear();
	}
});

function insight(overrides: Partial<CopilotProjectInsight> = {}): CopilotProjectInsight {
	return {
		name: 'AI Fluency setup', sessionFile: '/s/c1/events.jsonl', createdAt: '2026-11-24T08:00:00Z', lastActivity: '2026-12-18T18:00:00Z',
		archived: false, activeDays: 11, spanMs: 24 * 86_400_000, interactions: 97, totalTokens: 33_000_000, costUsd: 4.49, compactions: 1,
		contextCurrentTokens: 90_000, contextWindowLimit: 200_000, childCount: 13, childrenActiveLast7Days: 3, childTokens: 50_000_000,
		childCostUsd: 6, childCompactions: 4, handoffs: 7, activeSubscriptions: 1,
		latestChild: { uuid: 'k1', name: 'Local tool format verification', sessionFile: '/s/k1/events.jsonl', lastActivity: '2026-12-18T18:07:00Z' },
		...overrides,
	};
}

test('sanitizeCopilotProjects: keeps well-formed projects, drops nameless ones and bad numbers', () => {
	const [p, ...rest] = sanitizeCopilotProjects([insight({ compactions: -3 as never }), { name: '' }, null, 'x']);
	assert.equal(rest.length, 0);
	assert.equal(p.compactions, 0);
	assert.equal(p.latestChild?.sessionFile, '/s/k1/events.jsonl');
	assert.deepEqual(sanitizeCopilotProjects(undefined), []);
});

test('buildCopilotProjectsSectionHtml: one row per project with its numbers; empty without projects', () => {
	assert.equal(buildCopilotProjectsSectionHtml([]), '');
	const dom = new JSDOM(`<body>${buildCopilotProjectsSectionHtml([insight(), insight({ name: 'Archived one', archived: true, sessionFile: undefined, latestChild: undefined })])}</body>`);
	const section = dom.window.document.getElementById(COPILOT_PROJECTS_SECTION_ID)!;
	assert.match(section.textContent ?? '', /Copilot projects \(2\)/);
	const rows = section.querySelectorAll('tbody tr');
	assert.equal(rows.length, 2);
	const text = section.textContent ?? '';
	assert.match(text, /45%/, 'context fill from data.db');
	assert.match(text, /\(archived\)/);
	assert.equal(section.querySelectorAll('button.copilot-project-open-session').length, 2, 'coordinator + latest child of the first project');
});

test('buildCopilotProjectsSectionHtml: the Compactions column is hidden while no project recorded one', () => {
	const header = (projects: CopilotProjectInsight[]) => new JSDOM(`<body>${buildCopilotProjectsSectionHtml(projects)}</body>`).window.document.body.textContent ?? '';
	assert.match(header([insight()]), /Compactions/);
	assert.doesNotMatch(header([insight({ compactions: 0, childCompactions: 0 })]), /Compactions/);
});

test('wireCopilotProjects: an open-session click posts the session file once', () => {
	const dom = new JSDOM(`<body>${buildCopilotProjectsSectionHtml([insight()])}</body>`);
	const g = globalThis as unknown as { document?: Document; Element?: typeof Element };
	const previous = { document: g.document, Element: g.Element };
	g.document = dom.window.document;
	g.Element = dom.window.Element;
	try {
		const posted: unknown[] = [];
		wireCopilotProjects(m => posted.push(m));
		wireCopilotProjects(m => posted.push(m));
		(dom.window.document.querySelector('button.copilot-project-open-session') as HTMLButtonElement).click();
		assert.deepEqual(posted, [{ command: 'openSessionFile', file: '/s/c1/events.jsonl' }]);
	} finally {
		g.document = previous.document;
		g.Element = previous.Element;
	}
});

test('Mistral Vibe coordinators: Vibe tooltips on the badges and a source tag in the projects table', () => {
	const vibeProject = { role: 'coordinator', projectSessionId: 'v1', projectName: 'Vibe plan', source: 'mistralvibe' } as const;
	const coord = projectBadgeHtml(row({ project: vibeProject }));
	assert.match(coord, /Mistral Vibe coordinator session/);
	assert.doesNotMatch(coord, /GitHub Copilot app/);
	const child = projectBadgeHtml(row({ project: { ...vibeProject, role: 'child' } }));
	assert.match(child, /Mistral Vibe coordinator session &quot;Vibe plan&quot; started/);
	assert.match(projectBadgeHtml(coordinatorRow), /GitHub Copilot app project/, 'Copilot app rows keep their wording');

	const [sanitized] = sanitizeCopilotProjects([insight({ source: 'mistralvibe' })]);
	assert.equal(sanitized.source, 'mistralvibe');
	assert.equal(sanitizeCopilotProjects([insight({ source: 'other' as never })])[0].source, undefined, 'unknown sources are dropped');
	const dom = new JSDOM(`<body>${buildCopilotProjectsSectionHtml([insight({ source: 'mistralvibe' }), insight({ name: 'Copilot one' })])}</body>`);
	const tags = dom.window.document.querySelectorAll('.copilot-project-source');
	assert.equal(tags.length, 1, 'only the Vibe row is tagged');
	assert.equal(tags[0].textContent, 'Mistral Vibe');
});

test('buildCopilotProjectsSectionHtml: a nested coordinator\'s cost counts once in the subtotal', () => {
	// Top ($1) started Middle ($2), which started a child of its own ($4): Middle's cost is in both rows.
	const projects = sanitizeCopilotProjects([
		insight({ name: 'Top', costUsd: 1, childCostUsd: 2, nestedCoordinatorCostUsd: 2 }),
		insight({ name: 'Middle', costUsd: 2, childCostUsd: 4 }),
	]);
	assert.equal(projects[0].nestedCoordinatorCostUsd, 2);
	const dom = new JSDOM(`<body>${buildCopilotProjectsSectionHtml(projects)}</body>`);
	const subtitle = dom.window.document.querySelector(`#${COPILOT_PROJECTS_SECTION_ID} .section-subtitle`)?.textContent ?? '';
	assert.match(subtitle, /\$7\.00/);
	// The sanitizer never lets the nested part exceed the child cost it belongs to.
	assert.equal(sanitizeCopilotProjects([insight({ childCostUsd: 1, nestedCoordinatorCostUsd: 5 })])[0].nestedCoordinatorCostUsd, 1);
});

test('projectBadgeHtml: a Claude Code project explains side sessions, not the Copilot app', () => {
	const claude = { projectSessionId: 'c2', projectName: 'Release coordinator', source: 'claude-code' as const };
	const coord = projectBadgeHtml(row({ project: { role: 'coordinator', ...claude } }));
	assert.match(coord, /Claude Code project &quot;Release coordinator&quot;: a Claude desktop session that started side sessions/);
	assert.ok(!coord.includes('GitHub Copilot'));
	const child = projectBadgeHtml(row({ project: { role: 'child', ...claude } }));
	assert.match(child, /A side session the Claude Code session &quot;Release coordinator&quot; started/);
	assert.match(projectBadgeHtml(coordinatorRow), /GitHub Copilot app project/, 'Copilot app projects keep their own wording');
});
