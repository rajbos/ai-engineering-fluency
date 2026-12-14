/**
 * The "Share to GitHub issue" link of the Fluency Score panel. The body travels in the URL to
 * github.com and is posted publicly once the user submits it, so it carries only the overall
 * stage and each category's stage and evidence lines. Evidence is built from counts and fixed
 * vocabulary; tips are left out because they can name the user's repositories.
 */

/** The parts of a category score the issue body is allowed to use. */
export interface FeedbackCategory {
	category: string;
	icon: string;
	stage: number;
	evidence: readonly string[];
}

const ISSUES_NEW_URL = 'https://github.com/rajbos/ai-engineering-fluency/issues/new';

/** Markdown body of the feedback issue. */
export function buildFluencyFeedbackIssueBody(title: string, overallLabel: string, categories: readonly FeedbackCategory[]): string {
	const categorySections = categories.map(c => {
		const evidenceList = c.evidence.length > 0 ? c.evidence.map(e => `- ✅ ${e}`).join('\n') : '- No significant activity detected';
		return `<h2>${c.icon} ${c.category} — Stage ${c.stage}</h2>\n\n${evidenceList}`;
	}).join('\n\n');
	return `<h2>${title}</h2>\n\n**Overall Stage:** ${overallLabel}\n\n${categorySections}\n\n<h2>Feedback</h2>\n<!-- Describe your feedback or suggestion here -->\n`;
}

/** The new-issue URL with title, body and label filled in. */
export function buildFluencyFeedbackIssueUrl(title: string, overallLabel: string, categories: readonly FeedbackCategory[]): string {
	const body = buildFluencyFeedbackIssueBody(title, overallLabel, categories);
	return `${ISSUES_NEW_URL}?title=${encodeURIComponent('Fluency Score Feedback')}&body=${encodeURIComponent(body)}&labels=${encodeURIComponent('fluency-score')}`;
}
