/**
 * SOC-S2 (SURF-02) on the full-screen surface, through the REAL live controller: a fixed society turn (s12) and
 * an elastic one (s13b). The scripted model bills 120 tokens in and 40 out on every call, so `/cost` must equal
 * the requests the model received times 120 and 40, the recap must list tokens per member, and with
 * `--token-budget` the society must stop at the budget and say so.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryMemoryStore, SOCIETY_GOAL_PLANNER_AGENT_ID, type ModelProvider, type ModelRequest, type ModelResponse, type ModelStreamEvent } from "@omega/core";
import { createLiveTuiController } from "./live-controller.js";
import type { ChatTuiController, TuiEventHandlers, TuiMessage, TuiStatus } from "./types.js";

// The original spend scenarios include a peer reply. B4 removed automatic post-task review;
// explicitly request the reply through the real executor context, preserving approvals, budgets,
// the real member runtime and every model request. The separate default control leaves this off.
const peerFixture = vi.hoisted(() => ({ enabled: true }));
vi.mock("../../society/tool-member-runner.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../society/tool-member-runner.js")>();
  return { ...actual, createToolCapableSocietyMemberRunner: (options: Parameters<typeof actual.createToolCapableSocietyMemberRunner>[0]) => {
    const execute = actual.createToolCapableSocietyMemberRunner(options);
    const wrapped: typeof execute = async (input) => {
      const answer = await execute(input);
      const peer = input.context.askMemberPeers?.[0];
      if (peerFixture.enabled && peer !== undefined && input.context.askMember !== undefined) {
        await input.context.askMember(peer.id, "Check the burst and boundary comparison.", answer).catch(() => undefined);
      }
      return answer;
    };
    return wrapped;
  } };
});

const IN = 120;
const OUT = 40;
const TASK = "Compare token-bucket and sliding-window rate limiting for our API and recommend one.";

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((part) => (part as { text?: string }).text ?? "").join(" ");
  return "";
}

/** Options of the scripted model (S2-spend-b). */
interface CapableModelOptions {
  /** Explicit fixture peer ask; false exercises the shipped no-automatic-review default. */
  readonly askPeer?: boolean;
  /** The usage a lead call reports (the controller's own direct turn or synthesis pass); default 120 in / 40 out. */
  readonly leadUsage?: { readonly inputTokens: number; readonly outputTokens: number; readonly totalTokens?: number };
  /** Every member call fails, so the society is not deliverable for a reason other than the budget. */
  readonly failMembers?: boolean;
}

/**
 * What a request the model received was for: a society's `roster`, `planner`, `member` (a peer reply counts as one),
 * `synthesizer`, a background `lane`, a `verifier` side call, or `lead` (the controller's own turn or synthesis pass).
 */
function callKind(request: ModelRequest): "roster" | "planner" | "member" | "synthesizer" | "lane" | "verifier" | "lead" {
  const id = request.agent?.id ?? "";
  if (JSON.stringify(request.messages).includes("VERDICT:")) return "verifier";
  if (id.startsWith("chat-sub-")) return "lane";
  if (id === "society-roster-planner") return "roster";
  if (id === SOCIETY_GOAL_PLANNER_AGENT_ID || id === "elastic-decomposer") return "planner";
  if (id === "chat-society-member" || id === "chat-elastic-member" || id === "elastic-member" || (request.agent?.name ?? "").startsWith("worker-")) return "member";
  if (id === "society-synthesizer" || id === "elastic-joiner") return "synthesizer";
  return "lead";
}

/** The probe's scripted capable model, for the prompt kinds a full-screen society turn sends. */
class CapableModel implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  readonly requests: ModelRequest[] = [];
  constructor(private readonly options: CapableModelOptions = {}) {}
  private reply(request: ModelRequest): string {
    const all = JSON.stringify(request.messages);
    const system = [request.agent?.instructions ?? "", ...request.messages.filter((m) => m.role === "system").map((m) => textOf(m.content))].join("\n");
    const users = request.messages.filter((m) => m.role === "user");
    const lastUser = users.length > 0 ? textOf(users[users.length - 1]!.content) : "";
    if (all.includes("VERDICT:")) return 'VERDICT: CORRECT\n{"deliverables":[],"statedCheck":null,"properties":[],"examples":[],"requiredMechanisms":[],"mechanismGroundings":[],"sizeLimits":[]}';
    if (/You staff a small specialist team/.test(system)) return "rate-limit-analyst, api-architect, skeptic";
    if (request.agent?.id === SOCIETY_GOAL_PLANNER_AGENT_ID) {
      return JSON.stringify({ mode: "society", rationale: "Evidence, critique and a packaged recommendation.", chainReason: "The critique reads the comparison and the package reads both, so each waits for the one before it.", subtasks: [
        { id: "subtask-1", objective: "Compare burst handling and boundary accuracy at 100 req/min.", role: "explore", dependsOn: [], successCriterion: "Both algorithms are scored" },
        { id: "subtask-2", objective: "Critique the comparison: find a failure case.", role: "review", dependsOn: ["subtask-1"], successCriterion: "One failure case is named" },
        { id: "subtask-3", objective: "Package the recommendation with parameters.", role: "package", dependsOn: ["subtask-1", "subtask-2"], successCriterion: "One algorithm is recommended" },
      ] });
    }
    if (/Respond to peer negotiation/.test(system)) return "Validated: your approach covers burst and boundary accuracy.";
    if (/You merge a team's partial answers/.test(system)) return "Recommendation: a token bucket per API key (capacity 20, refill 100/min).";
    if (request.agent?.id === "elastic-decomposer") return JSON.stringify(["Study token bucket semantics", "Study sliding-window semantics", "Weigh both for bursty clients"]);
    if (request.agent?.id === "elastic-joiner") return "Joined: a token bucket per API key, sliding-window counter for strict caps.";
    const member = /Member id: (\S+)/.exec(lastUser)?.[1];
    if (member !== undefined) return `[${member}] Evidence: a token bucket admits a 20-request burst at 100 req/min.`;
    return "Recommendation: a token bucket per API key, with a sliding-window counter only for strict caps.";
  }
  private respond(request: ModelRequest): ModelResponse {
    this.requests.push(request);
    const kind = callKind(request);
    if (this.options.failMembers === true && kind === "member") throw new Error("member model unavailable");
    const usage = kind === "lead" && this.options.leadUsage !== undefined
      ? this.options.leadUsage
      : { inputTokens: IN, outputTokens: OUT, totalTokens: IN + OUT };
    return { content: this.reply(request), usage };
  }
  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.respond(request);
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.respond(request);
    yield { kind: "model.stream.delta", content: typeof response.content === "string" ? response.content : "" };
    yield { kind: "model.stream.completed", response };
  }
}

function collector(): { handlers: TuiEventHandlers; messages: TuiMessage[]; status: Partial<TuiStatus>[] } {
  const messages: TuiMessage[] = [];
  const status: Partial<TuiStatus>[] = [];
  const handlers: TuiEventHandlers = {
    onMessage: (m) => messages.push(m),
    onStreamDelta: () => {},
    onStreamEnd: () => {},
    onTool: () => {},
    onThinking: () => {},
    onStatus: (s) => status.push(s),
    onApproval: () => {},
    onModelOptions: () => {},
    onSocietyTree: () => {},
    onExit: () => {},
  };
  return { handlers, messages, status };
}

const started: { controller: ChatTuiController; dirs: string[] }[] = [];
afterEach(async () => {
  while (started.length > 0) {
    const entry = started.pop()!;
    if (entry.controller.shutdown !== undefined) await entry.controller.shutdown();
    else entry.controller.stop();
    for (const dir of entry.dirs) await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  }
});

async function startController(args: readonly string[], options: CapableModelOptions = {}): Promise<{ controller: ChatTuiController; c: ReturnType<typeof collector>; model: CapableModel }> {
  const workspaceRoot = await mkdtemp(path.join(tmpdir(), "omega-tui-soc-s2-"));
  const brainDir = await mkdtemp(path.join(tmpdir(), "omega-tui-soc-s2-brain-"));
  execFileSync("git", ["-C", workspaceRoot, "init", "--quiet"], { stdio: "ignore" });
  execFileSync("git", ["-C", workspaceRoot, "-c", "user.email=tui-test@example.invalid", "-c", "user.name=TUI test", "commit", "--allow-empty", "--quiet", "-m", "fixture"], { stdio: "ignore" });
  peerFixture.enabled = options.askPeer !== false;
  const model = new CapableModel(options);
  const c = collector();
  const controller = createLiveTuiController({
    io: { provider: model, memory: new InMemoryMemoryStore(), workspace: workspaceRoot },
    args: ["--model", "fixture", "--brain-dir", brainDir, "--no-society-auto", "--max-retries", "0", ...args],
    workspaceRoot,
  });
  started.push({ controller, dirs: [workspaceRoot, brainDir] });
  await controller.start(c.handlers);
  return { controller, c, model };
}

const systemText = (messages: readonly TuiMessage[]): string => messages.filter((m) => m.role === "system").map((m) => m.text).join("\n");

async function costLine(controller: ChatTuiController, c: ReturnType<typeof collector>): Promise<{ readonly input: number; readonly output: number }> {
  const before = c.messages.length;
  controller.dispatchSlash!("/cost");
  await vi.waitFor(() => expect(c.messages.slice(before).some((m) => /session: \d+ tok in/.test(m.text))).toBe(true), { timeout: 10_000 });
  const line = c.messages.slice(before).map((m) => m.text).find((text) => /session: \d+ tok in/.test(text))!;
  const match = /session: (\d+) tok in · (\d+) out/.exec(line)!;
  return { input: Number(match[1]), output: Number(match[2]) };
}

async function settled(c: ReturnType<typeof collector>, model: CapableModel): Promise<void> {
  // The turn is over once the recap is posted and no request has arrived for a moment.
  await vi.waitFor(() => expect(systemText(c.messages)).toContain("society recap"), { timeout: 30_000 });
  let seen = -1;
  await vi.waitFor(() => {
    const now = model.requests.length;
    const stable = now === seen;
    seen = now;
    expect(stable).toBe(true);
  }, { timeout: 10_000, interval: 300 });
}

describe("SOC-S2 — society spend on the full-screen surface (live controller)", () => {
  it("the shipped default needs no peer call: at 500 tokens two members run, then further work stops", async () => {
    const { controller, c, model } = await startController(["--token-budget", "500"], { askPeer: false });
    controller.setSocietyMode?.(true);
    controller.submit(TASK);
    await vi.waitFor(() => expect(systemText(c.messages)).toContain("1 society stopped at the session token budget; their finished work was kept"), { timeout: 30_000 });
    await quiet(model);
    expect(model.requests.filter((r) => r.agent?.id === "chat-society-member")).toHaveLength(2);
    expect(model.requests.map(callKind)).not.toContain("synthesizer");
    expect(model.requests.map(callKind)).not.toContain("lead");
    expect(await costLine(controller, c)).toEqual({ input: model.requests.length * IN, output: model.requests.length * OUT });
  }, 90_000);
  it("s12: a fixed society turn's /cost equals every request the model received, and the recap lists tokens per member", async () => {
    const { controller, c, model } = await startController([]);
    controller.setSocietyMode?.(true);
    controller.submit(TASK);
    await settled(c, model);
    const cost = await costLine(controller, c);
    expect(model.requests.length, "roster, plan, members, peers and synthesis reached the model").toBeGreaterThanOrEqual(6);
    expect(cost).toEqual({ input: model.requests.length * IN, output: model.requests.length * OUT });
    expect(systemText(c.messages)).toMatch(/tokens in\/out \d+\/\d+: planner \d+\/\d+ · agent-\d+-/);
  }, 90_000);

  it("s13b: an elastic society turn's /cost counts the decomposer, every tool-capable member and the joiner", async () => {
    const { controller, c, model } = await startController([]);
    controller.setSocietyElastic?.(true);
    controller.submit(TASK);
    await settled(c, model);
    const cost = await costLine(controller, c);
    expect(model.requests.some((r) => r.agent?.id === "elastic-decomposer")).toBe(true);
    expect(cost).toEqual({ input: model.requests.length * IN, output: model.requests.length * OUT });
    expect(systemText(c.messages)).toMatch(/tokens in\/out \d+\/\d+: planner \d+\/\d+ · member 1 \d+\/\d+/);
  }, 90_000);

  it("s12b: with --token-budget 500 the fixed society stops at the session budget and says so", async () => {
    const { controller, c, model } = await startController(["--token-budget", "500"]);
    controller.setSocietyMode?.(true);
    controller.submit(TASK);
    await vi.waitFor(() => expect(systemText(c.messages)).toContain("1 society stopped at the session token budget; their finished work was kept"), { timeout: 30_000 });
    const memberRuns = model.requests.filter((r) => r.agent?.id === "chat-society-member").length;
    expect(memberRuns, "no member started past the budget").toBe(1);
    let seen = -1;
    await vi.waitFor(() => { const now = model.requests.length; const stable = now === seen; seen = now; expect(stable).toBe(true); }, { timeout: 10_000, interval: 300 });
    const cost = await costLine(controller, c);
    expect(cost).toEqual({ input: model.requests.length * IN, output: model.requests.length * OUT });
  }, 90_000);
});

const STOP_LINE = "1 society stopped at the session token budget; their finished work was kept";

/** Wait until no request has reached the model for a moment (the turn and anything it started are over). */
async function quiet(model: CapableModel): Promise<void> {
  let seen = -1;
  await vi.waitFor(() => { const now = model.requests.length; const stable = now === seen; seen = now; expect(stable).toBe(true); }, { timeout: 15_000, interval: 400 });
}

const assistantTexts = (messages: readonly TuiMessage[]): string[] => messages.filter((m) => m.role === "assistant").map((m) => m.text);

describe("S2-spend-b — after a spend stop a full-screen society turn makes no further model call", () => {
  const variants: readonly { readonly name: string; readonly budget: number; readonly enter: (controller: ChatTuiController) => void; readonly kept: RegExp }[] = [
    { name: "the society route (/route society, fixed)", budget: 500, enter: (controller) => controller.setWorkflowMode?.("society"), kept: /Evidence: a token bucket admits/ },
    { name: "the elastic route (/route elastic)", budget: 300, enter: (controller) => controller.setWorkflowMode?.("elastic"), kept: /\[part 1 — [\s\S]*\[part 2 — / },
    { name: "/society-mode on (fixed)", budget: 500, enter: (controller) => controller.setSocietyMode?.(true), kept: /Evidence: a token bucket admits/ },
    { name: "/society-mode elastic", budget: 300, enter: (controller) => controller.setSocietyElastic?.(true), kept: /\[part 1 — [\s\S]*\[part 2 — / },
  ];
  for (const variant of variants) {
    it(`${variant.name}: past --token-budget ${variant.budget} the finished work ships as the partial answer with the stop line, and the lead makes no synthesis call`, async () => {
      const { controller, c, model } = await startController(["--token-budget", String(variant.budget)]);
      variant.enter(controller);
      controller.submit(TASK);
      await vi.waitFor(() => expect(systemText(c.messages)).toContain(STOP_LINE), { timeout: 30_000 });
      await quiet(model);
      const kinds = model.requests.map(callKind);
      expect(kinds.filter((kind) => kind === "member").length, "members ran before the budget stopped the society").toBeGreaterThanOrEqual(1);
      expect(kinds, "no synthesis or join call past the budget").not.toContain("synthesizer");
      expect(kinds, "the lead makes no direct synthesis call after the spend stop").not.toContain("lead");
      const answer = assistantTexts(c.messages).at(-1) ?? "";
      expect(answer, "the partial answer names the budget").toMatch(/_Partial result: [^\n]*session token budget/);
      expect(answer, "the members' finished work is kept").toMatch(variant.kept);
      expect(systemText(c.messages)).not.toMatch(/synthesizing its completed work directly instead/);
      expect(await costLine(controller, c)).toEqual({ input: model.requests.length * IN, output: model.requests.length * OUT });
    }, 90_000);
  }

  it("control: a society that is not deliverable for another reason (every member failed) still gets the lead's direct synthesis pass", async () => {
    const { controller, c, model } = await startController([], { failMembers: true });
    controller.setSocietyElastic?.(true);
    controller.submit(TASK);
    await vi.waitFor(() => expect(model.requests.map(callKind)).toContain("lead"), { timeout: 60_000 });
    await quiet(model);
    expect(model.requests.map(callKind).filter((kind) => kind === "member").length).toBeGreaterThanOrEqual(1);
    expect(systemText(c.messages)).not.toContain("stopped at the session token budget");
  }, 120_000);

  it("control: a fixed society under its budget is delivered by its synthesizer as before, with no stop line and no lead call", async () => {
    const { controller, c, model } = await startController(["--token-budget", "100000"]);
    controller.setSocietyMode?.(true);
    controller.submit(TASK);
    await settled(c, model);
    const kinds = model.requests.map(callKind);
    expect(kinds).toContain("synthesizer");
    expect(kinds).not.toContain("lead");
    expect(assistantTexts(c.messages).at(-1)).toContain("Recommendation: a token bucket per API key (capacity 20, refill 100/min).");
    expect(systemText(c.messages)).not.toContain("stopped at the session token budget");
  }, 90_000);

  it("control: an elastic society under its budget is delivered by its joiner as before, with no stop line and no lead call", async () => {
    const { controller, c, model } = await startController(["--token-budget", "100000"]);
    controller.setSocietyElastic?.(true);
    controller.submit(TASK);
    await settled(c, model);
    const kinds = model.requests.map(callKind);
    expect(kinds).toContain("synthesizer");
    expect(kinds).not.toContain("lead");
    expect(systemText(c.messages)).not.toContain("stopped at the session token budget");
  }, 90_000);
});

describe("S2-spend-b — the society budget check counts billed tokens, as the sentinel does", () => {
  // The lead's direct turn reports 120 in / 40 out / 410 total (250 thinking tokens, as Vertex Gemini reports them).
  const thinkingLead = { inputTokens: IN, outputTokens: OUT, totalTokens: 410 } as const;
  const enters: readonly { readonly name: string; readonly enter: (controller: ChatTuiController) => void }[] = [
    { name: "an elastic society", enter: (controller) => controller.setSocietyElastic?.(true) },
    { name: "a fixed society", enter: (controller) => controller.setSocietyMode?.(true) },
    { name: "/route society", enter: (controller) => controller.setWorkflowMode?.("society") },
  ];
  for (const entry of enters) {
    it(`a lead turn of 410 billed tokens passes --token-budget 400 in the sentinel; ${entry.name} asked for after it does not start, and the lead answers every later question`, async () => {
      const { controller, c, model } = await startController(["--token-budget", "400"], { leadUsage: thinkingLead });
      controller.submit("Say hello.");
      await vi.waitFor(() => expect(systemText(c.messages)).toMatch(/sentinel alert[^\n]*410 tok/), { timeout: 30_000 });
      await quiet(model);
      entry.enter(controller);
      for (const task of [TASK, `${TASK} Then compare a leaky bucket.`]) {
        const before = model.requests.length;
        const messagesBefore = c.messages.length;
        controller.submit(task);
        await vi.waitFor(() => expect(model.requests.slice(before).map(callKind)).toContain("lead"), { timeout: 30_000 });
        await vi.waitFor(() => expect(assistantTexts(c.messages.slice(messagesBefore)).at(-1)).toContain("Recommendation: a token bucket per API key"), { timeout: 30_000 });
        await quiet(model);
        const kinds = model.requests.slice(before).map(callKind);
        for (const kind of ["roster", "planner", "member", "synthesizer"]) expect(kinds, "no team call past the budget").not.toContain(kind);
        const notices = systemText(c.messages.slice(messagesBefore));
        expect(notices).toContain("answered directly — the session token budget is used up, so no team is started. To use the team again, start omega chat with a higher --token-budget.");
        expect(notices).not.toContain(STOP_LINE);
      }
    }, 90_000);
  }

  it("control: a lead that reports no total is counted as input plus output (160 of 400), so the society still starts", async () => {
    const { controller, c, model } = await startController(["--token-budget", "400"], { leadUsage: { inputTokens: IN, outputTokens: OUT } });
    controller.submit("Say hello.");
    await vi.waitFor(() => expect(assistantTexts(c.messages).length + model.requests.length).toBeGreaterThan(0), { timeout: 30_000 });
    await quiet(model);
    const before = model.requests.length;
    controller.setSocietyElastic?.(true);
    controller.submit(TASK);
    await vi.waitFor(() => expect(model.requests.slice(before).map(callKind)).toContain("member"), { timeout: 30_000 });
    await quiet(model);
    expect(model.requests.slice(before).map(callKind)[0]).toBe("planner");
  }, 90_000);
});

describe("S2-spend-b (re-check R8) — the full-screen lanes merge keeps the lead's reported total", () => {
  it("a background lane finished before a direct turn whose lead reports 100 in / 50 out / 400 total: the sentinel reads 400 plus the lane", async () => {
    const { controller, c, model } = await startController(["--token-budget", "500"], { leadUsage: { inputTokens: 100, outputTokens: 50, totalTokens: 400 } });
    controller.dispatchSlash!("/background researcher list the files in this folder");
    // The lane's model responses reach the session as they finish (the HUD's input tokens move).
    await vi.waitFor(() => expect(c.status.some((s) => (s.inputTokens ?? 0) >= IN)).toBe(true), { timeout: 30_000 });
    await quiet(model);
    const laneCalls = model.requests.filter((request) => callKind(request) === "lane").length;
    expect(laneCalls).toBeGreaterThanOrEqual(1);
    const before = model.requests.length;
    controller.setWorkflowMode?.("direct");
    controller.submit("Say hello.");
    await quiet(model);
    const turnKinds = model.requests.slice(before).map(callKind);
    expect(turnKinds.filter((kind) => kind === "lead"), "one lead call").toHaveLength(1);
    const otherCalls = turnKinds.filter((kind) => kind !== "lead").length;
    // The lead's 400 (thinking included) plus 160 per lane call and per side call of the turn.
    const reading = 400 + (laneCalls + otherCalls) * (IN + OUT);
    await vi.waitFor(() => expect(systemText(c.messages)).toMatch(new RegExp(`sentinel alert[^\\n]*${reading} tok`)), { timeout: 10_000 });
  }, 90_000);
});
