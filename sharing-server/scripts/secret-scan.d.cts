// Types for secret-scan.cjs, so src/test/secretScan.test.ts can import it.
export interface SecretFinding { file: string; finding: string }
export function findSecrets(text: string): string[];
export function findBakedSecretVars(text: string): string[];
export function scanRootfs(root: string): { findings: SecretFinding[]; files: number };
export function scanImageMetadata(file: string): SecretFinding[];
export function main(argv: string[]): number;
