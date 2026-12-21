// The society a profile runs, on record. How many members of a "flat" society may work at the same time is part of the
// society declaration that each member's composition record hashes, and of the one `bench run` writes into run.json and
// onto every attempt record (cli.test.ts, bench-core.test.ts), so two runs that differ only in it never look the same.
// Unset, it is recorded as 1, the default that ran, and says so. A profile with no society, or a "verified" one,
// declares exactly what it always has, so their compositions do not move. Only core's society engine is replaced here,
// by one that runs a single member; the member runs through the harness's own single-agent runner on a scripted model.

import { describe, expect, it, vi } from "vitest";
import type { ModelProvider, OmegaExecutionCompositionAttestation } from "@omega/core";
import type { AgentTaskResult } from "./contract.js";
import type { HarnessProfile } from "./profiles.js";

vi.mock("@omega/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@omega/core")>();
  return {
    ...actual,
    // One member, as core's engine runs a plan of one subtask.
    runSociety: vi.fn(async (_goal: string, _candidates: unknown, _policy: unknown, options: {
      readonly workerExecutor: (input: Record<string, unknown>) => Promise<string>;
    }) => ({
      mergedArtifact: await options.workerExecutor({
        subtaskId: "answer",
        objective: "Answer the question.",
        assignee: "harness:researcher",
        societyId: "harness-society-declared",
        meshInbox: "",
        context: { dependencyContext: "" }
      }),
      trace: { events: [] }, status: "completed"
    }))
  };
});

// Imported after the mock, so the harness's society route reaches the one-member engine above.
const { createHarnessAgent } = await import("./create-harness-agent.js");
const { fullProfile, harnessSocietyDeclaration, leanProfile, societyProfile } = await import("./profiles.js");
const { runSociety } = await import("@omega/core");

const answers: ModelProvider = {
  id: "scripted-answer",
  supports: ["text"],
  async generate() {
    return { content: "Done." };
  }
};

const FLAT = { mechanism: "harness-orchestrated/v1", mode: "flat", maxPeerRounds: null } as const;

describe("harnessSocietyDeclaration", () => {
  it("states how many members of a flat society may work at the same time: the profile's value, or 1 as the default", () => {
    // The society profile sets 3 itself; a society that sets none is recorded as 1, the default that runs.
    // The society profile's three members at once integrate verifier-only by default, and the record says so.
    expect(harnessSocietyDeclaration(societyProfile()))
      .toStrictEqual({ ...FLAT, maxConcurrentSubtasks: 3, maxConcurrentSubtasksSource: "profile", integratorMode: "verifier-only" });
    expect(harnessSocietyDeclaration(societyProfile({ society: {} })))
      .toStrictEqual({ ...FLAT, maxPeerRounds: null, maxConcurrentSubtasks: 1, maxConcurrentSubtasksSource: "default" });
    expect(harnessSocietyDeclaration(societyProfile({ society: { maxPeerRounds: 1, maxConcurrentSubtasks: 3 } })))
      .toStrictEqual({ ...FLAT, maxConcurrentSubtasks: 3, maxConcurrentSubtasksSource: "profile", integratorMode: "verifier-only" });
    // Set to "rewrite", it declares what it always has.
    expect(harnessSocietyDeclaration(societyProfile({ society: { maxConcurrentSubtasks: 3, integratorMode: "rewrite" } })))
      .toStrictEqual({ ...FLAT, maxConcurrentSubtasks: 3, maxConcurrentSubtasksSource: "profile" });
    // Set to 1, it runs as the default does, and the record says the profile set it.
    expect(harnessSocietyDeclaration(societyProfile({ society: { maxPeerRounds: 1, maxConcurrentSubtasks: 1 } })))
      .toStrictEqual({ ...FLAT, maxConcurrentSubtasks: 1, maxConcurrentSubtasksSource: "profile" });
  });

  it("declares exactly what it always has for a profile with no society, and for a verified one", () => {
    expect(harnessSocietyDeclaration(fullProfile()))
      .toStrictEqual({ mechanism: "harness-orchestrated/v1", mode: "off", maxPeerRounds: null });
    // "verified" runs its nodes one at a time and never reads maxConcurrentSubtasks.
    expect(harnessSocietyDeclaration(leanProfile({ society: { mode: "verified", maxConcurrentSubtasks: 3 } })))
      .toStrictEqual({ mechanism: "harness-orchestrated/v1", mode: "verified", maxPeerRounds: null });
  });
});

describe("a flat society's declaration in its members' composition records", () => {
  const flat = (society: Exclude<HarnessProfile["society"], false>): HarnessProfile =>
    ({ ...leanProfile(), id: "society-declared", society });

  async function societyDeclarationHash(profile: HarnessProfile, taskId: string): Promise<string> {
    const result: AgentTaskResult = await createHarnessAgent({ profile, provider: answers, sandboxKind: "local" }).runTask({ taskId, goal: "Answer the question." });
    expect(result.status, result.error).toBe("completed");
    const [member, ...others] = result.societyMemberExecutionCompositionAttestations ?? [];
    expect(others).toEqual([]);
    expect(member?.canonicality).toBe("canonical");
    return (member as Extract<OmegaExecutionCompositionAttestation, { canonicality: "canonical" }>).composition.society.declarationHash;
  }

  it("differs between two runs that differ only in maxConcurrentSubtasks, and not between two with the same", async () => {
    const unset = await societyDeclarationHash(flat({}), "declared-unset");
    const three = await societyDeclarationHash(flat({ maxConcurrentSubtasks: 3 }), "declared-three");
    const threeAgain = await societyDeclarationHash(flat({ maxConcurrentSubtasks: 3 }), "declared-three-again");
    expect(three).not.toBe(unset);
    expect(threeAgain).toBe(three);
  }, 60_000);

  it("a maxConcurrentSubtasks above 32 never reaches the society: runTask rejects with a RangeError that says the range", async () => {
    vi.mocked(runSociety).mockClear();
    const error = await createHarnessAgent({ profile: flat({ maxConcurrentSubtasks: 33 }), provider: answers, sandboxKind: "local" })
      .runTask({ taskId: "declared-33", goal: "Answer the question." })
      .then(() => undefined, (thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(RangeError);
    expect((error as Error).message).toBe("maxConcurrentSubtasks must be an integer between 1 and 32, got 33.");
    expect(runSociety).not.toHaveBeenCalled();
  }, 30_000);
});
