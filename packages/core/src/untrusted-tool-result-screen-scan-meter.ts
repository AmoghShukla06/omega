/**
 * The metered scans of the injection screen's secret read (internal to `@omega/core`, not exported from the package
 * index).
 *
 * Both secret reads that `neutralise` in untrusted-tool-result-screen.ts runs on a string scan through this module:
 * HEAD's `secretRegions` calls {@link scanSecretsAndPii} (the live `@omega/memory` detectors), and the frozen c24b2111
 * read in untrusted-tool-result-screen-base-floor.ts calls {@link meteredBaseFloorScan} (c24b2111's detectors, frozen in
 * untrusted-tool-result-screen-base-floor-detectors.ts). Outside {@link meteredRead} each is its scan as is. Inside, each
 * call of either is charged its characters against the read's budget and checked against the read's deadline
 * ({@link clockMs}), and a call past either throws {@link SecretReadBoundExceeded} before it scans, so a read that asks
 * for more than its bound stops at the bound.
 */
import { scanSecretsAndPii as scanAll } from "@omega/memory/guards";
import { scanBaseFloorDetectors } from "./untrusted-tool-result-screen-base-floor-detectors.js";

/** Thrown by {@link scanSecretsAndPii} inside {@link meteredRead} when a call would pass the read's budget or deadline. */
export class SecretReadBoundExceeded extends Error {
  constructor(reason: string) {
    super(`secret read past its bound: ${reason}`);
    this.name = "SecretReadBoundExceeded";
  }
}

interface Meter {
  readonly budget: number;
  readonly longest: number;
  readonly deadline: number;
  chars: number;
}

let meter: Meter | undefined;

/** The clock of the deadline: milliseconds of the wall clock (`Date#getTime`); a deadline is a time on it. */
export function clockMs(): number {
  return new Date().getTime();
}

/** Charges a scan of `text` to the read in progress, when there is one; throws when the call would pass a limit. */
function charge(text: string): void {
  if (meter !== undefined) {
    if (text.length > meter.longest) throw new SecretReadBoundExceeded(`a call of ${text.length} characters`);
    meter.chars += text.length;
    if (meter.chars > meter.budget) throw new SecretReadBoundExceeded(`${meter.chars} characters`);
    if (clockMs() > meter.deadline) throw new SecretReadBoundExceeded("the deadline");
  }
}

/** `scanSecretsAndPii` of `@omega/memory/guards`, charged to the read in progress when there is one (see {@link meteredRead}). */
export function scanSecretsAndPii(text: string): ReturnType<typeof scanAll> {
  charge(text);
  return scanAll(text);
}

/**
 * `scanBaseFloorDetectors` of untrusted-tool-result-screen-base-floor-detectors.ts (c24b2111's detectors, frozen), charged
 * to the read in progress when there is one, exactly as {@link scanSecretsAndPii} is (see {@link meteredRead}).
 */
export function meteredBaseFloorScan(text: string): ReturnType<typeof scanBaseFloorDetectors> {
  charge(text);
  return scanBaseFloorDetectors(text);
}

/**
 * `read()` with every scan call of this module charged to it: at most `longest` characters a call, at most
 * `budget` characters in all, none after `deadline` (a {@link clockMs} value). Throws what `read` throws, and
 * {@link SecretReadBoundExceeded} when a call passes a limit or `read` returns after `deadline`.
 */
export function meteredRead<T>(limits: { readonly budget: number; readonly longest: number; readonly deadline: number }, read: () => T): T {
  const outer = meter;
  meter = { budget: limits.budget, longest: limits.longest, deadline: limits.deadline, chars: 0 };
  try {
    const result = read();
    if (clockMs() > limits.deadline) throw new SecretReadBoundExceeded("the deadline");
    return result;
  } finally {
    meter = outer;
  }
}
