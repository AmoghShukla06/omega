/**
 * `omega society run` with any number of members: `--max-agents` takes any whole number or `unlimited` (also 0) on
 * every route, and what bounds a run is how many members work at once (`--max-concurrent-subtasks`) and its budgets.
 *
 * - The flags: 33, 500, 5000 and unlimited are taken, and an empty, negative, fractional, worded or oversized value is
 *   refused (exit 2) with one message before any model resolves.
 * - Elastic: 300 members at a width of 16 all run and finish, never more than 16 at once, and each member keeps one
 *   bounded row of progress however long its part and its answer.
 * - A spent token budget starts no further member, so most of a 100-member run never starts.
 * - Fixed and tree take any member count.
 *
 * Every model is scripted; each call reports 15 tokens and answers after a short delay.
 */
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ModelProvider, ModelRequest, ModelResponse } from "@omega/core";
import { runElasticSocietyChatTurn } from "./society/elastic-turn.js";
import { runSociety } from "./society/run-society.js";
import { societyCommand, type SocietyCommandIo } from "./society-command.js";
import {
  parseSocietyRunCount,
  societyRunConcurrency,
  type SocietyModelResolution,
} from "./society-run-command.js";

const GOAL = "Survey every package in the monorepo";
const ANSWER = "Every package was surveyed: each has a README, tests and a changelog.";
const TREE_ANSWER = `${ANSWER}\n\n\`\`\`bash\nexit 0\n\`\`\``;
const ROSTER_PROMPT = "Propose the specialist roster";
const DECOMPOSE_PROMPT = "Return the JSON array of independent sub-tasks";
const ELASTIC_MEMBER = "You are one member of a team working in parallel";

let root: string;
// The elastic members' tool runtime is imported on the first elastic run: load it once, outside any test's time limit.
beforeAll(() => import("./society/member-copies-runtime.js"), 120_000);
beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "omega-society-any-count-"));
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

function promptOf(request: ModelRequest): string {
  return request.messages
    .map((message) =>
      typeof message.content === "string" ? message.content : JSON.stringify(message.content),
    )
    .join("\n");
}

/** A model that splits the goal into `parts` parts and answers each member after `delayMs`, counting members in flight. */
function swarmModel(
  parts: number,
  options: {
    readonly answer?: string;
    readonly part?: (i: number) => string;
    readonly delayMs?: number;
  } = {},
) {
  const stats = {
    memberCalls: 0,
    inFlight: 0,
    peak: 0,
    specs: [] as Array<string | undefined>,
    prompts: [] as string[],
  };
  const provider: ModelProvider = {
    id: "scripted-swarm",
    supports: ["text"],
    async generate(request: ModelRequest): Promise<ModelResponse> {
      const prompt = promptOf(request);
      const usage = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };
      if (prompt.includes(ROSTER_PROMPT)) return { content: "survey-lead, survey-critic", usage };
      if (prompt.includes(DECOMPOSE_PROMPT)) {
        return {
          content: JSON.stringify(
            Array.from({ length: parts }, (_, i) => options.part?.(i) ?? `survey package ${i + 1}`),
          ),
          usage,
        };
      }
      const member = prompt.includes(ELASTIC_MEMBER);
      if (member) {
        stats.memberCalls += 1;
        stats.prompts.push(prompt);
        stats.inFlight += 1;
        stats.peak = Math.max(stats.peak, stats.inFlight);
      }
      try {
        await new Promise((resolve) => setTimeout(resolve, options.delayMs ?? 2));
        return { content: options.answer ?? ANSWER, usage };
      } finally {
        if (member) stats.inFlight -= 1;
      }
    },
  };
  const resolveModel = async (spec: string | undefined): Promise<SocietyModelResolution> => {
    stats.specs.push(spec);
    return { ok: true, provider };
  };
  return { provider, stats, resolveModel };
}

async function run(args: readonly string[], resolveModel: SocietyCommandIo["resolveModel"]) {
  let out = "";
  let err = "";
  const base = await mkdtemp(path.join(root, "home-"));
  await mkdir(path.join(base, ".omega"), { recursive: true });
  const io: SocietyCommandIo = {
    stdout: {
      write: (chunk: string) => {
        out += chunk;
        return true;
      },
    },
    stderr: {
      write: (chunk: string) => {
        err += chunk;
        return true;
      },
    },
    env: {
      HOME: base,
      OMEGA_HOME: path.join(base, ".omega"),
      OMEGA_BRAIN_DIR: path.join(base, "brain"),
    },
    ...(resolveModel !== undefined ? { resolveModel } : {}),
  };
  const code = await societyCommand(["run", "--goal", GOAL, ...args], io);
  return { code, out, err };
}

interface RunReport {
  route: string;
  deliverable: boolean;
  terminatedBy: string | null;
  result: string;
  members: Array<{ id: string; role: string; nodeId: string; status: string }>;
}

describe("--max-agents and --max-concurrent-subtasks take any count", () => {
  it("parses any whole number and unlimited, and refuses anything else", () => {
    for (const [raw, value] of [
      ["33", 33],
      ["500", 500],
      ["5000", 5000],
      ["unlimited", Number.POSITIVE_INFINITY],
      ["0", Number.POSITIVE_INFINITY],
    ] as const) {
      expect(parseSocietyRunCount(raw, true), raw).toBe(value);
    }
    for (const raw of ["", "-1", "1.5", "many", "1e3", " 7", "9".repeat(400)])
      expect(parseSocietyRunCount(raw, true), raw).toBeNaN();
    expect(parseSocietyRunCount("unlimited", false)).toBeNaN();
    expect(parseSocietyRunCount("0", false)).toBeNaN();
    expect(parseSocietyRunCount(undefined, true)).toBeUndefined();
  });

  it("refuses a bad --max-agents or --max-concurrent-subtasks before any model resolves (exit 2)", async () => {
    for (const raw of ["", "-1", "1.5", "many"]) {
      const model = swarmModel(1);
      const result = await run(["--route", "elastic", "--max-agents", raw], model.resolveModel);
      expect(result.code, raw).toBe(2);
      expect(result.err).toBe(
        `society run: --max-agents needs a whole number of at least 1, or unlimited (also 0) for no member limit, not ${JSON.stringify(raw)}.\n`,
      );
      expect(model.stats.specs).toEqual([]);
    }
    for (const raw of ["0", "unlimited", "-4"]) {
      const model = swarmModel(1);
      const result = await run(
        ["--route", "elastic", "--max-concurrent-subtasks", raw],
        model.resolveModel,
      );
      expect(result.code, raw).toBe(2);
      expect(result.err).toBe(
        `society run: --max-concurrent-subtasks needs a whole number of members at once of at least 1, not ${JSON.stringify(raw)}.\n`,
      );
      expect(model.stats.specs).toEqual([]);
    }
  });

  it("elastic takes 33, 500, 5000 and unlimited, and runs every part of the goal", async () => {
    for (const value of ["33", "500", "5000", "unlimited"]) {
      const model = swarmModel(40);
      const result = await run(
        ["--route", "elastic", "--max-agents", value, "--json"],
        model.resolveModel,
      );
      expect(result.code, `${value}: ${result.err}`).toBe(0);
      const report = JSON.parse(result.out) as RunReport;
      expect(report.members.length, value).toBe(value === "33" ? 33 : 40);
      expect(model.stats.peak, value).toBeLessThanOrEqual(32);
    }
  });

  it("the default width: --max-agents up to 32 as before, above it min(32, 2 x CPUs), the env setting over both", () => {
    expect(societyRunConcurrency(undefined, {})).toBeUndefined();
    expect(societyRunConcurrency(8, {})).toBe(8);
    expect(societyRunConcurrency(32, {}, 1)).toBe(32);
    expect(societyRunConcurrency(33, {}, 4)).toBe(8);
    expect(societyRunConcurrency(5000, {}, 64)).toBe(32);
    expect(societyRunConcurrency(Number.POSITIVE_INFINITY, {}, 2)).toBe(4);
    expect(societyRunConcurrency(5000, { OMEGA_SOCIETY_FAN_OUT_CONCURRENCY: "3" })).toBe(3);
  });
});

describe("elastic runs any number of members, bounded by the width", { timeout: 60_000 }, () => {
  it("300 members at --max-concurrent-subtasks 16: all start and finish, never more than 16 at once", async () => {
    const model = swarmModel(300, { delayMs: 3 });
    const result = await run(
      ["--route", "elastic", "--max-agents", "300", "--max-concurrent-subtasks", "16", "--json"],
      model.resolveModel,
    );
    expect(result.code, result.err).toBe(0);
    const report = JSON.parse(result.out) as RunReport;
    expect(report).toMatchObject({ route: "elastic", deliverable: true, terminatedBy: null });
    expect(report.members).toHaveLength(300);
    expect(new Set(report.members.map((member) => member.id)).size).toBe(300);
    expect(report.members.every((member) => member.status === "ok")).toBe(true);
    expect(model.stats.memberCalls).toBe(300);
    expect(model.stats.peak).toBe(16);
  });

  it("a plan with more parts than --max-agents reaches the members whole, and the report counts the members", async () => {
    const model = swarmModel(10, { part: (i) => `survey package ${String.fromCharCode(97 + i)}.` });
    const result = await run(
      ["--route", "elastic", "--max-agents", "3", "--json"],
      model.resolveModel,
    );
    expect(result.code, result.err).toBe(0);
    expect(model.stats.memberCalls).toBe(3);
    for (let i = 0; i < 10; i += 1) {
      const part = `survey package ${String.fromCharCode(97 + i)}.`;
      expect(
        model.stats.prompts.filter((prompt) => prompt.includes(part)),
        part,
      ).toHaveLength(1);
    }
    expect((JSON.parse(result.out) as RunReport).members).toHaveLength(3);
  });
  it("the text report lists the first 50 members and says how many there are", async () => {
    const result = await run(
      ["--route", "elastic", "--max-agents", "60", "--max-concurrent-subtasks", "8"],
      swarmModel(60).resolveModel,
    );
    expect(result.code, result.err).toBe(0);
    expect(result.out).toContain("  Members (60):\n    (the first 50; --json lists all 60)\n");
    expect(result.out.match(/^ {4}member \d+\/60 /gmu)).toHaveLength(50);
  });

  it("each member keeps one bounded row of progress, however long its part and its answer", async () => {
    const model = swarmModel(300, {
      part: (i) => `survey package ${i + 1}: ${"read every file. ".repeat(300)}`,
      answer: `${ANSWER} ${"detail ".repeat(2_000)}`,
    });
    let largest = 0;
    const result = await runElasticSocietyChatTurn({
      text: GOAL,
      provider: model.provider,
      maxMembers: 300,
      maxConcurrent: 16,
      minimumIndependentMembers: 1,
      onTree: (tree) => {
        for (const node of tree.nodes.values())
          for (const agent of node.agents) largest = Math.max(largest, agent.activity?.length ?? 0);
      },
    });
    const agents = [...result.tree.nodes.values()].flatMap((node) => node.agents);
    expect(agents).toHaveLength(300);
    expect(result.tree.totalAgents).toBe(300);
    expect(largest).toBeGreaterThan(0);
    expect(largest).toBeLessThanOrEqual(201);
    expect(model.stats.peak).toBe(16);
  });

  it("a spent --token-budget starts no further member: most of a 100-member run never starts", async () => {
    const model = swarmModel(100, { delayMs: 5 });
    const result = await run(
      [
        "--route",
        "elastic",
        "--max-agents",
        "100",
        "--max-concurrent-subtasks",
        "4",
        "--token-budget",
        "150",
        "--json",
      ],
      model.resolveModel,
    );
    expect(result.code, result.err).toBe(3);
    const report = JSON.parse(result.out) as RunReport;
    expect(report.terminatedBy).toMatch(/^stopped at the token budget: /u);
    expect(report.result).toMatch(
      /elastic society stopped at the token budget: \d+ of 150 tokens used \(--token-budget\)/u,
    );
    expect(report.result).not.toContain("stopped at the stopped");
    // 150 tokens is the decomposition and 9 members; at most 4 more were already running when it was spent.
    expect(model.stats.memberCalls).toBeLessThanOrEqual(9 + 4);
    expect(report.members.length).toBeLessThanOrEqual(9 + 4);
  });
});

describe("fixed and tree take any number of members", { timeout: 60_000 }, () => {
  it("--max-agents 6, 500 and unlimited run on fixed and tree", async () => {
    for (const route of ["fixed", "tree"] as const) {
      for (const value of ["6", "500", "unlimited"]) {
        const model = swarmModel(3, { answer: route === "tree" ? TREE_ANSWER : ANSWER });
        const result = await run(
          ["--route", route, "--max-agents", value, "--max-concurrent-subtasks", "8", "--json"],
          model.resolveModel,
        );
        expect(result.code, `${route} ${value}: ${result.err}`).toBe(0);
        const report = JSON.parse(result.out) as RunReport;
        expect(report.members.length, `${route} ${value}`).toBeGreaterThan(0);
      }
    }
  });

  it("runSociety takes a budget of 500 members", async () => {
    const result = await runSociety(
      { text: GOAL },
      { provider: swarmModel(3).provider, budget: { maxAgents: 500 } },
      () => {},
    );
    expect(result.text.length).toBeGreaterThan(0);
    expect(result.tree.totalAgents).toBeGreaterThan(0);
  });
});
