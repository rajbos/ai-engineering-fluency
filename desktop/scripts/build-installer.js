#!/usr/bin/env node
// Builds the Windows NSIS installer with electron-builder, code-signed with Azure
// Artifact Signing when the AZURE_SIGNING_* variables are set (DK-04, see
// docs/security/DK-04-code-signing.md).
//
// Signing happens inside electron-builder, so the app exe, the uninstaller and the
// installer are all signed before latest.yml's sha512 is computed. Signing the
// installer afterwards would change its bytes and break every auto-update download.
//
//   none set  -> unsigned build (local builds, forks, release runs before Azure is set up)
//   all set   -> signed build; any signing failure fails electron-builder
//   some set  -> error: a half-configured release must not silently ship unsigned
'use strict';

const { spawnSync } = require('node:child_process');
const path = require('node:path');

/** Environment variable -> electron-builder `win.azureSignOptions` key. */
const SIGNING_VARIABLES = {
    AZURE_SIGNING_ENDPOINT: 'endpoint',
    AZURE_SIGNING_ACCOUNT: 'codeSigningAccountName',
    AZURE_SIGNING_PROFILE: 'certificateProfileName',
    AZURE_SIGNING_PUBLISHER: 'publisherName',
};

const ENDPOINT_PATTERN = /^https:\/\/[a-z0-9]+\.codesigning\.azure\.net\/?$/;

/**
 * Returns the electron-builder `-c.` overrides that turn on Azure Artifact Signing,
 * `[]` when no signing variable is set, and throws when the set is incomplete or invalid.
 * @param {Record<string, string | undefined>} env
 * @returns {string[]}
 */
function signingArgs(env) {
    const values = Object.fromEntries(
        Object.keys(SIGNING_VARIABLES).map(name => [name, (env[name] ?? '').trim()]),
    );
    const missing = Object.keys(values).filter(name => values[name] === '');
    if (missing.length === Object.keys(values).length) { return []; }
    if (missing.length > 0) {
        throw new Error(`Code signing is partly configured; also set ${missing.join(', ')} (or unset all of them for an unsigned build).`);
    }
    if (!ENDPOINT_PATTERN.test(values.AZURE_SIGNING_ENDPOINT)) {
        throw new Error(`AZURE_SIGNING_ENDPOINT must look like https://<region>.codesigning.azure.net (got ${values.AZURE_SIGNING_ENDPOINT}).`);
    }
    for (const name of ['AZURE_SIGNING_ACCOUNT', 'AZURE_SIGNING_PROFILE']) {
        if (!/^[A-Za-z0-9-]+$/.test(values[name])) {
            throw new Error(`${name} must contain only letters, digits and hyphens (got ${values[name]}).`);
        }
    }
    return Object.entries(SIGNING_VARIABLES).map(([name, key]) => `-c.win.azureSignOptions.${key}=${values[name]}`);
}

function main() {
    let extraArgs;
    try {
        extraArgs = signingArgs(process.env);
    } catch (error) {
        console.error(`[build-installer] ${error.message}`);
        return 1;
    }
    console.log(extraArgs.length > 0
        ? '[build-installer] Signing with Azure Artifact Signing.'
        : '[build-installer] AZURE_SIGNING_* not set: building an UNSIGNED installer.');

    const cli = require.resolve('electron-builder/cli.js', { paths: [path.join(__dirname, '..')] });
    const result = spawnSync(process.execPath, [cli, '--win', 'nsis', '--publish', 'never', ...extraArgs], {
        cwd: path.join(__dirname, '..'),
        stdio: 'inherit',
    });
    if (result.error) { console.error(result.error); return 1; }
    return result.status ?? 1;
}

module.exports = { SIGNING_VARIABLES, signingArgs };

if (require.main === module) {
    process.exitCode = main();
}
