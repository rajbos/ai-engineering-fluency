import test from 'node:test';
import * as assert from 'node:assert/strict';

import { buildAboutViewData, normalizeRepositoryUrl, type AboutPackageInfo } from '../../src/whatsNew/aboutViewData';
import { WHATS_NEW_MAX_RELEASES, type WhatsNewRelease } from '../../src/whatsNew/catalog';

const PKG: AboutPackageInfo = {
	name: 'ai-engineering-fluency',
	publisher: 'RobBos',
	version: '1.2.0',
	repository: { url: 'https://github.com/rajbos/ai-engineering-fluency' },
};

const RELEASES: WhatsNewRelease[] = [
	{ version: '1.3.0', date: null, headlineKey: 'h.130', features: [] },
	{
		version: '1.2.0',
		date: '2026-12-01',
		headlineKey: 'h.120',
		features: [{ id: 'a', titleKey: 't.a', descriptionKey: 'd.a', kind: 'tab', surface: { view: 'diagnostics', tab: 'about' } }],
	},
	{ version: '1.1.0', date: '2026-11-01', headlineKey: 'h.110', features: [] },
];

function build(overrides: Partial<Parameters<typeof buildAboutViewData>[0]> = {}) {
	return buildAboutViewData({
		pkg: PKG,
		displayName: 'AI Engineering Fluency',
		description: 'Tracks things.',
		t: (key) => `<${key}>`,
		isUnseen: (feature) => feature.id === 'a',
		releases: RELEASES,
		...overrides,
	});
}

test('about: version, release date from the catalog, and links built from package.json', () => {
	const { about } = build();
	assert.equal(about.version, '1.2.0');
	assert.equal(about.releaseDate, '2026-12-01');
	assert.equal(about.displayName, 'AI Engineering Fluency');
	assert.equal(about.description, 'Tracks things.');
	assert.equal(about.repositoryUrl, 'https://github.com/rajbos/ai-engineering-fluency');
	assert.equal(about.issuesUrl, 'https://github.com/rajbos/ai-engineering-fluency/issues');
	assert.equal(about.changelogUrl, 'https://github.com/rajbos/ai-engineering-fluency/blob/main/vscode-extension/CHANGELOG.md');
	assert.equal(about.marketplaceUrl, 'https://marketplace.visualstudio.com/items?itemName=RobBos.ai-engineering-fluency');
});

test('about: a version missing from the catalog has no release date', () => {
	assert.equal(build({ pkg: { ...PKG, version: '9.9.9' } }).about.releaseDate, null);
	// An unreleased catalog entry carries a null date too.
	assert.equal(build({ pkg: { ...PKG, version: '1.3.0' } }).about.releaseDate, null);
});

test('about: repository urls are normalised and only https is accepted', () => {
	assert.equal(normalizeRepositoryUrl('git+https://github.com/o/r.git'), 'https://github.com/o/r');
	assert.equal(normalizeRepositoryUrl({ url: 'https://github.com/o/r/' }), 'https://github.com/o/r');
	assert.equal(normalizeRepositoryUrl('git@github.com:o/r.git'), 'https://github.com/rajbos/ai-engineering-fluency');
	assert.equal(normalizeRepositoryUrl(undefined), 'https://github.com/rajbos/ai-engineering-fluency');
});

test('whatsNew: releases are resolved through t(), flag the running version and carry unseen state', () => {
	const { whatsNew } = build();
	assert.equal(whatsNew.currentVersion, '1.2.0');
	assert.deepEqual(whatsNew.releases.map((r) => [r.version, r.isCurrent]), [['1.3.0', false], ['1.2.0', true], ['1.1.0', false]]);
	assert.equal(whatsNew.releases[1].headline, '<h.120>');
	assert.deepEqual(whatsNew.releases[1].features, [{ id: 'a', title: '<t.a>', description: '<d.a>', kind: 'tab', isUnseen: true }]);
});

test('whatsNew: lists at most WHATS_NEW_MAX_RELEASES releases', () => {
	const many: WhatsNewRelease[] = Array.from({ length: WHATS_NEW_MAX_RELEASES + 3 }, (_, i) => ({
		version: `0.0.${i}`, date: '2026-01-01', headlineKey: 'h', features: [],
	}));
	assert.equal(build({ releases: many }).whatsNew.releases.length, WHATS_NEW_MAX_RELEASES);
});
