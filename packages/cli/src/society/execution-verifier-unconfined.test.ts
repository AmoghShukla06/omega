// SW-SUITES-01: on a host that cannot kernel-confine python or node, the society's execution verifier
// must not fail a correct answer it never ran, and the tree must not grow a helper for a check that did not run.
//
// The host is switched through core's own platform seam: `resolveSandboxShellConfinement` reads `process.platform`
// when no `platform` is given, so with `process.platform` set to "win32" (core confines shells only on macOS and,
// through Landlock, on Linux) core's real LocalSandbox refuses a `confineShell: "required"` run exactly as it does on
// such a host. No model, no network: the plan and the worker are scripted (the probe
// suites/probes/linux-verifier-branch.mjs, ported).
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMockDecompositionProvider, runSocietyTree, type Charter, type ModelProvider, type ModelRequest, type ModelStreamEvent } from "@omega/core";
import { EMPTY_BRAIN_RECALL } from "./brain.js";
import { classifyVerdict, createExecutionVerifier, type ExecutionVerdict, type ExecutionVerifierOptions, type VerifierSandbox } from "./execution-verifier.js";
import { summarizeSocietyRun } from "./fold-tree.js";
import { runSocietyChatTurn } from "./society-turn.js";

const confinementCalls = vi.hoisted(() => ({ count: 0, throws: false }));
vi.mock("@omega/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@omega/core")>();
  return {
    ...actual,
    resolveSandboxShellConfinement: (input: Parameters<typeof actual.resolveSandboxShellConfinement>[0]) => {
      confinementCalls.count += 1;
      if (confinementCalls.throws) throw new Error("confinement question failed");
      return actual.resolveSandboxShellConfinement(input);
    }
  };
});

const UNCONFINED_REASON = "not run: this host cannot confine python/node; the answer is unverified";
/** OMEGA_SOCIETY_VERIFY_UNCONFINED=1: the only way a python block runs on the local host (execution-verifier-confine.test.ts). */
const OPT_IN = { env: { OMEGA_SOCIETY_VERIFY_UNCONFINED: "1" } };
/** A confined node runner that reports network on, as on Linux with Node older than 25: it runs nothing and asks core nothing. */
const NETWORK_ON_RUNNER: ExecutionVerifierOptions["nodeSandbox"] = () => ({
  async confinement() { return { root: "/r", kernel: "none", protectedHomePaths: [], reads: "sandbox-dir", network: "on", summary: "s" }; },
  async run() { throw new Error("must not run"); }
});
const CORRECT = "Answer:\n```python\nassert 6 * 7 == 42\nprint(6 * 7)\n```";
const node = (artifact: string) => ({ goal: "g", artifact, nodeId: "n1", depthRemaining: 0 });

const realPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
function setPlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, "platform", { ...realPlatform, value: platform });
}
afterEach(() => {
  Object.defineProperty(process, "platform", realPlatform);
  confinementCalls.throws = false;
});

/** The chat's own sandbox, as the society meets it: a local sandbox whose guard passes the line. */
function localSandbox(): VerifierSandbox & { runs: number } {
  const sandbox = {
    mode: "local",
    runs: 0,
    async run() { sandbox.runs += 1; throw new Error("python never runs in the caller sandbox"); },
    async inspectCommand() { return { unresolved: [] }; }
  };
  return sandbox;
}

const candidates = [
  { id: "a", name: "Researcher", capabilities: "research explore" },
  { id: "b", name: "Implementer", capabilities: "implement code" },
  { id: "c", name: "Critic", capabilities: "review verify" }
];
const charter: Charter = { goal: "Compute 6 times 7", successCriteria: ["prints 42"], budget: { steps: 6, depthRemaining: 2 }, authorityScope: ["compute"] };

/** One arm of the probe: the society tree, a worker that always answers correct python, and the CLI's verifier. */
async function probeArm(lanes: Parameters<typeof createMockDecompositionProvider>[0], societyId: string, options: ExecutionVerifierOptions = {}) {
  const verify = createExecutionVerifier(localSandbox(), options);
  const verdicts: ExecutionVerdict[] = [];
  const objectives: string[] = [];
  const tree = await runSocietyTree(charter, candidates, { societyId }, {
    runtimeOptions: {
      decompositionProvider: createMockDecompositionProvider(lanes),
      workerExecutor: async ({ objective, societyId: from }) => { objectives.push(`${from}:${objective}`); return CORRECT; }
    },
    verifyNode: async (input) => {
      const verdict = await verify(input);
      verdicts.push(verdict);
      return verdict;
    }
  });
  return {
    workerCalls: objectives.length,
    objectives,
    verdicts,
    expanded: tree.events.filter((e) => e.kind === "agent.society.expanded").length,
    rootSucceeded: tree.rootResult.succeeded,
    // The tree's own record of each check (its event log and journal): `verifiedOk` is a pass claim.
    verifyRecords: tree.events
      .filter((e) => e.kind === "agent.negotiation.updated" && (e.metadata as { kind?: string } | undefined)?.kind === "verify")
      .map((e) => e.metadata as { verifiedOk: boolean; reason: string })
  };
}

const probeLanes = [
  { id: "compute", objective: "Compute 6 times 7 in python", role: "implement" as const, dependsOn: [], successCriterion: "prints 42" }
];
const twoLanes = [
  ...probeLanes,
  { id: "check", objective: "Review the python", role: "review" as const, dependsOn: ["compute"], successCriterion: "reviewed" }
];

describe("the society verifier on a host that cannot confine python or node (SW-SUITES-01)", () => {
  it("probe linux-branch arm: a correct python answer is unverified, not failed, and the tree grows no helper", async () => {
    setPlatform("win32");
    const arm = await probeArm(probeLanes, "py");
    Object.defineProperty(process, "platform", realPlatform);

    expect(arm.verdicts.length).toBeGreaterThan(0);
    for (const verdict of arm.verdicts) {
      expect(verdict).toEqual({ ok: true, verified: false, reason: UNCONFINED_REASON });
      expect(classifyVerdict(verdict)).toBe("unverifiable");
    }
    expect(arm.verifyRecords).toEqual(arm.verdicts.map(() => ({ kind: "verify", phase: "node-output", verifiedOk: false, reason: UNCONFINED_REASON })));
    expect(arm.expanded).toBe(0);
    // One call: the plan's one lane runs as one lane (SOC-A), and no helper grows.
    expect(arm.workerCalls).toBe(1);
    expect(arm.objectives.every((objective) => objective.startsWith("py:"))).toBe(true);
    expect(arm.objectives.some((objective) => objective.includes("verification failed"))).toBe(false);
    expect(arm.rootSucceeded).toBe(true);
  }, 60_000);

  it("a two-lane plan: every worker call is the root team's, none a grown helper's", async () => {
    setPlatform("win32");
    const arm = await probeArm(twoLanes, "py");
    Object.defineProperty(process, "platform", realPlatform);

    expect(arm.verdicts.length).toBeGreaterThan(0);
    expect(arm.verdicts.every((v) => v.ok && v.verified === false && v.reason === UNCONFINED_REASON)).toBe(true);
    expect(arm.verifyRecords.every((record) => record.verifiedOk === false)).toBe(true);
    expect(arm.expanded).toBe(0);
    expect(arm.objectives.filter((objective) => !objective.startsWith("py:"))).toEqual([]);
    expect(arm.rootSucceeded).toBe(true);
  }, 60_000);

  it.skipIf(realPlatform.value !== "darwin")("probe mac-real arm by default: the python block is not run, the answer is unverified, and no helper grows", async () => {
    const arm = await probeArm(probeLanes, "py");
    const reason = "not run: python answers run only with OMEGA_SOCIETY_VERIFY_UNCONFINED=1, because their reads and network cannot be confined; the answer is unverified";
    expect(arm.verdicts).toEqual([{ ok: true, verified: false, reason }]);
    expect(arm.verifyRecords.map((record) => record.verifiedOk)).toEqual([false]);
    expect(arm.expanded).toBe(0);
    expect(arm.workerCalls).toBe(1);
    expect(arm.rootSucceeded).toBe(true);
  }, 60_000);

  it.skipIf(realPlatform.value !== "darwin")("probe mac-real arm with OMEGA_SOCIETY_VERIFY_UNCONFINED=1: the block runs in its temp folder and passes", async () => {
    const arm = await probeArm(probeLanes, "py", OPT_IN);
    expect(arm.verdicts).toEqual([{ ok: true, reason: "execution passed (python, exit 0, opt-in: reads and network not confined)" }]);
    expect(arm.verifyRecords.map((record) => record.verifiedOk)).toEqual([true]);
    expect(arm.expanded).toBe(0);
    expect(arm.workerCalls).toBe(1);
    expect(arm.rootSucceeded).toBe(true);
  }, 60_000);

  it("python and node get the same verdict, the caller's local sandbox is never run, and a wrong answer is not failed either", async () => {
    setPlatform("win32");
    const sandbox = localSandbox();
    const verify = createExecutionVerifier(sandbox);
    const python = await verify(node(CORRECT));
    const javascript = await verify(node("```node\nconsole.log(6 * 7)\n```"));
    const wrong = await verify(node("```python\nassert 6 * 7 == 43\n```"));
    Object.defineProperty(process, "platform", realPlatform);

    for (const verdict of [python, javascript, wrong]) {
      expect(verdict).toEqual({ ok: true, verified: false, reason: UNCONFINED_REASON });
    }
    expect(sandbox.runs).toBe(0);
  });

  it("asks core whether the host can confine python once per verifier, not once per block", async () => {
    setPlatform("win32");
    confinementCalls.count = 0;
    // The node block goes to the confined runner, which this verifier does not ask core about.
    const verify = createExecutionVerifier(localSandbox(), { nodeSandbox: NETWORK_ON_RUNNER });
    await verify(node(CORRECT));
    await verify(node("```js\nconsole.log(1)\n```"));
    await verify(node(CORRECT));
    Object.defineProperty(process, "platform", realPlatform);
    expect(confinementCalls.count).toBe(1);
  });

  it("under the opt-in, a confinement question that throws counts as 'can confine': the confined run is tried and fails closed", async () => {
    setPlatform("win32");
    confinementCalls.throws = true;
    const sandbox = localSandbox();
    const verdict = await createExecutionVerifier(sandbox, OPT_IN)(node(CORRECT));
    Object.defineProperty(process, "platform", realPlatform);
    expect(verdict.ok).toBe(false);
    expect(verdict.verified).toBe(false);
    expect(verdict.reason).toMatch(/^python block could not be run confined — unverified \(not run\): /);
    expect(verdict.reason).toContain('No supported OS confinement mechanism on platform "win32"');
    expect(sandbox.runs).toBe(0);
  });

  it("a bash block runs in the caller's local sandbox after the guard only under the opt-in, whatever the host", async () => {
    setPlatform("win32");
    const ran: string[] = [];
    const local: VerifierSandbox = {
      mode: "local",
      async run(command) { ran.push(`${command.command} ${(command.args ?? []).join(" ")}`); return { exitCode: 0 }; },
      async inspectCommand() { return { unresolved: [] }; }
    };
    const byDefault = await createExecutionVerifier(local)(node("```bash\ntrue\n```"));
    const optedIn = await createExecutionVerifier(local, OPT_IN)(node("```bash\ntrue\n```"));
    Object.defineProperty(process, "platform", realPlatform);
    expect(byDefault).toEqual({ ok: true, verified: false, reason: "not run: bash answers run only with OMEGA_SOCIETY_VERIFY_UNCONFINED=1, because their reads and network cannot be confined; the answer is unverified" });
    expect(optedIn).toEqual({ ok: true, reason: "execution passed (bash, exit 0)" });
    expect(ran).toEqual(["sh -c true"]);
  });
});

describe("an isolated caller sandbox (container or remote) runs the block when the host cannot confine it", () => {
  /** A container or remote sandbox whose guard passes the line (`extra` overrides either method). */
  function isolated(mode: "docker" | "remote", exitCode: number, extra: Partial<VerifierSandbox> = {}) {
    const calls: Array<{ command: string; args?: string[]; timeoutMs?: number }> = [];
    const sandbox: VerifierSandbox = {
      mode,
      async run(command) { calls.push(command); return { exitCode, stderr: exitCode === 0 ? "" : "AssertionError: wrong constant" }; },
      async inspectCommand() { return { unresolved: [] }; },
      ...extra
    };
    return { sandbox, calls };
  }

  it.each(["docker", "remote"] as const)("a %s sandbox runs a python block and the exit code is the verdict", async (mode) => {
    setPlatform("win32");
    const pass = isolated(mode, 0);
    const passed = await createExecutionVerifier(pass.sandbox)(node(CORRECT));
    const fail = isolated(mode, 1);
    const failed = await createExecutionVerifier(fail.sandbox)(node("```python\nassert 6 * 7 == 43, 'wrong constant'\n```"));
    Object.defineProperty(process, "platform", realPlatform);

    expect(passed).toEqual({ ok: true, reason: `execution passed (python, exit 0, in the ${mode} sandbox)` });
    expect(classifyVerdict(passed)).toBe("passed");
    expect(pass.calls).toEqual([{ command: "python3", args: ["-c", "assert 6 * 7 == 42\nprint(6 * 7)"], timeoutMs: 30_000 }]);
    expect(failed).toEqual({ ok: false, reason: `execution FAILED (python, exit 1, in the ${mode} sandbox): AssertionError: wrong constant` });
    expect(classifyVerdict(failed)).toBe("failed");
  });

  it("a node block runs as node -e in the container", async () => {
    setPlatform("win32");
    const box = isolated("docker", 0);
    const verdict = await createExecutionVerifier(box.sandbox)(node("```js\nconsole.log(42)\n```"));
    Object.defineProperty(process, "platform", realPlatform);
    expect(verdict).toEqual({ ok: true, reason: "execution passed (node, exit 0, in the docker sandbox)" });
    expect(box.calls).toEqual([{ command: "node", args: ["-e", "console.log(42)"], timeoutMs: 30_000 }]);
  });

  it("a block the container's guard refuses is not run and is not ok", async () => {
    setPlatform("win32");
    const box = isolated("docker", 0, { async inspectCommand() { return { refusal: "Sandbox command is denied by policy: python3", unresolved: [] }; } });
    const verdict = await createExecutionVerifier(box.sandbox)(node(CORRECT));
    Object.defineProperty(process, "platform", realPlatform);
    expect(verdict).toEqual({ ok: false, verified: false, reason: "blocked by sandbox policy — unverified (not run): Sandbox command is denied by policy: python3" });
    expect(box.calls).toEqual([]);
  });

  it("a container whose guard throws is not run and is not ok", async () => {
    setPlatform("win32");
    const box = isolated("docker", 0, { async inspectCommand() { throw new Error("guard crashed"); } });
    const verdict = await createExecutionVerifier(box.sandbox)(node(CORRECT));
    Object.defineProperty(process, "platform", realPlatform);
    expect(verdict).toEqual({ ok: false, verified: false, reason: "guard could not inspect the block — unverified (not run)" });
    expect(box.calls).toEqual([]);
  });

  it.each(["docker", "remote"] as const)("a %s sandbox that cannot be inspected is not run and is not ok (fail closed)", async (mode) => {
    setPlatform("win32");
    const calls: unknown[] = [];
    const verdict = await createExecutionVerifier({ mode, async run(command) { calls.push(command); return { exitCode: 0 }; } })(node(CORRECT));
    Object.defineProperty(process, "platform", realPlatform);
    expect(verdict).toEqual({ ok: false, verified: false, reason: "sandbox cannot be inspected — unverified (not run)" });
    expect(classifyVerdict(verdict)).toBe("unverifiable");
    expect(calls).toEqual([]);
  });

  it("a factor the container's guard could not resolve is left to the isolation: the block runs", async () => {
    setPlatform("win32");
    const box = isolated("docker", 0, { async inspectCommand() { return { unresolved: [{ factor: "dynamic_argument", detail: "python3 -c <code>" }] }; } });
    const verdict = await createExecutionVerifier(box.sandbox)(node(CORRECT));
    Object.defineProperty(process, "platform", realPlatform);
    expect(verdict).toEqual({ ok: true, reason: "execution passed (python, exit 0, in the docker sandbox)" });
    expect(box.calls).toHaveLength(1);
  });

  it("a container run that throws is unverified (not run), never a pass", async () => {
    setPlatform("win32");
    const verdict = await createExecutionVerifier(isolated("docker", 0, { async run() { throw new Error("docker daemon unreachable"); } }).sandbox)(node(CORRECT));
    Object.defineProperty(process, "platform", realPlatform);
    expect(verdict).toEqual({ ok: false, verified: false, reason: "python block could not be run in the docker sandbox — unverified (not run): docker daemon unreachable" });
    expect(classifyVerdict(verdict)).toBe("unverifiable");
  });

  it("a timed-out container run fails", async () => {
    setPlatform("win32");
    const verdict = await createExecutionVerifier(isolated("remote", 0, { async run() { return { exitCode: 1, timedOut: true }; } }).sandbox)(node(CORRECT));
    Object.defineProperty(process, "platform", realPlatform);
    expect(verdict).toEqual({ ok: false, reason: "execution FAILED (python, timed out after 30000ms, in the remote sandbox)" });
  });

  it.skipIf(realPlatform.value !== "darwin")("where the host can confine, a python block runs in the container with or without the opt-in", async () => {
    const box = isolated("docker", 0);
    expect(await createExecutionVerifier(box.sandbox)(node(CORRECT))).toEqual({ ok: true, reason: "execution passed (python, exit 0, in the docker sandbox)" });
    expect(box.calls).toHaveLength(1);
    const optedIn = isolated("docker", 0);
    expect(await createExecutionVerifier(optedIn.sandbox, OPT_IN)(node(CORRECT))).toEqual({ ok: true, reason: "execution passed (python, exit 0, in the docker sandbox)" });
    expect(optedIn.calls).toHaveLength(1);
  }, 60_000);
});

/** A scripted model that answers every call (roster, members, synthesis) with the same correct python answer. */
const PLAN_ONE_LANE = JSON.stringify({ mode: "society", rationale: "one computation", subtasks: [
  { id: "compute", objective: "Compute 6 times 7 in python", role: "implement", dependsOn: [], successCriterion: "prints 42" }
] });

class CorrectPythonProvider implements ModelProvider {
  readonly id = "scripted-correct-python";
  readonly supports = ["text"] as const;
  readonly prompts: string[] = [];
  async generate(request: ModelRequest): Promise<{ content: string }> {
    this.prompts.push(JSON.stringify(request));
    // A usable one-lane plan: a substituted plan leaves the root partial, and a partial root with depth left grows a
    // helper of its own (SOC-A), which would hide whether the unconfined verdict grows one.
    if (request.agent.id === "society-goal-planner" || request.agent.id === "tb-decomposition-planner") return { content: PLAN_ONE_LANE };
    return { content: CORRECT };
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    // The planners' calls stream too: answer them as generate does (one recorded prompt per call).
    yield { kind: "model.stream.completed", response: await this.generate(request) };
  }
}

/** omega chat's society turn on a host core cannot confine ("win32") with the chat's local sandbox, a scripted model and a recording brain. */
async function unconfinedChatTurn(depth?: number) {
  const contributions: Array<{ executionVerified: boolean }> = [];
  const brain = {
    async recall() { return EMPTY_BRAIN_RECALL; },
    async contribute(c: { executionVerified: boolean }) { contributions.push({ executionVerified: c.executionVerified }); return { written: true } as never; }
  } as unknown as NonNullable<Parameters<typeof runSocietyChatTurn>[0]["brain"]>;
  const provider = new CorrectPythonProvider();
  const verify = createExecutionVerifier(localSandbox());
  const verdicts: ExecutionVerdict[] = [];
  setPlatform("win32");
  const result = await runSocietyChatTurn({
    text: "Compute 6 times 7 in python",
    provider,
    ...(depth !== undefined ? { depth } : {}),
    brain,
    verifyNode: async (input) => {
      const verdict = await verify(input);
      verdicts.push(verdict);
      return verdict;
    }
  });
  Object.defineProperty(process, "platform", realPlatform);
  return { result, provider, verdicts, contributions };
}

describe("omega chat's society turn on a host that cannot confine python (the route the TUI and line mode share)", () => {
  it("at the default depth (2, where a helper can grow): the answer is deliverable, no helper grows, and the brain keeps it only as an unverified prior", async () => {
    const { result, provider, verdicts, contributions } = await unconfinedChatTurn();

    expect(verdicts.length).toBeGreaterThan(0);
    expect(verdicts.every((v) => v.ok && v.verified === false && v.reason === UNCONFINED_REASON)).toBe(true);
    // A failed check would send the team a "verification failed" objective and grow a helper team under the root.
    expect(provider.prompts.some((prompt) => prompt.includes("verification failed"))).toBe(false);
    expect([...result.tree.nodes.values()].filter((n) => n.parentId !== undefined)).toEqual([]);
    expect(result.text).not.toContain("Partial result: the team stopped early");
    expect(result.text).toContain("assert 6 * 7 == 42");
    expect(result.deliverable).not.toBe(false);
    expect(contributions).toEqual([{ executionVerified: false }]);
  }, 60_000);

  it("the TUI's society recap of that turn says the answer is unverified, and why", async () => {
    const { result } = await unconfinedChatTurn();
    // The recap exactly as the full-screen controller builds it after a society turn.
    const recap = summarizeSocietyRun(result.tree, result.mesh);
    expect(result.tree.unverified?.map((entry) => entry.reason)).toContain(UNCONFINED_REASON);
    expect(recap?.split("\n")).toContain(`  unverified — ${UNCONFINED_REASON}`);
  }, 60_000);

  it("at depth 1 the answer is returned whole as well", async () => {
    const { result, verdicts, contributions } = await unconfinedChatTurn(1);
    expect(verdicts.every((v) => v.ok && v.verified === false && v.reason === UNCONFINED_REASON)).toBe(true);
    expect(result.text).not.toContain("Partial result: the team stopped early");
    expect(result.deliverable).not.toBe(false);
    expect(contributions).toEqual([{ executionVerified: false }]);
  }, 60_000);
});
