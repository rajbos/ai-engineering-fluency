// What's New tab of Diagnostics › About: the last few releases, written for a reader rather than a reviewer.
import { el, createButton } from '../../shared/domUtils';
import { formatAbsoluteDate } from '../../shared/formatUtils';
import { localize, localizeFormat } from '../../shared/localization';

/** One feature as the host projects it for rendering. Mirrors `WhatsNewFeature` plus view state. */
export type WhatsNewViewFeature = {
	id: string;
	title: string;
	description: string;
	kind: 'view' | 'tab' | 'section';
	/** True when the user has not opened this feature's surface since upgrading into it. */
	isUnseen: boolean;
};

export type WhatsNewViewRelease = {
	version: string;
	date: string | null;
	headline: string;
	features: WhatsNewViewFeature[];
	/** True for the version the user is running right now. */
	isCurrent: boolean;
};

export type WhatsNewViewData = {
	currentVersion: string;
	releases: WhatsNewViewRelease[];
};

type PostMessage = (message: unknown) => void;

/** Badge text key per feature kind — what the user is being pointed at. */
const KIND_LABEL_KEY: Record<WhatsNewViewFeature['kind'], string> = {
	view: 'whatsNew.kind.view',
	tab: 'whatsNew.kind.tab',
	section: 'whatsNew.kind.section',
};

/**
 * `2026-08-17` → a locale-aware date. Built from the parts rather than parsing
 * the bare string on purpose: that lands on UTC midnight, which renders as the
 * previous day for anyone west of Greenwich.
 */
export function formatReleaseDate(date: string | null): string {
	if (!date) { return localize('whatsNew.unreleased'); }
	const [year, month, day] = date.split('-').map((part) => Number.parseInt(part, 10));
	if (!Number.isFinite(year) || !Number.isFinite(month) || !Number.isFinite(day)) { return date; }
	const formatted = new Date(year, month - 1, day);
	if (Number.isNaN(formatted.getTime())) { return date; }
	return formatAbsoluteDate(formatted);
}

function buildFeature(feature: WhatsNewViewFeature, post: PostMessage): HTMLElement {
	const card = el('div', 'feature-card');

	const heading = el('div', 'feature-heading');
	heading.append(el('span', 'feature-title', feature.title));
	heading.append(el('span', 'feature-kind', localize(KIND_LABEL_KEY[feature.kind] ?? 'whatsNew.kind.other')));
	if (feature.isUnseen) {
		heading.append(el('span', 'feature-unseen', localize('whatsNew.notOpenedYet')));
	}
	card.append(heading);

	card.append(el('div', 'feature-description', feature.description));

	const open = createButton(`open-${feature.id}`, localize('whatsNew.takeMeThere'), 'secondary');
	open.addEventListener('click', () => {
		post({ command: 'openWhatsNewFeature', featureId: feature.id });
	});
	const actions = el('div', 'feature-actions');
	actions.append(open);
	card.append(actions);

	return card;
}

function buildRelease(release: WhatsNewViewRelease, post: PostMessage): HTMLElement {
	const section = el('div', 'release');

	const header = el('div', 'release-header');
	header.append(el('span', 'release-version', localizeFormat('whatsNew.releaseVersion', release.version)));
	header.append(el('span', 'release-date', formatReleaseDate(release.date)));
	if (release.isCurrent) {
		header.append(el('span', 'release-current', localize('whatsNew.youAreHere')));
	}
	section.append(header);

	section.append(el('p', 'release-headline', release.headline));

	if (release.features.length === 0) {
		// A release with nothing user-visible still gets a line: an unexplained gap
		// in the version list reads as a bug in this view.
		section.append(el('div', 'release-empty', localize('whatsNew.releaseEmpty')));
	} else {
		const list = el('div', 'feature-list');
		release.features.forEach((feature) => list.append(buildFeature(feature, post)));
		section.append(list);
	}

	return section;
}

/** Builds the What's New tab's content. */
export function buildReleasesTab(data: WhatsNewViewData, post: PostMessage): HTMLElement {
	const panel = el('div', 'releases-panel');
	const count = data.releases.length;
	panel.append(el('div', 'intro', count === 1 ? localize('whatsNew.introOne') : localizeFormat('whatsNew.introMany', count)));
	const releases = el('div', 'releases');
	data.releases.forEach((release) => releases.append(buildRelease(release, post)));
	panel.append(releases);
	panel.append(el('div', 'footer', localizeFormat('whatsNew.footer', data.currentVersion)));
	return panel;
}
