import { describe, expect, it, vi } from "vitest";
import type { ModelProvider, ModelRequest, ModelStreamEvent, ToolResult } from "@omega/core";
import {
  ensureMinimumIndependentUnits,
  MAX_MINIMUM_INDEPENDENT_MEMBERS,
  runElasticSocietyChatTurn,
  type ElasticMemberRunner,
} from "./elastic-turn.js";
import type { SocietyEvent, SocietyTree } from "./contract.js";
import { EMPTY_BRAIN_RECALL, type BrainContribution, type SocietyBrain } from "./brain.js";
import { MEMBER_SEARCH_QUERY_GUIDANCE } from "./society-turn.js";

/**
 * Routes by the calling agent's id (elastic-decomposer / elastic-member / elastic-joiner) so a single fixture
 * drives the whole fork–join with NO model spend. The member reply can be made empty (→ a captured failure) by
 * planting a FAIL marker in the unit subtask.
 */
class ElasticFixtureProvider implements ModelProvider {
  readonly id = "elastic-fixture";
  readonly supports = ["text"] as const;
  readonly calls: string[] = [];
  readonly seen: string[] = [];
  readonly memberInstructions: string[] = [];
  constructor(private readonly units: string[], private readonly joinerReply = "MERGED FINAL ANSWER") {}

  private reply(request: ModelRequest): string {
    const id = request.agent.id;
    this.seen.push(JSON.stringify(request.messages));
    this.calls.push(id);
    if (id === "elastic-decomposer") return JSON.stringify(this.units);
    if (id === "elastic-joiner") return this.joinerReply;
    this.memberInstructions.push(request.agent.instructions);
    // member: empty reply for a unit explicitly marked to fail; otherwise a distinct solved result.
    const serialized = JSON.stringify(request.messages);
    if (serialized.includes("FAIL_ME")) return "";
    const unit = this.units.find((u) => serialized.includes(u));
    return `solved: ${unit ?? "unit"}`;
  }

  async generate(request: ModelRequest): Promise<{ content: string }> {
    return { content: this.reply(request) };
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    yield { kind: "model.stream.completed", response: { content: this.reply(request) } };
  }
}

describe("runElasticSocietyChatTurn (Phase ELASTIC / EL1)", () => {
  it("Esc: an aborted interrupt signal stops the fork-join before any member runs, and says so", async () => {
    // The turn's interrupt signal now reaches the core loop (it used to stop at the member boundary) —
    // a cancelled elastic turn spends NOTHING and returns an honest stopped receipt.
    const provider = new ElasticFixtureProvider(["alpha", "beta"]);
    const result = await runElasticSocietyChatTurn({
      text: "compare alpha and beta",
      provider,
      signal: AbortSignal.abort(),
    });
    expect(result.text).toContain("stopped before producing an answer");
    expect(result.text).toContain("aborted");
    expect(provider.calls).toHaveLength(0); // no decompose, no member, no join
  });

  it("fans out members to the decomposition COUNT, then joins into one answer + live tree", async () => {
    const provider = new ElasticFixtureProvider(["research alpha", "research beta", "research gamma"]);
    const trees: SocietyTree[] = [];
    const result = await runElasticSocietyChatTurn({
      text: "compare alpha, beta and gamma",
      provider,
      onTree: (t) => trees.push(t),
    });

    // membership SCALED to the 3 independent units (elastic signal = decomposition count).
    expect(result.tree.totalAgents).toBe(3);
    // Conversational tree title is the user's request, not the engine slogan.
    expect(result.tree.nodes.get("elastic-root")?.title).toBe("compare alpha, beta and gamma");
    expect(result.tree.nodes.get("elastic-root")?.title).not.toMatch(/fork\s*→\s*solve/);
    // single coherent reply from the JOIN, and the settled tree's final matches it.
    expect(result.text).toBe("MERGED FINAL ANSWER");
    expect(result.tree.final).toBe("MERGED FINAL ANSWER");
    // the live tree grew incrementally (onTree fired multiple times).
    expect(trees.length).toBeGreaterThan(1);
    // usage was counted across decompose + 3 members + join (HUD cost moves on an elastic turn).
    expect(provider.calls.filter((c) => c === "elastic-member").length).toBe(3);
    expect(provider.calls).toContain("elastic-decomposer");
    expect(provider.calls).toContain("elastic-joiner");
  });

  it("tells each text-only member, in one line, that elastic members do not ask each other", async () => {
    const provider = new ElasticFixtureProvider(["research alpha", "research beta"]);
    await runElasticSocietyChatTurn({ text: "compare alpha and beta", provider });
    expect(provider.memberInstructions).toHaveLength(2);
    for (const instructions of provider.memberInstructions) {
      expect(instructions).toMatch(/ You cannot ask other members in this run: an elastic team's members work on their own sub-tasks and do not ask each other\.$/u);
    }
  });

  it("a member that could not do its part leaves the turn undelivered, keeps the joined work and teaches the brain nothing", async () => {
    const provider = new ElasticFixtureProvider(["research alpha", "research beta"]);
    const contribute = vi.fn(async () => ({ written: true }));
    const result = await runElasticSocietyChatTurn({
      text: "compare alpha and beta",
      provider,
      brain: { dir: "test-brain", shared: false, recall: async () => EMPTY_BRAIN_RECALL, contribute },
      memberRunner: async ({ unit }) => (unit.id === "u1" ? "[]" : "alpha is the faster of the two"),
    });
    expect(result.deliverable).toBe(false);
    expect(result.text).toMatch(/^MERGED FINAL ANSWER\n\n_Partial result: 1 of 2 members could not do their part, .*u1 "research beta" returned an empty result.*\._$/u);
    expect(result.tree.final).toBe(result.text);
    expect(contribute).not.toHaveBeenCalled();
    expect(result.brainContribution).toEqual({ written: false, reason: "some members could not do their part, so the partial answer is not saved" });
  });

  it("a member run again that then did its part is covered: the turn is delivered", async () => {
    const provider = new ElasticFixtureProvider(["research alpha", "research beta"]);
    let tries = 0;
    const result = await runElasticSocietyChatTurn({
      text: "read alpha.ts and beta.ts",
      provider,
      goalNeedsWorkspace: true,
      // The first try says it has no access, in working notes, which the round does not accept, so the unit runs again.
      memberRunner: async ({ unit }) => unit.id === "u1" && tries++ === 0
        ? "I don't have access to the files. Wait, let me think. Actually, let me re-check. Hmm, wait, maybe I should search again."
        : `${unit.subtask}: done`,
    });
    expect(tries).toBe(2);
    expect(result.text).toBe("MERGED FINAL ANSWER");
    expect(result.deliverable).toBe(true);
  });

  it("falls back to a SINGLE member when the request is not decomposable", async () => {
    // decomposer returns a single-element array → one member, no join call needed.
    const provider = new ElasticFixtureProvider(["the whole task"]);
    const result = await runElasticSocietyChatTurn({ text: "say hi", provider });
    expect(result.tree.totalAgents).toBe(1);
    expect(result.text).toBe("solved: the whole task");
    // a single part skips the joiner (no redundant synthesis call).
    expect(provider.calls).not.toContain("elastic-joiner");
  });

  it("runs a primary plus an independent skeptical solution when an engaged route requires two lanes", async () => {
    const provider = new ElasticFixtureProvider(["the whole task"]);
    const seenUnits: string[] = [];
    const seenRoles: Array<{ role: string | undefined; owner: boolean | undefined }> = [];
    const result = await runElasticSocietyChatTurn({
      text: "determine the supported answer",
      provider,
      minimumIndependentMembers: 2,
      memberRunner: async ({ unit, laneRole, statefulToolOwner }) => {
        seenUnits.push(unit.subtask);
        seenRoles.push({ role: laneRole, owner: statefulToolOwner });
        return unit.id === "independent-skeptical-solve"
          ? "independent answer with a conflicting interpretation"
          : "primary answer";
      },
    });

    expect(result.tree.totalAgents).toBe(2);
    expect(seenUnits).toHaveLength(2);
    expect(seenUnits[0]).toBe("the whole task");
    expect(seenUnits[1]).toContain("skeptical checker");
    expect(seenRoles).toEqual([
      { role: "primary", owner: true },
      { role: "corroborator", owner: false },
    ]);
    expect(provider.calls).toContain("elastic-joiner");
    expect(result.text).toBe("MERGED FINAL ANSWER");
  });

  it("preserves pre-synthesis candidate disagreement as a runtime finalization boundary", async () => {
    const provider = new ElasticFixtureProvider(
      ["primary solve", "independent check"],
      "FINAL ANSWER: Gamma",
    );
    const result = await runElasticSocietyChatTurn({
      text: "determine one exact value",
      provider,
      memberRunner: async ({ laneRole }) =>
        laneRole === "primary" ? "FINAL ANSWER: Alpha" : "FINAL ANSWER: Beta",
    });

    expect(result.candidateReconciliation).toMatchObject({
      concreteCandidates: ["alpha", "beta"],
      conflictingConcreteCandidates: true,
      synthesizedCandidate: "gamma",
      synthesizedDiffersFromWorkers: true,
      required: true,
    });
  });

  it("bounds the independent minimum and never fabricates lanes for an empty decomposition", () => {
    expect(ensureMinimumIndependentUnits([], 2)).toEqual([]);
    const expanded = ensureMinimumIndependentUnits([{ id: "u0", subtask: "solve it" }], 99);
    expect(expanded).toHaveLength(MAX_MINIMUM_INDEPENDENT_MEMBERS);
    expect(expanded.map((unit) => unit.id)).toEqual([
      "u0",
      "independent-skeptical-solve",
      "independent-completeness-solve",
    ]);
    expect(ensureMinimumIndependentUnits([
      { id: "u0", subtask: "part one" },
      { id: "u1", subtask: "part two" },
    ], 3).map((unit) => unit.id)).toEqual(["u0", "u1", "independent-skeptical-solve"]);
  });

  it("captures a failed member without aborting the turn (survivors still join)", async () => {
    const provider = new ElasticFixtureProvider(["good unit one", "FAIL_ME unit two", "good unit three"]);
    const result = await runElasticSocietyChatTurn({ text: "three parts, one fails", provider });

    // all three members were spawned in round 1 and the failed unit was retried in subsequent rounds...
    expect(result.tree.totalAgents).toBeGreaterThanOrEqual(3);
    // ...failed attempts surface in the tree (not swallowed) and the turn is marked non-deliverable.
    const root = result.tree.nodes.get("elastic-root");
    const failed = root?.agents.filter((a) => a.status === "failed") ?? [];
    expect(failed.length).toBeGreaterThanOrEqual(1);
    expect(failed[0]?.activity ?? "").toContain("member failed");
    expect(result.deliverable).toBe(false);
    expect(result.text).toContain("Partial result:");
    expect(result.text).toContain("u1");
  });

  it("a new plan after a failed join drops the old plan's finished units (unit ids repeat across plans)", async () => {
    // Round 1 plans three units that all finish, but the join reads as working notes, so the round fails with no
    // unit missing and round 2 asks the decomposer again. Its one-unit plan reuses id u0; the old plan's u1 and u2
    // outputs must not be joined into the new answer.
    const decomposerReplies = [["old part alpha", "old part beta", "old part gamma"], ["new single lane"]];
    let decomposeCalls = 0;
    const joinerInputs: string[] = [];
    const provider = {
      id: "elastic-replan-fixture",
      supports: ["text"],
      async generate(request: ModelRequest) {
        const serialized = JSON.stringify(request.messages);
        if (request.agent.id === "elastic-decomposer") {
          const reply = decomposerReplies[Math.min(decomposeCalls, decomposerReplies.length - 1)]!;
          decomposeCalls += 1;
          return { content: JSON.stringify(reply) };
        }
        if (request.agent.id === "elastic-joiner") {
          joinerInputs.push(serialized);
          return { content: "Let me think about this. Actually, I should reconsider." };
        }
        const unit = ["old part alpha", "old part beta", "old part gamma", "new single lane"].find((u) => serialized.includes(u));
        return { content: `solved: ${unit ?? "unit"}` };
      },
    } as unknown as ModelProvider;
    const result = await runElasticSocietyChatTurn({ text: "answer the question", provider });
    expect(decomposeCalls).toBe(2);
    expect(joinerInputs).toHaveLength(1); // round 2 has one finished unit, so no join call is made
    expect(result.text).toBe("solved: new single lane");
    expect(result.text).not.toContain("old part");
    expect(result.deliverable).toBe(true);
  });

  it("surfaces each member's tool calls onto the tree (agent.tool → toolCount + lastTool per member)", async () => {
    const provider = new ElasticFixtureProvider(["scan pricing pages", "read the docs"]);
    // A tool-capable member runner: unit u0 fires two tools (last = read_file), u1 fires one failing tool.
    const memberRunner: ElasticMemberRunner = async ({ unit }) => {
      const tr = (name: string, ok: boolean): ToolResult => ({ id: `${unit.id}-${name}`, name, ok, content: { ran: name } });
      const toolResults = unit.id === "u0"
        ? [tr("web_search", true), tr("read_file", true)]
        : [tr("run_command", false)];
      return { text: `solved ${unit.subtask}`, toolResults };
    };

    const events: SocietyEvent[] = [];
    const result = await runElasticSocietyChatTurn({
      text: "compare pricing and docs",
      provider,
      memberRunner,
      onEvent: (e) => events.push(e),
    });

    // agent.tool events were emitted (ADDITIVE — the transcript path is untouched).
    const toolEvents = events.filter((e) => e.kind === "agent.tool");
    expect(toolEvents.length).toBe(3); // 2 for member u0 + 1 for member u1

    const root = result.tree.nodes.get("elastic-root")!;
    const agents = root.agents;
    // Every member's tool calls are counted, and the LATEST tool name is remembered for the ⎿ badge.
    const withTwo = agents.find((a) => a.toolCount === 2)!;
    expect(withTwo.lastTool).toBe("read_file");
    expect(withTwo.lastToolOk).toBe(true);
    const withFail = agents.find((a) => a.lastTool === "run_command")!;
    expect(withFail.toolCount).toBe(1);
    expect(withFail.lastToolOk).toBe(false);
    expect(result.tree.totalTools).toBe(3);
  });

  it("recalls shared brain context into elastic work and contributes the joined result through the verifier gate", async () => {
    const provider = new ElasticFixtureProvider(["inspect memory organ", "inspect society organ"]);
    const contributions: BrainContribution[] = [];
    const brain: SocietyBrain = {
      dir: "test-brain",
      shared: true,
      async recall() {
        return {
          ...EMPTY_BRAIN_RECALL,
          insights: ["UNIQUE_ELASTIC_RECALL_42 reuse the memory/society integration plan"],
          decompositions: [{ goal: "prior organism wiring", subtasks: ["memory", "society"] }],
          toolNames: ["prior_helper_tool"],
        };
      },
      async contribute(c) {
        contributions.push(c);
        return { written: true };
      },
    };

    const result = await runElasticSocietyChatTurn({
      text: "compare the memory and society organs",
      provider,
      brain,
      sessionId: "sess-elastic",
      verifyNode: async () => ({ ok: true, reason: "execution passed (bash, exit 0)" }),
    });

    const prompts = provider.seen.join(" ");
    expect(prompts).toContain("UNIQUE_ELASTIC_RECALL_42");
    expect(prompts).toContain("prior_helper_tool");
    expect(prompts).toContain("FORGED_TOOL:");
    // P5 — the standing search-query rule rides the same member guidance preamble into elastic member prompts.
    expect(prompts).toContain(MEMBER_SEARCH_QUERY_GUIDANCE);
    expect(prompts).toContain("validate that its response is successful");
    expect(prompts).toContain("batch them instead of spending one shared tool call per entity");
    expect(result.text).toBe("MERGED FINAL ANSWER");
    expect(contributions).toHaveLength(1);
    expect(contributions[0]).toMatchObject({
      goal: "compare the memory and society organs",
      artifact: "MERGED FINAL ANSWER",
      executionVerified: true,
      decomposition: ["inspect memory organ", "inspect society organ"],
      provenance: { source: "elastic-society-chat", sessionId: "sess-elastic" },
    });
    expect(contributions[0]?.insight).toContain("elastic 2-member fork-join society");
  });
});

describe("runElasticSocietyChatTurn — DEFECT 2 fail-closed finalization (live audit 2026-08-05 case 2e)", () => {
  // The leak: an engaged elastic run ended with completed lanes but no assembled answer, and the turn
  // presented raw mid-deliberation reasoning as the final message. These tests pin the two rules:
  // completed lanes get ASSEMBLED, and reasoning/scratchpad text is NEVER the answer.
  const JOINER_SCRATCHPAD =
    "Let me integrate these parts. Actually, looking back at the task tree, I can see the workflow " +
    "status is not settled yet, so I should continue the drive manually.";

  it("assembles the completed lanes when a bound stops the run between fork and join (never 'nothing usable' over finished lanes)", async () => {
    const provider = new ElasticFixtureProvider(["name two colors", "name two animals", "slow corroboration"]);
    // Two findings finish before the deadline; an uncooperative third member must not hold
    // settlement or later replace the partial receipt with its late response.
    const memberRunner: ElasticMemberRunner = async ({ unit }) => {
      if (unit.id === "u2") {
        await new Promise((resolve) => setTimeout(resolve, 250));
        return "Late corroboration";
      }
      return unit.id === "u0"
        ? "FINAL ANSWER: azure and crimson"
        : "FINAL ANSWER: eagle and lion";
    };
    const result = await runElasticSocietyChatTurn({
      text: "name 2 colors and 2 animals",
      provider,
      memberRunner,
      deadlineMs: 100,
    });

    // Both completed lanes are in the reply (assembled deterministically — no budget left for the joiner)…
    expect(result.text).toContain("azure and crimson");
    expect(result.text).toContain("eagle and lion");
    // …honestly marked partial, and NOT the old dishonest "nothing usable" claim over finished lanes.
    expect(result.text).toContain("Partial result");
    expect(result.text).not.toContain("Nothing usable");
    expect(result.deliverable).toBe(false);
    expect(result.tree.final).toBe(result.text);
    expect(result.text).not.toContain("Late corroboration");
    expect(provider.calls).not.toContain("elastic-joiner");
    // A bound changes delivery status, not candidate accounting: the same terminal values that
    // completed before the stop remain visible to the generic reconciliation boundary.
    expect(result.candidateReconciliation).toMatchObject({
      workerCandidates: [
        { unitId: "u0", normalized: "azure and crimson", concrete: true },
        { unitId: "u1", normalized: "eagle and lion", concrete: true },
      ],
      concreteCandidates: ["azure and crimson", "eagle and lion"],
      conflictingConcreteCandidates: true,
      synthesizedCandidate: "eagle and lion",
      synthesizedDiffersFromWorkers: false,
      required: true,
    });
  });

  it("never presents joiner scratchpad as the answer — verify rejects it, then the guard falls back to the lanes' outputs", async () => {
    const provider = new ElasticFixtureProvider(["research alpha", "research beta"], JOINER_SCRATCHPAD);
    const result = await runElasticSocietyChatTurn({
      text: "compare alpha and beta",
      provider,
      deadlineMs: 80, // the joiner keeps leaking; the deadline bounds the re-integrate loop
    });

    // The lanes' own outputs are the answer (deterministic assembly + honest partial note)…
    expect(result.text).toContain("solved: research alpha");
    expect(result.text).toContain("solved: research beta");
    expect(result.text).toContain("Partial result");
    expect(result.deliverable).toBe(false);
    // …and NOT one word of the leaked reasoning.
    expect(result.text).not.toContain("Let me");
    expect(result.text).not.toContain("workflow status");
    expect(result.tree.final).toBe(result.text);
  });

  it("a lone scratchpad member yields an honest close, never the leaked prose", async () => {
    const provider = new ElasticFixtureProvider(["the whole task"]);
    const memberRunner: ElasticMemberRunner = async () =>
      "Let me continue the task tree manually. I can see from the workflow status that nothing settled.";
    const result = await runElasticSocietyChatTurn({
      text: "do the thing",
      provider,
      memberRunner,
      deadlineMs: 80,
    });

    expect(result.text).not.toContain("Let me");
    expect(result.text).not.toContain("workflow status");
    expect(result.text).toContain("stopped before producing an answer");
    expect(result.deliverable).toBe(false);
  });
});

describe("elastic lane fan-out contract (fan-out-limits.ts)", () => {
  it("forks seven members four-at-a-time BY DEFAULT — the raised default width and concurrency are physical", async () => {
    // Old defaults (6 members, 3 concurrent) could never satisfy this: seven units need a membership
    // default ≥ 7, and the barrier only releases when a FOURTH member is inside its lane at once.
    // A regression fails by timeout, never by a lucky interleaving.
    const units = ["u1", "u2", "u3", "u4", "u5", "u6", "u7"];
    const provider = new ElasticFixtureProvider(units);
    const entered: string[] = [];
    let releaseAll!: () => void;
    const allEntered = new Promise<void>((resolve) => { releaseAll = resolve; });
    const memberRunner: ElasticMemberRunner = async ({ unit }) => {
      entered.push(unit.id);
      if (entered.length === 4) releaseAll();
      await allEntered;
      return `solved: ${unit.id}`;
    };

    const result = await runElasticSocietyChatTurn({
      text: "work all seven units",
      provider,
      memberRunner,
    });

    expect(entered).toHaveLength(7); // every unit earned a member — no width-6 clipping
    expect(result.text).toContain("MERGED FINAL ANSWER");
  });

  it("honours the OMEGA_SOCIETY_FAN_OUT_CONCURRENCY override when the caller passes no width", async () => {
    vi.stubEnv("OMEGA_SOCIETY_FAN_OUT_CONCURRENCY", "6");
    try {
      const units = ["u1", "u2", "u3", "u4", "u5", "u6"];
      const provider = new ElasticFixtureProvider(units);
      const entered: string[] = [];
      let releaseAll!: () => void;
      const allEntered = new Promise<void>((resolve) => { releaseAll = resolve; });
      const memberRunner: ElasticMemberRunner = async ({ unit }) => {
        entered.push(unit.id);
        if (entered.length === 6) releaseAll(); // only a 6-wide wave releases the barrier
        await allEntered;
        return `solved: ${unit.id}`;
      };

      await runElasticSocietyChatTurn({ text: "work all six units", provider, memberRunner });

      expect(entered).toHaveLength(6);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("uses a caller-supplied concurrency past the shared default ceiling of 32 as given (omega society run --max-concurrent-subtasks)", async () => {
    const units = Array.from({ length: 80 }, (_, index) => `unit-${index + 1}`);
    const provider = new ElasticFixtureProvider(units);
    let inFlight = 0;
    let peakInFlight = 0;
    const memberRunner: ElasticMemberRunner = async ({ unit }) => {
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      return `solved: ${unit.id}`;
    };

    await runElasticSocietyChatTurn({
      text: "work forty units",
      provider,
      memberRunner,
      maxMembers: 80,
      maxConcurrent: 64, // the caller's width: 64 at once, the other 16 wait
    });

    expect(peakInFlight).toBe(64);
  });
});

describe("a plan with more parts than members loses no part", () => {
  const PARTS = Array.from({ length: 10 }, (_, i) => `read area ${String.fromCharCode(97 + i)}`);
  const assigned = async (parts: string[], options: { maxMembers?: number; splitByParts?: boolean }) => {
    const given: string[] = [];
    const memberRunner: ElasticMemberRunner = async ({ unit }) => {
      given.push(unit.subtask);
      return `solved: ${unit.id}`;
    };
    const result = await runElasticSocietyChatTurn({ text: "read every area", provider: new ElasticFixtureProvider(parts), memberRunner, ...options });
    return { given, result };
  };
  const ownersOf = (given: readonly string[], part: string) => given.filter((subtask) => subtask.includes(part)).length;

  it.each([1, 3, 4, 9])("split by parts: %i members own all 10 parts, each part once, evenly", async (maxMembers) => {
    const { given, result } = await assigned(PARTS, { maxMembers, splitByParts: true });
    expect(given).toHaveLength(maxMembers);
    for (const part of PARTS) expect(ownersOf(given, part), part).toBe(1);
    const sizes = given.map((subtask) => PARTS.filter((part) => subtask.includes(part)).length);
    expect(Math.max(...sizes) - Math.min(...sizes)).toBeLessThanOrEqual(1);
    expect(result.elasticPlan?.members).toBe(maxMembers);
  });

  it("chat's default 8 members keep all 10 parts, and the primary executor keeps its own task only", async () => {
    const { given } = await assigned(PARTS, {});
    expect(given).toHaveLength(8);
    for (const part of PARTS) expect(ownersOf(given, part), part).toBe(1);
    expect(given).toContain(PARTS[0]);
  });

  it("a plan that fits is given as it came, one part a member", async () => {
    const { given } = await assigned(PARTS.slice(0, 3), { maxMembers: 3, splitByParts: true });
    expect([...given].sort()).toEqual(PARTS.slice(0, 3));
  });
});
