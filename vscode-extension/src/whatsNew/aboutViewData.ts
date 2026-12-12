/**
 * The data behind Diagnostics › About: the About card and the What's New
 * release list. Pure (no `vscode` import) so it can be unit tested; the host
 * passes in package.json, the string resolver and the "has the user opened
 * this yet" check.
 */
import {
	WHATS_NEW_MAX_RELEASES,
	WHATS_NEW_RELEASES,
	type WhatsNewFeature,
	type WhatsNewRelease,
} from './catalog';

export interface AboutPackageInfo {
	readonly name: string;
	readonly publisher: string;
	readonly version: string;
	readonly repository?: string | { readonly url?: string };
}

export interface AboutViewDataInputs {
	readonly pkg: AboutPackageInfo;
	readonly displayName: string;
	readonly description: string;
	/** Resolves a `package.nls.json` key. */
	readonly t: (key: string) => string;
	/** True when the user has not opened this feature's surface since upgrading into it. */
	readonly isUnseen: (feature: WhatsNewFeature) => boolean;
	/** Defaults to the shipped catalog; overridable for tests. */
	readonly releases?: readonly WhatsNewRelease[];
}

export interface AboutViewData {
	displayName: string;
	description: string;
	version: string;
	releaseDate: string | null;
	repositoryUrl: string;
	issuesUrl: string;
	changelogUrl: string;
	marketplaceUrl: string;
}

export interface WhatsNewViewData {
	currentVersion: string;
	releases: Array<{
		version: string;
		date: string | null;
		headline: string;
		isCurrent: boolean;
		features: Array<{ id: string; title: string; description: string; kind: WhatsNewFeature['kind']; isUnseen: boolean }>;
	}>;
}

const DEFAULT_REPOSITORY_URL = 'https://github.com/rajbos/ai-engineering-fluency';

/** `git+https://github.com/o/r.git` → `https://github.com/o/r`. Falls back to the project repository. */
export function normalizeRepositoryUrl(repository: AboutPackageInfo['repository']): string {
	const raw = typeof repository === 'string' ? repository : repository?.url;
	if (!raw) { return DEFAULT_REPOSITORY_URL; }
	const url = raw.trim().replace(/^git\+/, '').replace(/\.git$/, '').replace(/\/+$/, '');
	return /^https:\/\//.test(url) ? url : DEFAULT_REPOSITORY_URL;
}

export function buildAboutViewData(inputs: AboutViewDataInputs): { about: AboutViewData; whatsNew: WhatsNewViewData } {
	const { pkg, t, isUnseen } = inputs;
	const releases = inputs.releases ?? WHATS_NEW_RELEASES;
	const repositoryUrl = normalizeRepositoryUrl(pkg.repository);
	const projectFeature = (feature: WhatsNewFeature) => ({
		id: feature.id,
		// Resolved here, at the render boundary: catalog.ts is pure and holds keys.
		title: t(feature.titleKey),
		description: t(feature.descriptionKey),
		kind: feature.kind,
		isUnseen: isUnseen(feature),
	});
	const projectRelease = (release: WhatsNewRelease) => ({
		version: release.version,
		date: release.date,
		headline: t(release.headlineKey),
		isCurrent: release.version === pkg.version,
		features: release.features.map(projectFeature),
	});
	return {
		about: {
			displayName: inputs.displayName,
			description: inputs.description,
			version: pkg.version,
			releaseDate: releases.find((release) => release.version === pkg.version)?.date ?? null,
			repositoryUrl,
			issuesUrl: `${repositoryUrl}/issues`,
			changelogUrl: `${repositoryUrl}/blob/main/vscode-extension/CHANGELOG.md`,
			marketplaceUrl: `https://marketplace.visualstudio.com/items?itemName=${encodeURIComponent(`${pkg.publisher}.${pkg.name}`)}`,
		},
		whatsNew: {
			currentVersion: pkg.version,
			releases: releases.slice(0, WHATS_NEW_MAX_RELEASES).map(projectRelease),
		},
	};
}
