// DK-04: Authenticode signing of the Windows installer with Azure Artifact Signing.
// See docs/security/DK-04-code-signing.md.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import packageJson from '../../package.json';
const { SIGNING_VARIABLES, signingArgs } = require('../../scripts/build-installer.js') as {
    SIGNING_VARIABLES: Record<string, string>;
    signingArgs: (env: Record<string, string | undefined>) => string[];
};

const desktopDir = path.resolve(__dirname, '..');
const publishWorkflow = fs.readFileSync(
    path.join(desktopDir, '..', '.github', 'workflows', 'desktop-publish.yml'),
    'utf8',
);

const FULL = {
    AZURE_SIGNING_ENDPOINT: 'https://weu.codesigning.azure.net/',
    AZURE_SIGNING_ACCOUNT: 'sentinel-signing-account',
    AZURE_SIGNING_PROFILE: 'sentinel-profile',
    AZURE_SIGNING_PUBLISHER: 'CN=Sentinel Publisher B.V., O=Sentinel Publisher B.V., L=Utrecht, C=NL',
};

test('no signing variables: an unsigned build with no extra electron-builder arguments', () => {
    assert.deepEqual(signingArgs({}), []);
    assert.deepEqual(signingArgs({ AZURE_SIGNING_ENDPOINT: '  ', AZURE_SIGNING_ACCOUNT: '' }), []);
});

test('all signing variables: electron-builder signs through win.azureSignOptions, publisher included', () => {
    assert.deepEqual(signingArgs(FULL), [
        '-c.win.azureSignOptions.endpoint=https://weu.codesigning.azure.net/',
        '-c.win.azureSignOptions.codeSigningAccountName=sentinel-signing-account',
        '-c.win.azureSignOptions.certificateProfileName=sentinel-profile',
        // publisherName is what electron-builder writes into app-update.yml, so the
        // installed app rejects updates signed by anyone else.
        '-c.win.azureSignOptions.publisherName=CN=Sentinel Publisher B.V., O=Sentinel Publisher B.V., L=Utrecht, C=NL',
    ]);
});

test('a partly configured signing setup fails instead of silently shipping unsigned', () => {
    for (const name of Object.keys(SIGNING_VARIABLES)) {
        const partial: Record<string, string> = { ...FULL };
        delete partial[name];
        assert.throws(() => signingArgs(partial), new RegExp(name), name);
    }
});

test('the endpoint must be an Artifact Signing HTTPS endpoint, and names must be plain', () => {
    assert.throws(() => signingArgs({ ...FULL, AZURE_SIGNING_ENDPOINT: 'http://weu.codesigning.azure.net/' }), /AZURE_SIGNING_ENDPOINT/);
    assert.throws(() => signingArgs({ ...FULL, AZURE_SIGNING_ENDPOINT: 'https://weu.codesigning.azure.net.example.invalid/' }), /AZURE_SIGNING_ENDPOINT/);
    assert.throws(() => signingArgs({ ...FULL, AZURE_SIGNING_ACCOUNT: "acct'; Remove-Item x" }), /AZURE_SIGNING_ACCOUNT/);
    assert.throws(() => signingArgs({ ...FULL, AZURE_SIGNING_PROFILE: 'a b' }), /AZURE_SIGNING_PROFILE/);
});

test('pnpm run dist builds through the signing wrapper, never by calling electron-builder directly', () => {
    assert.match(packageJson.scripts.dist, /node scripts\/build-installer\.js/);
    assert.doesNotMatch(packageJson.scripts.dist, /electron-builder --win/);
    // `signAndEditExecutable: false` would quietly turn electron-builder's signing off.
    assert.equal((packageJson.build.win as Record<string, unknown>).signAndEditExecutable, undefined);
});

test('the publish workflow signs with OIDC under the desktop-signing environment and verifies the result', () => {
    assert.match(publishWorkflow, /environment: \$\{\{ .*'desktop-signing'/);
    assert.match(publishWorkflow, /id-token: write/);
    for (const name of [...Object.keys(SIGNING_VARIABLES), 'AZURE_SIGNING_CLIENT_ID', 'AZURE_SIGNING_TENANT_ID', 'AZURE_SIGNING_SUBSCRIPTION_ID']) {
        assert.ok(publishWorkflow.includes(`vars.${name}`), `workflow reads vars.${name}`);
    }
    // A client secret is never used: the signing identity is federated (OIDC).
    assert.doesNotMatch(publishWorkflow, /AZURE_SIGNING_CLIENT_SECRET|client-secret/);
    assert.doesNotMatch(publishWorkflow, /secrets\.AZURE_CLIENT_ID/);
    assert.match(publishWorkflow, /Get-AuthenticodeSignature/);
    // Signing happens before the installer and latest.yml are uploaded or attested.
    const build = publishWorkflow.indexOf('run: pnpm run dist');
    const verify = publishWorkflow.indexOf('Get-AuthenticodeSignature');
    const upload = publishWorkflow.indexOf('Upload installer as workflow artifact');
    assert.ok(build > 0 && build < verify && verify < upload, 'build, then verify, then upload');
});
