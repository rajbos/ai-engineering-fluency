/**
 * The plain-text diagnostic report a user can copy or attach to an issue. It is redacted before sharing
 * (`diagnosticReportRedaction.ts`), which relies on the line labels written here.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as vscode from 'vscode';
import type { SessionDiscovery } from '../../../src/sessionDiscovery';
import type { BackendFacade } from '../backend/facade';
import type { CacheManager } from '../cacheManager';
import type { GitHubAccountService } from './githubAccountService';
import { t as l10nT } from '../l10n';

const l10n = { t: l10nT };

/** What {@link DiagnosticReportBuilder} needs from the extension; `CopilotTokenTracker` provides it. */
export interface DiagnosticReportBuilderHost {
	readonly cacheManager: CacheManager;
	readonly sessionDiscovery: SessionDiscovery;
	/** GitHub sign-in, and the Copilot plan, quota and budgets of the signed-in accounts. */
	readonly github: Pick<GitHubAccountService, 'getGitHubAuthStatus'>;
	readonly backend: BackendFacade | undefined;
	getRepositoryUrl(): string;
	log(message: string): void;
}

export class DiagnosticReportBuilder {
	constructor(private readonly host: DiagnosticReportBuilderHost) {}

  public async generateDiagnosticReport(): Promise<string> {
    this.host.log("Generating diagnostic report...");
    const report: string[] = [];
    this.buildDiagReportHeader(report);
    this.buildDiagReportExtensionInfo(report);
    this.buildDiagReportSystemInfo(report);
    this.buildDiagReportCopilotStatus(report);
    this.buildDiagReportBackendConfig(report);
    await this.buildDiagReportSessionFiles(report);
    this.buildDiagReportCacheStats(report);
    await this.buildDiagReportTokenStats(report);
    this.buildDiagReportFooter(report);
    this.host.log("Diagnostic report generated successfully");
    return report.join("\n");
  }

  private buildDiagReportHeader(report: string[]): void {
    report.push("=".repeat(70)); report.push(l10n.t('diagnosticReportTitle')); report.push("=".repeat(70)); report.push("");
  }

  private buildDiagReportExtensionInfo(report: string[]): void {
    report.push("## Extension Information");
    report.push(`Extension Version: ${(vscode.extensions.getExtension("RobBos.ai-engineering-fluency") ?? vscode.extensions.getExtension("RobBos.copilot-token-tracker"))?.packageJSON.version || "Unknown"}`);
    report.push(`VS Code Version: ${vscode.version}`); report.push("");
  }

  private buildDiagReportSystemInfo(report: string[]): void {
    report.push("## System Information");
    report.push(`OS: ${os.platform()} ${os.release()} (${os.arch()})`);
    report.push(`Node Version: ${process.version}`);
    report.push(`Home Directory: ${os.homedir()}`);
    report.push(`Environment: ${process.env.CODESPACES === "true" ? "GitHub Codespaces" : vscode.env.remoteName || "Local"}`);
    report.push(`VS Code Machine ID: ${vscode.env.machineId}`);
    report.push(`VS Code Session ID: ${vscode.env.sessionId}`);
    report.push(`VS Code UI Kind: ${vscode.env.uiKind === vscode.UIKind.Desktop ? "Desktop" : "Web"}`);
    report.push(`Remote Name: ${vscode.env.remoteName || "N/A"}`); report.push("");
  }

  private buildDiagReportCopilotStatus(report: string[]): void {
    report.push("## GitHub Copilot Extension Status");
    this.addCopilotExtensionInfo(report, vscode.extensions.getExtension("GitHub.copilot"));
    this.addCopilotChatExtensionInfo(report, vscode.extensions.getExtension("GitHub.copilot-chat"));
    report.push("");
  }

  private addCopilotExtensionInfo(report: string[], copilotExtension: vscode.Extension<any> | undefined): void {
    if (!copilotExtension) { report.push(`GitHub Copilot Extension: Not Installed`); return; }
    report.push(`GitHub Copilot Extension:`);
    report.push(`  - Installed: Yes`);
    report.push(`  - Version: ${copilotExtension.packageJSON.version}`);
    report.push(`  - Active: ${copilotExtension.isActive ? "Yes" : "No"}`);
    try {
      const copilotApi = copilotExtension.exports;
      if (copilotApi?.status) {
        const status = copilotApi.status;
        if (typeof status === "object") { Object.keys(status).forEach((key) => { const value = status[key]; if (value !== undefined && value !== null) { report.push(`  - ${key}: ${value}`); } }); }
        else { report.push(`  - Status: ${status}`); }
      }
    } catch (error) { this.host.log(`Could not retrieve Copilot tier information: ${error}`); }
  }

  private addCopilotChatExtensionInfo(report: string[], copilotChatExtension: vscode.Extension<any> | undefined): void {
    if (!copilotChatExtension) { report.push(`GitHub Copilot Chat Extension: Not Installed`); return; }
    report.push(`GitHub Copilot Chat Extension:`); report.push(`  - Installed: Yes`);
    report.push(`  - Version: ${copilotChatExtension.packageJSON.version}`);
    report.push(`  - Active: ${copilotChatExtension.isActive ? "Yes" : "No"}`);
  }

  private buildDiagReportBackendConfig(report: string[]): void {
    report.push("## Backend Configuration");
    const settings = this.host.backend?.getSettings();
    const githubAuthStatus = this.host.github.getGitHubAuthStatus();
    report.push(`GitHub Authentication: ${githubAuthStatus.authenticated ? `Authenticated (${githubAuthStatus.username || "unknown"})` : "Not Authenticated"}`);
    if (settings?.sharingServerEnabled) {
      report.push(`Team Server: Enabled`); report.push(`  - Server URL: ${settings.sharingServerEndpointUrl || "(not set)"}`);
      if (!githubAuthStatus.authenticated) { report.push(`  - ⚠️ WARNING: GitHub authentication is required for team server sync`); }
    } else { report.push(`Team Server: Disabled`); }
    if (settings?.enabled) { report.push(`Azure Storage: Enabled`); report.push(`  - Storage Account: ${settings.storageAccount || "(not set)"}`); }
    else { report.push(`Azure Storage: Disabled`); }
    report.push("");
  }

  private async buildDiagReportSessionFiles(report: string[]): Promise<void> {
    report.push("## Session Files Discovery");
    try {
      const sessionFiles = await this.host.sessionDiscovery.getCopilotSessionFiles();
      report.push(`Total Session Files Found: ${sessionFiles.length}`); report.push("");
      if (sessionFiles.length > 0) { await this.appendSessionFileListing(report, sessionFiles); }
      else { this.appendNoSessionFilesMessage(report); }
      report.push("");
    } catch (error) { report.push(`Error discovering session files: ${error}`); report.push(""); }
  }

  private async appendSessionFileListing(report: string[], sessionFiles: string[]): Promise<void> {
    report.push("Session File Locations (first 20):");
    const filesToShow = sessionFiles.slice(0, 20);
    const fileStats = await Promise.all(filesToShow.map(async (file) => { try { const stat = await fs.promises.stat(file); return { file, stat, error: null }; } catch (error) { return { file, stat: null, error }; } }));
    fileStats.forEach((result, index) => {
      if (result.stat) { report.push(`  ${index + 1}. ${result.file}`); report.push(`     - Size: ${result.stat.size} bytes`); report.push(`     - Modified: ${result.stat.mtime.toISOString()}`); }
      else { report.push(`  ${index + 1}. ${result.file}`); report.push(`     - Error: ${result.error}`); }
    });
    if (sessionFiles.length > 20) { report.push(`  ... and ${sessionFiles.length - 20} more files`); }
  }

  private appendNoSessionFilesMessage(report: string[]): void {
    report.push("No session files found. Possible reasons:");
    report.push("  - Copilot extensions are not active");
    report.push("  - No Copilot Chat conversations have been initiated");
    report.push("  - Sessions stored in unsupported location");
    report.push("  - Authentication required with GitHub Copilot");
    if (vscode.env.remoteName === "wsl") {
      report.push(""); report.push("WSL note: the extension host runs inside WSL and scans both the");
      report.push("  Linux-side ~/.vscode-server paths and the Windows-side");
      report.push("  /mnt/c/Users/<you>/AppData/Roaming/Code paths.");
      report.push("  If /mnt/c is not mounted, Windows-side sessions cannot be read.");
    }
  }

  private buildDiagReportCacheStats(report: string[]): void {
    report.push("## Cache Statistics");
    report.push(`Cached Session Files: ${this.host.cacheManager.cache.size}`);
    report.push(`Cache Storage: Extension Global State`); report.push("");
    report.push("Cache provides faster loading by storing parsed session data with file modification timestamps.");
    report.push("Files are only re-parsed when their modification time changes."); report.push("");
  }

  private async buildDiagReportTokenStats(report: string[]): Promise<void> {
    report.push("## Token Usage Statistics");
    try {
      const sessionFiles = await this.host.sessionDiscovery.getCopilotSessionFiles();
      report.push(`Total Session Files Found: ${sessionFiles.length}`); report.push("");
      const dirCounts = new Map<string, number>();
      for (const file of sessionFiles) { const parent = require("path").dirname(file); dirCounts.set(parent, (dirCounts.get(parent) || 0) + 1); }
      if (dirCounts.size > 0) { report.push("Session Files by Directory:"); for (const [dir, count] of dirCounts.entries()) { report.push(`  ${dir}: ${count}`); } report.push(""); }
      // The per-file listing (and the "no files found" help) is emitted once, by buildDiagReportSessionFiles.
      report.push("");
    } catch (error) { report.push(l10n.t('error.calculatingTokenUsageStatistics') + `: ${error}`); report.push(""); }
  }

  private buildDiagReportFooter(report: string[]): void {
    report.push("=".repeat(70)); report.push(`Report Generated: ${new Date().toISOString()}`); report.push("=".repeat(70)); report.push("");
    report.push("This report can be shared with the extension maintainers to help");
    report.push("troubleshoot issues. No sensitive data from your code is included."); report.push("");
    report.push("Submit issues at:"); report.push(`${this.host.getRepositoryUrl()}/issues`);
  }
}
