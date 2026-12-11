/**
 * Click handling for the shared navigation button row (`NAV_ORDER` in buttonConfig.ts).
 *
 * Every view calls this after rendering its row, so a new navigation button is wired here once
 * instead of in each view. Buttons that are not on the page are skipped.
 *
 * The commands are spelled out per button, not looked up in a table: the message-contract checks
 * (scripts/validate-webview-contract.js, scripts/validate-desktop-contract.js) read them from
 * the source and tie each one to the button that posts it.
 */
export function wireNavButtons(vscode: { postMessage: (message: unknown) => void }): void {
	document.getElementById('btn-refresh')?.addEventListener('click', () => vscode.postMessage({ command: 'refresh' }));
	document.getElementById('btn-details')?.addEventListener('click', () => vscode.postMessage({ command: 'showDetails' }));
	document.getElementById('btn-chart')?.addEventListener('click', () => vscode.postMessage({ command: 'showChart' }));
	document.getElementById('btn-usage')?.addEventListener('click', () => vscode.postMessage({ command: 'showUsageAnalysis' }));
	document.getElementById('btn-maturity')?.addEventListener('click', () => vscode.postMessage({ command: 'showMaturity' }));
	document.getElementById('btn-efficiency')?.addEventListener('click', () => vscode.postMessage({ command: 'showEfficiency' }));
	document.getElementById('btn-environmental')?.addEventListener('click', () => vscode.postMessage({ command: 'showEnvironmental' }));
	document.getElementById('btn-wrapped')?.addEventListener('click', () => vscode.postMessage({ command: 'showWrapped' }));
	document.getElementById('btn-diagnostics')?.addEventListener('click', () => vscode.postMessage({ command: 'showDiagnostics' }));
	document.getElementById('btn-dashboard')?.addEventListener('click', () => vscode.postMessage({ command: 'showDashboard' }));
}
