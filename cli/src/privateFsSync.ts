/**
 * Synchronous owner-only file helpers for the CLI (DA-01). The async versions and the reasoning
 * live in `src/utils/privateFs.ts`; these share its modes. Kept out of `src/` because blocking fs
 * calls are linted out of the code the extension host runs.
 */
import * as fs from 'fs';
import { PRIVATE_DIR_MODE, PRIVATE_FILE_MODE, hasPosixModes } from '../../src/utils/privateFs';

/** Create `dir` (and missing parents) `0o700`; directories that already exist keep their mode. */
export function mkdirPrivateSync(dir: string): void {
	fs.mkdirSync(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
}

/** Write `content` to `tempPath` as `0o600` (narrowing a leftover file), ready to rename into place. */
export function writePrivateTempFileSync(tempPath: string, content: string): void {
	fs.writeFileSync(tempPath, content, { encoding: 'utf8', mode: PRIVATE_FILE_MODE });
	if (hasPosixModes()) { fs.chmodSync(tempPath, PRIVATE_FILE_MODE); }
}
