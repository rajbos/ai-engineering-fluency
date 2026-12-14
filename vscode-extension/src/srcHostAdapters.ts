/**
 * VS Code implementations of the editor-host services the shared `src/` modules
 * take as injected dependencies. `src/` itself never imports `vscode`; the
 * extension host builds these once and passes them in (see extension.ts).
 */
import * as vscode from 'vscode';
import type { SessionDiscoveryDeps } from '../../src/sessionDiscovery';
import type { WindsurfHost } from '../../src/windsurf';
import { busy } from './busy';
import { discoverWslSessionFiles, isWslScanAllowedByEnvironment } from '../../src/wslDiscovery';
import { readUserLevelSetting } from './userLevelSettings';

export function createWindsurfHost(): WindsurfHost {
	return {
		getAppName: () => vscode.env.appName,
		getExtension: (id) => vscode.extensions.getExtension(id),
		isEnabled: () => vscode.workspace.getConfiguration('aiEngineeringFluency').get<boolean>('windsurf.enabled', true),
	};
}

export function createSessionDiscoveryHost(): Pick<SessionDiscoveryDeps, 'getConfiguredSampleDataDirectory' | 'getExtensionStatus' | 'getExtraSessionFiles' | 'trackStep'> {
	return {
		getConfiguredSampleDataDirectory: () =>
			readUserLevelSetting<string | undefined>(vscode.workspace.getConfiguration('aiEngineeringFluency'), 'sampleDataDirectory', undefined),
		getExtensionStatus: (id) => vscode.extensions.getExtension(id),
		trackStep: busy.track,
		// Windows only; running WSL distros only (never starts one). Re-read on every scan so the setting applies without a reload.
		getExtraSessionFiles: async () =>
			isWslScanAllowedByEnvironment() && vscode.workspace.getConfiguration('aiEngineeringFluency').get<boolean>('wsl.scanRunningDistros', true)
				? discoverWslSessionFiles()
				: [],
	};
}
