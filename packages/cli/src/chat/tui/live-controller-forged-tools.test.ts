/**
 * Lead rulings 108 and 116, in the full-screen terminal: a society member's FORGED_TOOL marker is saved, and attached
 * at the next start, only after the session asked once (in the default approval mode) and every one of its own tests
 * ran in the forge sandbox, network denied, and passed. A marker with no test, or a failing test, is refused: nothing
 * is saved, the transcript and the lifecycle record say why, and the next society turn's members read the reason. A
 * headless run refuses instead of asking. A saved record is attached at start only while its test-result digest
 * matches; the transcript names each other record with its reason. The model is a scripted provider (no model call);
 * the forge sandbox and its node subprocesses are real; the Omega home and the shared brain are temp dirs.
 *
 * Before (e32fc375 and d990da72c): any admitted marker was saved and attached at the next start with no test. Before
 * (d46780388): the tests ran without asking, also headless, and a record carrying a well-formed test was attached
 * at start whatever happened to it after saving.
 */
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryMemoryStore, type ModelProvider, type ModelRequest, type ModelResponse, type ModelStreamEvent } from "@omega/core";
import { createLiveTuiController } from "./live-controller.js";
import { ForgedToolStore, resolveForgedToolStorePath } from "../forged-tools-store.js";
import { forgedToolTestDigest } from "../forged-tools.js";
import { FORGED_TOOL_TESTS_HEADLESS_REASON } from "../forged-tool-test-approval.js";
import type { LiveControllerLifecycleEvent } from "./live-controller.js";
import type { ChatTuiController, TuiApprovalRequest, TuiEventHandlers, TuiMessage, TuiStatus } from "./types.js";

const SKEPTIC = { content: 'VERDICT: CORRECT\n{"deliverables":[],"statedCheck":null,"properties":[],"examples":[],"requiredMechanisms":[],"mechanismGroundings":[],"sizeLimits":[]}' };
const isSkeptic = (request: ModelRequest): boolean =>
  ["harness-skeptic", "omega-executed-spec-verifier", "chat-model-skeptic-verifier"].includes(request.agent.id);

/** Replies `replies[turn]` (the last one after that) to every request, and records each request's text and tools. */
class ScriptedSocietyProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  readonly requests: { readonly text: string; readonly tools: readonly string[] }[] = [];
  turn = 0;
  constructor(private readonly replies: readonly string[]) {}
  private reply(request: ModelRequest): ModelResponse {
    if (isSkeptic(request)) return SKEPTIC;
    this.requests.push({ text: JSON.stringify(request.messages), tools: (request.tools ?? []).map((t) => t.name) });
    return { content: this.replies[Math.min(this.turn, this.replies.length - 1)]! };
  }
  async generate(request: ModelRequest): Promise<ModelResponse> { return this.reply(request); }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.reply(request);
    if (!isSkeptic(request)) yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }
}

function collector(): { handlers: TuiEventHandlers; messages: TuiMessage[]; status: Partial<TuiStatus>[]; approvals: TuiApprovalRequest[] } {
  const messages: TuiMessage[] = [];
  const status: Partial<TuiStatus>[] = [];
  const approvals: TuiApprovalRequest[] = [];
  const handlers: TuiEventHandlers = {
    onMessage: (m) => messages.push(m), onStreamDelta: () => {}, onStreamEnd: () => {}, onTool: () => {}, onThinking: () => {},
    onStatus: (s) => status.push(s), onApproval: (a) => { approvals.push(a); }, onModelOptions: () => {}, onSocietyTree: () => {}, onExit: () => {}
  };
  return { handlers, messages, status, approvals };
}

const SUM = "function run(input){ return input.a + input.b; }";
const ADDS = { name: "adds 2 and 3", input: { a: 2, b: 3 }, expected: 5 };
/** The card for sum2's one test: what runs, the code it runs and that code's sha256. */
const SUM_CARD = `sum2 run="its 1 test in the forge sandbox, network denied, before it is saved" codeSha256="${createHash("sha256").update(SUM).digest("hex")}" code=${JSON.stringify(SUM)}`;
const marker = (fields: Record<string, unknown>): string => `FORGED_TOOL: ${JSON.stringify({ name: "sum2", description: "adds a and b", code: SUM, ...fields })}`;
const NO_TEST = 'it has no test: a FORGED_TOOL marker needs "tests", at least one {"name", "input", "expected"}';
const forgeNotices = (messages: readonly TuiMessage[]): string[] => messages.filter((m) => m.role === "system" && m.text.startsWith("🔧")).map((m) => m.text);

describe("the full-screen terminal: a society FORGED_TOOL marker needs a test that runs and passes", () => {
  let ws: string;
  let home: string;
  const controllers: ChatTuiController[] = [];
  const savedHomeEnv = { OMEGA_HOME: process.env.OMEGA_HOME, OMEGA_BRAIN_DIR: process.env.OMEGA_BRAIN_DIR };
  beforeEach(() => {
    ws = mkdtempSync(path.join(tmpdir(), "omega-forge-108-"));
    // The Omega home and the shared brain a society turn reads and writes: temp dirs, never the real ~/.omega.
    home = mkdtempSync(path.join(tmpdir(), "omega-forge-108-home-"));
    process.env.OMEGA_HOME = home;
    process.env.OMEGA_BRAIN_DIR = path.join(home, "brain");
  });
  afterEach(async () => {
    for (const c of controllers.splice(0)) await (c.shutdown?.() ?? c.stop());
    for (const [key, value] of Object.entries(savedHomeEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(ws, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
    await rm(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  });

  /** `approval`: what the card answers ("once" or "deny"), or "headless" (nobody can answer; the card never opens). */
  const start = async (provider: ScriptedSocietyProvider, society = true, approval: "once" | "deny" | "headless" = "once") => {
    const c = collector();
    const lifecycle: LiveControllerLifecycleEvent[] = [];
    const controller = createLiveTuiController({
      io: { provider, memory: new InMemoryMemoryStore(), workspace: ws },
      args: ["--model", "fixture", "--society-depth", "0", "--forge-tools", "--no-society-roster-seed"], // one reply for every call: no roster derive
      workspaceRoot: ws,
      onLifecycleEvent: (event) => { lifecycle.push(event); },
      ...(approval === "headless" ? { headless: true } : {})
    });
    if (approval !== "headless") {
      const record = c.handlers.onApproval;
      c.handlers.onApproval = (request) => { record(request); controller.resolveApproval(request.id, approval); };
    }
    controllers.push(controller);
    await controller.start(c.handlers);
    if (society) controller.setSocietyMode?.(true);
    const stages = (prefix: string): string[] => lifecycle.filter((e) => e.stage.startsWith(prefix)).map((e) => `${e.stage}${e.detail !== undefined ? ` ${e.detail}` : ""}`);
    return { controller, lifecycle, stages, ...c };
  };
  const settle = async (status: Partial<TuiStatus>[], floor: number) =>
    vi.waitFor(() => expect(status.slice(floor).some((s) => s.settledTurn === true)).toBe(true), { timeout: 60_000 });

  it("a marker whose test passes: the card asks once BEFORE the test runs, then it is saved with its digest and attached at the next start", async () => {
    // `.omega/forged-tools.json` is repository content, attached only in a trusted folder: trust the workspace (the
    // paired test at the end keeps a reduced or undecided folder from attaching it).
    await trustWorkspaceForForgedTools(ws);
    const provider = new ScriptedSocietyProvider([`Here is a reusable helper.\n${marker({ tests: [ADDS] })}`]);
    const first = await start(provider);
    const floor = first.status.length;
    first.controller.submit("write a sum tool");
    await settle(first.status, floor);
    await vi.waitFor(() => expect(forgeNotices(first.messages)).toEqual([
      "🔧 forged + saved 1 tool(s) whose tests passed in the sandbox: sum2 (1 test) — available next start (sandboxed, approval-gated)."
    ]), { timeout: 30_000 });
    const tool = { name: "sum2", description: "adds a and b", code: SUM, tests: [ADDS] };
    expect(new ForgedToolStore(resolveForgedToolStorePath(ws)).load()).toEqual([{ ...tool, testResultDigest: forgedToolTestDigest(tool) }]);
    // One card, for this tool's tests, and it came before they started.
    expect(first.approvals.map((a) => a.command)).toEqual([SUM_CARD]);
    const order = first.stages("").filter((s) => s.startsWith("approval.requested") || s.startsWith("forge.tests"));
    expect(order).toEqual([`approval.requested ${SUM_CARD}`, "forge.tests.started sum2: 1 test(s)"]);

    const second = await start(new ScriptedSocietyProvider(["ok"]), false);
    expect(second.controller.listForgedSkills?.().map((t) => t.name)).toEqual(["sum2"]);
    expect(forgeNotices(second.messages)).toEqual([]);
  }, 120_000);

  it.each([
    ["the card is denied", "deny" as const, "its tests were not approved, so they did not run: Declined: the operator chose deny on the approval prompt for this high-risk tool request (destructive_tool)."],
    ["the run is headless (nobody can answer)", "headless" as const, FORGED_TOOL_TESTS_HEADLESS_REASON]
  ])("%s: the tests never run, nothing is saved, and the transcript and the lifecycle record give the reason", async (_label, approval, reason) => {
    const provider = new ScriptedSocietyProvider([`Here is a reusable helper.\n${marker({ tests: [ADDS] })}`]);
    const run = await start(provider, true, approval);
    const floor = run.status.length;
    run.controller.submit("write a sum tool");
    await settle(run.status, floor);
    await vi.waitFor(() => expect(forgeNotices(run.messages)).toEqual([`🔧 forged tool(s) refused, nothing saved for them:\n- sum2: ${reason}`]), { timeout: 30_000 });
    expect(run.stages("forge.tests")).toEqual([`forge.tests.refused sum2: ${reason}`]);
    expect(run.approvals).toHaveLength(approval === "headless" ? 0 : 1);
    expect(new ForgedToolStore(resolveForgedToolStorePath(ws)).load()).toEqual([]);
  }, 120_000);

  it.each([
    ["no test", {}, NO_TEST],
    ["a failing test", { tests: [{ ...ADDS, expected: 6 }] }, 'test "adds 2 and 3" failed: expected 6, got 5']
  ])("a marker with %s is refused: nothing saved, the transcript gives the reason, and the next turn's members read it", async (_label, fields, reason) => {
    const provider = new ScriptedSocietyProvider([`Here is a reusable helper.\n${marker(fields)}`, "second answer"]);
    const run = await start(provider);
    let floor = run.status.length;
    run.controller.submit("write a sum tool");
    await settle(run.status, floor);
    await vi.waitFor(() => expect(forgeNotices(run.messages)).toEqual([`🔧 forged tool(s) refused, nothing saved for them:\n- sum2: ${reason}`]), { timeout: 30_000 });
    expect(new ForgedToolStore(resolveForgedToolStorePath(ws)).load()).toEqual([]);
    expect(run.controller.listForgedSkills?.()).toEqual([]);

    provider.turn = 1;
    const before = provider.requests.length;
    floor = run.status.length;
    run.controller.submit("write the sum tool again");
    await settle(run.status, floor);
    const feedback = `Your team's last FORGED_TOOL marker(s) were refused, and nothing was saved for them:\\n- sum2: ${reason.replace(/"/g, '\\"')}`;
    expect(provider.requests.slice(before).some((r) => r.text.includes(feedback))).toBe(true);
  }, 120_000);

  it("at start, only a record whose saved test-result digest matches is attached; the transcript names each other one with its real reason", async () => {
    // `.omega/forged-tools.json` is repository content, attached only in a trusted folder: trust the workspace (the
    // paired test at the end keeps a reduced or undecided folder from attaching it).
    await trustWorkspaceForForgedTools(ws);
    const file = resolveForgedToolStorePath(ws);
    mkdirSync(path.dirname(file), { recursive: true });
    const good = { name: "good_sum", description: "adds a and b", code: SUM, tests: [ADDS] };
    const edited = { name: "edited_sum", description: "adds a and b", code: SUM, tests: [ADDS] };
    const records = [
      { ...good, testResultDigest: forgedToolTestDigest(good) },
      // Saved after its test passed, then edited: its code no longer matches the digest (the test is not re-run).
      { ...edited, code: "function run(input){ return input.a - input.b; }", testResultDigest: forgedToolTestDigest(edited) },
      { name: "legacy_sum", description: "saved before tests", code: SUM },
      { name: "malformed_test", description: "d", code: SUM, tests: [{ name: "no expected", input: {} }] },
      { name: "nine_tests", description: "d", code: SUM, tests: Array.from({ length: 9 }, () => ADDS) },
      { name: "no_digest", description: "d", code: SUM, tests: [ADDS] }
    ];
    writeFileSync(file, JSON.stringify(records), "utf8");
    const run = await start(new ScriptedSocietyProvider(["ok"]), false);
    expect(run.controller.listForgedSkills?.().map((t) => t.name)).toEqual(["good_sum"]);
    expect(forgeNotices(run.messages)).toEqual([[
      "🔧 forged tool(s) not attached; they stay in .omega/forged-tools.json:",
      "- edited_sum: digest mismatch (the record changed after its tests passed: edited, or drifted)",
      "- legacy_sum: no test",
      '- malformed_test: malformed test (test 1 needs a "name", an "input" and an "expected")',
      "- nine_tests: too many tests (9; at most 8)",
      "- no_digest: no test-result digest (no record of its tests passing)",
      "A team-written tool is attached only while the test-result digest saved when its tests passed matches the record; its tests are not run again at start."
    ].join("\n")]);
    expect(JSON.parse(readFileSync(file, "utf8")).map((t: { name: string }) => t.name)).toEqual(records.map((r) => r.name));
  }, 120_000);

  it.each(["undecided", "reduced"] as const)("%s folder: a saved record with a matching digest is not attached", async (decision) => {
    if (decision === "reduced") {
      const { recordDirectoryTrustDecision } = await import("../directory-trust.js");
      recordDirectoryTrustDecision({ workspaceRoot: ws, decision: "reduced", sessionId: "fixture", env: process.env });
    }
    const file = resolveForgedToolStorePath(ws);
    mkdirSync(path.dirname(file), { recursive: true });
    const good = { name: "good_sum", description: "adds a and b", code: SUM, tests: [ADDS] };
    writeFileSync(file, JSON.stringify([{ ...good, testResultDigest: forgedToolTestDigest(good) }]), "utf8");
    const run = await start(new ScriptedSocietyProvider(["ok"]), false);
    expect(run.controller.listForgedSkills?.().map((t) => t.name)).toEqual([]);
  }, 120_000);
});

/** Record `trusted` for `workspaceRoot` through the product's trust store (this file's Omega home). */
async function trustWorkspaceForForgedTools(workspaceRoot: string): Promise<void> {
  const { recordDirectoryTrustDecision } = await import("../directory-trust.js");
  recordDirectoryTrustDecision({ workspaceRoot, decision: "trusted", sessionId: "fixture", env: process.env });
}
