/**
 * delegate-society-tool.test.ts — omega-delegate-society/v0
 *
 * FALSIFIABLE PROOF (zero-spend, mock providers, injected clock/idGen):
 *
 * The tool is a DEEP wiring of the recursive holonic executor `runSocietyTree`,
 * NOT a thin seam. These tests prove DEPTH:
 *
 *  1. RECURSION FIRED — totalNodes >= 2 (root + a real sub-society) AND the
 *     'agent.society.expanded' event was emitted. This is the KEY assertion: a
 *     flat seam can NEVER produce totalNodes >= 2.
 *  2. MEMBERS RAN — the recorded worker provider's generate() was invoked AND
 *     mergedArtifact reflects the recorded member output.
 *  3. ROLL-UP — rootResult subResults rolled up (subSocietyCount >= 1).
 *  4. TOOL SHAPE — name, required input, annotations.readOnly === false.
 *  5. FAIL-CLOSED — empty task ⇒ ok:false, engine NOT called.
 *  6. FAIL-SOFT — a workerProvider that throws ⇒ execute returns ok:false, no throw.
 *  7. DETERMINISM — identical inputs + injected clock/idGen ⇒ identical tree shape.
 *
 * HOW RECURSION IS MADE TO FIRE (reported honestly):
 *   A host verifier rejects the first root artifact and accepts the independent
 *   helper plus final merge. This exercises actual struggle-driven repair without
 *   using the candidate pool to manufacture an overlapping Overflow charter.
 *   The seven requested roles remain a valid explicit roster, not a growth trigger.
 */

import { describe, it, expect } from "vitest";

import {
  createDelegateSocietyTool,
  DELEGATE_SOCIETY_TRACE_RESULT_KIND,
  OMEGA_DELEGATE_SOCIETY_PROTOCOL,
  DELEGATE_SOCIETY_TOOL_NAME,
  type DelegateSocietyOptions,
} from "./delegate-society-tool.js";

import {
  createMockDecompositionProvider,
  createRecordedWorkerProvider,
} from "./society-runtime.js";
import { createMockEmergenceProvider } from "./testing/mock-emergence.js";

import type {
  SocietyNodeLifecycleInput,
  SocietyNodeTerminalLifecycleInput,
  SocietyMemberTaskLifecycleInput,
  SocietyMemberTaskTerminalLifecycleInput,
  SocietyTreeStreamEvent,
} from "./society-tree.js";
import type { ModelProvider, JsonObject, JsonValue, ToolExecutionContext } from "./types.js";

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

const CTX = {} as unknown as ToolExecutionContext;

function asRecord(v: JsonValue): Record<string, JsonValue> {
  expect(typeof v === "object" && v !== null && !Array.isArray(v)).toBe(true);
  return v as Record<string, JsonValue>;
}

function makeClock(startMs = 1_700_000_000_000): () => number {
  return () => startMs;
}

function makeIdGen(prefix = "del"): () => string {
  let seq = 0;
  return () => `${prefix}-${++seq}`;
}

/**
 * A decomposition that yields TWO independent subtasks so the society has real
 * member work (and so a sub-society also has work to roll up).
 */
function makeDecomposition(): ModelProvider {
  return createMockDecompositionProvider([
    {
      id: "subtask-1",
      objective: "research the problem",
      role: "researcher",
      dependsOn: [],
      successCriterion: "research done",
    },
    {
      id: "subtask-2",
      objective: "implement the solution",
      role: "implementer",
      dependsOn: [],
      successCriterion: "implementation done",
    },
  ]);
}

/** A recorded worker with distinctive artifacts proving that member output rolls up. */
function makeRecordedWorker(): ModelProvider {
  return createRecordedWorkerProvider([
    {
      subtaskId: "subtask-1",
      response: "MEMBER-RAN build auth module — research artifact",
    },
    {
      subtaskId: "subtask-2",
      response: "MEMBER-RAN build auth module — implementation artifact",
    },
  ]);
}

/** A composite task whose success tokens are echoed by the recorded worker. */
const COMPOSITE_TASK = "build auth module";
const SPECIALIST_ROLES = ["manager", "researcher", "implementer", "critic", "planner", "tester", "reviewer"];

function makeOptions(
  overrides: Partial<DelegateSocietyOptions> = {}
): DelegateSocietyOptions {
  return {
    workerProvider: makeRecordedWorker(),
    emergenceProvider: createMockEmergenceProvider(),
    decompositionProvider: makeDecomposition(),
    assignmentPolicy: "contract-net",
    maxPeerRounds: 1,
    clock: makeClock(),
    idGen: makeIdGen(),
    ...overrides,
  };
}

/** Deterministic independent review requires one successful repair before each root can pass. */
function makeRecursiveOptions(overrides: Partial<DelegateSocietyOptions> = {}): DelegateSocietyOptions {
  const rootChecks = new Map<string, number>();
  return makeOptions({
    verifyNode: async ({ goal, nodeId }) => {
      if (goal !== COMPOSITE_TASK) return { ok: true };
      const checks = (rootChecks.get(nodeId) ?? 0) + 1;
      rootChecks.set(nodeId, checks);
      return checks % 2 === 0
        ? { ok: true }
        : { ok: false, reason: "Root output requires independent repair before acceptance." };
    },
    ...overrides,
  });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("delegate-society-tool", () => {
  // -------------------------------------------------------------------------
  // 4. tool shape
  // -------------------------------------------------------------------------
  it("tool-shape: name, required input, annotations.readOnly === false", () => {
    const tool = createDelegateSocietyTool(makeOptions());

    expect(tool.name).toBe("delegate_to_society");
    expect(tool.name).toBe(DELEGATE_SOCIETY_TOOL_NAME);
    expect(OMEGA_DELEGATE_SOCIETY_PROTOCOL).toBe("omega-delegate-society/v0");

    const schema = tool.inputSchema as JsonObject;
    expect(schema["required"]).toEqual(["task"]);
    const props = schema["properties"] as JsonObject;
    expect(props["task"]).toBeDefined();
    expect(props["depth"]).toMatchObject({ type: "integer", minimum: 0, maximum: 3 });
    expect(props["roles"]).toMatchObject({ type: "array", minItems: 1, maxItems: 8 });
    expect(props["maxAgents"]).toMatchObject({ type: "integer", minimum: 2, maximum: 12 });

    // It RUNS sub-agents that may act → not read-only, high risk (asks at the default threshold).
    expect(tool.annotations?.readOnly).toBe(false);
    expect(tool.annotations?.risk).toBe("high");
    expect(tool.annotations?.title).toBe("Delegate to a society");
    expect(tool.annotations?.metadata).toMatchObject({
      maxDepth: 3,
      maxRoles: 8,
      maxConcurrentSubtasks: 1,
    });
    expect(tool.description).toContain("2+ independent workstreams");
    expect(tool.description).toContain("keep small or strictly sequential tasks local");
    expect(tool.description).toContain("root society");
    expect(tool.description).toContain("omit `roles`, `depth`, and `maxAgents`");
    // EMG-01: omitting roles gives the host's default roles, else roles proposed from the task; the standard roster
    // is only a fallback.
    expect((props["roles"] as JsonObject)["description"]).toContain(
      "Omit it and the society uses the host's default roles when the host set them; otherwise it proposes 2 to 5 roles from the task");
    expect((props["depth"] as JsonObject)["description"]).toContain("Omit unless");
    expect((props["maxAgents"] as JsonObject)["description"]).toContain("Omit unless");
  });

  it("maxAgents: dynamic-membership cap is clamped and the run still completes", async () => {
    const tool = createDelegateSocietyTool(makeOptions());

    // Over/under/fractional caps are bounded, never a dead turn; the engine's survival selection
    // owns the actual resizing — this proves the model-facing lever is accepted end to end.
    await expect(tool.execute({ task: COMPOSITE_TASK, maxAgents: 50 } as JsonObject, CTX)).resolves.toMatchObject({
      ok: true,
    });
    await expect(tool.execute({ task: COMPOSITE_TASK, maxAgents: 1 } as JsonObject, CTX)).resolves.toMatchObject({
      ok: true,
    });
    await expect(tool.execute({ task: COMPOSITE_TASK, maxAgents: 6.9 } as JsonObject, CTX)).resolves.toMatchObject({
      ok: true,
    });
  });

  it("clamps model-controlled depth into bounds and fails closed on roster overflow", async () => {
    const tool = createDelegateSocietyTool(makeOptions());

    // Over-eager or fractional depth is bounded, never a dead turn.
    await expect(tool.execute({ task: COMPOSITE_TASK, depth: 4 } as JsonObject, CTX)).resolves.toMatchObject({
      ok: true,
    });
    await expect(tool.execute({ task: COMPOSITE_TASK, depth: 2.7 } as JsonObject, CTX)).resolves.toMatchObject({
      ok: true,
    });
    await expect(tool.execute({
      task: COMPOSITE_TASK,
      roles: Array.from({ length: 9 }, (_, index) => `role-${index}`),
    } as JsonObject, CTX)).resolves.toMatchObject({
      ok: false,
      message: expect.stringContaining("'roles' must contain 1-8"),
    });
  });

  it("default roster remains four requested roles without forced expansion", async () => {
    const tool = createDelegateSocietyTool(makeOptions({ includeReplayEvents: true }));
    const out = asRecord(
      await tool.execute({ task: COMPOSITE_TASK, depth: 2 } as JsonObject, CTX)
    );

    expect(out["totalNodes"]).toBe(1);
    expect(out["subSocietyCount"]).toBe(0);
    expect(String(out["summary"])).toContain("society of 4 members");
    expect(out["completedMemberCount"] as number).toBeGreaterThanOrEqual(1);
    expect((out["completedMemberResults"] as JsonValue[]).length).toBe(out["completedMemberCount"]);
    expect(typeof out["runId"]).toBe("string");
    const events = out["events"] as JsonObject[];
    expect(events.length).toBeGreaterThan(0);
    expect(events.every((event) => event["runId"] === out["runId"])).toBe(true);
    expect(events.map((event) => event["sequence"])).toEqual(
      events.map((_, index) => index)
    );
    expect(out["resultMeta"]).toEqual({
      protocol: OMEGA_DELEGATE_SOCIETY_PROTOCOL,
      kind: DELEGATE_SOCIETY_TRACE_RESULT_KIND,
      runId: out["runId"],
      eventCount: events.length,
      totalNodes: out["totalNodes"],
      maxDepthReached: out["maxDepthReached"],
      subSocietyCount: out["subSocietyCount"],
    });
    expect(Buffer.byteLength(JSON.stringify(out["resultMeta"]), "utf8")).toBeLessThan(1024);
  });

  it("preserves non-coding domains and requests multiple independent subtasks", async () => {
    const delegate = makeDecomposition();
    let decompositionPrompt = "";
    const decompositionProvider: ModelProvider = {
      ...delegate,
      async generate(request) {
        decompositionPrompt = JSON.stringify(request);
        return delegate.generate(request);
      },
    };
    const tool = createDelegateSocietyTool(makeOptions({ decompositionProvider }));

    await tool.execute({ task: "choose a repair cafe intake format", depth: 0 } as JsonObject, CTX);

    expect(decompositionPrompt).toContain("Society goal: choose a repair cafe intake format");
    expect(decompositionPrompt).toContain("at least two independently executable subtasks");
    expect(decompositionPrompt).toContain("do not rewrite non-coding work as an implementation task");
    expect(decompositionPrompt).not.toContain("Build and implement");
  });

  it("keeps explicit society delegation multi-member when decomposition returns single, and says the lanes were substituted", async () => {
    const singleDecomposition: ModelProvider = {
      id: "single-decomposition",
      supports: ["text"] as const,
      async generate() {
        return { content: JSON.stringify({ mode: "single" }) };
      },
    };
    const tool = createDelegateSocietyTool(makeOptions({ decompositionProvider: singleDecomposition }));

    const out = asRecord(
      await tool.execute({ task: "choose a repair cafe intake format", depth: 0 } as JsonObject, CTX)
    );

    // The fallback lanes still run on several members, but they are the runtime's own lanes, not a
    // plan: the answer says so and the delegation is not reported as a success.
    expect(out["ok"]).toBe(false);
    expect(out["planSubstituted"]).toBe(true);
    expect(String(out["answerConstraint"])).toContain("the runtime ran its own fallback lanes");
    expect(out["completedMemberCount"] as number).toBeGreaterThanOrEqual(2);
    expect((out["completedMemberResults"] as JsonValue[]).length).toBeGreaterThanOrEqual(2);
  });

  // -------------------------------------------------------------------------
  // 1. RECURSION  — THE KEY ASSERTION
  // -------------------------------------------------------------------------
  it("recursion: a real sub-society spins (totalNodes >= 2 with expansion)", async () => {
    const tool = createDelegateSocietyTool(makeRecursiveOptions());

    const out = asRecord(
      await tool.execute({ task: COMPOSITE_TASK, depth: 2, roles: SPECIALIST_ROLES } as JsonObject, CTX)
    );

    expect(out["ok"]).toBe(true);

    // KEY PROOF OF DEEP RECURSION: more than one node ran (root + >=1 sub-society).
    // A flat seam over weightedFusion can NEVER produce totalNodes >= 2.
    expect(out["totalNodes"] as number).toBeGreaterThanOrEqual(2);

    // The tree actually descended a level (a sub-society was spawned and KEPT).
    expect(out["maxDepthReached"] as number).toBeGreaterThanOrEqual(1);

    // And the summary records that a sub-society was expanded (trace-derived).
    expect(String(out["summary"])).toMatch(/expanded [1-9]/);
  });

  // -------------------------------------------------------------------------
  // 2. MEMBERS RAN
  // -------------------------------------------------------------------------
  it("members-ran: the worker provider executes and its output rolls up", async () => {
    let workerCalls = 0;
    const spyWorker: ModelProvider = {
      id: "spy-worker",
      supports: ["text"] as const,
      async generate(req) {
        workerCalls += 1;
        const first = req.messages[0];
        const text = typeof first?.content === "string" ? first.content : "";
        // Echo the success-criteria tokens so the sub-society succeeds + retains,
        // plus a distinctive marker proving THIS provider produced the artifact.
        const id = text.includes("subtask-2") ? "subtask-2" : "subtask-1";
        return { content: `SPY-MEMBER-RAN build auth module — ${id}` };
      },
    };

    const tool = createDelegateSocietyTool(makeRecursiveOptions({ workerProvider: spyWorker }));

    const out = asRecord(
      await tool.execute({ task: COMPOSITE_TASK, depth: 2, roles: SPECIALIST_ROLES } as JsonObject, CTX)
    );

    expect(out["ok"]).toBe(true);

    // The members ACTUALLY RAN (the injected provider was invoked).
    expect(workerCalls).toBeGreaterThan(0);

    // The merged artifact is non-empty AND reflects the member's recorded output.
    const merged = String(out["mergedArtifact"]);
    expect(merged.length).toBeGreaterThan(0);
    expect(merged).toContain("SPY-MEMBER-RAN");
    expect(out["completedMemberCount"] as number).toBeGreaterThanOrEqual(1);
  });

  // -------------------------------------------------------------------------
  // 3. ROLL-UP
  // -------------------------------------------------------------------------
  it("roll-up: sub-society results roll up (subSocietyCount >= 1)", async () => {
    const tool = createDelegateSocietyTool(makeRecursiveOptions());

    const out = asRecord(
      await tool.execute({ task: COMPOSITE_TASK, depth: 2, roles: SPECIALIST_ROLES } as JsonObject, CTX)
    );

    expect(out["ok"]).toBe(true);
    // A sub-society spawned, ran, and rolled its NodeResult up into the root.
    expect(out["subSocietyCount"] as number).toBeGreaterThanOrEqual(1);
    expect(String(out["summary"])).toMatch(/rolled up [1-9]/);
  });

  // -------------------------------------------------------------------------
  // 5. FAIL-CLOSED
  // -------------------------------------------------------------------------
  it("fail-closed: empty task ⇒ ok:false and the engine is NOT invoked", async () => {
    // A worker that records whether it was ever asked to run — for an empty
    // task it must NEVER run (no society is spun).
    let workerCalls = 0;
    const tripWorker: ModelProvider = {
      id: "trip-worker",
      supports: ["text"] as const,
      async generate() {
        workerCalls += 1;
        return { content: "should-not-run" };
      },
    };

    const tool = createDelegateSocietyTool(makeOptions({ workerProvider: tripWorker }));

    const blank = asRecord(await tool.execute({ task: "   " } as JsonObject, CTX));
    expect(blank["ok"]).toBe(false);
    expect(String(blank["message"])).toContain("task");

    const missing = asRecord(await tool.execute({} as JsonObject, CTX));
    expect(missing["ok"]).toBe(false);

    // Proof the engine never spun: no member ever ran, no tree metrics surfaced.
    expect(workerCalls).toBe(0);
    expect(blank["totalNodes"]).toBeUndefined();
  });

  it("reports a terminated empty society run as failure instead of false success", async () => {
    const tool = createDelegateSocietyTool(makeOptions({
      termination: { maxWallClockMs: 0 },
    }));

    const out = asRecord(
      await tool.execute({ task: COMPOSITE_TASK, depth: 0 } as JsonObject, CTX)
    );

    expect(out["ok"]).toBe(false);
    expect(out["executionSucceeded"]).toBe(false);
    expect(String(out["terminationReason"])).toContain("maxWallClockMs");
    // A failed delegation still returns real member content. Without an explicit constraint next to
    // it, a model has been observed reporting that it "successfully coordinated the parallel
    // specialists" on a call that reported failure.
    expect(String(out["answerConstraint"])).toContain("did NOT succeed");
    expect(String(out["answerConstraint"])).toContain("advisory");
    // It must report the REAL verified/total split. Saying "everything is unverified" is its own
    // false claim once some members verify — measured runs had 4 of 6 verified while the delegation
    // still failed, because success requires every member.
    expect(String(out["answerConstraint"])).toMatch(/No member criterion was machine-verified\.|\d+ of \d+ member criteria were machine-verified/);
  });

  // -------------------------------------------------------------------------
  // 6. FAIL-SOFT
  // -------------------------------------------------------------------------
  it("fail-soft: a throwing engine path ⇒ ok:false, execute never throws", async () => {
    // runSocietyTree calls the injected idGen synchronously at the very top
    // (before any internal guard), so a throwing idGen is a genuine engine-level
    // throw that ESCAPES runSocietyTree. The tool must catch it and surface a
    // structured failure rather than letting it propagate out of execute.
    // (Worker/decomposition throws are caught INSIDE runSociety and never escape,
    // so this malformed-dependency path is the honest way to exercise fail-soft.)
    const throwingIdGen = (): string => {
      throw new Error("boom: idGen exploded");
    };

    const tool = createDelegateSocietyTool(makeOptions({ idGen: throwingIdGen }));

    let threw = false;
    let out: Record<string, JsonValue> | null = null;
    try {
      out = asRecord(
        await tool.execute({ task: COMPOSITE_TASK, depth: 2 } as JsonObject, CTX)
      );
    } catch {
      threw = true;
    }

    expect(threw).toBe(false);
    expect(out).not.toBeNull();
    expect(out?.["ok"]).toBe(false);
    expect(String(out?.["message"])).toContain("delegate_to_society failed:");
  });

  // -------------------------------------------------------------------------
  // 7. DETERMINISM
  // -------------------------------------------------------------------------
  it("determinism: identical inputs + injected clock/idGen ⇒ identical tree shape", async () => {
    async function run(): Promise<Record<string, JsonValue>> {
      const tool = createDelegateSocietyTool(
        makeOptions({ clock: makeClock(1_700_000_000_000), idGen: makeIdGen("fixed") })
      );
      return asRecord(
        await tool.execute({ task: COMPOSITE_TASK, depth: 2 } as JsonObject, CTX)
      );
    }

    const a = await run();
    const b = await run();

    expect(a["ok"]).toBe(true);
    expect(b["ok"]).toBe(true);
    expect(a["totalNodes"]).toBe(b["totalNodes"]);
    expect(a["maxDepthReached"]).toBe(b["maxDepthReached"]);
    expect(a["subSocietyCount"]).toBe(b["subSocietyCount"]);
  });

  // -------------------------------------------------------------------------
  // 8. PASS-THROUGH SEAMS (workerExecutor / mesh / onSocietyEvent / wave width)
  // -------------------------------------------------------------------------
  it("pass-through defaults: no new options ⇒ byte-identical output, no mesh key", async () => {
    async function run(): Promise<Record<string, JsonValue>> {
      const tool = createDelegateSocietyTool(
        makeOptions({ clock: makeClock(1_700_000_000_000), idGen: makeIdGen("base") })
      );
      return asRecord(
        await tool.execute({ task: COMPOSITE_TASK, depth: 2 } as JsonObject, CTX)
      );
    }

    const a = await run();
    const b = await run();

    // Byte-identical output when none of the new options are supplied.
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    expect(a["ok"]).toBe(true);
    expect(Object.keys(a)).not.toContain("mesh");
  });

  it("node lifecycle pass-through fails closed before a rejected child can execute", async () => {
    let childNodeId: string | undefined;
    let childProviderCalls = 0;
    const terminal: SocietyNodeTerminalLifecycleInput[] = [];
    const tool = createDelegateSocietyTool(makeRecursiveOptions({
      workerExecutor: async (input) => {
        if (input.societyId === childNodeId) childProviderCalls += 1;
        return "unexpected child artifact";
      },
      beforeNode: async (input) => {
        if (input.depth !== 1) return;
        childNodeId = input.nodeId;
        throw new Error("managed child append failed");
      },
      afterNode: async (input) => {
        terminal.push(input);
      },
    }));

    const out = asRecord(await tool.execute({
      task: COMPOSITE_TASK,
      depth: 2,
      roles: SPECIALIST_ROLES,
    } as JsonObject, CTX));

    expect(out["ok"]).toBe(false);
    expect(String(out["message"])).toContain("managed child append failed");
    expect(childNodeId).toBeDefined();
    expect(childProviderCalls).toBe(0);
    expect(terminal).toHaveLength(1);
    expect(terminal[0]).toMatchObject({
      depth: 0,
      outcome: "failed",
      evidenceSummary: "managed child append failed",
    });
  });

  it("member lifecycle pass-through fails closed before a rejected member can execute", async () => {
    let workerCalls = 0;
    let terminalCalls = 0;
    const tool = createDelegateSocietyTool(makeOptions({
      maxPeerRounds: 0,
      workerExecutor: async () => {
        workerCalls += 1;
        return "unexpected member artifact";
      },
      beforeMemberTask: async () => {
        throw new Error("managed member append failed");
      },
      afterMemberTask: async () => {
        terminalCalls += 1;
      },
    }));

    const out = asRecord(await tool.execute({
      task: COMPOSITE_TASK,
      depth: 0,
    } as JsonObject, CTX));

    expect(out["ok"]).toBe(false);
    expect(String(out["message"])).toContain("managed member append failed");
    expect(workerCalls).toBe(0);
    expect(terminalCalls).toBe(0);
  });

  it("propagates an outer abort signal to nested member execution", async () => {
    const controller = new AbortController();
    let resolveWorkerStarted: () => void = () => void 0;
    const workerStarted = new Promise<void>((resolve) => {
      resolveWorkerStarted = resolve;
    });
    let capturedSignal: AbortSignal | undefined;
    let workerCalls = 0;
    const terminals: SocietyMemberTaskTerminalLifecycleInput[] = [];
    const tool = createDelegateSocietyTool(makeOptions({
      signal: controller.signal,
      maxPeerRounds: 0,
      workerExecutor: async (input) => {
        workerCalls += 1;
        capturedSignal = input.signal;
        resolveWorkerStarted();
        return new Promise<never>((_, reject) => {
          const rejectForAbort = (): void => reject(input.signal?.reason ?? new Error("aborted"));
          if (input.signal?.aborted === true) rejectForAbort();
          else input.signal?.addEventListener("abort", rejectForAbort, { once: true });
        });
      },
      afterMemberTask: async (input) => {
        terminals.push(input);
      },
    }));

    const execution = tool.execute({
      task: COMPOSITE_TASK,
      depth: 0,
    } as JsonObject, CTX);
    await workerStarted;
    controller.abort(new Error("managed delegate canceled"));
    const out = asRecord(await execution);

    expect(out["ok"]).toBe(false);
    expect(String(out["message"])).toContain("managed delegate canceled");
    expect(capturedSignal).toBeDefined();
    expect(capturedSignal).not.toBe(controller.signal);
    expect(capturedSignal?.aborted).toBe(true);
    expect(capturedSignal?.reason).toBe(controller.signal.reason);
    expect(workerCalls).toBe(1);
    expect(terminals).toHaveLength(1);
    expect(terminals[0]?.outcome).toBe("canceled");
  });

  it("derives bounded retry-stable run and node identities from runtime callId", async () => {
    const configured = makeRecursiveOptions({ includeReplayEvents: true });
    const { idGen: _explicitIdGen, ...withoutExplicitIdentity } = configured;
    const attempts: SocietyNodeLifecycleInput[][] = [[], []];
    const memberAttempts: SocietyMemberTaskLifecycleInput[][] = [[], []];
    const memberTerminals: SocietyMemberTaskTerminalLifecycleInput[][] = [[], []];
    let attemptIndex = 0;
    const tool = createDelegateSocietyTool({
      ...withoutExplicitIdentity,
      beforeNode: async (input) => {
        attempts[attemptIndex]!.push(input);
      },
      beforeMemberTask: async (input) => {
        memberAttempts[attemptIndex]!.push(input);
      },
      afterMemberTask: async (input) => {
        memberTerminals[attemptIndex]!.push(input);
      },
    });
    const input = {
      task: COMPOSITE_TASK,
      depth: 2,
      roles: SPECIALIST_ROLES,
      callId: "runtime-call-retry-identity-1",
    } as JsonObject;

    const first = asRecord(await tool.execute(input, CTX));
    attemptIndex = 1;
    const retry = asRecord(await tool.execute(input, CTX));

    expect(first["ok"]).toBe(true);
    expect(retry["ok"]).toBe(true);
    expect(first["runId"]).toBe(retry["runId"]);
    expect(String(first["runId"])).toMatch(/^society-call-[a-f0-9]{32}$/);
    expect(String(first["runId"]).length).toBeLessThanOrEqual(64);
    expect(attempts[0].map((node) => node.nodeId)).toEqual(
      attempts[1].map((node) => node.nodeId)
    );
    expect(attempts[0].map((node) => node.runId)).toEqual(
      attempts[0].map(() => first["runId"])
    );
    expect(attempts[0][0]?.nodeId).toBe(`${String(first["runId"])}-node-1`);
    expect(memberAttempts[0].length).toBeGreaterThan(0);
    expect(memberAttempts[0].map((task) => task.taskId)).toEqual(
      memberAttempts[1].map((task) => task.taskId)
    );
    expect(memberAttempts[0].map((task) => task.runId)).toEqual(
      memberAttempts[0].map(() => first["runId"])
    );
    expect(memberAttempts[0].every((task) => task.taskId.startsWith(`${task.nodeId}:member-task:`))).toBe(true);
    expect(new Set(memberAttempts[0].map((task) => task.taskId)).size).toBe(memberAttempts[0].length);
    expect(memberTerminals[0].map((task) => task.taskId).sort()).toEqual(
      memberAttempts[0].map((task) => task.taskId).sort()
    );
    expect(memberTerminals[0].every((task) => task.outcome === "completed")).toBe(true);
    expect((first["events"] as JsonObject[]).map((event) => event["nodeId"])).toEqual(
      (retry["events"] as JsonObject[]).map((event) => event["nodeId"])
    );
  });

  it("workerExecutor pass-through: the injected executor runs subtasks instead of the text worker", async () => {
    const executorCalls: Array<{ subtaskId: string; assignee: string }> = [];
    let textWorkerCalls = 0;
    const spyWorker: ModelProvider = {
      id: "spy-worker",
      supports: ["text"] as const,
      async generate() {
        textWorkerCalls += 1;
        return { content: "TEXT-WORKER build auth module" };
      },
    };

    const tool = createDelegateSocietyTool(makeOptions({
      workerProvider: spyWorker,
      maxPeerRounds: 0,
      workerExecutor: async ({ subtaskId, assignee }) => {
        executorCalls.push({ subtaskId, assignee });
        // Echo the success tokens so the society's success check passes.
        return `EXECUTOR-RAN build auth module — ${subtaskId}`;
      },
    }));

    const out = asRecord(
      await tool.execute({ task: COMPOSITE_TASK, depth: 0 } as JsonObject, CTX)
    );

    expect(out["ok"]).toBe(true);
    // Every decomposed subtask went through the executor, not the runAgent worker.
    expect(new Set(executorCalls.map((c) => c.subtaskId))).toEqual(
      new Set(["subtask-1", "subtask-2"])
    );
    expect(executorCalls.every((c) => c.assignee.length > 0)).toBe(true);
    const merged = String(out["mergedArtifact"]);
    expect(merged).toContain("EXECUTOR-RAN");
    expect(merged).not.toContain("TEXT-WORKER");
    expect(textWorkerCalls).toBe(0);
  });

  it("mixed criterion receipts preserve advisory output without reporting aggregate success", async () => {
    const tool = createDelegateSocietyTool(makeOptions({
      maxPeerRounds: 0,
      workerExecutor: async ({ subtaskId }) => `ADVISORY-OUTPUT[${subtaskId}]`,
      workerCriterionVerifier: (input) => ({
        satisfied: input.subtaskId === "subtask-1",
        evidence: [{
          toolResultId: `tool-${input.subtaskId}`,
          toolName: "file_read",
          resultSha256: (input.subtaskId === "subtask-1" ? "a" : "b").repeat(64),
        }],
        reason: input.subtaskId === "subtask-1"
          ? "exact criterion established"
          : "tool evidence was irrelevant to the exact criterion",
      }),
    }));

    const out = asRecord(
      await tool.execute({ task: COMPOSITE_TASK, depth: 0 } as JsonObject, CTX)
    );

    expect(out["ok"]).toBe(false);
    expect(out["executionSucceeded"]).toBe(false);
    expect(out["completedMemberCount"]).toBe(1);
    expect(out["advisoryMemberCount"]).toBe(1);
    expect(String(out["mergedArtifact"])).toContain("ADVISORY-OUTPUT[subtask-1]");
    expect(String(out["mergedArtifact"])).toContain("ADVISORY-OUTPUT[subtask-2]");
    const receipts = out["criterionVerificationReceipts"] as JsonObject[];
    expect(receipts.map((receipt) => receipt["status"])).toEqual(["verified", "unverified"]);
    expect(String(out["summary"])).toContain("retained 1 advisory result");
  });

  it("reports a lane whose worker threw as failed, not as a succeeded member, and says so in the constraint (W-007)", async () => {
    // subtask-1 answers; subtask-2's model call throws, the way a rate-limited provider does.
    const worker: ModelProvider = {
      id: "scripted-worker-one-fails",
      supports: ["text"] as const,
      async generate(request) {
        const text = request.messages.map((message) => typeof message.content === "string" ? message.content : "").join("\n");
        if (text.includes("subtask-2")) throw new Error("429 rate limited");
        return { content: "MEMBER-RAN research artifact" };
      },
    };
    const tool = createDelegateSocietyTool(makeOptions({ workerProvider: worker, maxPeerRounds: 0 }));

    const out = asRecord(await tool.execute({ task: COMPOSITE_TASK, depth: 0 } as JsonObject, CTX));

    expect(out["executionSucceeded"]).toBe(false);
    const members = out["completedMemberResults"] as JsonObject[];
    expect(members.map((member) => [member["subtaskId"], member["status"]])).toEqual([
      ["subtask-1", "succeeded"],
      ["subtask-2", "failed"],
    ]);
    expect(members[1]!["error"]).toBe("429 rate limited");
    expect(out["completedMemberCount"]).toBe(1);
    expect(String(out["summary"])).toContain("Completed 1 member result(s); 1 member lane(s) failed.");
    const constraint = String(out["answerConstraint"]);
    expect(constraint).toContain("This delegation did NOT succeed: 1 member lane failed: subtask-2 (429 rate limited).");
    // No criterion verifier is installed, so the constraint must not blame unverified criteria.
    expect(constraint).not.toContain("criterion");
  });

  it("still lists a failed lane when a criterion verifier is installed, and does not count it as advisory (W-007)", async () => {
    const tool = createDelegateSocietyTool(makeOptions({
      maxPeerRounds: 0,
      workerExecutor: async ({ subtaskId }) => {
        if (subtaskId === "subtask-2") throw new Error("executor crashed");
        return `EXECUTOR-OUTPUT[${subtaskId}]`;
      },
      workerCriterionVerifier: (input) => ({
        satisfied: true,
        evidence: [{ toolResultId: `tool-${input.subtaskId}`, toolName: "file_read", resultSha256: "a".repeat(64) }],
        reason: "exact criterion established",
      }),
    }));

    const out = asRecord(await tool.execute({ task: COMPOSITE_TASK, depth: 0 } as JsonObject, CTX));

    expect(out["executionSucceeded"]).toBe(false);
    const members = out["completedMemberResults"] as JsonObject[];
    expect(members.map((member) => [member["subtaskId"], member["status"]])).toEqual([
      ["subtask-1", "succeeded"],
      ["subtask-2", "failed"],
    ]);
    expect(members[1]!["error"]).toBe("executor crashed");
    expect(out["completedMemberCount"]).toBe(1);
    expect(out["advisoryMemberCount"]).toBe(0);
    expect(String(out["summary"])).toContain("retained 0 advisory result(s); 1 member lane(s) failed.");
    expect(String(out["answerConstraint"])).toContain(
      "This delegation did NOT succeed: 1 member lane failed: subtask-2 (executor crashed). 1 of 2 member criteria were machine-verified"
    );
  });

  it("keeps criterion receipts distinct when nested societies reuse member and subtask ids", async () => {
    const tool = createDelegateSocietyTool(makeRecursiveOptions({
      maxPeerRounds: 0,
      workerExecutor: async (input) =>
        `HOST-EVIDENCE ${input.context.subtask.successCriterion} ${input.objective}`,
      workerCriterionVerifier: (input) => ({
        satisfied: true,
        evidence: [{
          toolResultId: `tool-${input.societyId}-${input.subtaskId}`,
          toolName: "file_read",
          resultSha256: "c".repeat(64),
        }],
        reason: "exact criterion established",
      }),
    }));

    const out = asRecord(await tool.execute({
      task: COMPOSITE_TASK,
      depth: 2,
      roles: SPECIALIST_ROLES,
    } as JsonObject, CTX));
    const receipts = out["criterionVerificationReceipts"] as JsonObject[];
    const completed = out["completedMemberResults"] as JsonObject[];
    const key = (value: JsonObject, memberField: "assignee" | "memberId") =>
      `${String(value["societyId"])}\0${String(value[memberField])}\0${String(value["subtaskId"])}`;
    const receiptKeys = receipts.map((receipt) => key(receipt, "assignee"));
    const completedKeys = completed.map((member) => key(member, "memberId"));

    expect(new Set(receipts.map((receipt) => receipt["societyId"])).size).toBeGreaterThan(1);
    expect(new Set(receiptKeys).size).toBe(receiptKeys.length);
    expect(completedKeys.sort()).toEqual(receiptKeys.sort());
  });

  it("default result omits the replay events array (model-visible size) while resultMeta keeps the count", async () => {
    const tool = createDelegateSocietyTool(makeOptions());
    const out = asRecord(
      await tool.execute({ task: COMPOSITE_TASK, depth: 2 } as JsonObject, CTX)
    );

    expect(out["ok"]).toBe(true);
    expect(out["events"]).toBeUndefined();
    const meta = asRecord(out["resultMeta"]);
    expect(typeof out["runId"]).toBe("string");
    expect(meta["runId"]).toBe(out["runId"]);
    expect(meta["eventCount"] as number).toBeGreaterThan(0);
  });

  it("onSocietyEvent: live hook streams member AND structural tree events (same canonical sequence)", async () => {
    const received: SocietyTreeStreamEvent[] = [];
    const tool = createDelegateSocietyTool(
      makeRecursiveOptions({ onSocietyEvent: (e) => received.push(e), includeReplayEvents: true })
    );

    const out = asRecord(
      await tool.execute({ task: COMPOSITE_TASK, depth: 2, roles: SPECIALIST_ROLES } as JsonObject, CTX)
    );

    expect(out["ok"]).toBe(true);
    const kinds = new Set(received.map((e) => e.kind));
    // Per-member lifecycle (engine onMemberEvent → tree events) arrived live…
    expect(kinds.has("agent.task.delegated")).toBe(true);
    expect(kinds.has("agent.task.completed")).toBe(true);
    // …alongside the structural tree stream.
    expect(kinds.has("agent.society.expanded")).toBe(true);

    // The live stream IS the returned snapshot — same events, same order.
    const snapshot = out["events"] as JsonObject[];
    expect(received.length).toBe(snapshot.length);
    expect(received.map((e) => e.sequence)).toEqual(snapshot.map((e) => e["sequence"]));
    expect(received.map((e) => e.kind)).toEqual(snapshot.map((e) => e["kind"]));
  });

  it("mesh pass-through: enabling the mesh reaches the engine (bus stats surface in the result)", async () => {
    const tool = createDelegateSocietyTool(makeOptions({ mesh: { enabled: true } }));

    const out = asRecord(
      await tool.execute({ task: COMPOSITE_TASK, depth: 2 } as JsonObject, CTX)
    );

    expect(out["ok"]).toBe(true);
    // The engine creates the bus (and reports it) ONLY when the flag reaches it.
    const mesh = out["mesh"] as JsonObject;
    expect(mesh).toBeDefined();
    const stats = mesh["stats"] as JsonObject;
    expect(typeof stats["delivered"]).toBe("number");
    expect(typeof stats["blocked"]).toBe("number");
    expect(typeof stats["crossNode"]).toBe("number");
    expect(mesh["log"]).toBeDefined();
  });

  it("debate pass-through: debateFanOut, debateRounds and debateJudge reach the engine", async () => {
    const calls: string[] = [];
    const judged: string[] = [];
    const tool = createDelegateSocietyTool(makeOptions({
      maxPeerRounds: 0,
      assignmentPolicy: "debate",
      debateFanOut: 2,
      debateRounds: 1,
      // Keep the last debater's answer, never the owner's, so the merged artifact shows who won.
      debateJudge: ({ subtaskId, answers }) => {
        judged.push(subtaskId);
        return answers.at(-1)!.memberId;
      },
      workerExecutor: async ({ subtaskId, assignee, context }) => {
        calls.push(`${subtaskId}:${assignee}:${context.debate?.round ?? "-"}`);
        return `ANSWER-FROM-${assignee} build auth module — ${subtaskId}`;
      },
    }));

    const out = asRecord(await tool.execute({ task: COMPOSITE_TASK, depth: 0 } as JsonObject, CTX));

    expect(out["ok"]).toBe(true);
    // Two debaters answer each subtask in one round: 2 calls per subtask, all in round 1.
    for (const subtaskId of ["subtask-1", "subtask-2"]) {
      const own = calls.filter((call) => call.startsWith(`${subtaskId}:`));
      expect(own).toHaveLength(2);
      expect(own.every((call) => call.endsWith(":1"))).toBe(true);
      expect(new Set(own.map((call) => call.split(":")[1])).size).toBe(2);
    }
    expect([...judged].sort()).toEqual(["subtask-1", "subtask-2"]);
    // The judge's pick, the second debater, is each subtask's artifact.
    const merged = String(out["mergedArtifact"]);
    for (const subtaskId of ["subtask-1", "subtask-2"]) {
      const second = calls.filter((call) => call.startsWith(`${subtaskId}:`))[1]!.split(":")[1];
      expect(merged).toContain(`ANSWER-FROM-${second} build auth module — ${subtaskId}`);
    }
  });

  it("refuses a debateFanOut or debateRounds that is not a positive integer when the tool is built", () => {
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => createDelegateSocietyTool(makeOptions({ assignmentPolicy: "debate", debateFanOut: bad })))
        .toThrowError(RangeError);
      expect(() => createDelegateSocietyTool(makeOptions({ assignmentPolicy: "debate", debateRounds: bad })))
        .toThrowError(/debateRounds must be a positive integer/u);
    }
    // Read only under "debate", as in runSociety.
    expect(() => createDelegateSocietyTool(makeOptions({ assignmentPolicy: "direct", debateFanOut: 0 }))).not.toThrow();
  });

  it("refuses a maxPeerRounds that is not a non-negative integer when the tool is built, under every policy", () => {
    for (const assignmentPolicy of ["direct", "contract-net", "debate"] as const) {
      for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
        expect(() => createDelegateSocietyTool(makeOptions({ assignmentPolicy, maxPeerRounds: bad })))
          .toThrowError(RangeError);
        expect(() => createDelegateSocietyTool(makeOptions({ assignmentPolicy, maxPeerRounds: bad })))
          .toThrowError(`delegate_to_society maxPeerRounds must be a non-negative integer, got ${String(bad)}.`);
      }
      for (const good of [0, 1, 3]) {
        expect(() => createDelegateSocietyTool(makeOptions({ assignmentPolicy, maxPeerRounds: good }))).not.toThrow();
      }
    }
  });

  it("maxConcurrentSubtasks forwards without disturbing a run", async () => {
    const tool = createDelegateSocietyTool(makeOptions({ maxConcurrentSubtasks: 2 }));

    const out = asRecord(
      await tool.execute({ task: COMPOSITE_TASK, depth: 2 } as JsonObject, CTX)
    );

    expect(out["ok"]).toBe(true);
    expect(out["totalNodes"] as number).toBeGreaterThanOrEqual(1);
  });

  it("maxConcurrentSubtasks takes any whole number of at least 1 and fails closed on anything else", () => {
    // No ceiling: the run's member limit (society-run-limiter.ts) and its budgets bound the run. A value that
    // is not a whole number of at least 1 is still a loud error, never a silent clamp.
    for (const width of [8, 32, 33, 1_000]) {
      expect(() => createDelegateSocietyTool(makeOptions({ maxConcurrentSubtasks: width }))).not.toThrow();
    }
    expect(() => createDelegateSocietyTool(makeOptions({ maxConcurrentSubtasks: -1 })))
      .toThrowError(/maxConcurrentSubtasks must be a whole number of at least 1/u);
    expect(() => createDelegateSocietyTool(makeOptions({ maxConcurrentSubtasks: 0 })))
      .toThrowError(TypeError);
    expect(() => createDelegateSocietyTool(makeOptions({ maxConcurrentSubtasks: 2.5 })))
      .toThrowError(TypeError);
  });

  it("maxDepth, admissionMaxDepth and admissionMaxChildren take any value; the defaults are unchanged", () => {
    const plain = createDelegateSocietyTool(makeOptions());
    expect((plain.inputSchema as JsonObject)["properties"]).toMatchObject({ depth: { maximum: 3 } });
    expect(() => createDelegateSocietyTool(makeOptions({ defaultDepth: 4 }))).toThrowError(TypeError);

    const deep = createDelegateSocietyTool(makeOptions({ maxDepth: 12, defaultDepth: 10 }));
    expect((deep.inputSchema as JsonObject)["properties"]).toMatchObject({ depth: { maximum: 12 } });
    expect(deep.annotations?.metadata).toMatchObject({ maxDepth: 12 });
    const unlimited = createDelegateSocietyTool(makeOptions({ maxDepth: Number.POSITIVE_INFINITY, defaultDepth: 50 }));
    expect(((unlimited.inputSchema as JsonObject)["properties"] as JsonObject)["depth"]).not.toHaveProperty("maximum");
    expect(unlimited.annotations?.metadata).toMatchObject({ maxDepth: "unlimited" });

    const wide = createDelegateSocietyTool(makeOptions({ fanOutAdmission: true, admissionMaxChildren: 200, admissionMaxDepth: 3 }));
    expect(wide.annotations?.metadata).toMatchObject({ maxChildren: 200, maxDepth: 3 });
    expect((((wide.inputSchema as JsonObject)["properties"] as JsonObject)["children"] as JsonObject)["maxItems"]).toBe(200);
    expect(createDelegateSocietyTool(makeOptions({ fanOutAdmission: true })).annotations?.metadata).toMatchObject({ maxChildren: 8, maxDepth: 1 });

    for (const bad of [{ maxDepth: -1 }, { maxDepth: 1.5 }, { admissionMaxDepth: 0 }, { admissionMaxChildren: 1 }]) {
      expect(() => createDelegateSocietyTool(makeOptions(bad))).toThrowError(TypeError);
    }
  });

  it("maxAgents and maxRoles take any value, Infinity included; the defaults (12 and 8) are unchanged", () => {
    const schemaOf = (tool: ReturnType<typeof createDelegateSocietyTool>) =>
      (tool.inputSchema as JsonObject)["properties"] as JsonObject;
    const plain = createDelegateSocietyTool(makeOptions({ fanOutAdmission: false }));
    expect(schemaOf(plain)).toMatchObject({ maxAgents: { maximum: 12 }, roles: { maxItems: 8 } });
    expect(plain.annotations?.metadata).toMatchObject({ maxRoles: 8 });
    const nineRoles = Array.from({ length: 9 }, (_, i) => `role-${i + 1}`);
    expect(() => createDelegateSocietyTool(makeOptions({ defaultRoles: nineRoles }))).toThrowError(/1-8 bounded role names/u);

    const manyRoles = Array.from({ length: 200 }, (_, i) => `role-${i + 1}`);
    const large = createDelegateSocietyTool(makeOptions({ fanOutAdmission: false, maxAgents: 10_000, maxRoles: 1_000, defaultRoles: manyRoles }));
    expect(schemaOf(large)).toMatchObject({ maxAgents: { maximum: 10_000 }, roles: { maxItems: 1_000 } });
    expect(large.annotations?.metadata).toMatchObject({ maxRoles: 1_000 });

    const unlimited = createDelegateSocietyTool(makeOptions({ fanOutAdmission: false, maxAgents: Number.POSITIVE_INFINITY, maxRoles: Number.POSITIVE_INFINITY }));
    expect(schemaOf(unlimited)["maxAgents"]).not.toHaveProperty("maximum");
    expect(schemaOf(unlimited)["roles"]).not.toHaveProperty("maxItems");
    expect(unlimited.annotations?.metadata).toMatchObject({ maxRoles: "unlimited" });

    for (const bad of [{ maxAgents: 1 }, { maxAgents: 2.5 }, { maxRoles: 0 }, { maxRoles: -3 }]) {
      expect(() => createDelegateSocietyTool(makeOptions(bad))).toThrowError(TypeError);
    }
  });

  it("the admission text names the host's children bound, not a fixed eight", () => {
    const tool = createDelegateSocietyTool(makeOptions({ fanOutAdmission: true, admissionMaxChildren: 200 }));
    expect(tool.description).toContain("caps wider proposals at 200 children");
    expect(tool.description).not.toContain("eight");
    expect(createDelegateSocietyTool(makeOptions({ fanOutAdmission: true })).description).toContain("caps wider proposals at 8 children");
  });
});

// ---------------------------------------------------------------------------
// Fan-out admission names the field it rejected (and the values it accepts)
// ---------------------------------------------------------------------------

describe("delegate-society-tool fan-out admission rejection messages", () => {
  function admissionTool() {
    return createDelegateSocietyTool({
      workerProvider: makeRecordedWorker(),
      emergenceProvider: createMockEmergenceProvider(),
      fanOutAdmission: true,
      workerExecutor: async () => "must not run",
      clock: makeClock(),
      idGen: makeIdGen("admit"),
    });
  }

  function admissionChild(index: number, overrides: Record<string, JsonValue> = {}): JsonObject {
    return {
      id: `lane-${index + 1}`,
      goal: `Complete bounded lane ${index + 1} for ${COMPOSITE_TASK}`,
      role: index === 0 ? "explore" : "review",
      independent: true,
      scope: [`scope-${index + 1}`],
      dependsOn: [],
      successCriterion: `tool output contains exactly "lane-${index + 1}-evidence"`,
      ...overrides,
    };
  }

  async function reject(children: JsonValue[]): Promise<{ reason: JsonValue; message: string }> {
    const output = asRecord(await admissionTool().execute!({ task: COMPOSITE_TASK, children } as JsonObject, CTX));
    expect(output["ok"]).toBe(false);
    return { reason: asRecord(output["admission"]!)["reason"]!, message: String(output["message"]) };
  }

  it("a role outside the specialist set names the role field, the value, and the allowed roles", async () => {
    const { reason, message } = await reject([admissionChild(0, { role: "researcher" }), admissionChild(1)]);
    expect(reason).toBe("invalid-proposal");
    expect(message).toContain("role must be one of explore, implement, test, fix, package, review");
    expect(message).toContain('"researcher"');
    expect(message).toContain("lane-1");
  });

  it("an omitted successCriterion names that field and the quoted-exact form", async () => {
    const { successCriterion: _omitted, ...withoutCriterion } = admissionChild(0);
    const { reason, message } = await reject([withoutCriterion, admissionChild(1)]);
    expect(reason).toBe("invalid-proposal");
    expect(message).toMatch(/successCriterion must be .*exactly "/);
    expect(message).not.toContain("role must be");
  });

  it("a prose criterion names the successCriterion field", async () => {
    const { reason, message } = await reject([
      admissionChild(0, { successCriterion: "constraints documented" }),
      admissionChild(1),
    ]);
    expect(reason).toBe("uncheckable-criterion");
    expect(message).toContain("Child lane-1 declared a successCriterion the host verifier cannot check");
  });
});

describe("createDelegateSocietyTool: approval", () => {
  /** A lead model that calls delegate_to_society once, then answers. */
  function delegatingLead(): ModelProvider {
    let turn = 0;
    return {
      id: "lead-model",
      supports: ["text"],
      async generate() {
        turn += 1;
        return turn === 1
          ? { content: "Delegating.", toolCalls: [{ id: "call_1", name: DELEGATE_SOCIETY_TOOL_NAME, arguments: { task: COMPOSITE_TASK, depth: 0 } }] }
          : { content: "done" };
      },
    } as ModelProvider;
  }

  function countingWorker(): { provider: ModelProvider; calls: () => number } {
    const inner = makeRecordedWorker();
    let calls = 0;
    const provider = {
      id: inner.id,
      supports: inner.supports,
      generate: async (request: Parameters<ModelProvider["generate"]>[0]) => { calls += 1; return inner.generate(request); },
    } as ModelProvider;
    return { provider, calls: () => calls };
  }

  async function runLead(
    options: Partial<DelegateSocietyOptions>,
    approve?: () => { approved: boolean; reason?: string },
  ) {
    const { runAgent } = await import("./framework.js");
    const worker = countingWorker();
    const tool = createDelegateSocietyTool({
      workerProvider: worker.provider,
      decompositionProvider: makeDecomposition(),
      emergenceProvider: createMockEmergenceProvider(),
      clock: makeClock(),
      idGen: makeIdGen(),
      ...options,
    });
    const output = await runAgent(
      { name: "lead", instructions: "Delegate.", model: "lead-model", tools: [tool] },
      "build auth module",
      { providers: [delegatingLead()], ...(approve !== undefined ? { approveTool: async () => approve() } : {}) },
    );
    return { output, workerCalls: worker.calls(), tool };
  }

  it("by default asks the lead's approveTool at the default threshold; a deny-all handler refuses before any member runs", async () => {
    let asked = 0;
    const { output, workerCalls, tool } = await runLead({}, () => { asked += 1; return { approved: false, reason: "not now" }; });
    expect(tool.annotations?.risk).toBe("high");
    expect(tool.annotations?.approval).toBeUndefined();
    expect(asked).toBe(1);
    expect(output.toolResults[0]?.ok).toBe(false);
    expect(workerCalls).toBe(0);
  });

  it("by default an approving handler lets the delegation run", async () => {
    let asked = 0;
    const { output, workerCalls } = await runLead({}, () => { asked += 1; return { approved: true }; });
    expect(asked).toBe(1);
    expect(output.toolResults[0]?.ok).toBe(true);
    expect(workerCalls).toBeGreaterThan(0);
  });

  it("by default, with no approveTool on the lead, the delegation is refused (fail-closed)", async () => {
    const { output, workerCalls } = await runLead({});
    expect(output.toolResults[0]).toMatchObject({ ok: false, error: "Tool approval is required, but no approval handler is configured." });
    expect(workerCalls).toBe(0);
  });

  it("with `approval: { mode: 'never' }` it runs unattended without asking", async () => {
    let asked = 0;
    const { output, workerCalls } = await runLead({ approval: { mode: "never" } }, () => { asked += 1; return { approved: false }; });
    expect(asked).toBe(0);
    expect(output.toolResults[0]?.ok).toBe(true);
    expect(workerCalls).toBeGreaterThan(0);
  });

  it("with `approval: { mode: 'always' }` a deny-all approveTool refuses the delegation before any member runs", async () => {
    let asked = 0;
    const { output, workerCalls } = await runLead(
      { approval: { mode: "always", reason: "Delegation spends a team." } },
      () => { asked += 1; return { approved: false, reason: "not now" }; },
    );
    expect(asked).toBe(1);
    expect(output.toolResults[0]?.ok).toBe(false);
    expect(workerCalls).toBe(0);
  });

  it("with `approval` and no approveTool on the lead, the delegation is refused (fail-closed)", async () => {
    const { output, workerCalls } = await runLead({ approval: { mode: "always" } });
    expect(output.toolResults[0]).toMatchObject({ ok: false, error: "Tool approval is required, but no approval handler is configured." });
    expect(workerCalls).toBe(0);
  });
});

describe("createDelegateSocietyTool — the root charter's subtask-run cap", () => {
  /** A flat delegation over `count` independent lanes; counts the member runs. */
  async function runLanes(count: number, overrides: Partial<DelegateSocietyOptions> = {}) {
    let memberRuns = 0;
    const tool = createDelegateSocietyTool(makeOptions({
      decompositionProvider: createMockDecompositionProvider(Array.from({ length: count }, (_, index) => ({
        id: `lane-${index + 1}`,
        objective: `inspect part ${index + 1} of the system`,
        role: "researcher",
        dependsOn: [],
        successCriterion: `part ${index + 1} inspected`,
      }))),
      maxPeerRounds: 0,
      defaultDepth: 0,
      workerExecutor: async (input) => {
        memberRuns += 1;
        return `inspected ${input.subtaskId}`;
      },
      ...overrides,
    }));
    const out = asRecord(await tool.execute({ task: "inspect every part of the system" } as JsonObject, CTX));
    return { out, memberRuns };
  }

  it("runs up to 20 subtasks by default, the runtime's own maxSubtaskRuns default", async () => {
    const { memberRuns } = await runLanes(12);
    expect(memberRuns).toBe(12);
  });

  it("follows the host's termination.maxSubtaskRuns, above or below 20", async () => {
    expect((await runLanes(12, { termination: { maxSubtaskRuns: 5 } })).memberRuns).toBe(5);
    expect((await runLanes(24, { termination: { maxSubtaskRuns: 24 } })).memberRuns).toBe(24);
  });

  it("refuses an invalid termination.maxSubtaskRuns when the tool is built", () => {
    for (const maxSubtaskRuns of [-1, 2.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => createDelegateSocietyTool(makeOptions({ termination: { maxSubtaskRuns } })))
        .toThrow(/termination\.maxSubtaskRuns must be a non-negative safe integer/);
    }
  });
});
