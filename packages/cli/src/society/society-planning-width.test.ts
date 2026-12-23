/**
 * Many named teams at once: every model call of the run (each team's planning, its members, the roster and the
 * synthesis) counts against one width, a rate limit on a planning call is retried like any other, a team that still
 * cannot plan is named and the run is not delivered, holding and pausing still work, and a run stopped at its budget or time limit names the parts
 * nobody finished. Every model is scripted, and the calls in flight are counted at the provider.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  createSocietyTreeControl,
  SOCIETY_GOAL_PLANNER_AGENT_ID,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
} from "@omega/core";
import { afterEach, describe, expect, it } from "vitest";

import { createChatReasoningEffortProvider } from "../chat/reasoning-effort-provider.js";
import { societyCommand } from "../society-command.js";
import { runElasticSocietyChatTurn } from "./elastic-turn.js";
import { societyCallProvider, withSocietyModelRetry } from "./society-model-retry.js";
import { runSocietyChatTurn } from "./society-turn.js";
import { societyUnfinishedNote } from "./unfinished-parts.js";

const promptOf = (request: ModelRequest): string =>
  request.messages
    .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
    .join("\n");
const teamsOf = (count: number): string[] =>
  Array.from({ length: count }, (_, i) => `team-${String(i + 1).padStart(2, "0")}`);

interface TeamsModelOptions {
  readonly parts?: number;
  readonly memberMs?: number;
  /** The provider answers 429 to a call past this many in flight. */
  readonly limit?: number;
  /** Teams (or `root`) whose planning call always fails. */
  readonly cannotPlan?: readonly string[];
  /** What a failed planning call says. */
  readonly refusal?: string;
  /** The planned parts form a chain: each needs the one before it. */
  readonly chain?: boolean;
  /** Parts whose member call always fails. */
  readonly cannotDo?: RegExp;
  /** A call that names a team's helper is answered only by its cancel. */
  readonly namingHangs?: boolean;
}

/** Plans `parts` parts for each named team and one for the root, and records every call made and answered. */
function teamsModel({
  parts = 2,
  memberMs = 5,
  limit,
  cannotPlan = [],
  refusal = "the planner is not available",
  chain = false,
  cannotDo,
  namingHangs = false,
}: TeamsModelOptions = {}) {
  const stats = {
    inFlight: 0,
    peak: 0,
    refused: 0,
    planned: [] as string[],
    done: [] as string[],
    started: [] as string[],
    naming: 0,
  };
  const usage = { inputTokens: 100, outputTokens: 10, totalTokens: 110 };
  const answer = async (request: ModelRequest): Promise<ModelResponse> => {
    const prompt = promptOf(request);
    if (prompt.includes("Propose the specialist roster"))
      return { content: "checker-one, checker-two", usage };
    if (request.agent.id === SOCIETY_GOAL_PLANNER_AGENT_ID) {
      const team = prompt.includes("omega-society-child-handoff")
        ? "root"
        : (/Parallel team \d+: (team-\d+)/u.exec(prompt)?.[1] ?? "root");
      if (cannotPlan.includes(team)) throw Object.assign(new Error(refusal), { status: 400 });
      stats.planned.push(team);
      return {
        content: JSON.stringify({
          mode: "society",
          rationale: "areas",
          ...(chain ? { chainReason: "each area is read with the one before it" } : {}),
          subtasks: Array.from({ length: team === "root" ? 1 : parts }, (_, i) => ({
            id: `s${i + 1}`,
            objective: team === "root" ? "put the areas together" : `inspect ${team} area ${i + 1}`,
            role: "research",
            dependsOn: chain && i > 0 ? [`s${i}`] : [],
            successCriterion: `area ${i + 1} is inspected`,
          })),
        }),
        usage,
      };
    }
    const own = /Complete subtask s\d+: inspect (team-\d+ area \d+)/u.exec(prompt)?.[1];
    if (own !== undefined) stats.started.push(own);
    const names = prompt.includes("Name the ONE specialist role");
    if (names) stats.naming += 1;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, names && namingHangs ? 60_000 : memberMs);
      request.signal?.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          reject(new Error("aborted"));
        },
        { once: true },
      );
    });
    if (own !== undefined && cannotDo?.test(own) === true) throw new Error("cannot be inspected");
    if (own === undefined) return { content: "All areas are inspected.", usage };
    stats.done.push(own);
    return { content: `Inspected ${own}: it is in order.`, usage };
  };
  const provider: ModelProvider = {
    id: "scripted-teams",
    supports: ["text"],
    async generate(request) {
      if (limit !== undefined && stats.inFlight >= limit) {
        stats.refused += 1;
        throw Object.assign(new Error("Rate limit reached"), { status: 429, replaySafe: true });
      }
      stats.inFlight += 1;
      stats.peak = Math.max(stats.peak, stats.inFlight);
      try {
        await new Promise((resolve) => setTimeout(resolve, 2));
        return await answer(request);
      } finally {
        stats.inFlight -= 1;
      }
    },
  };
  return { provider, stats };
}
/** Polls until `met` holds. */
async function until(met: () => boolean): Promise<void> {
  const end = Date.now() + 20_000;
  while (!met()) {
    if (Date.now() > end) throw new Error("the run never got there");
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}
const everyPart = (teams: readonly string[], parts: number): string[] =>
  teams.flatMap((team) => Array.from({ length: parts }, (_, i) => `${team} area ${i + 1}`));

describe("every model call of a run with many teams counts against one width", () => {
  it("40 teams, no width set: at most 16 calls at once, as 4 teams have, and every part of every team is done once", async () => {
    const { provider, stats } = teamsModel();
    const teams = teamsOf(40);
    const result = await runSocietyChatTurn({
      text: "Inspect it all",
      provider,
      parallelTeams: teams,
    });
    expect(stats.peak).toBe(16);
    expect([...stats.done].sort()).toEqual(everyPart(teams, 2));
    expect(result.deliverable).toBeUndefined();
    expect(result.unfinished).toBeUndefined();
  }, 60_000);

  it("a width that is set covers planning too: 12 teams at 3", async () => {
    const { provider, stats } = teamsModel();
    const teams = teamsOf(12);
    await runSocietyChatTurn({
      text: "Inspect it all",
      provider,
      parallelTeams: teams,
      maxConcurrentSubtasks: 3,
    });
    expect(stats.peak).toBe(3);
    expect([...stats.done].sort()).toEqual(everyPart(teams, 2));
  }, 60_000);

  it("a fifth team does not slow the run: 5 teams of 3 parts all work at once", async () => {
    const { provider, stats } = teamsModel({ parts: 3, memberMs: 400 });
    await runSocietyChatTurn({ text: "Inspect it all", provider, parallelTeams: teamsOf(5) });
    expect(stats.peak).toBe(15);
  }, 60_000);

  it("parts that need the one before them run in order, in every team, while the teams share the width", async () => {
    const { provider, stats } = teamsModel({ parts: 3, chain: true });
    const teams = teamsOf(8);
    await runSocietyChatTurn({
      text: "Inspect it all",
      provider,
      parallelTeams: teams,
      maxConcurrentSubtasks: 4,
    });
    for (const team of teams) {
      const own = (list: readonly string[]) => list.filter((part) => part.startsWith(`${team} `));
      expect(own(stats.done)).toEqual(everyPart([team], 3));
      expect(own(stats.started)).toEqual(everyPart([team], 3));
    }
  }, 60_000);
});

describe("holding the run and pausing one member still work when many teams share the width", () => {
  it("a hold starts no new model call, planning included, until the release; then every part is done once", async () => {
    const { provider, stats } = teamsModel({ parts: 3, memberMs: 20 });
    const teams = teamsOf(8);
    const control = createSocietyTreeControl();
    let calls = 0;
    const counted: ModelProvider = {
      ...provider,
      generate: (request) => {
        calls += 1;
        return provider.generate(request);
      },
    };
    const run = runSocietyChatTurn({
      text: "Inspect it all",
      provider: counted,
      parallelTeams: teams,
      control,
      maxConcurrentSubtasks: 3,
    });
    await until(() => stats.planned.length >= 3);
    control.hold("look first");
    await until(() => stats.inFlight === 0);
    const atHold = calls;
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(calls).toBe(atHold);
    expect(stats.done.length).toBeLessThan(24);
    control.release();
    const result = await run;
    expect(result.deliverable).toBeUndefined();
    expect(stats.peak).toBeLessThanOrEqual(3);
    expect([...stats.done].sort()).toEqual(everyPart(teams, 3));
  }, 60_000);

  it.each([
    ["at the default width", undefined],
    ["at a width of 1", 1],
  ])(
    "%s, a paused member's next part waits while every other team finishes, and a resume ends the run",
    async (_name, width) => {
      const { provider, stats } = teamsModel({ parts: 3, chain: true, memberMs: 20 });
      const teams = teamsOf(8);
      const control = createSocietyTreeControl();
      let paused: string | undefined;
      const run = runSocietyChatTurn({
        text: "Inspect it all",
        provider,
        parallelTeams: teams,
        control,
        ...(width !== undefined ? { maxConcurrentSubtasks: width } : {}),
        beforeMemberTask: (input) => {
          // A pause holds the member's next task, and the same member has part 3.
          if (input.objective.includes("team-03 area 2") && control.pause(input.taskId, "wait"))
            paused = input.taskId;
        },
      });
      await until(() => stats.done.length === 23);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(stats.started.filter((part) => part.startsWith("team-03"))).toEqual(
        everyPart(["team-03"], 2),
      );
      expect(control.resume(paused!)).toBe(true);
      const result = await run;
      expect(result.deliverable).toBeUndefined();
      expect(stats.started.filter((part) => part.startsWith("team-03"))).toEqual(
        everyPart(["team-03"], 3),
      );
      if (width !== undefined) expect(stats.peak).toBe(width);
      expect([...stats.done].sort()).toEqual(everyPart(teams, 3));
    },
    60_000,
  );
});

describe("a member stopped while it is paused", () => {
  it("at a width of 1: only its own parts are left undone, and the run ends", async () => {
    const { provider, stats } = teamsModel({ parts: 3, chain: true });
    const teams = teamsOf(4);
    const control = createSocietyTreeControl();
    let paused: string | undefined;
    const run = runSocietyChatTurn({
      text: "Inspect it all",
      provider,
      parallelTeams: teams,
      control,
      maxConcurrentSubtasks: 1,
      beforeMemberTask: (input) => {
        // The member that does part 2 has part 3 as well: the pause holds that one.
        if (input.objective.includes("team-02 area 2") && control.pause(input.taskId, "wait"))
          paused = input.taskId;
      },
    });
    await until(() => stats.done.length === 11);
    expect(control.stop(paused!, "not needed")).toBe(true);
    const result = await run;
    expect([...stats.done].sort()).toEqual(
      everyPart(teams, 3).filter((part) => part !== "team-02 area 3"),
    );
    expect(result.unfinished?.map((entry) => entry.part)).toEqual(["inspect team-02 area 3"]);
    expect(stats.peak).toBe(1);
  }, 60_000);
});

describe("a rate limit inside a society is retried", () => {
  /** The line-mode chat's provider: no retry of its own, and a retrying copy for a society's calls. */
  const chatProvider = (inner: ModelProvider): ModelProvider =>
    createChatReasoningEffortProvider(inner, {
      getEffort: () => "medium",
      getModel: () => "scripted",
      callProvider: societyCallProvider(inner, {}),
    });

  it("40 teams on a provider that allows 5 calls at once: every team plans and every part is done once", async () => {
    const { provider, stats } = teamsModel({ limit: 5 });
    const teams = teamsOf(40);
    const result = await runSocietyChatTurn({
      text: "Inspect it all",
      provider: chatProvider(provider),
      parallelTeams: teams,
    });
    expect(stats.refused).toBeGreaterThan(0);
    expect([...stats.planned].sort()).toEqual(["root", ...teams]);
    expect([...stats.done].sort()).toEqual(everyPart(teams, 2));
    expect(result.unfinished).toBeUndefined();
  }, 60_000);

  it("a call outside a society is sent once, as before", async () => {
    let calls = 0;
    const provider = chatProvider({
      id: "limited",
      supports: ["text"],
      generate: async () => {
        calls += 1;
        throw Object.assign(new Error("Rate limit reached"), { status: 429, replaySafe: true });
      },
    });
    await expect(
      provider.generate({
        agent: { id: "chat", name: "chat", instructions: "", model: "m" },
        messages: [],
        tools: [],
        modalities: ["text"],
      }),
    ).rejects.toThrow("Rate limit");
    expect(calls).toBe(1);
  });

  it("a cancel ends the wait before a retry at once", async () => {
    const stop = new AbortController();
    const provider = chatProvider({
      id: "limited",
      supports: ["text"],
      generate: async () => {
        setTimeout(() => stop.abort(new Error("stop now")), 5);
        throw Object.assign(new Error("Rate limit reached"), {
          status: 429,
          replaySafe: true,
          retryAfterMs: 30_000,
        });
      },
    });
    const startedAt = Date.now();
    await expect(
      withSocietyModelRetry(() =>
        provider.generate({
          agent: { id: "a", name: "a", instructions: "", model: "m" },
          messages: [],
          tools: [],
          modalities: ["text"],
          signal: stop.signal,
        }),
      ),
    ).rejects.toThrow("stop now");
    expect(Date.now() - startedAt).toBeLessThan(5_000);
  });
});

describe("a team that cannot plan", () => {
  it("is named with the reason, the other teams' work is kept, and the turn is not delivered", async () => {
    const { provider, stats } = teamsModel({ cannotPlan: ["team-02"] });
    const teams = teamsOf(6);
    const result = await runSocietyChatTurn({
      text: "Inspect it all",
      provider,
      parallelTeams: teams,
    });
    expect(result.deliverable).toBe(false);
    expect(result.text).toContain("the planning call failed: the planner is not available");
    expect(result.unfinished).toEqual([
      {
        team: "team-02",
        part: "the whole team",
        reason: "the planning call failed: the planner is not available",
      },
    ]);
    expect([...stats.done].sort()).toEqual(
      everyPart(
        teams.filter((team) => team !== "team-02"),
        2,
      ),
    );
  }, 60_000);

  it("a key in the provider's refusal is masked everywhere the reason is shown", async () => {
    const shaped = ["sk", "proj", "Zq7".repeat(14)].join("-");
    const saved = "9f".repeat(20);
    process.env["OPENAI_API_KEY"] = saved;
    try {
      const { provider } = teamsModel({
        cannotPlan: ["team-02"],
        refusal: `bad key ${shaped} (${saved})`,
      });
      const result = await runSocietyChatTurn({
        text: "Inspect it all",
        provider,
        parallelTeams: teamsOf(6),
      });
      const shown = JSON.stringify([
        result.text,
        result.unfinished,
        [...result.tree.nodes.values()],
      ]);
      expect(shown).toContain("the planning call failed: bad key");
      expect(shown).not.toContain(shaped);
      expect(shown).not.toContain(saved);
    } finally {
      delete process.env["OPENAI_API_KEY"];
    }
  }, 60_000);
});

describe("a run that stops names the parts nobody finished", () => {
  it("at its budget: the undone parts of each team, and none that was finished", async () => {
    const { provider, stats } = teamsModel({ parts: 3 });
    const teams = teamsOf(6);
    const result = await runSocietyChatTurn({
      text: "Inspect it all",
      provider,
      parallelTeams: teams,
      maxConcurrentSubtasks: 2,
      getWorkBlockReason: () => (stats.done.length >= 7 ? "the budget is spent" : undefined),
    });
    expect(result.deliverable).toBe(false);
    const undone = (result.unfinished ?? []).map((entry) => entry.part.replace("inspect ", ""));
    expect(undone.length).toBeGreaterThan(0);
    expect([...stats.done, ...undone].sort()).toEqual(everyPart(teams, 3));
    for (const part of undone) expect(result.text).toContain(`"inspect ${part}"`);
  }, 60_000);

  for (const [count, width, members, depth] of [
    [4, 2, 5, 3],
    [8, 2, 6, 3],
    [20, undefined, 24, 3],
    [8, 2, 6, 2],
    [20, undefined, 24, 2],
  ] as const) {
    it(`at its budget while teams wait to name a helper: ${count} teams, width ${width ?? "not set"}, depth ${depth}`, async () => {
      const { provider, stats } = teamsModel({ cannotDo: / area 2$/u });
      const teams = teamsOf(count);
      const result = await runSocietyChatTurn({
        text: "Inspect it all",
        provider,
        parallelTeams: teams,
        depth,
        ...(width !== undefined ? { maxConcurrentSubtasks: width } : {}),
        getWorkBlockReason: () =>
          stats.started.length >= members ? "the budget is spent" : undefined,
      });
      expect(result.deliverable).toBe(false);
      expect(result.text).toContain("the budget is spent");
      expect(result.usage.inputTokens).toBeGreaterThan(0);
      expect(stats.done.length).toBeGreaterThan(0);
      for (const part of stats.done) expect(result.text).toContain(`Inspected ${part}:`);
      const undone = (result.unfinished ?? []).map((entry) => entry.part.replace("inspect ", ""));
      expect([...stats.done, ...undone].sort()).toEqual(everyPart(teams, 2));
    }, 60_000);
  }

  it("at its time limit while teams wait to name a helper: 4 teams, width 2, depth 3", async () => {
    // Two teams ask for a helper's name and two wait for a place when each limit ends.
    const runs = [4_000, 4_010, 4_020, 4_030, 4_040, 4_050].map(async (maxWallClockMs) => {
      const { provider, stats } = teamsModel({ cannotDo: / area 2$/u, namingHangs: true });
      const teams = teamsOf(4);
      const result = await runSocietyChatTurn({
        text: "Inspect it all",
        provider,
        parallelTeams: teams,
        depth: 3,
        maxConcurrentSubtasks: 2,
        maxWallClockMs,
      });
      expect(stats.naming).toBe(2);
      expect(result.deliverable).toBe(false);
      expect(result.text).toContain(`maxWallClockMs:${maxWallClockMs}`);
      expect(result.usage.inputTokens).toBeGreaterThan(0);
      expect([...stats.done].sort()).toEqual(teams.map((team) => `${team} area 1`));
      for (const part of stats.done) expect(result.text).toContain(`Inspected ${part}:`);
      expect(result.unfinished?.map((entry) => entry.part).sort()).toEqual(
        teams.map((team) => `inspect ${team} area 2`),
      );
    });
    await Promise.all(runs);
  }, 60_000);

  it("a cancel by the user while teams wait to name a helper still ends the turn", async () => {
    const { provider, stats } = teamsModel({ cannotDo: / area 2$/u, namingHangs: true });
    const stop = new AbortController();
    const turn = runSocietyChatTurn({
      text: "Inspect it all",
      provider,
      parallelTeams: teamsOf(4),
      depth: 3,
      maxConcurrentSubtasks: 2,
      signal: stop.signal,
    });
    const outcome = expect(turn).rejects.toThrow("stopped by the user");
    await until(() => stats.naming === 2);
    stop.abort(new Error("stopped by the user"));
    await outcome;
    expect(stats.naming).toBe(2);
  }, 60_000);

  it("at its time limit: the same, with each team's finished work under its own name only", async () => {
    const { provider, stats } = teamsModel({ parts: 3, memberMs: 300 });
    const teams = teamsOf(8);
    const result = await runSocietyChatTurn({
      text: "Inspect it all",
      provider,
      parallelTeams: teams,
      maxConcurrentSubtasks: 4,
      maxWallClockMs: 1_500,
    });
    expect(result.deliverable).toBe(false);
    const undone = (result.unfinished ?? []).map((entry) => entry.part.replace("inspect ", ""));
    expect(stats.done.length).toBeGreaterThan(0);
    expect([...stats.done, ...undone].sort()).toEqual(everyPart(teams, 3));
    for (const part of stats.done) expect(result.text.split(`Inspected ${part}:`).length).toBe(2);
    expect(result.text).toContain("### team-01\n\n");
  }, 60_000);

  it("names at most 30 parts under the answer and says how many more there are; the result has every one", () => {
    const note = societyUnfinishedNote(
      Array.from({ length: 34 }, (_, i) => ({
        team: "a team",
        part: `part ${i + 1}`,
        reason: "not started",
      })),
    );
    expect(note).toContain('Not done (34 parts):\n- a team: "part 1"; ');
    expect(note).toContain('"part 30"\n- and 4 more');
    expect(note).not.toContain("part 31");
    expect(societyUnfinishedNote([])).toBeUndefined();
  });

  it("on the elastic route: every part a member still had, not only the member", async () => {
    const parts = Array.from({ length: 7 }, (_, i) => `inspect area ${i + 1}`);
    let members = 0;
    const provider: ModelProvider = {
      id: "elastic",
      supports: ["text"],
      async generate(request) {
        if (request.agent.id === "elastic-decomposer")
          return { content: JSON.stringify({ subtasks: parts, why: "one per area" }) };
        members += 1;
        return { content: `Areas inspected by member ${members}, all in order.` };
      },
    };
    const result = await runElasticSocietyChatTurn({
      text: "Inspect it all",
      provider,
      splitByParts: true,
      maxMembers: 3,
      maxConcurrent: 1,
      spend: { blockReason: () => (members >= 1 ? "session budget" : undefined) },
    });
    expect(result.deliverable).toBe(false);
    // Three members share the 7 parts: the first had 1, 4 and 7.
    expect(result.unfinished?.map((entry) => entry.part)).toEqual(
      [2, 5, 3, 6].map((n) => `inspect area ${n}`),
    );
    expect(result.elasticPlan?.parts?.length).toBe(7);
    for (const n of [2, 5, 3, 6]) expect(result.text).toContain(`"inspect area ${n}"`);
  }, 60_000);
});

describe("omega society run", () => {
  const homes: string[] = [];
  afterEach(async () => {
    for (const home of homes.splice(0)) await rm(home, { recursive: true, force: true });
  });
  for (const route of ["fixed", "tree"] as const) {
    it(`--route ${route}: a plan that could not be made exits 1 and says why`, async () => {
      const home = await mkdtemp(path.join(tmpdir(), "omega-society-plan-"));
      homes.push(home);
      const { provider } = teamsModel({ cannotPlan: ["root"] });
      let out = "";
      const code = await societyCommand(
        ["run", "--goal", "Inspect it all", "--route", route, "--json"],
        {
          stdout: {
            write: (chunk: string) => {
              out += chunk;
              return true;
            },
          },
          stderr: { write: () => true },
          env: {
            HOME: home,
            OMEGA_HOME: path.join(home, ".omega"),
            OMEGA_BRAIN_DIR: path.join(home, "brain"),
          },
          resolveModel: async () => ({ ok: true, provider }),
        },
      );
      const report = JSON.parse(out) as { deliverable: boolean; terminatedBy: string };
      expect(code).toBe(1);
      expect(report.deliverable).toBe(false);
      expect(report.terminatedBy).toContain(
        "no plan was made: the planning call failed: the planner is not available",
      );
    }, 60_000);
  }
});
