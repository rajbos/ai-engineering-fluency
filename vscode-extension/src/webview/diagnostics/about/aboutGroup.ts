/**
 * The About group of the Diagnostics panel: About, What's New and View index.
 *
 * Shown only when the host sends `about` and `whatsNew` data. The VS Code
 * extension does; hosts that reuse the diagnostics bundle without a What's New
 * catalog (or without the navigation the View index needs) get no About group
 * rather than three empty tabs.
 */
import { escapeHtml } from '../../shared/formatUtils';
import { localize } from '../../shared/localization';
import { buildAboutTab, type AboutViewData } from './aboutTab';
import { buildReleasesTab, type WhatsNewViewData } from './releasesTab';
import { buildViewIndexTab, type ViewIndexPersistedState } from './viewIndexTab';
import aboutStyles from './styles.css';

export { aboutStyles };
export type { AboutViewData, WhatsNewViewData, ViewIndexPersistedState };

/** Leaf tabs of the About group, in bar order. Their `data-tab` values are what navigation and visits use. */
export const ABOUT_TABS = ['about', 'whats-new', 'view-index'] as const;

export type AboutGroupData = {
	about?: AboutViewData;
	whatsNew?: WhatsNewViewData;
};

export function hasAboutGroup(data: AboutGroupData): data is Required<AboutGroupData> {
	return !!data.about && !!data.whatsNew;
}

/** The group button for the top-level bar. */
export function aboutGroupButtonHtml(): string {
	return `<button class="group-tab" data-group="about">${escapeHtml(localize('about.group'))}</button>`;
}

/** The About group's leaf-tab bar, hidden until the group is picked. */
export function aboutLeafTabsHtml(): string {
	return `<div class="tabs leaf-tabs" data-group="about" style="display: none;">
<button class="tab" data-tab="about">${escapeHtml(localize('about.tab.about'))}</button>
<button class="tab" data-tab="whats-new">${escapeHtml(localize('about.tab.whatsNew'))}</button>
<button class="tab" data-tab="view-index">${escapeHtml(localize('about.tab.viewIndex'))}</button>
</div>`;
}

/** Empty tab panels; {@link mountAboutGroup} fills them with DOM, so no host text passes through HTML strings. */
export function aboutTabPanelsHtml(): string {
	return ABOUT_TABS.map((tab) => `<div id="tab-${tab}" class="tab-content"></div>`).join('\n');
}

type PostMessage = (message: unknown) => void;

/** Fills the three About panels rendered by {@link aboutTabPanelsHtml}. */
export function mountAboutGroup(
	data: Required<AboutGroupData>,
	post: PostMessage,
	viewIndexState: ViewIndexPersistedState,
	persistViewIndex: (state: ViewIndexPersistedState) => void,
): void {
	document.getElementById('tab-about')?.replaceChildren(buildAboutTab(data.about));
	document.getElementById('tab-whats-new')?.replaceChildren(buildReleasesTab(data.whatsNew, post));
	document.getElementById('tab-view-index')?.replaceChildren(buildViewIndexTab(post, viewIndexState, persistViewIndex));
}
