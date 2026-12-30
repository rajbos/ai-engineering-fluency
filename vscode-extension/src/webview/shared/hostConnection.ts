/**
 * Tells the user when a panel has lost its extension.
 *
 * After the extension host restarts (an update, "Restart Extension Host", a crash) VS Code keeps
 * the open panels, but the new host holds no handle to them: nothing posts to them and their
 * buttons go nowhere, so they keep showing the numbers of the old run (the Environments tab's
 * "Last checked" stays on yesterday). The host cannot repair what it cannot address, so the panel
 * watches for the host's heartbeat and says so when it stops.
 */
import { localize } from "./localization";

/** Posted to every open panel by the extension; any message from the host also proves it is alive. */
export const HOST_HEARTBEAT_MESSAGE = "hostHeartbeat";
export const HOST_HEARTBEAT_INTERVAL_MS = 20_000;
/** Several missed beats, so a host busy for a while is not mistaken for a dead one. */
export const HOST_SILENCE_LIMIT_MS = 4 * HOST_HEARTBEAT_INTERVAL_MS;
const BANNER_ID = "host-connection-lost";

function showBanner(doc: Document): void {
	if (doc.getElementById(BANNER_ID)) { return; }
	const banner = doc.createElement("div");
	banner.id = BANNER_ID;
	banner.setAttribute("role", "alert");
	banner.textContent = `⚠️ ${localize("hostConnection.lost")}`;
	banner.style.cssText = "position:sticky;top:0;z-index:1000;padding:8px 12px;font-weight:600;"
		+ "background:var(--vscode-inputValidation-warningBackground,#5a4a00);"
		+ "border:1px solid var(--vscode-inputValidation-warningBorder,#b89500);"
		+ "color:var(--vscode-foreground,#fff);";
	doc.body.insertBefore(banner, doc.body.firstChild);
}

function hideBanner(doc: Document): void {
	doc.getElementById(BANNER_ID)?.remove();
}

/** Starts watching; returns a function that stops it. Call once per panel. */
export function watchHostConnection(win: Window = window, now: () => number = Date.now): () => void {
	let lastHeardAt = now();
	const onMessage = (): void => { lastHeardAt = now(); hideBanner(win.document); };
	win.addEventListener("message", onMessage);
	const timer = win.setInterval(() => {
		if (now() - lastHeardAt >= HOST_SILENCE_LIMIT_MS) { showBanner(win.document); }
	}, HOST_HEARTBEAT_INTERVAL_MS);
	return () => { win.removeEventListener("message", onMessage); win.clearInterval(timer); };
}
