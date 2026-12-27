import test from 'node:test';
import * as assert from 'node:assert/strict';
import { escapeMarkdownParagraphs, escapeMarkdownText } from '../utils/markdownText';

/** What a CommonMark renderer shows for escaped text: the backslash before punctuation is dropped. */
const rendered = (markdown: string) => markdown.replace(/\\([!-/:-@[-`{-~])/g, '$1');

test('escapeMarkdownText: leaves plain text, digits, emoji and other scripts alone', () => {
	for (const text of ['Fix the login page', 'Release 42 ready', 'Überprüfung 修复 🚀', '']) {
		assert.equal(escapeMarkdownText(text), text);
	}
});

test('escapeMarkdownText: every ASCII punctuation character is escaped and renders as itself', () => {
	const punctuation = '!"#$%&\'()*+,-./:;<=>?@[\\]^_`{|}~';
	const escaped = escapeMarkdownText(punctuation);
	assert.equal(escaped, [...punctuation].map(c => `\\${c}`).join(''));
	assert.equal(rendered(escaped), punctuation);
});

test('escapeMarkdownText: links, images, HTML, code, entities and bare URLs lose their syntax', () => {
	for (const text of [
		'[a](command:x)', '![a](https://example.com/a.png)', '<img src="x">', '`code`', '**b** _i_ ~~s~~',
		'&lt;b&gt;', 'https://example.com', 'www.example.com', 'a@example.com', 'a | b', 'C:\\work\\_x\\a.jsonl',
	]) {
		const escaped = escapeMarkdownText(text);
		assert.doesNotMatch(escaped.replace(/\\[!-/:-@[-`{-~]/g, ''), /[!-/:-@[-`{-~]/, `bare punctuation left in ${escaped}`);
		assert.equal(rendered(escaped), text);
	}
});

test('escapeMarkdownText: line breaks and control characters become one space', () => {
	assert.equal(escapeMarkdownText('a\n\n# b\r\nc\u2028d\te\u001b f'), 'a \\# b c d e f');
});

test('escapeMarkdownParagraphs: keeps paragraphs and escapes inside each', () => {
	assert.equal(escapeMarkdownParagraphs('Title\n\n[a](b)\nnext\r\n\r\n\n'), 'Title\n\n\\[a\\]\\(b\\) next');
});
