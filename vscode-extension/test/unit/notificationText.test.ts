/**
 * Untrusted text in a VS Code notification must not become a link (CWE-94): the helper, the
 * notifications that carry such text, and a guard over every show*Message call in src/.
 */
import './vscode-shim-register';
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as ts from 'typescript';
import * as vscode from 'vscode';

import { showBackendError, showBackendSuccess, showBackendWarning } from '../../src/backend/integration';
import { showWithTurnOff } from '../../src/notificationBudget';
import { teamSkillPromptMessage } from '../../src/teamSkillPrompt';
import { plainNotificationText } from '../../src/utils/notificationText';
import { insightToastMessage, SCHEDULED_AUTOMATION_FAILING_INSIGHT_ID } from '../../../src/insightsEngine';

const mock = (vscode as any).__mock;

/** The expression VS Code uses to find links in a notification (base/common/linkedText.ts). */
const VSCODE_LINK = /\[([^\]]+)\]\(((?:https?:\/\/|command:|file:)[^)\s]+)(?: (["'])(.+?)(\3))?\)/i;

const LINKS = [
	'[label](command:example.command)',
	'[label](https://example.com)',
	'[label](HTTP://example.com "title")',
	'[label](file:///example)',
	'[[label](command:example.command)',
];

test('plainNotificationText: no link is left, the words stay readable', () => {
	for (const link of LINKS) {
		assert.match(link, VSCODE_LINK);
		assert.doesNotMatch(plainNotificationText(`before ${link} after ${link}`), VSCODE_LINK);
	}
	assert.equal(plainNotificationText('Run [nightly](command:x) failed'), 'Run [nightly] (command:x) failed');
});

test('plainNotificationText: ordinary text is unchanged', () => {
	for (const text of ['', 'C:\\repos\\my_app (copy)\\[id]\\page.ts', 'Deleted worktree "fix/a*b" (org/repo).', '`code` **x** <b> & \u2014 \u{1F4A1}']) {
		assert.equal(plainNotificationText(text), text);
	}
});

test('showWithTurnOff: a failing automation name and a quoted prompt cannot become a link', async () => {
	const insight = insightToastMessage({ id: SCHEDULED_AUTOMATION_FAILING_INSIGHT_ID, title: 'Automation failing', body: `${LINKS[0]} failed 3 times` });
	const prompt = teamSkillPromptMessage({ id: 'a', teammates: 2, cluster: { representativePrompt: LINKS[1] } } as any);
	for (const message of [insight, prompt]) { assert.match(message, VSCODE_LINK, 'the fixture must contain a link'); }
	mock.reset();
	try {
		await showWithTurnOff('info', insight, 'insights.toastsEnabled');
		await showWithTurnOff('warning', prompt, 'insights.toastsEnabled');
		const shown = [...mock.state.lastInfoMessages, ...mock.state.lastWarningMessages];
		assert.equal(shown.length, 2);
		for (const message of shown) { assert.doesNotMatch(message, VSCODE_LINK); }
		assert.match(shown[0], /label/);
	} finally {
		mock.reset();
	}
});

test('backend notifications: a server error text cannot become a link', () => {
	mock.reset();
	try {
		showBackendError(LINKS[0]);
		showBackendWarning(LINKS[1]);
		showBackendSuccess(LINKS[3]);
		const shown = [...mock.state.lastErrorMessages, ...mock.state.lastWarningMessages, ...mock.state.lastInfoMessages];
		assert.equal(shown.length, 3);
		for (const message of shown) { assert.doesNotMatch(message, VSCODE_LINK); }
	} finally {
		mock.reset();
	}
});

// ── Guard ────────────────────────────────────────────────────────────────────────────────────

const SRC_DIR = path.join(__dirname, '../../../../src');

/** Functions whose result is fixed text when all their arguments are. */
const FIXED_TEXT_FUNCTIONS = new Set(['t', 'l10n.t', 'l10nT', 'SuccessMessages.completed', 'SuccessMessages.exported']);

/** Uses the check below cannot follow, each with the reason it is safe. */
const REVIEWED: Record<string, { uses: number; why: string }> = {
	'notificationBudget.ts': { uses: 2, why: 'showWithTurnOff picks the function first and calls it with plainNotificationText(message); tested above' },
	'services/worktreeService.ts': { uses: 1, why: 'passes on options whose type is { modal: true }, and a modal shows plain text' },
};

function declarationsOf(name: string, file: ts.SourceFile): ts.Node[] {
	const found: ts.Node[] = [];
	const visit = (node: ts.Node): void => {
		// A parameter in an interface or function type names nothing that can be used.
		const usable = ts.isVariableDeclaration(node) || (ts.isParameter(node) && 'body' in node.parent && !!node.parent.body);
		if (usable && ts.isIdentifier(node.name) && node.name.text === name) { found.push(node); }
		ts.forEachChild(node, visit);
	};
	visit(file);
	return found;
}

/** Whether the message is only text from our own source, translations and counts. */
function isFixedText(node: ts.Expression, file: ts.SourceFile): boolean {
	const fixed = (child: ts.Expression): boolean => isFixedText(child, file);
	if (ts.isStringLiteralLike(node)) { return true; }
	if (ts.isParenthesizedExpression(node)) { return fixed(node.expression); }
	if (ts.isConditionalExpression(node)) { return fixed(node.whenTrue) && fixed(node.whenFalse); }
	if (ts.isBinaryExpression(node)) { return fixed(node.left) && fixed(node.right); }
	if (ts.isTemplateExpression(node)) { return node.templateSpans.every(span => fixed(span.expression)); }
	if (ts.isPropertyAccessExpression(node)) { return node.name.text === 'length'; }
	if (ts.isCallExpression(node)) { return FIXED_TEXT_FUNCTIONS.has(node.expression.getText(file)) && node.arguments.every(fixed); }
	if (ts.isIdentifier(node)) {
		const declarations = declarationsOf(node.text, file);
		return declarations.length > 0 && declarations.every(d => ts.isVariableDeclaration(d) && !!d.initializer && fixed(d.initializer));
	}
	return false;
}

function isModal(options: ts.Expression | undefined): boolean {
	return !!options && ts.isObjectLiteralExpression(options) && options.properties.some(p =>
		ts.isPropertyAssignment(p) && p.name.getText() === 'modal' && p.initializer.kind === ts.SyntaxKind.TrueKeyword);
}

/** The show*Message uses in `source` whose message may hold runtime text and is not made plain. */
function unguardedMessages(source: string): string[] {
	const file = ts.createSourceFile('source.ts', source, ts.ScriptTarget.Latest, true);
	const found: string[] = [];
	const visit = (node: ts.Node): void => {
		if (ts.isPropertyAccessExpression(node) && /^show(Information|Warning|Error)Message$/.test(node.name.text)) {
			const call = ts.isCallExpression(node.parent) && node.parent.expression === node ? node.parent : undefined;
			const message = call?.arguments[0];
			const plain = !!message && ts.isCallExpression(message) && message.expression.getText(file) === 'plainNotificationText';
			if (!message || !(plain || isModal(call?.arguments[1]) || isFixedText(message, file))) {
				found.push(`line ${file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1}: ${(call ?? node).getText(file).slice(0, 120)}`);
			}
		}
		ts.forEachChild(node, visit);
	};
	visit(file);
	return found;
}

test('guard: finds runtime text, accepts fixed text, modals and plainNotificationText', () => {
	const count = (code: string): number => unguardedMessages(code).length;
	assert.equal(count('w.showErrorMessage(`Failed: ${error.message}`);'), 1);
	assert.equal(count('w.showErrorMessage(t("key", file));'), 1);
	assert.equal(count('function f(m: string) { w.showErrorMessage(m); }'), 1);
	assert.equal(count('w.showWarningMessage(name, { modal: false });'), 1);
	assert.equal(count('const show = w.showWarningMessage;'), 1);
	assert.equal(count('w.showErrorMessage(plainNotificationText(`Failed: ${error.message}`));'), 0);
	assert.equal(count('w.showWarningMessage(name, { modal: true }, "OK");'), 0);
	assert.equal(count('const m = t("key"); w.showInformationMessage(a ? m : `${list.length} files`);'), 0);
});

test('guard: every notification with runtime text goes through plainNotificationText', () => {
	const files = (fs.readdirSync(SRC_DIR, { recursive: true }) as string[])
		.map(file => file.replaceAll('\\', '/'))
		.filter(file => file.endsWith('.ts') && !file.startsWith('webview/'));
	assert.ok(files.includes('extension.ts'), 'the source folder was not found');
	const unexpected: string[] = [];
	for (const file of files) {
		const found = unguardedMessages(fs.readFileSync(path.join(SRC_DIR, file), 'utf8'));
		if (found.length !== (REVIEWED[file]?.uses ?? 0)) { unexpected.push(...found.map(use => `${file} ${use}`), ...(found.length ? [] : [`${file}: update REVIEWED`])); }
	}
	assert.deepEqual(unexpected, [], 'Pass the whole message through plainNotificationText() (src/utils/notificationText.ts): VS Code turns [label](target) in it into a link.');
});
