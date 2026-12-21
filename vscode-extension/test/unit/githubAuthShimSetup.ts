/**
 * Gives the shared `vscode` shim an `authentication` namespace whose `getSession` a test can swap.
 * Import it before any module that imports `vscode`: compiled `import * as vscode` binds the
 * namespace's keys at import time, so one added afterwards is never seen by that module.
 */
// `import =` gives the shim's own exports object; `import * as` would give tslib's copy of it.
import vscode = require('vscode');

type AuthStub = { getSession: (...args: unknown[]) => Promise<unknown> };
const api = vscode as unknown as { authentication?: AuthStub };
api.authentication ??= { getSession: async () => undefined };

export const authStub: AuthStub = api.authentication;
