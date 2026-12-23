/**
 * `omega society` as the society probe met it (SURF-09, EMG-15; scratch/society-works, surface and emerge lenses):
 * `run` was an unknown subcommand, `form --model` and `--rolse` were accepted and ignored, a formation whose best fit
 * is 0 was reported formed, the writer seat went to the SQL engineer, the rationale printed 6-letter stems, and
 * `omega help --all` and `omega help society` did not show the family. Every model here is scripted; the real
 * resolver is only asked for a vendor with no key in a fresh home, which refuses before any request.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { scoreCapabilityFit, SOCIETY_GOAL_PLANNER_AGENT_ID, type ModelProvider, type ModelRequest, type ModelResponse } from "@omega/core";
import { societyCommand, type SocietyCommandIo } from "./society-command.js";
import type { SocietyModelResolution } from "./society-run-command.js";

// The probe's inputs: surface/inputs/{roster,roles}.json and emerge/inputs/{roster,roles}.json.
const SURFACE_ROSTER = [
  { id: "ana", name: "Ana", capabilities: "gathers sources and evidence, literature search" },
  { id: "bo", name: "Bo", capabilities: "writes and builds code, implements features" },
  { id: "cy", name: "Cy", capabilities: "reviews, checks and audits work for errors" }
];
const SURFACE_ROLES = [
  { name: "researcher", description: "find and cite evidence", required: true },
  { name: "critic", description: "check the work for flaws", required: true }
];
const EMERGE_ROSTER = [
  { id: "ana", name: "Ana", capabilities: "searches documentation, papers and public benchmarks; gathers sourced facts" },
  { id: "bo", name: "Bo", capabilities: "writes and tunes SQL, builds data pipelines, benchmarks query performance" },
  { id: "cy", name: "Cy", capabilities: "audits plans for risks, checks claims for errors, plays devil's advocate" },
  { id: "dee", name: "Dee", capabilities: "writes clear reports and executive summaries for decision makers" }
];
const EMERGE_ROLES = [
  { name: "researcher", description: "gathers sourced facts about both databases", required: true },
  { name: "benchmarker", description: "benchmarks query performance on the workload", required: true },
  { name: "writer", description: "writes the one-page recommendation for the CTO", required: true }
];
const EMERGE_GOAL = "Decide whether to move a 2 TB analytics workload from Postgres to ClickHouse and write a one-page recommendation";
/** The role `form` used when --roles was left out at e32fc37 (the s1-a4 case), given explicitly: SOC-T2-EMERGE changes that default. */
const MEMBER_ROLE = [{ name: "member", description: "General member of the society", required: true }];
/** A roster whose words match no role, with or without --roles. */
const UNFIT_ROSTER = [
  { id: "zed", name: "Zed", capabilities: "juggles plates" },
  { id: "kit", name: "Kit", capabilities: "paints murals" }
];

let dir: string;
let home: string;
let files: Record<string, string>;
// The elastic members' tool runtime is imported on the first elastic run: load it once, outside any test's time limit.
beforeAll(() => import("./society/member-copies-runtime.js"), 120_000);
beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "omega-society-cli-"));
  home = await mkdtemp(path.join(tmpdir(), "omega-society-home-"));
  files = {};
  const inputs = { "surface-roster.json": SURFACE_ROSTER, "surface-roles.json": SURFACE_ROLES, "emerge-roster.json": EMERGE_ROSTER,
    "emerge-roles.json": EMERGE_ROLES, "unfit-roster.json": UNFIT_ROSTER, "member-role.json": MEMBER_ROLE, "fitness.json": [{ agentId: "ana", taskType: "review", successRate: 0.9, sampleSize: 5 }] };
  for (const [name, content] of Object.entries(inputs)) {
    files[name] = path.join(dir, name);
    await writeFile(files[name]!, JSON.stringify(content), "utf8");
  }
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
  await rm(home, { recursive: true, force: true });
});

/** A fresh home and no credential variables: what the real resolver sees. */
const freshEnv = (): NodeJS.ProcessEnv => ({ HOME: home, OMEGA_HOME: home, OMEGA_BRAIN_DIR: home });

function cap(extra: Partial<SocietyCommandIo> = {}) {
  let out = "";
  let err = "";
  const io: SocietyCommandIo = {
    stdout: { write: (chunk: string) => { out += chunk; return true; } },
    stderr: { write: (chunk: string) => { err += chunk; return true; } },
    env: freshEnv(),
    ...extra
  };
  return { io, out: () => out, err: () => err };
}

function promptOf(request: ModelRequest): string {
  return request.messages.map((message) => (typeof message.content === "string" ? message.content : JSON.stringify(message.content))).join("\n");
}

/** A scripted model: every call is recorded and answered by `reply`, with 10 input and 5 output tokens. */
function scriptedModel(reply: (prompt: string) => string, id = "scripted-model") {
  const prompts: string[] = [];
  const provider: ModelProvider = {
    id,
    supports: ["text"],
    async generate(request: ModelRequest): Promise<ModelResponse> {
      const prompt = promptOf(request);
      prompts.push(prompt);
      // The planned-route controls must actually produce a plan. A plain answer here invokes fallback
      // growth (including new specialist roles), rather than the standing-role path these assertions cover.
      const content = request.agent.id === SOCIETY_GOAL_PLANNER_AGENT_ID ? JSON.stringify({ mode: "society", subtasks: [
        { id: "subtask-1", objective: "Compare burst handling of token bucket and sliding window.", role: "implement", dependsOn: [], successCriterion: "Both policies are compared" },
        { id: "subtask-2", objective: "Review the recommendation for rate-limit boundary errors.", role: "review", dependsOn: ["subtask-1"], successCriterion: "Boundary behavior is checked" },
      ], chainReason: "The review checks the comparison's recommendation, so it waits for it." }) : reply(prompt);
      return { content, usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } };
    }
  };
  const specs: Array<string | undefined> = [];
  const resolveModel = async (spec: string | undefined): Promise<SocietyModelResolution> => {
    specs.push(spec);
    return { ok: true, provider };
  };
  return { provider, prompts, specs, resolveModel };
}

const ANSWER = "Use a token bucket for bursty clients and a sliding window log where exact per-minute limits matter.";

interface RunReport {
  route: string; goal: string; model: string; result: string; deliverable: boolean; terminatedBy: string | null;
  members: Array<{ id: string; role: string; nodeId: string; status: string }>; roles: string[];
  usage: { inputTokens: number; outputTokens: number };
}

describe("SURF-09 omega society run (s1-society-run)", () => {
  it("with --json every refusal before the run is one JSON object on stdout, with the message on stderr and exit 2 as before", async () => {
    for (const [flags, message] of [
      [["--goal", "x"], /^no model to run on\./u],
      [[], /^--goal <text> \(or --goal-file <path>\) is required$/u],
      [["--goal", "x", "--route", "ring"], /^--route must be fixed, elastic or tree, not "ring"\.$/u],
      [["--goal", "x", "--member-copies", "--max-concurrent-subtasks", "33"], /^--max-concurrent-subtasks needs a whole number from 2 to 32, not "33"\.$/u],
      [["--goal", "x", "--sandbox", "vm"], /^--sandbox must be auto, local or docker, not "vm"\.$/u]
    ] as const) {
      const c = cap();
      expect(await societyCommand(["run", ...flags, "--json"], c.io), flags.join(" ")).toBe(2);
      const printed = JSON.parse(c.out()) as { deliverable: boolean; error: string };
      expect(printed).toEqual({ deliverable: false, error: expect.stringMatching(message) as string });
      expect(c.err()).toBe(`society run: ${printed.error}\n`);
    }
  });

  it("is a subcommand: with no model in a fresh home it exits 2 and names --model", async () => {
    const c = cap();
    expect(await societyCommand(["run", "--goal", "x"], c.io)).toBe(2);
    expect(c.err()).toMatch(/^society run: no model to run on\. Pass --model <vendor:model>/u);
    expect(c.err()).not.toMatch(/Unknown society subcommand/u);
    expect(c.out()).toBe("");
  });

  it("--route fixed (the default) runs runSocietyChatTurn: members, roles, the result, usage and terminatedBy", async () => {
    // The chat turn asks the model for a roster first; the society's members then hold those roles.
    const model = scriptedModel((prompt) => (prompt.includes("Propose the specialist roster") ? "rate-analyst, limiter-critic" : ANSWER));
    const c = cap({ resolveModel: model.resolveModel });
    expect(await societyCommand(["run", "--goal", "Compare two rate limiters", "--model", "openrouter:google/gemini-3.5-flash", "--json"], c.io)).toBe(0);
    expect(model.specs).toEqual(["openrouter:google/gemini-3.5-flash"]);
    const report = JSON.parse(c.out()) as RunReport;
    expect(report).toMatchObject({ route: "fixed", goal: "Compare two rate limiters", model: "scripted-model", deliverable: true, terminatedBy: null });
    expect(report.result).toContain("token bucket");
    expect(report.members.length).toBeGreaterThanOrEqual(2);
    expect(report.members.every((member) => member.status === "ok" && /^agent-\d+-/u.test(member.id))).toBe(true);
    expect(report.roles).toEqual([...new Set(report.members.map((member) => member.role))]);
    expect(report.roles.some((role) => role === "rate-analyst" || role === "limiter-critic")).toBe(true);
    // Every call went through the run's usage counter.
    expect(report.usage).toEqual({ inputTokens: 10 * model.prompts.length, outputTokens: 5 * model.prompts.length });

    const text = cap({ resolveModel: scriptedModel(() => ANSWER).resolveModel });
    expect(await societyCommand(["run", "--goal", "Compare two rate limiters", "--model", "x:y"], text.io)).toBe(0);
    expect(text.out()).toMatch(/^Society run {2}\[route: fixed\]\n {2}Goal {8}: Compare two rate limiters\n {2}Model {7}: scripted-model\n {2}Members \(\d+\):\n/u);
    expect(text.out()).toMatch(/\n {2}Roles {7}: \S.*\n {2}Usage {7}: \d+ input tokens, \d+ output tokens\n {2}Terminated {2}: no \(the run delivered its result\)\n\nResult:\n.*token bucket/u);
  });

  it("a fixed run whose assembly reads as working notes is not delivered: exit 1, with why it stopped", async () => {
    const c = cap({ resolveModel: scriptedModel(() => "Let me think about this. I need to check the task tree first.").resolveModel });
    expect(await societyCommand(["run", "--goal", "Compare two rate limiters", "--model", "x:y", "--json"], c.io)).toBe(1);
    const report = JSON.parse(c.out()) as RunReport;
    expect(report).toMatchObject({ route: "fixed", deliverable: false, terminatedBy: "the assembled answer read as working notes, not a final answer" });
    expect(report.result).toMatch(/^The team finished, but the assembled answer read as working notes/u);
  });

  it("a fallback-plan notice cannot turn a working-notes refusal into a deliverable", async () => {
    const provider: ModelProvider = { id: "scripted-model", supports: ["text"], async generate() {
      return { content: "Let me think about this. I need to check the task tree first." };
    } };
    const c = cap({ resolveModel: async () => ({ ok: true, provider }) });
    expect(await societyCommand(["run", "--goal", "Compare two rate limiters", "--model", "x:y", "--json"], c.io)).toBe(1);
    const report = JSON.parse(c.out()) as RunReport;
    expect(report.deliverable).toBe(false);
    expect(report.result).toContain("the assembled answer read as working notes");
    expect(report.result).toContain("no usable plan came back");
    expect(report.terminatedBy).toBe("the assembled answer read as working notes, not a final answer");
  });

  it("--route elastic runs runElasticSocietyChatTurn: its members are lanes of the goal, and roles holds their parts", async () => {
    const model = scriptedModel(() => ANSWER);
    const c = cap({ resolveModel: model.resolveModel });
    expect(await societyCommand(["run", "--goal", "Compare two rate limiters", "--route", "elastic", "--model", "x:y", "--json"], c.io)).toBe(0);
    const report = JSON.parse(c.out()) as RunReport;
    expect(report).toMatchObject({ route: "elastic", deliverable: true, terminatedBy: null });
    // Elastic roles were always empty; they are now each member's part of the goal.
    expect(report.roles.length).toBeGreaterThanOrEqual(1);
    expect(report.roles.every((role) => role.trim().length > 0)).toBe(true);
    expect(report.members.length).toBeGreaterThanOrEqual(1);
    expect(report.members.every((member) => /^member \d+\/\d+$/u.test(member.role) && /^elastic-\d+-\d+$/u.test(member.id))).toBe(true);
    expect(report.result).toContain("token bucket");
  });

  it("--route tree runs the society tree with the chat's execution verifier: an answer whose code fails is not delivered", async () => {
    // This is an execution-verdict control with known fixture code in the isolated test environment.
    // B7 requires an explicit opt-in for local bash; never turn it on for the whole suite.
    vi.stubEnv("OMEGA_SOCIETY_VERIFY_UNCONFINED", "1");
    try {
    const passing = cap({ resolveModel: scriptedModel(() => `${ANSWER}\n\n\`\`\`bash\nexit 0\n\`\`\``).resolveModel });
    expect(await societyCommand(["run", "--goal", "Compare two rate limiters", "--route", "tree", "--model", "x:y", "--json"], passing.io)).toBe(0);
    const delivered = JSON.parse(passing.out()) as RunReport;
    expect(delivered).toMatchObject({ route: "tree", deliverable: true, terminatedBy: null });
    // No roster call on this route: the tree staffs omega chat's standing roles.
    expect(delivered.roles.every((role) => ["manager", "researcher", "implementer", "critic"].includes(role))).toBe(true);

    const failing = cap({ resolveModel: scriptedModel(() => `${ANSWER}\n\n\`\`\`bash\nexit 7\n\`\`\``).resolveModel });
    expect(await societyCommand(["run", "--goal", "Compare two rate limiters", "--route", "tree", "--model", "x:y", "--json"], failing.io)).toBe(1);
    const report = JSON.parse(failing.out()) as RunReport;
    expect(report).toMatchObject({ route: "tree", deliverable: false });
    expect(report.terminatedBy).not.toBeNull();
    } finally { vi.unstubAllEnvs(); }
  });

  it("without the local-bash opt-in the tree does not execute a fixture block", async () => {
    vi.stubEnv("OMEGA_SOCIETY_VERIFY_UNCONFINED", "0");
    const { LocalSandbox } = await import("@omega/core");
    const observed = vi.spyOn(LocalSandbox.prototype, "run");
    try {
      const c = cap({ resolveModel: scriptedModel(() => `${ANSWER}\n\n\`\`\`bash\nexit 7\n\`\`\``).resolveModel });
      expect(await societyCommand(["run", "--goal", "Compare two rate limiters", "--route", "tree", "--model", "x:y", "--json"], c.io)).toBe(0);
      expect(observed.mock.calls.filter(([command]) => command.command === "sh" && command.args?.includes("exit 7"))).toEqual([]);
    } finally { observed.mockRestore(); vi.unstubAllEnvs(); }
  });

  it("the reference page's plumbing example: --model echo calls no model, and its echoes are not delivered (exit 1)", async () => {
    const c = cap();
    expect(await societyCommand(["run", "--goal", "Compare token bucket and sliding window rate limiters", "--route", "tree", "--model", "echo", "--json"], c.io)).toBe(1);
    const report = JSON.parse(c.out()) as RunReport;
    expect(report).toMatchObject({ route: "tree", model: "echo", deliverable: false, terminatedBy: "the assembled answer read as working notes, not a final answer",
      usage: { inputTokens: 0, outputTokens: 0 } });
    expect(report.members.length).toBeGreaterThan(0);
  });

  it("checks --route, --max-agents and --max-output-tokens before it resolves a model", async () => {
    for (const [args, message] of [
      [["--route", "mesh"], /--route must be fixed, elastic or tree, not "mesh"/u],
      [["--max-agents", "-1"], /--max-agents needs a whole number of at least 1, or unlimited \(also 0\) for no member limit, not "-1"/u],
      [["--route", "elastic", "--max-agents", "many"], /--max-agents needs a whole number of at least 1, or unlimited \(also 0\) for no member limit, not "many"/u],
      [["--max-output-tokens", "lots"], /--max-output-tokens needs a whole number of tokens/u]
    ] as const) {
      const model = scriptedModel(() => ANSWER);
      const c = cap({ resolveModel: model.resolveModel });
      expect(await societyCommand(["run", "--goal", "x", ...args], c.io), args.join(" ")).toBe(2);
      expect(c.err()).toMatch(message);
      expect(model.specs).toEqual([]);
    }
  });

  it("resolves --model as omega run resolves --backend/--model: a vendor with no key in a fresh home is refused, with no request", async () => {
    const c = cap();
    expect(await societyCommand(["run", "--goal", "x", "--model", "openrouter:google/gemini-3.5-flash"], c.io)).toBe(2);
    expect(c.err()).toMatch(/^society run: No openrouter credential found\./u);
    const blank = cap();
    expect(await societyCommand(["run", "--goal", "x", "--model", "openrouter:"], blank.io)).toBe(2);
    expect(blank.err()).toMatch(/--model needs vendor:model/u);
  });
});

describe("SURF-09 omega society form --model (s1-a4-form-model)", () => {
  it("bids with the model bidder: the model scores the role the capability scorer cannot decide", async () => {
    const model = scriptedModel((prompt) => prompt.includes("Score every candidate's fit")
      ? JSON.stringify({ scores: [{ id: "ana", fitScore: 20, rationale: "a reader" }, { id: "bo", fitScore: 85, rationale: "builds the thing" }, { id: "cy", fitScore: 30, rationale: "a checker" }] })
      : "unexpected");
    const c = cap({ resolveModel: model.resolveModel });
    expect(await societyCommand(["form", "--goal", "x", "--roster", files["surface-roster.json"]!, "--roles", files["member-role.json"]!, "--model", "openrouter:google/gemini-3.5-flash", "--json"], c.io)).toBe(0);
    expect(model.specs).toEqual(["openrouter:google/gemini-3.5-flash"]);
    expect(model.prompts.length).toBe(1); // one call for the one undecided role, scoring the whole roster
    const plan = JSON.parse(c.out()) as { status: string; providerId: string; assignments: Array<{ roleName: string; candidateId: string; fitScore: number; rationale: string }> };
    expect(plan.providerId).toBe("model-bidder:scripted-model");
    expect(plan.status).toBe("formed");
    expect(plan.assignments).toEqual([{ roleName: "member", candidateId: "bo", candidateName: "Bo", fitScore: 85, rationale: "builds the thing" }]);
  });

  it("refuses a model it cannot resolve, before it forms anything", async () => {
    const c = cap();
    expect(await societyCommand(["form", "--goal", "x", "--roster", files["surface-roster.json"]!, "--model", "openrouter:google/gemini-3.5-flash"], c.io)).toBe(2);
    expect(c.err()).toMatch(/^society form: No openrouter credential found\./u);
    expect(c.out()).toBe("");
  });
});

describe("SURF-09 unknown flags are refused, naming the flag (s1-a5-form-typo)", () => {
  it("form --rolse, run --modle and optimize --fitnes exit 2 with the nearest flag; nothing runs", async () => {
    const cases: Array<[string[], string]> = [
      [["form", "--goal", "x", "--roster", "r.json", "--rolse", "roles.json"], "omega society form: unknown option --rolse. Did you mean --roles?"],
      [["run", "--goal", "x", "--modle", "x:y"], "omega society run: unknown option --modle. Did you mean --model?"],
      [["optimize", "--fitnes", "f.json"], "omega society optimize: unknown option --fitnes. Did you mean --fitness?"],
      [["form", "--goal", "x", "--roster", "r.json", "--verbose"], "omega society form: unknown option --verbose. Run `omega society form --help` for the options it takes."],
      [["form", "--goal", "x", "--roster", "r.json", "--json=yes"], "omega society form: --json takes no value (got --json=yes)."],
      [["run", "--goal"], "omega society run: --goal needs a value."]
    ];
    for (const [args, message] of cases) {
      const model = scriptedModel(() => ANSWER);
      const c = cap({ resolveModel: model.resolveModel });
      expect(await societyCommand(args, c.io), args.join(" ")).toBe(2);
      expect(c.err()).toBe(`${message}\n`);
      expect(c.out()).toBe("");
      expect(model.specs).toEqual([]);
    }
  });

  it("takes --flag=value for a flag that takes a value", async () => {
    const c = cap();
    expect(await societyCommand(["form", `--goal=x`, `--roster=${files["surface-roster.json"]!}`, `--roles=${files["surface-roles.json"]!}`, "--json"], c.io)).toBe(0);
    expect((JSON.parse(c.out()) as { assignments: unknown[] }).assignments).toHaveLength(2);
  });
});

describe("SURF-09 the family is in the help (s1-a8-help, s1-help-all)", () => {
  /** `omega <argv>` in-process, as family-help-coverage.test.ts runs it, with what it printed. */
  async function runCli(argv: readonly string[]): Promise<string> {
    const { main } = await import("./index.js");
    let output = "";
    const capture = (chunk: string | Uint8Array): boolean => { output += chunk.toString(); return true; };
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(capture);
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(capture);
    const previousExitCode = process.exitCode;
    try {
      await main([...argv]);
    } finally {
      stdout.mockRestore();
      stderr.mockRestore();
      process.exitCode = previousExitCode;
    }
    return output;
  }

  it("omega help society prints the family's help, not the general one", async () => {
    const output = await runCli(["help", "society"]);
    expect(output).toMatch(/^omega society <subcommand> \[options\]\n/u);
    expect(output).toContain("\n  run       Run a society of agents on a goal, through the runners omega chat uses.\n");
    expect(output).toContain("\nomega society run --goal <text> [--route <route>] [--model <vendor:model>] [--max-agents <n>] [--max-depth <n>] [--max-seconds <n>]");
    expect(output).not.toContain("terminal-first agent framework");
  }, 60_000);

  it("omega help --all lists run, optimize and form under Workflows, subagents and runs", async () => {
    const output = await runCli(["help", "--all"]);
    const group = output.slice(output.indexOf("\nWorkflows, subagents and runs:\n"), output.indexOf("\nMemory:\n"));
    expect(group).toContain(
      // The run's line is longer than the 160-character help limit, so help --all prints its synopsis; omega society
      // run --help prints every flag.
      "\n  omega society run --goal <text> [options]\n" +
        "  omega society optimize --fitness <fitness.json> [--current <allocation.json>] [--json]\n" +
        "  omega society form --goal <text> --roster <roster.json> [--roles <roles.json>] [--model <vendor:model>] [--json]\n"
    );
  }, 60_000);
});

describe("EMG-15 omega society form (emerge-cli-society-form-roles)", () => {
  it("gives each role its own member: the writer seat goes to dee, not bo, and the rationale is whole words", async () => {
    const c = cap();
    expect(await societyCommand(["form", "--goal", EMERGE_GOAL, "--roster", files["emerge-roster.json"]!, "--roles", files["emerge-roles.json"]!, "--json"], c.io)).toBe(0);
    const plan = JSON.parse(c.out()) as { status: string; assignments: Array<{ roleName: string; candidateId: string; fitScore: number; rationale: string }> };
    expect(plan.status).toBe("formed");
    expect(plan.assignments.map((a) => [a.roleName, a.candidateId, a.fitScore, a.rationale])).toEqual([
      ["researcher", "ana", 24, "Matched gathers, sourced, facts"],
      ["benchmarker", "bo", 30, "Matched benchmarks, query, performance"],
      ["writer", "dee", 8, "Matched writes"]
    ]);
  });

  it("a formation whose best fit is 0 is unformed and exits 2, with or without --roles", async () => {
    const noRoles = cap();
    expect(await societyCommand(["form", "--goal", EMERGE_GOAL, "--roster", files["unfit-roster.json"]!, "--json"], noRoles.io)).toBe(2);
    const plan = JSON.parse(noRoles.out()) as { status: string; unformedReason: string; assignments: Array<{ fitScore: number; rationale: string }> };
    expect(plan.status).toBe("unformed");
    expect(plan.unformedReason).toBe("best fit 0: no candidate fits any role; name the roles in the candidates' words, or bid with --model");
    expect(plan.assignments.every((a) => a.fitScore === 0 && a.rationale === "No role/capability words in common")).toBe(true);

    const text = cap();
    expect(await societyCommand(["form", "--goal", EMERGE_GOAL, "--roster", files["unfit-roster.json"]!, "--roles", files["emerge-roles.json"]!], text.io)).toBe(2);
    expect(text.out()).toContain("\n  Status         : unformed (best fit 0: no candidate fits any role; name the roles in the candidates' words, or bid with --model)\n");
    expect(text.err()).toBe("");
  });

  it("a formation with a fit above 0 stays formed (exit 0)", async () => {
    const c = cap();
    expect(await societyCommand(["form", "--goal", "Compare rate limiters", "--roster", files["surface-roster.json"]!, "--roles", files["surface-roles.json"]!], c.io)).toBe(0);
    expect(c.out()).toContain("\n  Status         : formed\n");
    expect(c.out()).toContain("\n    researcher: Ana (ana)  [fitScore=10]\n      rationale: Matched evidence\n");
    expect(c.out()).toContain("\n    critic: Cy (cy)  [fitScore=13]\n      rationale: Matched checks\n");
  });

  it("the capability scorer names the candidate's own words, its name first", () => {
    expect(scoreCapabilityFit({ name: "writer", description: "writes the one-page recommendation" }, { id: "dee", name: "Dee", capabilities: "writes clear reports" }))
      .toEqual({ fitScore: 10, rationale: "Matched writes" });
    expect(scoreCapabilityFit({ name: "critic", description: "reviews the plan" }, { id: "c1", name: "Critic", capabilities: "reviews plans" }).rationale)
      .toBe("Matched critic, reviews, plans (role named like the candidate)");
  });
});
