/**
 * One-time prompt to uninstall the legacy copilot-token-tracker extension.
 */
import * as vscode from 'vscode';
import { t as l10nT } from '../l10n';

const l10n = { t: l10nT };

const NEW_EXTENSION_ID = 'RobBos.ai-engineering-fluency';

const LEGACY_EXTENSION_ID = 'RobBos.copilot-token-tracker';

/**
 * When running as the new ai-engineering-fluency extension, checks whether the legacy
 * copilot-token-tracker extension is also installed and shows a one-time prompt to
 * uninstall it. The old extension already skips its own activation when the new one
 * is present, but this gives users a clear nudge to clean up.
 */
export async function checkForLegacyExtensionConflict(context: vscode.ExtensionContext): Promise<void> {
  if (context.extension.id !== NEW_EXTENSION_ID) {
    return;
  }
  const legacyExt = vscode.extensions.getExtension(LEGACY_EXTENSION_ID);
  if (!legacyExt) {
    return;
  }
  // v2: reworded to clarify which extension to keep vs. remove (v1 was ambiguous due to similar names)
  const key = 'conflict.legacyExtensionPresent.v2.dismissed';
  if (context.globalState.get<boolean>(key, false)) {
    return;
  }
  const removeOldExtension = l10n.t('button.removeOldExtension');
  const dismiss = l10n.t('button.dismiss');
  const choice = await vscode.window.showWarningMessage(
    l10n.t('cleanupWarning') + l10n.t('cleanupMessage'),
    removeOldExtension,
    dismiss
  );
  if (choice === removeOldExtension) {
    try {
      await vscode.commands.executeCommand('workbench.extensions.uninstallExtension', LEGACY_EXTENSION_ID);
    } catch {
      vscode.window.showInformationMessage(
        l10n.t('cleanupMessage2')
      );
    }
  } else if (choice === dismiss) {
    // Only suppress on explicit Dismiss — closing with ✕ shows again next startup.
    await context.globalState.update(key, true);
  }
}
