/**
 * What the model calls of one chat turn used, until something reports it: each finished run says what it used, and a run
 * that failed or was stopped says nothing although its answered calls were billed. This keeps those calls, so the
 * session counts every one of them once.
 */
import type { ModelUsage } from "@omega/core";

/** The token counts of several calls or attempts added up; every other field is the first one's. Undefined for none. */
export function sumUsage([first, ...rest]: readonly ModelUsage[]): ModelUsage | undefined {
  if (first === undefined) return undefined;
  const usage: Record<string, unknown> = { ...first };
  for (const [key, value] of rest.flatMap((other) => Object.entries(other))) {
    if (typeof value === "number")
      usage[key] = (typeof usage[key] === "number" ? (usage[key] as number) : 0) + value;
  }
  return usage as ModelUsage;
}

export interface TurnSpend {
  /**
   * Makes one run of the turn. `answered` takes the usage of each answered call. The calls of a run that throws, or that
   * ends after the turn was stopped, go to the session here; those of a finished run wait for {@link TurnSpend.reported}.
   */
  run<T>(start: (answered: (usage: ModelUsage | undefined) => void) => Promise<T>): Promise<T>;
  /** The session has counted what the turn's finished runs report. */
  reported(): void;
  /** The turn ends without that: count the calls nobody reported. */
  stop(): void;
}

export function createTurnSpend(count: (usage: ModelUsage | undefined) => void): TurnSpend {
  let waiting: ModelUsage[][] = [];
  let stopped = false;
  return {
    async run(start) {
      const calls: ModelUsage[] = [];
      waiting.push(calls);
      let finished = false;
      try {
        const output = await start((usage) => {
          if (usage !== undefined) calls.push(usage);
        });
        finished = true;
        return output;
      } finally {
        if (!finished || stopped) count(sumUsage(calls.splice(0)));
      }
    },
    reported() {
      waiting = [];
    },
    stop() {
      stopped = true;
      count(sumUsage(waiting.flatMap((calls) => calls.splice(0))));
    },
  };
}
