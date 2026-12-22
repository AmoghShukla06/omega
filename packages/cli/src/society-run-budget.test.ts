/**
 * `omega society run --token-budget <n>` and `--cost-budget-usd <usd>` (SOC-S2-spend-d, lead ruling 422 (4)): on every
 * route, fixed, elastic and tree, in line output and with --json, a spent budget stops the run.
 *
 * - The run stops when its calls reach the budget: no call reaches the model after the call that spent it, a call
 *   still running then is aborted, and nothing it answers later is used or counted.
 * - It says so: terminatedBy and the Terminated line name the budget, the amount used and the limit, and the command
 *   exits 3 (SOCIETY_RUN_BUDGET_EXIT).
 * - Under the budget the run is unchanged, and so is a run with neither flag.
 * - A value that is not a positive budget is refused (exit 2) before a model resolves, and so is a cost budget on a
 *   model Omega has no price for, before any call.
 *
 * Both flags were refused as unknown options at 27109323b7. Every model is scripted: each call reports its usage
 * (100 input and 50 output tokens, USD 0.001), the call that spends the budget reports 4000 and 1000 tokens
 * (USD 0.05), and a held call answers only after 8 s, rejecting when its call is aborted.
 *
 * SOC-S2-spend-d-b, red at e3cf9b003f:
 * - A streaming call that settles in the same macrotask as the call that spends the budget is counted before the stop
 *   or refused, so the route's usage counts the same calls as the stop: with these models (no reasoning tokens) it
 *   equals the amount the stop reports, on every route (all three stream).
 * - The stop prints USD from one cent up with 2 decimals and under one cent with 2 significant digits, never $0.00
 *   (the chat's formatSessionUsd, SOC-S2-spend-c-b's rule).
 * - A call is priced as omega chat prices a turn (priceChatTurn: route billing, then the route's vendor list price, with
 *   the call's whole usage): the help's own example model, openrouter:google/gemini-3.5-flash, takes a cost budget at
 *   OpenRouter's list price (it is run verbatim against a recording stand-in for OpenRouter on 127.0.0.1), and a route
 *   whose calls have no USD figure is refused before any call, with the reason (SOC-S2-spend-d-b-527).
 * - --token-budget on a model that reports no token usage (echo) is refused by name; a free model that reports usage
 *   is stopped by it, and a cost budget on a free model is honoured: $0, never reached.
 * - The exit-codes reference and the help state the exact value rule.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  EchoModelProvider,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelRouteIdentity,
  type ModelStreamEvent,
  type ModelUsage
} from "@omega/core";
import { CHAT_GATEWAY_NO_COST_REASON, CHAT_NO_LIST_PRICE_REASON, CHAT_PLAN_BILLED_REASON } from "./chat/turn-cost.js";
import { declareRouteBilling } from "./providers/resolve-selection.js";
import { societyCommand, type SocietyCommandIo } from "./society-command.js";
import type { SocietyModelResolution } from "./society-run-command.js";

/** What `--json` prints on stdout for a usage error: the message on stderr, without its command prefix. */
const usageJson = (err: string): unknown => ({ deliverable: false, error: err.replace(/^society run: /u, "").trimEnd() });

const GOAL = "Compare two rate limiters";
const ANSWER = "Use a token bucket for bursty clients and a sliding window log where exact per-minute limits matter.";
/** The tree route runs a code block in an answer; this one passes, so a tree answer is delivered. */
const TREE_ANSWER = `${ANSWER}\n\n\`\`\`bash\nexit 0\n\`\`\``;
const ROSTER_PROMPT = "Propose the specialist roster";
const DECOMPOSE_PROMPT = "Return the JSON array of independent sub-tasks";
/** A society tree member's own call (fixed and tree), and an elastic member's. */
const TREE_MEMBER = "Complete subtask";
const ELASTIC_MEMBER = "You are one member of a team working in parallel";
/** The instruction of a peer's check-in call (fixed and tree). */
const PEER_INSTRUCTION = "Respond to peer negotiation from";
const ROUTES = ["fixed", "elastic", "tree"] as const;
type Route = (typeof ROUTES)[number];
/** A priced model: the reported costs are used, and without them Vertex AI's list price for gemini-3.5-flash, the one
 *  list row that names the model (the scripted provider declares no route, so it is priced by --model, as omega chat). */
const PRICED_MODEL = "vertex:gemini-3.5-flash";
const HOLD_MS = 8_000;
const CALL: ModelUsage = { inputTokens: 100, outputTokens: 50, totalTokens: 150, costUsd: 0.001 };
const SPENDING_CALL: ModelUsage = { inputTokens: 4_000, outputTokens: 1_000, totalTokens: 5_000, costUsd: 0.05 };
const TOKEN_LIMIT = 2_000;
const COST_LIMIT = 0.02;
const FLAGS = [
  { flag: "--token-budget", value: String(TOKEN_LIMIT), kind: "token" },
  { flag: "--cost-budget-usd", value: String(COST_LIMIT), kind: "cost" }
] as const;

let root: string;
const timers = new Set<ReturnType<typeof setTimeout>>();
// The elastic members' tool runtime is imported on the first elastic run: load it once, outside any test's time limit.
beforeAll(() => import("./society/member-copies-runtime.js"), 120_000);
beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "omega-society-budget-"));
});
afterAll(async () => {
  for (const timer of timers) clearTimeout(timer);
  await rm(root, { recursive: true, force: true });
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

interface Reply {
  readonly text: string;
  readonly afterMs?: number;
  readonly usage?: ModelUsage | undefined;
}

/** A scripted model: every request is recorded with when it arrived; `answered` keeps when each was answered, and
 *  `billed` the usage it reported. A delayed call waits abortably and bills nothing when it is aborted. */
function scriptedModel(reply: (prompt: string, index: number) => Reply, id = "scripted-model", route?: ModelRouteIdentity) {
  const requests: Array<{ readonly request: ModelRequest; readonly at: number }> = [];
  const answered = new Map<ModelRequest, number>();
  const held: Array<{ readonly request: ModelRequest; readonly answersAt: number }> = [];
  const billed = { inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0 };
  const bill = (request: ModelRequest, { text, usage }: Reply): ModelResponse => {
    answered.set(request, Date.now());
    if (usage !== undefined) {
      billed.inputTokens += usage.inputTokens ?? 0;
      billed.outputTokens += usage.outputTokens ?? 0;
      billed.totalTokens += usage.totalTokens ?? 0;
      billed.costUsd += usage.costUsd ?? 0;
    }
    return { content: text, ...(usage !== undefined ? { usage } : {}) };
  };
  const provider: ModelProvider = {
    id,
    supports: ["text"],
    ...(route !== undefined ? { route } : {}),
    async generate(request: ModelRequest): Promise<ModelResponse> {
      requests.push({ request, at: Date.now() });
      const answer = reply(promptOf(request), requests.length - 1);
      if (answer.afterMs === undefined) return bill(request, answer);
      held.push({ request, answersAt: Date.now() + answer.afterMs });
      return await new Promise<ModelResponse>((resolve, reject) => {
        const timer = setTimeout(() => { timers.delete(timer); resolve(bill(request, answer)); }, answer.afterMs);
        timers.add(timer);
        request.signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          timers.delete(timer);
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

function routeAnswer(route: Route, prompt: string): string {
  if (prompt.includes("You are the planner for a society of agents")) return plannerAnswer(prompt);
  if (prompt.includes(ROSTER_PROMPT)) return "rate-analyst, limiter-critic";
  if (prompt.includes(DECOMPOSE_PROMPT)) return JSON.stringify(["part 1 of the comparison", "part 2 of the comparison"]);
  return route === "tree" ? TREE_ANSWER : ANSWER;
}

/**
 * The budget is spent by one member call while another call of the run is still running:
 * - on every route, the first member spends it (after 50 ms) while the second member is held;
 * - no implicit peer review is assumed: integrated core defaults maxPeerRounds to 0.
 * Every other call answers at once and reports {@link CALL}.
 */
function spendingModel(route: Route, usage: (call: ModelUsage) => ModelUsage | undefined = (call) => call) {
  let members = 0;
  let spendingRequest: ModelRequest | undefined;
  const model = scriptedModel((prompt) => {
    const text = routeAnswer(route, prompt);
    if (prompt.includes(PEER_INSTRUCTION)) return { text, afterMs: HOLD_MS, usage: usage(CALL) };
    const member = route === "elastic" ? prompt.includes(ELASTIC_MEMBER) : prompt.includes(TREE_MEMBER);
    if (!member) return { text, usage: usage(CALL) };
    members += 1;
    const spends = members === 1;
    if (spends) {
      spendingRequest = model.requests.at(-1)!.request;
      return { text, afterMs: 50, usage: usage(SPENDING_CALL) };
    }
    return { text, afterMs: HOLD_MS, usage: usage(CALL) };
  });
  return { ...model, spendingRequest: () => spendingRequest };
}

async function run(args: readonly string[], extra: Partial<SocietyCommandIo> = {}, env: Readonly<Record<string, string>> = {}) {
  let out = "";
  let err = "";
  const base = await mkdtemp(path.join(root, "home-"));
  await mkdir(path.join(base, ".omega"), { recursive: true });
  const io: SocietyCommandIo = {
    stdout: { write: (chunk: string) => { out += chunk; return true; } },
    stderr: { write: (chunk: string) => { err += chunk; return true; } },
    env: { HOME: base, OMEGA_HOME: path.join(base, ".omega"), OMEGA_BRAIN_DIR: path.join(base, "brain"), ...env },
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
  inFlightAtStop?: { calls: number; estimatedInputTokens: number };
}

/** USD as the stop text prints it: from one cent up (and 0) with 2 decimals, under one cent with 2 significant digits. */
function usd(value: number): string {
  if (!(value > 0) || value >= 0.01) return `$${value.toFixed(2)}`;
  let decimals = 2;
  while (Number(value.toFixed(decimals).replace(/^0\.0*/u, "")) < 10) decimals += 1;
  return `$${value.toFixed(decimals).replace(/0+$/u, "")}`;
}

/** The refusal of --cost-budget-usd on a model whose calls have no USD figure, with the reason priceChatTurn gives. */
function unpricedRefusal(modelId: string, reason: string): string {
  return `society run: --cost-budget-usd needs a model Omega has a price for, and ${JSON.stringify(modelId)} has none (${reason}); --token-budget bounds a run on any model.\n`;
}

/** What terminatedBy and the Terminated line must say for a budget of `kind` that `billed` spent. */
function expectedStop(kind: "token" | "cost", billed: { totalTokens: number; costUsd: number }): string {
  return kind === "token"
    ? `stopped at the token budget: ${billed.totalTokens} of ${TOKEN_LIMIT} tokens used (--token-budget)`
    : `stopped at the cost budget: ${usd(billed.costUsd)} of ${usd(COST_LIMIT)} used (--cost-budget-usd)`;
}

/** Waits past the moment every held call would have answered. */
async function pastHeldAnswers(held: ReadonlyArray<{ readonly answersAt: number }>): Promise<void> {
  const last = Math.max(Date.now(), ...held.map((call) => call.answersAt));
  await new Promise((resolve) => setTimeout(resolve, last - Date.now() + 300));
}

describe("a spent budget stops the run on every route", () => {
  for (const route of ROUTES) {
    for (const { flag, value, kind } of FLAGS) {
      it(`--route ${route} ${flag} ${value}: stops when spent, names the budget with the amount used and the limit, exits 3, and adds nothing after`, async () => {
        const model = spendingModel(route);
        const result = await run(["--goal", GOAL, "--route", route, "--model", PRICED_MODEL, flag, value, "--json"], { resolveModel: model.resolveModel });
        // Read at the moment the command returned.
        const billedAtReturn = model.billed();
        const requestsAtReturn = model.requests.length;
        const running = model.held.filter((call) => !model.answered.has(call.request));
        const spending = model.spendingRequest();
        expect(result.code, `${route} ${flag}: ${result.err}`).toBe(3);
        expect(spending, `${route}: the spending call ran`).toBeDefined();
        const spentAt = model.answered.get(spending!);
        expect(spentAt, `${route}: the spending call answered`).toBeDefined();
        // The budget was not spent before that call, and was once it answered.
        if (kind === "token") {
          expect(billedAtReturn.totalTokens - SPENDING_CALL.totalTokens!).toBeLessThan(TOKEN_LIMIT);
          expect(billedAtReturn.totalTokens).toBeGreaterThanOrEqual(TOKEN_LIMIT);
        } else {
          expect(billedAtReturn.costUsd - SPENDING_CALL.costUsd!).toBeLessThan(COST_LIMIT);
          expect(billedAtReturn.costUsd).toBeGreaterThanOrEqual(COST_LIMIT);
        }
        const report = JSON.parse(result.out) as RunReport;
        expect(report).toMatchObject({ route, deliverable: false, terminatedBy: expectedStop(kind, billedAtReturn) });
        expect(report.usage).toEqual({ inputTokens: billedAtReturn.inputTokens, outputTokens: billedAtReturn.outputTokens });
        // No call reached the model after the call that spent the budget answered.
        expect(model.requests.filter(({ at }) => at > spentAt!).map(({ request }) => promptOf(request).slice(0, 80))).toEqual([]);
        // A call still running then was aborted with the budget's reason, and the run did not wait for it.
        expect(running.length, route).toBeGreaterThan(0);
        for (const { request } of running) {
          expect(request.signal?.aborted, route).toBe(true);
          expect((request.signal?.reason as Error | undefined)?.message).toMatch(new RegExp(`^Society run stopped at the ${kind} budget: `, "u"));
        }
        expect(result.elapsedMs, route).toBeLessThan(5_000);
        // Past the moment every held call would have answered: none did, no call started, nothing more was billed.
        await pastHeldAnswers(running);
        expect(running.filter((call) => model.answered.has(call.request))).toEqual([]);
        expect(model.requests.length).toBe(requestsAtReturn);
        expect(model.billed()).toEqual(billedAtReturn);
      }, 30_000);
    }
  }

  it("the Terminated line of the human report names the budget, the amount used and the limit", async () => {
    for (const [route, { flag, value, kind }] of [["tree", FLAGS[0]], ["elastic", FLAGS[1]]] as const) {
      const model = spendingModel(route);
      const result = await run(["--goal", GOAL, "--route", route, "--model", PRICED_MODEL, flag, value], { resolveModel: model.resolveModel });
      expect(result.code, `${route}: ${result.err}`).toBe(3);
      expect(result.out).toContain(`\n  Terminated  : ${expectedStop(kind, model.billed())}\n`);
    }
  }, 30_000);

  it("a budget the first call spends: no other call reaches the model, on every route", async () => {
    for (const route of ROUTES) {
      for (const { flag, value } of [{ flag: "--token-budget", value: "1" }, { flag: "--cost-budget-usd", value: "0.0001" }]) {
        const model = scriptedModel((prompt) => ({ text: routeAnswer(route, prompt), usage: CALL }));
        const result = await run(["--goal", GOAL, "--route", route, "--model", PRICED_MODEL, flag, value, "--json"], { resolveModel: model.resolveModel });
        expect(result.code, `${route} ${flag}: ${result.err}`).toBe(3);
        expect(model.requests.length, `${route} ${flag}`).toBe(1);
        const report = JSON.parse(result.out) as RunReport;
        expect(report.terminatedBy).toBe(flag === "--token-budget"
          ? "stopped at the token budget: 150 of 1 tokens used (--token-budget)"
          : "stopped at the cost budget: $0.001 of $0.0001 used (--cost-budget-usd)");
        expect(report.usage).toEqual({ inputTokens: 100, outputTokens: 50 });
        // fixed and tree: the society tree dispatches no subtask once the budget is spent, so no member starts.
        if (route !== "elastic") expect(report.members, `${route} ${flag}`).toEqual([]);
      }
    }
  }, 60_000);

  it("a call that reports no cost is priced as omega chat prices it (Vertex AI's gemini-3.5-flash), reasoning at the output rate", async () => {
    // Vertex AI's list price for gemini-3.5-flash (@omega/core OMEGA_MODEL_LIST_PRICES): USD 1.50 per million input
    // tokens and 9.00 per million output. A call costs 690 per million (100 input, 50 output, 10 reasoning), the spending
    // call 15,090 per million, so a $0.01 budget is spent by the spending call.
    const price = (usage: ModelUsage): number => ((usage.inputTokens ?? 0) * 1.5 + ((usage.outputTokens ?? 0) + (usage.reasoningTokens ?? 0)) * 9) / 1_000_000;
    const withoutCost = ({ costUsd: _cost, ...rest }: ModelUsage): ModelUsage => ({ ...rest, reasoningTokens: 10, totalTokens: (rest.totalTokens ?? 0) + 10 });
    const model = spendingModel("tree", withoutCost);
    const limit = 0.01;
    const result = await run(["--goal", GOAL, "--route", "tree", "--model", PRICED_MODEL, "--cost-budget-usd", String(limit), "--json"], { resolveModel: model.resolveModel });
    expect(result.code, result.err).toBe(3);
    expect(model.spendingRequest(), "the spending call spent the budget").toBeDefined();
    const priced = [...model.answered.keys()].reduce((sum, request) => sum + price(request === model.spendingRequest() ? withoutCost(SPENDING_CALL) : withoutCost(CALL)), 0);
    expect(priced - price(withoutCost(SPENDING_CALL))).toBeLessThan(limit);
    expect(priced).toBeGreaterThanOrEqual(limit);
    expect((JSON.parse(result.out) as RunReport).terminatedBy).toBe(`stopped at the cost budget: ${usd(priced)} of ${usd(limit)} used (--cost-budget-usd)`);
  }, 30_000);
});

describe("controls", () => {
  it("under the budget the run is unchanged on every route, and with neither flag it reports what it always did", async () => {
    for (const route of ROUTES) {
      const plain = await run(["--goal", GOAL, "--route", route, "--model", PRICED_MODEL, "--json"],
        { resolveModel: scriptedModel((prompt) => ({ text: routeAnswer(route, prompt), usage: CALL })).resolveModel });
      const budgeted = await run(["--goal", GOAL, "--route", route, "--model", PRICED_MODEL, "--token-budget", "1000000", "--cost-budget-usd", "100", "--json"],
        { resolveModel: scriptedModel((prompt) => ({ text: routeAnswer(route, prompt), usage: CALL })).resolveModel });
      expect(plain.code, `${route}: ${plain.err}`).toBe(0);
      expect(budgeted.code, `${route}: ${budgeted.err}`).toBe(0);
      const [a, b] = [JSON.parse(plain.out) as RunReport, JSON.parse(budgeted.out) as RunReport];
      expect(Object.keys(a).sort()).toEqual(route === "tree" ? ["deliverable", "goal", "members", "model", "result", "roles", "route", "terminatedBy", "unverified", "usage", "verification", "verified"]
        // An elastic run also reports its plan: how many members it started, of how many allowed, and why.
        : route === "elastic" ? ["deliverable", "goal", "members", "model", "plan", "result", "roles", "route", "terminatedBy", "usage"]
        : ["deliverable", "goal", "members", "model", "result", "roles", "route", "terminatedBy", "usage"]);
      expect(b).toMatchObject({ route, deliverable: true, terminatedBy: null });
      expect({ ...b, members: b.members.length }).toEqual({ ...a, members: a.members.length });
    }
  }, 60_000);

  it("refuses a token budget that is not a whole number of at least 1, and a cost budget that is not above 0, before any model resolves", async () => {
    const cases = [
      ...["0", "-1", "abc", "1.5", "1e3", ""].map((value) => ({ flag: "--token-budget", value,
        message: `society run: --token-budget needs a whole number of tokens of at least 1, not ${JSON.stringify(value)}.\n` })),
      ...["0", "-1", "abc", "1e3", "0.", ""].map((value) => ({ flag: "--cost-budget-usd", value,
        message: `society run: --cost-budget-usd needs an amount in US dollars above 0, such as 0.50, not ${JSON.stringify(value)}.\n` }))
    ];
    for (const route of ROUTES) {
      for (const { flag, value, message } of cases) {
        const model = scriptedModel((prompt) => ({ text: routeAnswer(route, prompt), usage: CALL }));
        const result = await run(["--goal", GOAL, "--route", route, flag, value, "--json"], { resolveModel: model.resolveModel });
        expect(result.code, `${route} ${flag} ${value}`).toBe(2);
        expect(result.err, `${route} ${flag} ${value}`).toBe(message);
        expect(JSON.parse(result.out)).toEqual(usageJson(result.err));
        expect(model.specs).toEqual([]);
      }
    }
    for (const flag of ["--token-budget", "--cost-budget-usd"]) {
      const missing = await run(["--goal", GOAL, flag], { resolveModel: scriptedModel(() => ({ text: ANSWER })).resolveModel });
      expect(missing.code).toBe(2);
      expect(missing.err).toBe(`omega society run: ${flag} needs a value.\n`);
    }
    const equals = scriptedModel((prompt) => ({ text: routeAnswer("tree", prompt), usage: CALL }));
    const taken = await run(["--goal", GOAL, "--route", "tree", "--token-budget=1", "--json"], { resolveModel: equals.resolveModel });
    expect(taken.code, taken.err).toBe(3);
    expect(equals.requests.length).toBe(1);
  }, 60_000);

  it("refuses --cost-budget-usd on a model Omega has no price for, naming the flag and the model, before any call", async () => {
    for (const route of ROUTES) {
      const model = scriptedModel((prompt) => ({ text: routeAnswer(route, prompt), usage: CALL }));
      const result = await run(["--goal", GOAL, "--route", route, "--model", "openrouter:acme/unpriced-1", "--cost-budget-usd", "1", "--json"], { resolveModel: model.resolveModel });
      expect(result.code, route).toBe(2);
      expect(result.err).toBe(unpricedRefusal("acme/unpriced-1", CHAT_NO_LIST_PRICE_REASON));
      expect(JSON.parse(result.out)).toEqual(usageJson(result.err));
      expect(model.requests).toEqual([]);
    }
    // A name that is an Object.prototype member has no price either, bare or after a vendor/ prefix.
    for (const name of ["google/toString", "google/constructor", "google/__proto__"]) {
      const model = scriptedModel((prompt) => ({ text: routeAnswer("fixed", prompt), usage: CALL }));
      const result = await run(["--goal", GOAL, "--route", "fixed", "--model", `openrouter:${name}`, "--cost-budget-usd", "0.0000001", "--json"], { resolveModel: model.resolveModel });
      expect(result.code, name).toBe(2);
      expect(result.err).toBe(unpricedRefusal(name, CHAT_NO_LIST_PRICE_REASON));
      expect(JSON.parse(result.out)).toEqual(usageJson(result.err));
      expect(model.requests).toEqual([]);
    }
  }, 30_000);

  it("the help states both budgets and their stop, and exit 3", async () => {
    for (const argv of [["run", "--help"], ["--help"]]) {
      let out = "";
      expect(await societyCommand(argv, { stdout: { write: (chunk: string) => { out += chunk; return true; } }, stderr: { write: () => true } })).toBe(0);
      expect(out, argv.join(" ")).toContain("[--max-seconds <n>] [--token-budget <n>] [--cost-budget-usd <usd>] [--max-output-tokens <n>] [--sandbox <auto|local|docker>] [--docker-image <image>] [--json]");
      expect(out, argv.join(" ")).toMatch(/\n {2}--token-budget <n> {8}Stops the run once its model calls have used n tokens \(input, output and reasoning\), on every route\.\n/u);
      expect(out, argv.join(" ")).toMatch(/\n {2}--cost-budget-usd <usd> {3}Stops the run once its model calls have cost <usd> US dollars, on every route; refused on a model Omega has no price for\.\n/u);
      if (argv[0] === "run") expect(out).toContain("\n  3  — the run stopped at its --token-budget or --cost-budget-usd (the partial result and terminatedBy, which names the budget, are printed)\n");
      else expect(out).toContain("\n  3  — a society run that its --token-budget or --cost-budget-usd stopped\n");
      // Exit 2 names the refusal of a budget the model cannot measure, in the run help and the family help alike.
      if (argv[0] === "run") expect(out).toContain("\n  2  — usage error: an unknown flag, a bad value, no model to run on, or a budget the model cannot measure\n");
      else expect(out).toContain("\n       or a formation no candidate fits (status unformed), or a run budget the model cannot measure\n");
    }
  });
});

const TOKEN_STOP = /^stopped at the token budget: (\d+) of (\d+) tokens used \(--token-budget\)$/u;
const B_MARKER = "B-ANSWER-7f3c";

/**
 * A model that streams (every route's members, check-ins and merge or join calls then stream), where two calls of the
 * run settle in the same macrotask, A's last event first, and A spends the budget:
 * - A is the first member and B the second on every route (the independent subtasks run at once);
 * - maxPeerRounds is 0 by default on this composition, so neither call is an implicit peer check-in.
 * Every other call answers at once with {@link CALL}; A reports {@link SPENDING_CALL}, and B's answer holds {@link B_MARKER}.
 */
function sameTickModel(route: Route) {
  let members = 0;
  let bothHeld = false;
  const gates = new Map<"A" | "B", () => void>();
  const roleOf = (prompt: string): "A" | "B" | undefined => {
    if (prompt.includes(PEER_INSTRUCTION)) return undefined;
    if (!prompt.includes(route === "elastic" ? ELASTIC_MEMBER : TREE_MEMBER)) return undefined;
    members += 1;
    return members === 1 ? "A" : members === 2 ? "B" : undefined;
  };
  const hold = (role: "A" | "B"): Promise<void> => new Promise((resolve) => {
    gates.set(role, resolve);
    if (gates.size === 2) {
      bothHeld = true;
      // One macrotask: A's last event settles, then B's.
      const timer = setTimeout(() => { timers.delete(timer); gates.get("A")!(); gates.get("B")!(); }, 0);
      timers.add(timer);
      return;
    }
    // Should the other call never come, this one is released, and the row fails on bothHeld instead of hanging.
    const timer = setTimeout(() => { timers.delete(timer); if (!bothHeld) resolve(); }, 5_000);
    timers.add(timer);
  });
  const provider: ModelProvider = {
    id: "scripted-model",
    supports: ["text"],
    async generate(request: ModelRequest): Promise<ModelResponse> {
      return { content: routeAnswer(route, promptOf(request)), usage: CALL };
    },
    async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
      const prompt = promptOf(request);
      const role = roleOf(prompt);
      const text = `${routeAnswer(route, prompt)}${role === "B" ? ` ${B_MARKER}` : ""}`;
      yield { kind: "model.stream.delta", content: text } as ModelStreamEvent;
      if (role !== undefined) await hold(role);
      yield { kind: "model.stream.completed", response: { content: text, usage: role === "A" ? SPENDING_CALL : CALL } } as ModelStreamEvent;
    }
  };
  const resolveModel = async (): Promise<SocietyModelResolution> => ({ ok: true, provider });
  return { resolveModel, bothHeld: () => bothHeld };
}

describe("SOC-S2-spend-d-b: a call that settles with the call that spends the budget", () => {
  for (const route of ROUTES) {
    it(`--route ${route}: two streaming calls settle in one macrotask and the first spends the budget: the usage equals the stop, and the second's answer is not passed on`, async () => {
      const model = sameTickModel(route);
      const result = await run(["--goal", GOAL, "--route", route, "--model", PRICED_MODEL, "--token-budget", String(TOKEN_LIMIT), "--json"], { resolveModel: model.resolveModel });
      expect(model.bothHeld(), `${route}: both calls were in flight at once`).toBe(true);
      expect(result.code, `${route}: ${result.err}`).toBe(3);
      const report = JSON.parse(result.out) as RunReport;
      const stop = TOKEN_STOP.exec(report.terminatedBy ?? "");
      expect(stop, `${route}: ${report.terminatedBy}`).not.toBeNull();
      expect(report.usage.inputTokens + report.usage.outputTokens, `${route}: the route's usage is the amount the stop reports`).toBe(Number(stop![1]));
      expect(result.out, route).not.toContain(B_MARKER);
      // B was sent before the stop, so a provider may bill it: named apart, in neither the stop nor the usage.
      expect(report.inFlightAtStop?.calls, `${route}: B was in flight at the stop`).toBe(1);
      expect(report.inFlightAtStop?.estimatedInputTokens, route).toBeGreaterThan(0);
    }, 30_000);
  }

  it("the stop and the run's usage count the same calls; the stop's tokens also count reasoning tokens a model reports apart from its output", async () => {
    // As Vertex AI's Gemini reports thinking tokens: outside outputTokens, inside totalTokens.
    const THINKING = { inputTokens: 1200, outputTokens: 300, reasoningTokens: 450, totalTokens: 1950 };
    for (const route of ROUTES) {
      const model = scriptedModel((prompt) => ({ text: routeAnswer(route, prompt), usage: THINKING }));
      const result = await run(["--goal", GOAL, "--route", route, "--model", PRICED_MODEL, "--token-budget", "3000", "--json"], { resolveModel: model.resolveModel });
      expect(result.code, `${route}: ${result.err}`).toBe(3);
      const report = JSON.parse(result.out) as RunReport;
      // Two calls: the stop counts 2 x 1950 tokens, the run's usage 2 x (1200 + 300).
      expect(report.terminatedBy, route).toBe("stopped at the token budget: 3900 of 3000 tokens used (--token-budget)");
      expect(report.usage, route).toEqual({ inputTokens: 2 * THINKING.inputTokens, outputTokens: 2 * THINKING.outputTokens });
    }
  }, 60_000);
});

describe("SOC-S2-spend-d-b: USD under one cent", () => {
  /** One call that reports `costUsd`, on the tree route: the first call spends the budget. */
  async function costStop(limit: string, costUsd: number) {
    const model = scriptedModel((prompt) => ({ text: routeAnswer("tree", prompt), usage: { ...CALL, costUsd } }));
    const result = await run(["--goal", GOAL, "--route", "tree", "--model", PRICED_MODEL, "--cost-budget-usd", limit, "--json"], { resolveModel: model.resolveModel });
    expect(result.code, `${limit}: ${result.err}`).toBe(3);
    return (JSON.parse(result.out) as RunReport).terminatedBy;
  }

  it("--cost-budget-usd 0.0000001 and 0.00001 report the real amounts, with 2 significant digits, never $0.00", async () => {
    expect(await costStop("0.0000001", 0.000045)).toBe("stopped at the cost budget: $0.000045 of $0.0000001 used (--cost-budget-usd)");
    expect(await costStop("0.00001", 0.001)).toBe("stopped at the cost budget: $0.001 of $0.00001 used (--cost-budget-usd)");
  }, 30_000);

  it("controls: from one cent up the amounts keep 2 decimals ($1.00, $0.42)", async () => {
    expect(await costStop("1", 1.25)).toBe("stopped at the cost budget: $1.25 of $1.00 used (--cost-budget-usd)");
    expect(await costStop("0.42", 0.5)).toBe("stopped at the cost budget: $0.50 of $0.42 used (--cost-budget-usd)");
  }, 30_000);
});

/** The echo model, counting its calls: core's EchoModelProvider, which answers with no usage. */
class CountingEcho extends EchoModelProvider {
  calls = 0;
  override async generate(request: ModelRequest): Promise<ModelResponse> {
    this.calls += 1;
    return await super.generate(request);
  }
}

describe("SOC-S2-spend-d-b: free models and budgets that cannot be measured", () => {
  const ECHO_REFUSAL = "society run: --token-budget needs a model that reports its token usage, and \"echo\" reports none, so the budget could never be measured; drop --token-budget, or use --cost-budget-usd.\n";

  it("--token-budget on the echo model, which reports no token usage, is refused by name before any call, on every route", async () => {
    for (const route of ROUTES) {
      const echo = new CountingEcho();
      const result = await run(["--goal", GOAL, "--route", route, "--model", "echo", "--token-budget", "1000", "--json"],
        { resolveModel: async () => ({ ok: true, provider: echo }) });
      expect(result.code, route).toBe(2);
      expect(result.err, route).toBe(ECHO_REFUSAL);
      expect(JSON.parse(result.out), route).toEqual(usageJson(result.err));
      expect(echo.calls, route).toBe(0);
    }
    // The same through the real model resolution of --model echo.
    const real = await run(["--goal", GOAL, "--route", "tree", "--model", "echo", "--token-budget", "1000", "--cost-budget-usd", "0.01", "--json"]);
    expect(real.code).toBe(2);
    expect(real.err).toBe(ECHO_REFUSAL);
    expect(JSON.parse(real.out)).toEqual(usageJson(real.err));
  }, 30_000);

  it("--cost-budget-usd on the echo model is honoured: it costs $0, so the budget is never reached and the run ends as it would without it", async () => {
    for (const route of ROUTES) {
      const echo = new CountingEcho();
      const plain = await run(["--goal", GOAL, "--route", route, "--model", "echo", "--json"], { resolveModel: async () => ({ ok: true, provider: new EchoModelProvider() }) });
      const budgeted = await run(["--goal", GOAL, "--route", route, "--model", "echo", "--cost-budget-usd", "0.0000001", "--json"], { resolveModel: async () => ({ ok: true, provider: echo }) });
      expect(budgeted.code, `${route}: ${budgeted.err}`).toBe(plain.code);
      expect(budgeted.code, route).not.toBe(3);
      expect(echo.calls, route).toBeGreaterThan(0);
      const report = JSON.parse(budgeted.out) as RunReport;
      expect(report.terminatedBy ?? "", route).not.toMatch(/budget/u);
      expect(report.usage, route).toEqual({ inputTokens: 0, outputTokens: 0 });
    }
  }, 60_000);

  it("a free model that reports usage: --token-budget counts the reported tokens and stops the run (exit 3); --cost-budget-usd costs $0 and never stops it", async () => {
    for (const route of ROUTES) {
      const tokens = scriptedModel((prompt) => ({ text: routeAnswer(route, prompt), usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 } }), "free-model");
      const free = { ...tokens.provider, billing: "free" as const };
      const stopped = await run(["--goal", GOAL, "--route", route, "--model", "free:free-model", "--token-budget", "200", "--json"], { resolveModel: async () => ({ ok: true, provider: free }) });
      expect(stopped.code, `${route}: ${stopped.err}`).toBe(3);
      expect((JSON.parse(stopped.out) as RunReport).terminatedBy).toBe("stopped at the token budget: 300 of 200 tokens used (--token-budget)");
      const costs = scriptedModel((prompt) => ({ text: routeAnswer(route, prompt), usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 } }), "free-model");
      const priced = await run(["--goal", GOAL, "--route", route, "--model", "free:free-model", "--cost-budget-usd", "0.0000001", "--json"],
        { resolveModel: async () => ({ ok: true, provider: { ...costs.provider, billing: "free" as const } }) });
      expect(priced.code, `${route}: ${priced.err}`).toBe(0);
      expect((JSON.parse(priced.out) as RunReport).terminatedBy).toBeNull();
    }
  }, 60_000);
});

/** argv of a shell command line with single- or double-quoted words, as a shell splits the help's example. */
function shellWords(line: string): string[] {
  const words: string[] = [];
  for (const match of line.matchAll(/'([^']*)'|"([^"]*)"|(\S+)/gu)) words.push(match[1] ?? match[2] ?? match[3]!);
  return words;
}

/** A recording stand-in for OpenRouter's chat completions on 127.0.0.1: every call reports 1000 input and 500 output tokens. */
async function openRouterStandIn() {
  const requests: Array<{ readonly path: string; readonly model: unknown; readonly authorization: string | undefined; readonly stream: boolean; readonly at: number }> = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let body = "";
    req.on("data", (chunk: Buffer) => { body += chunk.toString("utf8"); });
    req.on("end", () => {
      const parsed = JSON.parse(body || "{}") as { model?: unknown; stream?: boolean; messages?: Array<{ content?: unknown }> };
      requests.push({ path: req.url ?? "", model: parsed.model, authorization: req.headers.authorization, stream: parsed.stream === true, at: Date.now() });
      const prompt = (parsed.messages ?? []).map((message) => (typeof message.content === "string" ? message.content : JSON.stringify(message.content))).join("\n");
      const content = routeAnswer("fixed", prompt);
      const usage = { prompt_tokens: 1_000, completion_tokens: 500, total_tokens: 1_500 };
      if (parsed.stream !== true) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: "standin", object: "chat.completion", created: 0, model: parsed.model,
          choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }], usage }));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      const send = (data: unknown): void => { res.write(`data: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`); };
      send({ id: "standin", object: "chat.completion.chunk", created: 0, model: parsed.model, choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }] });
      send({ id: "standin", object: "chat.completion.chunk", created: 0, model: parsed.model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
      send({ id: "standin", object: "chat.completion.chunk", created: 0, model: parsed.model, choices: [], usage });
      send("[DONE]");
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { requests, port, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

describe("SOC-S2-spend-d-b-527: a cost budget prices each call as omega chat prices a turn, by the route it runs on", () => {
  /** A scripted model on a route, as `--backend <vendor>` builds one: the bare model id and the route it declares. */
  const onRoute = (route: ModelRouteIdentity, usage: ModelUsage = { inputTokens: 100, outputTokens: 50, totalTokens: 150 }) =>
    scriptedModel((prompt) => ({ text: routeAnswer("tree", prompt), usage }), route.modelId, route);
  const OPENROUTER = { providerId: "openrouter", endpointId: "chat-completions", modelId: "google/gemini-3.5-flash" };

  it("--model openrouter:google/gemini-3.5-flash takes --cost-budget-usd at OpenRouter's list price and stops at it; an unknown model on OpenRouter is refused", async () => {
    // OpenRouter's list price for google/gemini-3.5-flash (@omega/core OMEGA_MODEL_LIST_PRICES): USD 1.50 input and 9.00
    // output per million tokens, so a call of 100 input and 50 output tokens costs 100 * 1.5 + 50 * 9 = 600 per million.
    const { costUsd: _cost, ...uncosted } = CALL;
    const model = onRoute(OPENROUTER, uncosted);
    const result = await run(["--goal", GOAL, "--route", "tree", "--model", "openrouter:google/gemini-3.5-flash", "--cost-budget-usd", "0.0001", "--json"], { resolveModel: model.resolveModel });
    expect(result.code, result.err).toBe(3);
    const report = JSON.parse(result.out) as RunReport;
    // The first call, $0.0006, spends the $0.0001 budget, and no other call reaches the model.
    expect(model.requests.length).toBe(1);
    expect(report.usage).toEqual({ inputTokens: 100, outputTokens: 50 });
    expect(report.terminatedBy).toBe("stopped at the cost budget: $0.0006 of $0.0001 used (--cost-budget-usd)");
    const unknown = onRoute({ ...OPENROUTER, modelId: "google/unpriced-1" });
    const refused = await run(["--goal", GOAL, "--route", "tree", "--model", "openrouter:google/unpriced-1", "--cost-budget-usd", "1", "--json"], { resolveModel: unknown.resolveModel });
    expect(refused.code).toBe(2);
    expect(refused.err).toBe(unpricedRefusal("google/unpriced-1", CHAT_NO_LIST_PRICE_REASON));
    expect(unknown.requests).toEqual([]);
  }, 30_000);

  it("prices a call with its whole usage at its route's list price: cached input at the cache rate (Vertex AI)", async () => {
    // Vertex AI's gemini-3.5-flash: USD 1.50 input, 0.15 cached input and 9.00 output per million tokens. 100,000 input
    // tokens, 70,000 of them cached, and 2,000 output: 30,000 * 1.5 + 70,000 * 0.15 + 2,000 * 9 = $0.0735 (not $0.168).
    const model = onRoute({ providerId: "vertex", endpointId: "generate-content", modelId: "gemini-3.5-flash" },
      { inputTokens: 100_000, outputTokens: 2_000, totalTokens: 102_000, cacheReadInputTokens: 70_000 });
    const result = await run(["--goal", GOAL, "--route", "tree", "--model", PRICED_MODEL, "--cost-budget-usd", "0.01", "--json"], { resolveModel: model.resolveModel });
    expect(result.code, result.err).toBe(3);
    expect(model.requests.length).toBe(1);
    expect((JSON.parse(result.out) as RunReport).terminatedBy).toBe("stopped at the cost budget: $0.07 of $0.01 used (--cost-budget-usd)");
  }, 30_000);

  it("refuses, before any call and with the reason, a route whose calls have no USD figure: another vendor's price is never taken", async () => {
    const gateway = { providerId: "gateway", endpointId: "chat-completions", modelId: "gemini-3.5-flash" };
    declareRouteBilling(gateway, "gateway");
    const cases = [
      // The Gemini API lists no price for gemini-3.5-flash, though Vertex AI does.
      { spec: "google:gemini-3.5-flash", route: { providerId: "google", endpointId: "generate-content", modelId: "gemini-3.5-flash" }, reason: CHAT_NO_LIST_PRICE_REASON },
      // A model on Ollama is not priced as OpenRouter's, whatever its name.
      { spec: "ollama:google/gemini-3.5-flash", route: { providerId: "ollama", endpointId: "chat-completions", modelId: "google/gemini-3.5-flash" }, reason: CHAT_NO_LIST_PRICE_REASON },
      // A ChatGPT-account login is billed by the plan, by its endpoint, even for a model the list prices.
      { spec: "openai:gpt-4o", route: { providerId: "openai", endpointId: "codex", modelId: "gpt-4o" }, reason: CHAT_PLAN_BILLED_REASON },
      // The gateway bills each call itself, and a society call carries no record of what it billed.
      { spec: "gateway:gemini-3.5-flash", route: gateway, reason: CHAT_GATEWAY_NO_COST_REASON }
    ];
    for (const { spec, route, reason } of cases) {
      const model = onRoute(route);
      const result = await run(["--goal", GOAL, "--route", "tree", "--model", spec, "--cost-budget-usd", "1", "--json"], { resolveModel: model.resolveModel });
      expect(result.code, spec).toBe(2);
      expect(result.err, spec).toBe(unpricedRefusal(route.modelId, reason));
      expect(JSON.parse(result.out), spec).toEqual(usageJson(result.err));
      expect(model.requests, spec).toEqual([]);
    }
    // The control: the same model on the vendor whose row it is, and on an API key's OpenAI route, is accepted.
    for (const [spec, route] of [["openrouter:google/gemini-3.5-flash", OPENROUTER], ["openai:gpt-4o", { providerId: "openai", endpointId: "chat-completions", modelId: "gpt-4o" }]] as const) {
      const result = await run(["--goal", GOAL, "--route", "tree", "--model", spec, "--cost-budget-usd", "100", "--json"], { resolveModel: onRoute(route).resolveModel });
      expect(result.code, `${spec}: ${result.err}`).toBe(0);
    }
  }, 60_000);

  it("the help's own example, run verbatim against a recording stand-in for OpenRouter on 127.0.0.1, takes a cost budget and stops at it (exit 3)", async () => {
    let help = "";
    expect(await societyCommand(["--help"], { stdout: { write: (chunk: string) => { help += chunk; return true; } }, stderr: { write: () => true } })).toBe(0);
    const line = help.split("\n").find((text) => text.trimStart().startsWith("omega society run --goal ") && text.includes("--model openrouter:"));
    expect(line, "the help has a society run example on OpenRouter").toBeDefined();
    const example = shellWords(line!.trim());
    expect(example.slice(0, 3)).toEqual(["omega", "society", "run"]);
    const standIn = await openRouterStandIn();
    const refused: string[] = [];
    const realFetch = globalThis.fetch;
    // Every request the provider sends goes to the stand-in; any other address is refused, never sent.
    vi.stubGlobal("fetch", (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.origin !== "https://openrouter.ai") {
        refused.push(url.origin);
        return Promise.reject(new Error(`the test sends nothing to ${url.origin}`));
      }
      return realFetch(`http://127.0.0.1:${standIn.port}${url.pathname}${url.search}`, init);
    });
    let result: Awaited<ReturnType<typeof run>>;
    let requestsAtReturn: number;
    const key = ["standin", "openrouter", "key"].join("-");
    try {
      result = await run([...example.slice(3), "--cost-budget-usd", "0.001", "--json"], {}, { OPENROUTER_API_KEY: key, OMEGA_MODEL_RETRY: "off" });
      requestsAtReturn = standIn.requests.length;
      await new Promise((resolve) => setTimeout(resolve, 300));
    } finally {
      vi.unstubAllGlobals();
      await standIn.close();
    }
    expect(refused).toEqual([]);
    expect(result.code, result.err).toBe(3);
    const report = JSON.parse(result.out) as RunReport;
    expect(report).toMatchObject({ route: "fixed", goal: example[example.indexOf("--goal") + 1], deliverable: false });
    // OpenRouter's list price for google/gemini-3.5-flash: 1000 input and 500 output tokens cost 1000 * 1.5 + 500 * 9 per
    // million, USD 0.006 a call, so the first call spends the $0.001 budget and no other call is sent.
    expect(report.terminatedBy).toBe("stopped at the cost budget: $0.006 of $0.001 used (--cost-budget-usd)");
    expect(standIn.requests.length).toBe(1);
    expect(standIn.requests.length).toBe(requestsAtReturn);
    for (const request of standIn.requests) {
      expect(request).toMatchObject({ path: "/api/v1/chat/completions", model: "google/gemini-3.5-flash", authorization: `Bearer ${key}` });
    }
  }, 60_000);
});

describe("SOC-S2-spend-d-b: the value rule, as the exit-codes reference and the help state it", () => {
  const RULE = "`omega society run` refuses, before any model call, a `--token-budget` that is not a whole number of at least 1 and a `--cost-budget-usd` that is not a plain decimal amount above 0 (such as `1.5` tokens or `1e3` dollars).";

  it("the exit-codes generator and its page state the rule the code enforces, with rows for --token-budget 1.5 and --cost-budget-usd 1e3", async () => {
    const generator = await readFile(fileURLToPath(new URL("../../../scripts/docs/generate-exit-codes-reference.mjs", import.meta.url)), "utf8");
    const page = await readFile(fileURLToPath(new URL("../../../docs/public-docs/reference/exit-codes.md", import.meta.url)), "utf8");
    expect(generator).toContain(RULE);
    expect(page).toContain(RULE);
    expect(page).not.toContain("refuses a token or cost budget that is not a positive number");
    expect(page).toContain("| `omega society run --goal x --model echo --token-budget 1.5` | 2 | `society run: --token-budget needs a whole number of tokens of at least 1` |");
    expect(page).toContain("| `omega society run --goal x --model echo --cost-budget-usd 1e3` | 2 | `society run: --cost-budget-usd needs an amount in US dollars above 0` |");
    for (const [flag, value] of [["--token-budget", "1.5"], ["--cost-budget-usd", "1e3"]] as const) {
      const model = scriptedModel((prompt) => ({ text: routeAnswer("tree", prompt), usage: CALL }));
      const result = await run(["--goal", "x", "--model", "echo", flag, value], { resolveModel: model.resolveModel });
      expect(result.code, `${flag} ${value}`).toBe(2);
      expect(model.requests).toEqual([]);
    }
  }, 30_000);

  it("the run's help states each flag's value rule and the no-usage refusal", async () => {
    for (const argv of [["run", "--help"], ["--help"]]) {
      let out = "";
      expect(await societyCommand(argv, { stdout: { write: (chunk: string) => { out += chunk; return true; } }, stderr: { write: () => true } })).toBe(0);
      expect(out, argv.join(" ")).toContain("\n                            n is a whole number of at least 1; refused on a model that reports no token usage, such as echo.\n");
      expect(out, argv.join(" ")).toContain("\n                            usd is a plain decimal amount above 0, such as 0.50; a free model, such as echo, costs 0 and never reaches it.\n");
      expect(out, argv.join(" ")).toContain("\n                            Another value of either flag exits 2 before any call.\n");
    }
  });
});
