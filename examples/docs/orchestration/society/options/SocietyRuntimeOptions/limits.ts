// SocietyRuntimeOptions: termination (TerminationPolicy), getWorkBlockReason and signal. Each run
// trips one limit; main returns how the run ended.
import { setTimeout as sleep } from "node:timers/promises";
import {
  getAbortedSocietyRunResult,
  runSociety,
  type SocietyRuntimeOptions
} from "@omega/core";
import { base, CANDIDATES, GOAL, runs, work } from "../crew.ts";

async function ending(options: Partial<SocietyRuntimeOptions>) {
  const policy = { societyId: "limits" };
  const result = await runSociety(GOAL, CANDIDATES, policy, { ...base(), ...options });
  return { status: result.status, terminatedBy: result.terminatedBy ?? "-", runs: runs(result) };
}

export async function main() {
  const slowResearch: SocietyRuntimeOptions["workerExecutor"] = async ({ subtaskId, signal }) => {
    if (subtaskId === "research") await sleep(2_000, undefined, { signal });
    return `finished ${subtaskId}`;
  };
  let researched = false;
  const controller = new AbortController();

  const out = {
    maxRounds: await ending({ termination: { maxRounds: 1 } }), // (1)
    maxSubtaskRuns: await ending({ termination: { maxSubtaskRuns: 1 } }),
    maxMessages: await ending({ termination: { maxMessages: 1 } }),
    perSubtaskMs: await ending({ termination: { perSubtaskMs: 50 }, workerExecutor: slowResearch }),
    // Give planning room so the deadline stops the research in progress.
    maxWallClockMs: await ending({
      termination: { maxWallClockMs: 1_000 },
      workerExecutor: slowResearch
    }),
    maxStallRounds: await ending({
      termination: { maxStallRounds: 1 },
      workerExecutor: async () => { throw new Error("search index offline"); } // (2)
    }),
    blocked: await ending({
      workerExecutor: async (input) => {
        researched = true;
        return work(input);
      },
      getWorkBlockReason: () => (researched ? "desk closed" : undefined) // (3)
    }),
    aborted: ""
  };
  try {
    await runSociety(GOAL, CANDIDATES, { societyId: "limits" }, {
      ...base(),
      signal: controller.signal,
      workerExecutor: async ({ subtaskId }) => {
        controller.abort(); // (4)
        return `finished ${subtaskId}`;
      }
    });
  } catch (error) {
    const snapshot = getAbortedSocietyRunResult(error, "limits");
    out.aborted = `${(error as Error).name}; snapshot ${snapshot?.status}`;
  }
  return out;
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
