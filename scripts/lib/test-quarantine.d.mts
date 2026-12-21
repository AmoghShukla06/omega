// Types for test-quarantine.mjs (plain JavaScript so the vitest configs load it without a build).
export type QuarantineEnvironment = "github-actions";
export interface QuarantineEntry {
  readonly package: string;
  readonly file: string;
  readonly reason: string;
  readonly owner: string;
  readonly issue: string;
  readonly reviewBy?: string;
  readonly tests?: readonly string[];
  readonly platforms?: readonly NodeJS.Platform[];
  readonly environments?: readonly QuarantineEnvironment[];
  readonly flaky?: boolean;
}
export declare const REPO_ROOT: string;
export declare const QUARANTINE_PATH: string;
export declare const QUARANTINE_SETUP_PATH: string;
export declare const QUARANTINE_ENV: "OMEGA_TEST_QUARANTINED";
export declare const QUARANTINE_EXCLUDE_ENV: "OMEGA_TEST_QUARANTINED_EXCLUDE";
export declare function readQuarantine(path?: string): QuarantineEntry[];
export declare function isEntryActive(
  entry: QuarantineEntry,
  platform?: NodeJS.Platform,
  env?: NodeJS.ProcessEnv,
): boolean;
export declare function packageKey(packageDir: string, root?: string): string;
export declare function testDir(packageDir: string): string;
export declare function quarantinedGlobs(
  packageDir: string,
  entries?: readonly QuarantineEntry[],
  root?: string,
  platform?: NodeJS.Platform,
  options?: {
    readonly includeTestLevel?: boolean;
    readonly excludedFiles?: readonly string[];
    readonly env?: NodeJS.ProcessEnv;
  },
): string[];
export declare function withQuarantine<
  T extends { test?: { include?: string[]; exclude?: string[]; setupFiles?: string | string[] } },
>(
  configUrl: string,
  config: T,
  options?: {
    readonly env?: NodeJS.ProcessEnv;
    readonly entries?: readonly QuarantineEntry[];
    readonly root?: string;
    readonly setupFile?: string;
  },
): T;
