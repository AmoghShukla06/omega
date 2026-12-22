/**
 * `omega society run` on fixed and tree: `--max-concurrent-subtasks <n>` is how many members work at once across the
 * whole run, with or without `--member-copies`, and `--max-depth` takes any depth (default 2). A plain run with no
 * flags is byte-identical to before (a snapshot of its plan, events and report).
 *
 * Every model is scripted: the planner splits the goal into 12 independent parts, each member answers after a short
 * delay, and the test counts members working at the same time.
 */
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  SOCIETY_GOAL_PLANNER_AGENT_ID,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
} from "@omega/core";
import { societyCommand, type SocietyCommandIo } from "./society-command.js";
import { runSociety, societyNodeTermination } from "./society/run-society.js";
import type { SocietyEvent } from "./society/contract.js";

const GOAL = "Check every package of the monorepo";
const PARTS = 12;

let root: string;
beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "omega-society-width-"));
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

const promptOf = (request: ModelRequest): string =>
  request.messages
    .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
    .join("\n");

/** Plans `parts` independent parts; a member answers its part after `delayMs`, counted while it works. */
function partsModel(delayMs = 4, parts = PARTS) {
  const stats = { members: 0, inFlight: 0, peak: 0, prompts: [] as string[] };
  const provider: ModelProvider = {
    id: "scripted-parts",
    supports: ["text"],
    async generate(request: ModelRequest): Promise<ModelResponse> {
      const usage = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };
      if (request.agent.id === SOCIETY_GOAL_PLANNER_AGENT_ID) {
        return {
          content: JSON.stringify({
            mode: "society",
            rationale: "independent packages",
            subtasks: Array.from({ length: parts }, (_, i) => ({
              id: `pkg-${i + 1}`,
              objective: `Check package number ${i + 1} (part marker)`,
              role: "research",
              dependsOn: [],
              successCriterion: `package ${i + 1} checked`,
            })),
          }),
          usage,
        };
      }
      const prompt = promptOf(request);
      if (prompt.includes("Propose the specialist roster"))
        return { content: "checker-one, checker-two", usage };
      // A member's prompt names its own part only; a planner, synthesis or check call names several or none.
      const member =
        new Set(prompt.match(/Check package number \d+ \(part marker\)/gu) ?? []).size === 1;
      if (member) {
        stats.members += 1;
        stats.prompts.push(prompt);
        stats.inFlight += 1;
        stats.peak = Math.max(stats.peak, stats.inFlight);
      }
      try {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        return {
          content: "Checked: README, tests and changelog are present.\n\n```bash\nexit 0\n```",
          usage,
        };
      } finally {
        if (member) stats.inFlight -= 1;
      }
    },
  };
  return { provider, stats };
}

async function run(args: readonly string[], provider: ModelProvider) {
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
    resolveModel: async () => ({ ok: true, provider }),
  };
  const code = await societyCommand(["run", "--goal", GOAL, ...args], io);
  return { code, out, err };
}

describe("--max-concurrent-subtasks on fixed and tree, without --member-copies", () => {
  for (const route of ["fixed", "tree"] as const) {
    for (const width of [1, 8]) {
      it(`--route ${route} --max-concurrent-subtasks ${width}: exactly ${width} members work at once`, async () => {
        const model = partsModel();
        const result = await run(
          ["--route", route, "--max-concurrent-subtasks", String(width), "--json"],
          model.provider,
        );
        expect(result.code, result.err).toBe(0);
        expect(model.stats.members).toBeGreaterThanOrEqual(PARTS);
        expect(model.stats.peak).toBe(width);
      }, 60_000);
    }
  }
});

describe("--max-depth and unlimited members on fixed and tree", () => {
  it("takes any depth or unlimited on fixed and tree, and refuses a bad one or the elastic route before any model resolves", async () => {
    for (const route of ["fixed", "tree"] as const) {
      for (const depth of ["0", "5", "unlimited"]) {
        const result = await run(
          ["--route", route, "--max-depth", depth, "--max-agents", "unlimited", "--json"],
          partsModel(1).provider,
        );
        expect(result.code, `${route} ${depth}: ${result.err}`).toBe(0);
      }
    }
    let resolved = 0;
    for (const [args, message] of [
      [
        ["--max-depth", "-1"],
        `--max-depth needs a whole number of at least 0, or unlimited, not "-1".`,
      ],
      [
        ["--max-depth", "deep"],
        `--max-depth needs a whole number of at least 0, or unlimited, not "deep".`,
      ],
      [
        ["--route", "elastic", "--max-depth", "3"],
        "--max-depth needs --route fixed or --route tree; the elastic route runs one level of members.",
      ],
    ] as const) {
      let err = "";
      const io: SocietyCommandIo = {
        stdout: { write: () => true },
        stderr: {
          write: (chunk: string) => {
            err += chunk;
            return true;
          },
        },
        env: { HOME: root },
        resolveModel: async () => {
          resolved += 1;
          return { ok: true, provider: partsModel().provider };
        },
      };
      expect(await societyCommand(["run", "--goal", GOAL, ...args], io)).toBe(2);
      expect(err).toContain(message);
    }
    expect(resolved).toBe(0);
  }, 120_000);

  it("seats more than 5 members per team when --max-agents asks for them, and none above it", async () => {
    const events: SocietyEvent[] = [];
    const result = await runSociety(
      { text: GOAL },
      {
        provider: partsModel(1).provider,
        budget: { maxAgents: 12 },
        roles: Array.from({ length: 12 }, (_, i) => `checker-${i + 1}`),
      },
      (event) => events.push(event),
    );
    expect(result.text.length).toBeGreaterThan(0);
    const members = new Set(
      events.flatMap((event) => (event.kind === "agent.start" ? [event.agentId] : [])),
    );
    expect(members.size).toBeGreaterThan(5);
    expect(members.size).toBeLessThanOrEqual(12);
  }, 60_000);
});

describe("a plain run with no flags is unchanged", () => {
  it("omega society run --goal <text> --json: the same plan, events and report as before", async () => {
    const events: string[] = [];
    const result = await runSociety(
      { text: GOAL },
      { provider: partsModel(1).provider },
      (event) => {
        events.push(
          `${event.kind}${"label" in event ? ` ${event.label}` : ""}${"title" in event ? ` ${event.title}` : ""}`,
        );
      },
    );
    const cli = await run(["--json"], partsModel(1).provider);
    const report = JSON.parse(cli.out) as Record<string, unknown>;
    const normalize = (text: string) =>
      text.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gu, "<id>");
    expect({
      code: cli.code,
      events: events.map(normalize),
      text: result.text,
      stoppedEarly: result.stoppedEarly ?? null,
      report: normalize(JSON.stringify({ ...report, usage: undefined })),
    }).toMatchSnapshot();
  }, 60_000);
});

describe("the run-wide width is used only when set on purpose", () => {
  const TEAMS = ["team alpha", "team beta", "team gamma", "team delta"];

  it("with no flags, four seeded teams each run their own width of 4 at once, as before (peak 16)", async () => {
    const model = partsModel(15);
    await runSociety(
      { text: GOAL },
      { provider: model.provider, parallelTeams: TEAMS },
      () => undefined,
    );
    expect(model.stats.peak).toBe(16);
  }, 120_000);

  it("with no flags, more than four teams all finish every part, taking turns: 4 members at once across the run", async () => {
    const model = partsModel(4, 3);
    const teams = [...TEAMS, "team epsilon", "team zeta"];
    const result = await runSociety(
      { text: GOAL },
      { provider: model.provider, parallelTeams: teams },
      () => undefined,
    );
    expect(result.stoppedEarly).toBeUndefined();
    // Every team did each of its 3 parts once; the fifth and sixth waited for a free place and were not dropped.
    const done = teams.map((team) => [
      team,
      ...[1, 2, 3].map(
        (n) =>
          model.stats.prompts.filter(
            (prompt) =>
              prompt.includes(`: ${team}`) &&
              prompt.includes(`Check package number ${n} (part marker)`),
          ).length,
      ),
    ]);
    expect(done).toEqual(teams.map((team) => [team, 1, 1, 1]));
    expect(model.stats.peak).toBe(4);
  }, 120_000);
  it("with the width set (--max-concurrent-subtasks 4), the same four teams share 4 at once", async () => {
    const model = partsModel(15);
    await runSociety(
      { text: GOAL },
      { provider: model.provider, parallelTeams: TEAMS, maxConcurrentSubtasks: 4 },
      () => undefined,
    );
    expect(model.stats.peak).toBe(4);
  }, 120_000);
});

describe("team and message limits that grow with the host's settings", () => {
  it("seeds every named team (12 here) at any member count; only a host that sets maxParallelTeams seeds fewer", async () => {
    const teams = Array.from({ length: 12 }, (_, i) => `team number ${i + 1}`);
    const seeded = async (maxParallelTeams?: number, maxAgents?: number) => {
      const plans = new Set<string>();
      await runSociety(
        { text: GOAL },
        {
          provider: partsModel(1).provider,
          parallelTeams: teams,
          ...(maxParallelTeams !== undefined ? { maxParallelTeams } : {}),
          ...(maxAgents !== undefined ? { budget: { maxAgents } } : {}),
        },
        (event) => {
          if (event.kind === "plan" && event.title.startsWith("Parallel team "))
            plans.add(event.title);
        },
      );
      return plans.size;
    };
    expect(await seeded()).toBe(12);
    expect(await seeded(undefined, 2)).toBe(12);
    expect(await seeded(12)).toBe(12);
    expect(await seeded(3)).toBe(3);
    expect(await seeded(undefined, Number.POSITIVE_INFINITY)).toBe(12);
  }, 180_000);

  it("a team's messages grow with its members past 5 (1000 for every 5), and are unlimited with unlimited members", () => {
    expect(societyNodeTermination(5)).toEqual({});
    expect(societyNodeTermination(12)).toMatchObject({ maxMessages: 2_400 });
    expect(societyNodeTermination(10_000)).toMatchObject({
      maxMessages: 2_000_000,
      maxSubtaskRuns: 32_000,
    });
    expect(societyNodeTermination(Number.POSITIVE_INFINITY)).toEqual({
      maxSubtaskRuns: Number.MAX_SAFE_INTEGER,
      maxRounds: Number.MAX_SAFE_INTEGER,
      maxMessages: Number.MAX_SAFE_INTEGER,
    });
  });
});
