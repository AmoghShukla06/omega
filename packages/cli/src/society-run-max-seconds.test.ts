/**
 * `omega society run --max-seconds <n>`: one whole-run time limit on every route (SOC-S6-b, lead ruling 321).
 *
 * - The flag sets the run's whole wall clock on `fixed`, `elastic` and `tree`. It takes 1 to 3600 seconds; any other
 *   value is refused (exit 2) before a model resolves. It used to be refused as an unknown option.
 * - Without it, `fixed` keeps 60 s and `elastic` 120 s (omega chat's bounds), and `tree` gets 180 s, where it took the
 *   society runtime's 60 s default (which cut the live tree run on the roster goal before its critic finished).
 * - A run stopped at its time limit says so: `terminatedBy` and the Terminated line name the limit and the flag.
 * - The tree route returns once its result is final: a peer call still running then is aborted, not waited for.
 * - The help and the page state the run's token and cost budgets (society-run-budget.test.ts tests what they do).
 *
 * The values each route hands to core are read from pass-through spies on core's runSocietyTree (the tree's whole-tree
 * `maxWallClockMs`; the fixed route's runSociety passes it the time left in its own bound) and runElasticSociety (its
 * deadline). Every model is scripted: the slow one answers a call only after 30 s and rejects when the call is aborted.
 */
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelProvider, ModelRequest, ModelResponse } from "@omega/core";
import { societyCommand, type SocietyCommandIo } from "./society-command.js";
import type { SocietyModelResolution } from "./society-run-command.js";

/** What `--json` prints on stdout for a usage error: the message on stderr, without its command prefix. */
const usageJson = (err: string): unknown => ({ deliverable: false, error: err.replace(/^society run: /u, "").trimEnd() });

/** What core was handed: each runSocietyTree call's maxWallClockMs, and each runElasticSociety deadline as ms from the call. */
const seen = vi.hoisted(() => ({ treeWallClockMs: [] as Array<number | undefined>, elasticDeadlineInMs: [] as number[] }));

vi.mock("@omega/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@omega/core")>();
  return {
    ...actual,
    runSocietyTree: (...args: Parameters<typeof actual.runSocietyTree>) => {
      seen.treeWallClockMs.push(args[3]?.maxWallClockMs);
      // Composition fixture: core peer review is opt-in now. Exercise the retained tree-finish
      // cancellation path with a real review, not a fabricated result or an obsolete default.
      const options = args[3];
      return actual.runSocietyTree(args[0], args[1], args[2], {
        ...options,
        runtimeOptions: { ...options?.runtimeOptions, maxPeerRounds: 1,
          termination: { ...options?.runtimeOptions?.termination, perSubtaskMs: 15_000 } }
      });
    },
    runElasticSociety: (options: Parameters<typeof actual.runElasticSociety>[0]) => {
      seen.elasticDeadlineInMs.push((options.deadlineMs ?? Number.NaN) - Date.now());
      return actual.runElasticSociety(options);
    }
  };
});

const GOAL = "Compare two rate limiters";
const ANSWER = "Use a token bucket for bursty clients and a sliding window log where exact per-minute limits matter.";
/** The tree route runs a code block in an answer; this one passes, so a tree answer is delivered. */
const TREE_ANSWER = `${ANSWER}\n\n\`\`\`bash\nexit 0\n\`\`\``;
const ROSTER_PROMPT = "Propose the specialist roster";
const DECOMPOSE_PROMPT = "Return the JSON array of independent sub-tasks";
const ROUTES = ["fixed", "elastic", "tree"] as const;
const REFUSAL = (value: string) => `society run: --max-seconds needs a whole number of seconds from 1 to 3600, not ${JSON.stringify(value)}.\n`;

let root: string;
const slowTimers = new Set<ReturnType<typeof setTimeout>>();
// The elastic members' tool runtime is imported on the first elastic run: load it once, outside any test's time limit.
beforeAll(() => import("./society/member-copies-runtime.js"), 120_000);
beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "omega-society-max-seconds-"));
});
afterAll(async () => {
  for (const timer of slowTimers) clearTimeout(timer);
  await rm(root, { recursive: true, force: true });
});
beforeEach(() => {
  seen.treeWallClockMs.length = 0;
  seen.elasticDeadlineInMs.length = 0;
});

/** The integrated EMG-05 planner needs two independently owned subtasks, not the old array-only reply.
 * Keep both members active so these tests still exercise concurrent budget stops and peer cancellation. */
function plannerAnswer(prompt: string): string {
  const owners = [...prompt.matchAll(/- id=([^ |\n]+)/gu)].map((match) => match[1]!);
  return JSON.stringify({ mode: "society", rationale: "independent analysis and review", subtasks: [
    { id: "subtask-1", objective: "Analyse token bucket burst handling", role: "explore", owner: owners[0], dependsOn: [], successCriterion: ANSWER },
    { id: "subtask-2", objective: "Review sliding window boundary risks", role: "review", owner: owners[1], dependsOn: [], successCriterion: ANSWER }
  ] });
}

function promptOf(request: ModelRequest): string {
  return request.messages.map((message) => (typeof message.content === "string" ? message.content : JSON.stringify(message.content))).join("\n");
}

/** A scripted model: every request is recorded and answered by `reply` (a delay in ms makes the call wait, abortably).
 *  `answered` and `billed` keep the requests it answered and the usage it reported; `held`, when each delayed call would answer. */
function scriptedModel(reply: (prompt: string) => string | { readonly text: string; readonly afterMs: number }) {
  const requests: ModelRequest[] = [];
  const answered: ModelRequest[] = [];
  const held: Array<{ readonly request: ModelRequest; readonly answersAt: number }> = [];
  const billed = { inputTokens: 0, outputTokens: 0 };
  const usage = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };
  const bill = (request: ModelRequest, content: string): ModelResponse => {
    answered.push(request);
    billed.inputTokens += usage.inputTokens;
    billed.outputTokens += usage.outputTokens;
    return { content, usage };
  };
  const provider: ModelProvider = {
    id: "scripted-model",
    supports: ["text"],
    async generate(request: ModelRequest): Promise<ModelResponse> {
      requests.push(request);
      const prompt = promptOf(request);
      const answer = prompt.includes("You are the planner for a society of agents") ? plannerAnswer(prompt) : reply(prompt);
      if (typeof answer === "string") return bill(request, answer);
      held.push({ request, answersAt: Date.now() + answer.afterMs });
      return await new Promise<ModelResponse>((resolve, reject) => {
        const timer = setTimeout(() => { slowTimers.delete(timer); resolve(bill(request, answer.text)); }, answer.afterMs);
        slowTimers.add(timer);
        request.signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          slowTimers.delete(timer);
          reject(request.signal?.reason instanceof Error ? request.signal.reason : new Error("aborted"));
        }, { once: true });
      });
    }
  };
  const specs: Array<string | undefined> = [];
  const resolveModel = async (spec: string | undefined): Promise<SocietyModelResolution> => {
    specs.push(spec);
    return { ok: true, provider };
  };
  return { provider, requests, answered, held, billed: () => ({ ...billed }), specs, resolveModel };
}

/** Answers a route's calls at once: the roster call with two roles, a two-part decomposition, every other call with `answer`. */
function fastModel(answer: string) {
  return scriptedModel((prompt) => {
    if (prompt.includes(ROSTER_PROMPT)) return "rate-analyst, limiter-critic";
    if (prompt.includes(DECOMPOSE_PROMPT)) return JSON.stringify(["part 1 of the comparison", "part 2 of the comparison"]);
    return answer;
  });
}

/** The roster call answers at once; every other call (planning, members, joins) only after 30 s. */
function slowModel() {
  return scriptedModel((prompt) => (prompt.includes(ROSTER_PROMPT) ? "rate-analyst, limiter-critic" : { text: TREE_ANSWER, afterMs: 30_000 }));
}

async function run(args: readonly string[], extra: Partial<SocietyCommandIo> = {}) {
  let out = "";
  let err = "";
  const base = await mkdtemp(path.join(root, "home-"));
  await mkdir(path.join(base, ".omega"), { recursive: true });
  const io: SocietyCommandIo = {
    stdout: { write: (chunk: string) => { out += chunk; return true; } },
    stderr: { write: (chunk: string) => { err += chunk; return true; } },
    env: { HOME: base, OMEGA_HOME: path.join(base, ".omega"), OMEGA_BRAIN_DIR: path.join(base, "brain") },
    ...extra
  };
  const startedAt = Date.now();
  const code = await societyCommand(["run", "--max-agents", "2", ...args], io);
  return { code, out, err, elapsedMs: Date.now() - startedAt };
}

interface RunReport {
  route: string; result: string; deliverable: boolean; terminatedBy: string | null; roles: string[];
  members: Array<{ id: string; role: string; status: string }>;
  usage: { inputTokens: number; outputTokens: number };
}

describe("--max-seconds sets the whole run's time limit on every route", () => {
  for (const route of ROUTES) {
    it(`--route ${route} --max-seconds 5 stops the run at 5 s and says so (limit and flag)`, async () => {
      const model = slowModel();
      const result = await run(["--goal", GOAL, "--route", route, "--max-seconds", "5", "--json"], { resolveModel: model.resolveModel });
      expect(result.code, `${route}: ${result.err}`).toBe(1);
      const report = JSON.parse(result.out) as RunReport;
      expect(report).toMatchObject({ route, deliverable: false, terminatedBy: "stopped at the 5 s time limit (--max-seconds)" });
      expect(model.requests.length, route).toBeGreaterThan(0);
      // It ran until its limit, and not to a route's own default (60 s at the least).
      expect(result.elapsedMs, route).toBeGreaterThanOrEqual(4_900);
      expect(result.elapsedMs, route).toBeLessThan(15_000);
      if (route === "tree") expect(seen.treeWallClockMs).toEqual([5_000]);
      if (route === "fixed") {
        expect(seen.treeWallClockMs.length).toBe(1);
        expect(seen.treeWallClockMs[0]!).toBeLessThanOrEqual(5_000);
        // The fixed runner's partial text names the limit it was given, not the chat's 60 000.
        expect(report.result).toContain("(maxWallClockMs:5000)");
      }
      if (route === "elastic") {
        expect(seen.elasticDeadlineInMs.length).toBe(1);
        expect(seen.elasticDeadlineInMs[0]!).toBeLessThanOrEqual(5_000);
      }
    }, 30_000);
  }

  it("the human report's Terminated line names the limit and the flag", async () => {
    const result = await run(["--goal", GOAL, "--route", "tree", "--max-seconds", "2"], { resolveModel: slowModel().resolveModel });
    expect(result.code, result.err).toBe(1);
    expect(result.out).toContain("\n  Terminated  : stopped at the 2 s time limit (--max-seconds)\n");
  }, 30_000);

  it("takes --max-seconds=<n> as well", async () => {
    const result = await run(["--goal", GOAL, "--route", "tree", "--max-seconds=7", "--json"], { resolveModel: fastModel(TREE_ANSWER).resolveModel });
    expect(result.code, result.err).toBe(0);
    expect(seen.treeWallClockMs).toEqual([7_000]);
  });
});

describe("each route's time limit without --max-seconds", () => {
  it("tree: 180 s, the value runSocietyTree is handed (it was core's 60 s default)", async () => {
    const result = await run(["--goal", GOAL, "--route", "tree", "--json"], { resolveModel: fastModel(TREE_ANSWER).resolveModel });
    expect(result.code, result.err).toBe(0);
    expect(seen.treeWallClockMs).toEqual([180_000]);
  });

  it("fixed keeps 60 s and elastic keeps 120 s: what core is handed", async () => {
    const fixed = await run(["--goal", GOAL, "--route", "fixed", "--json"], { resolveModel: fastModel(ANSWER).resolveModel });
    expect(fixed.code, fixed.err).toBe(0);
    expect(seen.treeWallClockMs.length).toBe(1);
    expect(seen.treeWallClockMs[0]!).toBeLessThanOrEqual(60_000);
    expect(seen.treeWallClockMs[0]!).toBeGreaterThan(50_000);

    const elastic = await run(["--goal", GOAL, "--route", "elastic", "--json"], { resolveModel: fastModel(ANSWER).resolveModel });
    expect(elastic.code, elastic.err).toBe(0);
    expect(seen.elasticDeadlineInMs.length).toBe(1);
    expect(seen.elasticDeadlineInMs[0]!).toBeLessThanOrEqual(120_000);
    expect(seen.elasticDeadlineInMs[0]!).toBeGreaterThan(110_000);
  });

  it("a limit above the route's default reaches core on every route (fixed 90, elastic 200, tree 600)", async () => {
    // A runner that clamped the limit to its own default would make these values a silent no-op.
    const fixed = await run(["--goal", GOAL, "--route", "fixed", "--max-seconds", "90", "--json"], { resolveModel: fastModel(ANSWER).resolveModel });
    expect(fixed.code, fixed.err).toBe(0);
    expect(seen.treeWallClockMs.length).toBe(1);
    expect(seen.treeWallClockMs[0]!).toBeGreaterThan(80_000);
    expect(seen.treeWallClockMs[0]!).toBeLessThanOrEqual(90_000);

    const elastic = await run(["--goal", GOAL, "--route", "elastic", "--max-seconds", "200", "--json"], { resolveModel: fastModel(ANSWER).resolveModel });
    expect(elastic.code, elastic.err).toBe(0);
    expect(seen.elasticDeadlineInMs.length).toBe(1);
    expect(seen.elasticDeadlineInMs[0]!).toBeGreaterThan(190_000);
    expect(seen.elasticDeadlineInMs[0]!).toBeLessThanOrEqual(200_000);

    seen.treeWallClockMs.length = 0;
    const tree = await run(["--goal", GOAL, "--route", "tree", "--max-seconds", "600", "--json"], { resolveModel: fastModel(TREE_ANSWER).resolveModel });
    expect(tree.code, tree.err).toBe(0);
    expect(seen.treeWallClockMs).toEqual([600_000]);
  });

  it("the exported defaults and bound: fixed 60, elastic 120, tree 180; at most 3600", async () => {
    const { SOCIETY_RUN_DEFAULT_SECONDS, SOCIETY_RUN_MAX_SECONDS } = await import("./society-run-command.js");
    expect(SOCIETY_RUN_DEFAULT_SECONDS).toEqual({ fixed: 60, elastic: 120, tree: 180 });
    expect(SOCIETY_RUN_MAX_SECONDS).toBe(3_600);
  });
});

describe("controls", () => {
  it("a run that finishes early is unchanged by --max-seconds", async () => {
    for (const route of ROUTES) {
      const answer = route === "tree" ? TREE_ANSWER : ANSWER;
      const plain = await run(["--goal", GOAL, "--route", route, "--json"], { resolveModel: fastModel(answer).resolveModel });
      const limited = await run(["--goal", GOAL, "--route", route, "--max-seconds", "5", "--json"], { resolveModel: fastModel(answer).resolveModel });
      expect(plain.code, `${route}: ${plain.err}`).toBe(0);
      expect(limited.code, `${route}: ${limited.err}`).toBe(0);
      const [a, b] = [JSON.parse(plain.out) as RunReport, JSON.parse(limited.out) as RunReport];
      expect(b).toMatchObject({ route, deliverable: true, terminatedBy: null });
      expect({ result: b.result, roles: b.roles, members: b.members.length, deliverable: b.deliverable, terminatedBy: b.terminatedBy })
        .toEqual({ result: a.result, roles: a.roles, members: a.members.length, deliverable: a.deliverable, terminatedBy: a.terminatedBy });
      expect(limited.elapsedMs, route).toBeLessThan(5_000);
    }
  });

  it("refuses 0, -1, abc, 1.5, 3601 and an empty value with exit 2 before any model resolves", async () => {
    for (const route of ROUTES) {
      for (const value of ["0", "-1", "abc", "1.5", "3601", ""]) {
        const model = fastModel(ANSWER);
        const result = await run(["--goal", GOAL, "--route", route, "--max-seconds", value, "--json"], { resolveModel: model.resolveModel });
        expect(result.code, `${route} ${value}`).toBe(2);
        expect(result.err, `${route} ${value}`).toBe(REFUSAL(value));
        expect(JSON.parse(result.out)).toEqual(usageJson(result.err));
        expect(model.specs).toEqual([]);
      }
    }
    const missing = await run(["--goal", GOAL, "--max-seconds"], { resolveModel: fastModel(ANSWER).resolveModel });
    expect(missing.code).toBe(2);
    expect(missing.err).toBe("omega society run: --max-seconds needs a value.\n");
  });

  it("--help states the flag and each route's time limit", async () => {
    let out = "";
    expect(await societyCommand(["run", "--help"], { stdout: { write: (chunk: string) => { out += chunk; return true; } }, stderr: { write: () => true } })).toBe(0);
    expect(out).toContain("[--max-agents <n>] [--max-depth <n>] [--max-seconds <n>] [--token-budget <n>] [--cost-budget-usd <usd>] [--max-output-tokens <n>] [--sandbox <auto|local|docker>] [--docker-image <image>] [--json]");
    expect(out).toContain("fixed (default): a team with roles from the goal, one synthesized answer, 60 s in all.");
    expect(out).toContain("elastic: members scale to the independent parts of the goal, 120 s in all.");
    expect(out).toContain("tree: the society tree with omega chat's execution verifier, 180 s in all;");
    expect(out).toMatch(/\n {2}--max-seconds <n> {9}The whole run's time limit in seconds, 1 to 3600, on every route \(default: 60 fixed, 120 elastic, 180 tree\)\.\n/u);
    expect(out).toContain('"stopped at the <n> s time limit (--max-seconds)"');
  });

  it("the help and the reference page state the run's token and cost budgets, and no longer say it takes none", async () => {
    // SOC-S6-b (R4) said a run took no session budget; SOC-S2-spend-d gives it --token-budget and --cost-budget-usd.
    const pages: Record<string, string> = {};
    for (const argv of [["run", "--help"], ["--help"]]) {
      let out = "";
      expect(await societyCommand(argv, { stdout: { write: (chunk: string) => { out += chunk; return true; } }, stderr: { write: () => true } })).toBe(0);
      pages[argv.join(" ")] = out;
    }
    for (const [argv, out] of Object.entries(pages)) {
      expect(out, argv).toMatch(/\n {2}--max-output-tokens <n> {3}Caps the output tokens of every model call\.\n/u);
      expect(out, argv).toContain("\n  --token-budget <n>        Stops the run once its model calls have used n tokens");
      expect(out, argv).not.toContain("No session budget");
    }
    const page = await readFile(fileURLToPath(new URL("../../../docs/public-docs/reference/cli/society.md", import.meta.url)), "utf8");
    expect(page).toContain("`--token-budget <n>` and `--cost-budget-usd <usd>` set the whole run's budget on every route. Every model call of the run counts:");
    expect(page).not.toContain("takes no session budget");
  });
});

/** The question the society runtime sends a peer after a member's subtask (core society-runtime.ts). */
const PEER_QUESTION = "Can you validate my approach for subtask";
/** The instruction of the peer's own call: a member's prompt can quote the question from the room, never this. */
const PEER_INSTRUCTION = "Respond to peer negotiation from";

describe("the tree route returns once its result is final", () => {
  it("a peer negotiation still running when the tree delivers is aborted, and the run does not wait for it", async () => {
    // The fixture opts into one core review and waits 5 s for its reply, then moves on. The call used to run on: the process printed its result
    // and then waited for the model, up to past --max-seconds (SOC-S6-b, R1).
    const model = scriptedModel((prompt) => (prompt.includes(PEER_QUESTION) ? { text: TREE_ANSWER, afterMs: 20_000 } : TREE_ANSWER));
    const result = await run(["--goal", GOAL, "--route", "tree", "--max-seconds", "30", "--json"], { resolveModel: model.resolveModel });
    // Read at the moment the command returned.
    const peers = model.requests.filter((request) => promptOf(request).includes(PEER_QUESTION));
    const abortedAtReturn = peers.map((request) => request.signal?.aborted === true);
    expect(result.code, result.err).toBe(0);
    expect(JSON.parse(result.out) as RunReport).toMatchObject({ route: "tree", deliverable: true, terminatedBy: null });
    expect(result.elapsedMs).toBeLessThan(10_000);
    expect(peers.length).toBeGreaterThan(0);
    expect(abortedAtReturn).toEqual(peers.map(() => true));
  }, 60_000);

  // Lead ruling 406 (2): the abort applies to every caller of runSocietyTree; these are this command's two rows.
  it("a run whose calls all answer returns as before: exit 0, its result, no stop, and the usage it was billed", async () => {
    const model = scriptedModel(() => TREE_ANSWER);
    const result = await run(["--goal", GOAL, "--route", "tree", "--json"], { resolveModel: model.resolveModel });
    expect(result.code, result.err).toBe(0);
    const report = JSON.parse(result.out) as RunReport;
    expect(report).toMatchObject({ route: "tree", deliverable: true, terminatedBy: null, usage: model.billed() });
    expect(report.result).toContain(ANSWER);
    expect(model.requests.filter((request) => promptOf(request).includes(PEER_INSTRUCTION)).length).toBeGreaterThan(0);
    expect(model.answered.length).toBe(model.requests.length);
  }, 60_000);

  it("a peer call still running when the result is final is aborted with the tree's reason and adds no usage after it", async () => {
    // Held 6 s: the opted-in review waits 5 s for each check-in and moves on, so its result is final before a held call answers.
    const model = scriptedModel((prompt) => (prompt.includes(PEER_INSTRUCTION) ? { text: TREE_ANSWER, afterMs: 6_000 } : TREE_ANSWER));
    const result = await run(["--goal", GOAL, "--route", "tree", "--max-seconds", "30", "--json"], { resolveModel: model.resolveModel });
    // Read at the moment the command returned: the calls still running then, and what was billed.
    const billedAtReturn = model.billed();
    const requestsAtReturn = model.requests.length;
    const running = model.held.filter((call) => !model.answered.includes(call.request));
    expect(result.code, result.err).toBe(0);
    const report = JSON.parse(result.out) as RunReport;
    expect(report).toMatchObject({ route: "tree", deliverable: true, terminatedBy: null, usage: billedAtReturn });
    expect(report.result).toContain(ANSWER);
    expect(running.length).toBeGreaterThan(0);
    for (const { request } of running) {
      expect(promptOf(request)).toContain(PEER_INSTRUCTION);
      expect(request.signal?.aborted).toBe(true);
      expect((request.signal?.reason as Error | undefined)?.message).toMatch(/^Society tree finished/u);
    }
    // Past the moment every held call would have answered: none did, no call started, and no usage was added.
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, Math.max(...running.map((call) => call.answersAt)) - Date.now()) + 300));
    expect(running.filter((call) => model.answered.includes(call.request))).toEqual([]);
    expect(model.requests.length).toBe(requestsAtReturn);
    expect(model.billed()).toEqual(billedAtReturn);
  }, 60_000);
});
