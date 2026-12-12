// About tab of Diagnostics › About: what the extension is, which version is running, and where it lives.
import { el } from '../../shared/domUtils';
import { localize } from '../../shared/localization';
import { formatReleaseDate } from './releasesTab';

/** The About card as the host projects it. Every URL is built by the host from package.json. */
export type AboutViewData = {
	displayName: string;
	description: string;
	version: string;
	/** `YYYY-MM-DD` from the What's New catalog, or `null` when this version has no entry yet. */
	releaseDate: string | null;
	repositoryUrl: string;
	issuesUrl: string;
	changelogUrl: string;
	marketplaceUrl: string;
};

/** Only https links are rendered: the values come from the host, but a link is still a link. */
function isSafeUrl(url: string): boolean {
	try {
		return new URL(url).protocol === 'https:';
	} catch {
		return false;
	}
}

function buildLink(url: string, label: string, icon: string, id: string): HTMLElement | null {
	if (!isSafeUrl(url)) { return null; }
	const link = el('a', 'about-link');
	link.id = id;
	link.href = url;
	link.target = '_blank';
	link.rel = 'noopener noreferrer';
	const iconEl = el('span', `codicon codicon-${icon}`);
	iconEl.setAttribute('aria-hidden', 'true');
	link.append(iconEl, el('span', 'about-link-label', label));
	return link;
}

function buildFact(label: string, value: string, id: string): HTMLElement {
	const row = el('div', 'about-fact');
	row.append(el('span', 'about-fact-label', label));
	const valueEl = el('span', 'about-fact-value', value);
	valueEl.id = id;
	row.append(valueEl);
	return row;
}

/** Builds the About tab's content. */
export function buildAboutTab(about: AboutViewData): HTMLElement {
	const panel = el('div', 'about-panel');

	const card = el('div', 'about-card');
	card.append(el('div', 'about-name', about.displayName));
	card.append(el('p', 'about-description', about.description));

	const facts = el('div', 'about-facts');
	facts.append(buildFact(localize('about.version'), about.version, 'about-version'));
	facts.append(buildFact(
		localize('about.releaseDate'),
		about.releaseDate ? formatReleaseDate(about.releaseDate) : localize('about.releaseDateUnknown'),
		'about-release-date',
	));
	card.append(facts);

	const links = el('div', 'about-links');
	links.setAttribute('aria-label', localize('about.linksLabel'));
	for (const link of [
		buildLink(about.repositoryUrl, localize('about.link.repository'), 'github', 'about-link-repository'),
		buildLink(about.issuesUrl, localize('about.link.issues'), 'issues', 'about-link-issues'),
		buildLink(about.changelogUrl, localize('about.link.changelog'), 'history', 'about-link-changelog'),
		buildLink(about.marketplaceUrl, localize('about.link.marketplace'), 'extensions', 'about-link-marketplace'),
	]) {
		if (link) { links.append(link); }
	}
	card.append(links);
	panel.append(card);
	return panel;
}
