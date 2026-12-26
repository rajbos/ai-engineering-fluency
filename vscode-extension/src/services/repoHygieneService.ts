/**
 * Repository hygiene analysis for Usage Analysis: gathers a trusted workspace's file tree, asks a
 * Copilot model to review it against the hygiene skill, and posts the parsed result.
 */
import * as childProcess from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import type { WorkspaceCustomizationRow } from '../../../src/types';
import { REPO_HYGIENE_SKILL } from '../backend/repoHygieneSkill';
import { getGitHubAuthProviderId } from '../githubApiConfig';
import { fetchPrCopilotReviewActivity } from '../githubPrService';
import { t as l10nT } from '../l10n';
import type { PanelSlots } from '../panels/panelSlots';
import { checkKnownWorkspacePath } from '../webviewMessageGuards';
import type { UsageStatsService } from './usageStatsService';
import { isLocalGitFolder } from '../localGitFolder';
import { trustedExecutable } from '../../../src/utils/trustedExecutable';

/** What {@link RepoHygieneService} needs from the extension; `CopilotTokenTracker` provides it. */
export interface RepoHygieneServiceHost {
	/** The open panel of each view. */
	readonly panels: Pick<PanelSlots, 'analysis'>;
	readonly usageStats: Pick<UsageStatsService, '_lastCustomizationMatrix'>;
	log(message: string): void;
	warn(message: string): void;
	error(message: string, error?: unknown): void;
}

export class RepoHygieneService {
	constructor(private readonly host: RepoHygieneServiceHost) {}

	async handleAnalyseRepository(workspacePath?: string): Promise<void> {
		if (!this.host.panels.analysis) { return; }

		try {
			// Runs git in the folder: only one this view listed, with a safe local-path shape (PA-02).
			if (workspacePath !== undefined && !checkKnownWorkspacePath(workspacePath, (this.host.usageStats._lastCustomizationMatrix?.workspaces ?? []).map(w => w.workspacePath), 'analyseRepository', m => this.host.log(m))) { throw new Error('Refused: not a local workspace listed in this view.'); }
			this.ensureWorkspaceTrustedForGitAccess();
			// Resolved once: the folder that is checked is the folder that is analysed, also when the message names none.
			const workspaceRoot = this.resolveWorkspaceRoot(workspacePath);
			if (!(await isLocalGitFolder(workspaceRoot))) { throw new Error('Refused: the workspace or its git directory is not on this machine.'); }
			this.host.log(`🏗️ Running repository hygiene analysis${workspacePath ? ` for ${workspacePath}` : ''}`);
			const results = await this.runRepoHygieneAnalysis(workspaceRoot);
			this.host.panels.analysis.webview.postMessage({
				command: 'repoAnalysisResults',
				data: results,
				workspacePath
			});
			this.host.log(`✅ Repository hygiene analysis complete${workspacePath ? ` for ${workspacePath}` : ''}`);
		} catch (error) {
			this.host.error(`Repository analysis failed: ${error}`);
			this.host.panels.analysis.webview.postMessage({
				command: 'repoAnalysisError',
				error: error instanceof Error ? error.message : String(error),
				workspacePath
			});
		}
	}

	/**
	 * On-demand only (never part of the hourly `refreshRepoPrStatsSnapshot` bulk pass): fetches one
	 * PR's actual Copilot Code Review history — every completed review plus who requested each one —
	 * via `fetchPrCopilotReviewActivity`. This is the fix for the "open PRs only" caveat on the
	 * Repository PRs tab (`repoPrSnapshotFootnoteHtml`): the bulk snapshot only sees a *pending*
	 * review request, which GitHub clears once Copilot posts its review, so a merged or already-
	 * reviewed PR shows nothing there. This call looks at the PR's reviews + issue timeline directly,
	 * so it works regardless of the PR's current state — at the cost of two extra GitHub API requests,
	 * which is why it's gated behind the user clicking a specific PR rather than run for every PR.
	 */
	async handleCheckCcrActivity(owner: string, repo: string, prNumber: number): Promise<void> {
		if (!this.host.panels.analysis) { return; }
		try {
			const session = await vscode.authentication.getSession(getGitHubAuthProviderId(), ['read:user'], { silent: true });
			if (!session) {
				this.host.panels.analysis.webview.postMessage({ command: 'ccrActivityError', owner, repo, prNumber, error: l10nT('usage.repoPrs.ccrNotSignedIn') });
				return;
			}
			const activity = await fetchPrCopilotReviewActivity(owner, repo, prNumber, session.accessToken);
			if (activity.error) {
				this.host.panels.analysis.webview.postMessage({ command: 'ccrActivityError', owner, repo, prNumber, error: activity.error });
				return;
			}
			this.host.panels.analysis.webview.postMessage({
				command: 'ccrActivityResult', owner, repo, prNumber,
				reviews: activity.reviews, requests: activity.requests,
			});
		} catch (error) {
			this.host.error(`Failed to check Copilot Code Review activity for ${owner}/${repo}#${prNumber}`, error);
			this.host.panels.analysis?.webview.postMessage({
				command: 'ccrActivityError', owner, repo, prNumber,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	async handleAnalyseAllRepositories(): Promise<void> {
		if (!this.host.panels.analysis) {
			return;
		}

		// Get all workspaces from the customization matrix
		const matrix = this.host.usageStats._lastCustomizationMatrix;
		if (!matrix || !matrix.workspaces || matrix.workspaces.length === 0) {
			this.host.warn('No workspaces available for batch analysis');
			this.host.panels.analysis.webview.postMessage({
				command: 'repoAnalysisBatchComplete'
			});
			return;
		}

		// Filter out unresolved workspaces (those with paths starting with '<unresolved:')
		const workspaces = matrix.workspaces.filter(ws => !ws.workspacePath.startsWith('<unresolved:'));
		
		this.host.log(`🏗️ Starting batch repository analysis for ${workspaces.length} workspace(s)`);

		// Run analyses in parallel with a concurrency limit
		const CONCURRENCY_LIMIT = 3; // Analyze up to 3 repos at a time
		const analyzeWorkspace = async (workspace: WorkspaceCustomizationRow) => {
			try {
				await this.handleAnalyseRepository(workspace.workspacePath);
			} catch (error) {
				this.host.warn(`Failed to analyze workspace ${workspace.workspacePath}: ${error}`);
			}
		};

		// Process workspaces in batches
		for (let i = 0; i < workspaces.length; i += CONCURRENCY_LIMIT) {
			const batch = workspaces.slice(i, i + CONCURRENCY_LIMIT);
			await Promise.all(batch.map(analyzeWorkspace));
		}

		this.host.log(`✅ Batch repository analysis complete for ${workspaces.length} workspace(s)`);
		
		// Notify the webview that all analyses are complete
		this.host.panels.analysis.webview.postMessage({
			command: 'repoAnalysisBatchComplete'
		});
	}

	private async runRepoHygieneAnalysis(workspaceRoot: string): Promise<any> {
		const { branchName, repoName } = this.getGitRepoInfo(workspaceRoot);
		const fileTree = await this.getWorkspaceFileTree(workspaceRoot);
		const prompt = this.buildRepoHygienePrompt(repoName, branchName, workspaceRoot, fileTree);
		try {
			const fullResponse = await this.invokeCopilotModel(prompt);
			return this.parseCopilotHygieneResponse(fullResponse);
		} catch (error) {
			this.host.error(`Failed to get analysis from Copilot: ${error}`);
			throw new Error(`AI analysis failed: ${error instanceof Error ? error.message : String(error)}. Please try again or check that GitHub Copilot is properly configured.`);
		}
	}

	private buildRepoHygienePrompt(repoName: string, branchName: string, workspaceRoot: string, fileTree: string): string {
		return `You are a repository analyzer. Analyze this repository for hygiene and best practices.

Use these skill instructions:

${REPO_HYGIENE_SKILL}

Repository: ${repoName}
Branch: ${branchName}
Workspace root: ${workspaceRoot}

File tree (showing configuration files):
${fileTree}

Perform the 17 hygiene checks as specified in the skill instructions. Return ONLY a valid JSON object matching this exact schema:

{
  "summary": {
    "totalScore": <number>,
    "maxScore": 76,
    "percentage": <number>,
    "passedChecks": <number>,
    "failedChecks": <number>,
    "warningChecks": <number>,
    "totalChecks": 17,
    "categories": {
      "versionControl": { "score": <number>, "maxScore": 13, "percentage": <number> },
      "codeQuality": { "score": <number>, "maxScore": 17, "percentage": <number> },
      "cicd": { "score": <number>, "maxScore": 10, "percentage": <number> },
      "environment": { "score": <number>, "maxScore": 9, "percentage": <number> },
      "documentation": { "score": <number>, "maxScore": 5, "percentage": <number> }
    }
  },
  "checks": [
    {
      "id": "<string>",
      "category": "<versionControl|codeQuality|cicd|environment|documentation>",
      "label": "<string>",
      "status": "<pass|fail|warning>",
      "weight": <number>,
      "found": <boolean>,
      "detail": "<string>",
      "hint": "<string or null>"
    }
  ],
  "recommendations": [
    {
      "priority": "<high|medium|low>",
      "category": "<string>",
      "action": "<string>",
      "weight": <number>,
      "impact": "<string>"
    }
  ],
  "metadata": {
    "scanVersion": "1.0.0",
    "timestamp": "${new Date().toISOString()}",
    "repository": "${repoName}",
    "branch": "${branchName}",
    "skillName": "repo-hygiene"
  }
}

Return ONLY the JSON object, no markdown formatting, no explanations.`;
	}

	private async invokeCopilotModel(prompt: string): Promise<string> {
		let models = await vscode.lm.selectChatModels({ vendor: 'copilot', family: 'auto' });
		if (models.length === 0) {
			models = await vscode.lm.selectChatModels({ vendor: 'copilot' });
		}
		if (models.length === 0) {
			throw new Error('No Copilot models available. Please ensure GitHub Copilot is installed and activated.');
		}
		const model = models[0];
		this.host.log(`🤖 Using Copilot model: ${model.id} for repository analysis`);
		const cts = new vscode.CancellationTokenSource();
		// Hard cap so a hung model request can't leave the webview stuck on "Analyzing…" forever.
		const timeoutMs = 120_000;
		const timer = setTimeout(() => cts.cancel(), timeoutMs);
		try {
			const response = await model.sendRequest([vscode.LanguageModelChatMessage.User(prompt)], {}, cts.token);
			let fullResponse = '';
			for await (const chunk of response.text) { fullResponse += chunk; }
			// Clear the timer before the cancellation check so a request that finished
			// streaming just as the timer fired isn't reported as a timeout.
			clearTimeout(timer);
			if (cts.token.isCancellationRequested) {
				throw new Error(`Copilot model request timed out after ${timeoutMs / 1000}s`);
			}
			this.host.log(`📋 Copilot analysis response length: ${fullResponse.length} characters`);
			return fullResponse;
		} catch (error) {
			if (cts.token.isCancellationRequested) {
				throw new Error(`Copilot model request timed out after ${timeoutMs / 1000}s. Please try again.`);
			}
			throw error;
		} finally {
			clearTimeout(timer);
			cts.dispose();
		}
	}

	/**
	 * Repository hygiene analysis runs `git` (via child_process.execFileSync) and scans files
	 * inside the workspace folder, so it must not run in untrusted or virtual workspaces
	 * (see package.json `capabilities.untrustedWorkspaces`/`virtualWorkspaces`, both "limited").
	 * This check runs fresh on every invocation (no cached result), so it automatically
	 * reflects the current trust state — including right after the user grants trust.
	 */
	private ensureWorkspaceTrustedForGitAccess(): void {
		if (!vscode.workspace.isTrusted) {
			throw new Error('Repository hygiene analysis requires a trusted workspace because it runs git commands and reads workspace files. Grant workspace trust to enable it.');
		}
		if (vscode.workspace.workspaceFolders?.some(folder => folder.uri.scheme !== 'file')) {
			throw new Error('Repository hygiene analysis is not available for virtual workspaces because it requires local git and filesystem access.');
		}
	}

	private resolveWorkspaceRoot(workspacePath?: string): string {
		if (workspacePath) { return workspacePath; }
		const firstFolder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
		if (!firstFolder) { throw new Error('No workspace folder open'); }
		return firstFolder;
	}

	private getGitRepoInfo(workspaceRoot: string): { branchName: string; repoName: string } {
		let branchName = 'unknown';
		let repoName = path.basename(workspaceRoot);
		try {
			branchName = childProcess.execFileSync(trustedExecutable('git'), ['rev-parse', '--abbrev-ref', 'HEAD'], {
				cwd: workspaceRoot, encoding: 'utf8', timeout: 5000, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe']
			}).trim();
			try {
				const remote = childProcess.execFileSync(trustedExecutable('git'), ['remote', 'get-url', 'origin'], {
					cwd: workspaceRoot, encoding: 'utf8', timeout: 5000, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe']
				}).trim();
				const match = remote.match(/[:/]([^/]+\/[^/]+?)(\.git)?$/);
				if (match) { repoName = match[1]; }
			} catch { /* Ignore remote fetch errors */ }
		} catch { /* Ignore git errors */ }
		return { branchName, repoName };
	}

	private parseCopilotHygieneResponse(fullResponse: string): any {
		let jsonText = fullResponse.trim();
		const jsonMatch = jsonText.match(/```(?:json)?\s*\n?([\s\S]*?)\n?```/);
		if (jsonMatch) { jsonText = jsonMatch[1].trim(); }
		const results = JSON.parse(jsonText);
		if (!results.summary || !results.checks || !results.metadata) {
			throw new Error('Invalid response structure from Copilot');
		}
		return results;
	}

	private async getWorkspaceFileTree(workspaceRoot: string): Promise<string> {
		// Get a filtered file tree showing only configuration files
		const configPatterns = [
			'.git', '.gitignore', '.env.example', '.env.sample', '.editorconfig',
			'.eslintrc', 'eslint.config', '.prettierrc', 'prettier.config',
			'tsconfig.json', 'jsconfig.json', 'package.json', 'Makefile',
			'Dockerfile', 'docker-compose', '.github/workflows', '.devcontainer',
			'LICENSE', '.nvmrc', '.node-version', 'README'
		];

		try {
			const files: string[] = [];
			const maxDepth = 3;

			const scanDir = (dir: string, depth: number = 0) => {
				if (depth > maxDepth) {
					return;
				}

				try {
					const entries = fs.readdirSync(dir, { withFileTypes: true });
					for (const entry of entries) {
						const fullPath = path.join(dir, entry.name);
						const relativePath = path.relative(workspaceRoot, fullPath);

						// Skip node_modules and other large directories
						if (entry.name === 'node_modules' || entry.name === '.git' || 
						    entry.name === 'dist' || entry.name === 'build' || entry.name === 'out') {
							continue;
						}

						// Check if this file matches any config pattern
						const isConfig = configPatterns.some(pattern => relativePath.includes(pattern));

						if (isConfig) {
							files.push(relativePath);
						}

						if (entry.isDirectory() && depth < maxDepth) {
							scanDir(fullPath, depth + 1);
						}
					}
				} catch (error) {
					// Ignore permission errors
				}
			};

			scanDir(workspaceRoot);

			return files.length > 0 ? files.join('\n') : '(No configuration files detected)';
		} catch (error) {
			return '(Unable to scan workspace)';
		}
	}
}
