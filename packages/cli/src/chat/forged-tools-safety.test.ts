/**
 * Lead ruling 116, unit level: what has to hold before, while and after a society member's tool has its tests run.
 *
 *  - Approval: the session's own gate is asked once per tool, before any of its tests runs, exactly when a call of
 *    the tool would ask in that approval mode; a headless run (nobody can answer) refuses with that reason.
 *  - Reach: a test runs in the scrubbed, read-confined sandbox with the network denied (a real node subprocess and a
 *    real local server here), and not at all when the sandbox's node cannot confine it.
 *  - Caps: 10 s per test, 20 s for one tool's tests, 64 KiB of output per test; each test counts as one call against
 *    the turn's tool-call budget; at most 4 tools are tested per turn, and a refused one may be offered again.
 *  - Start records: the store saves a test-result digest, and a record is attached only while the digest matches.
 *
 * Before (d46780388): the tests ran right after the admission check with no approval, also headless; a test could
 * open network connections; output was not capped; tests did not count against any budget and every tool a turn
 * offered was tested; a record that carried a well-formed test was attached at start however it changed later.
 */
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:net";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LocalSandbox } from "@omega/core";
import { makeChatApproveTool } from "./approval-gate.js";
import { createTurnToolCallBudget } from "./turn-tool-call-budget.js";
import { forgedToolTestDigest, forgedToolsAsDefinitions, runForgedTool, type ForgeSandbox, type ForgedTool } from "./forged-tools.js";
import { MAX_FORGED_TOOLS_TESTED_PER_TURN, testForgedTools, type ForgedToolTestGate } from "./forged-tool-tests.js";
import { FORGED_TOOL_TESTS_HEADLESS_REASON, forgedToolTestApproval, forgedToolTestApprovalRequest } from "./forged-tool-test-approval.js";
import { ForgedToolStore, resolveForgedToolStorePath } from "./forged-tools-store.js";
import type { ChatPermissionMode } from "./operator-state.js";
import type { ChatCommandIo, ChatConfirmRequest } from "./types.js";

// A plain directory: this package's own root holds workspace links that the link guard rightly refuses.
const plainRoot = mkdtempSync(path.join(tmpdir(), "omega-forged-safety-"));
afterAll(() => { rmSync(plainRoot, { recursive: true, force: true }); });
const sandbox = (): LocalSandbox => new LocalSandbox({ mode: "local", root: plainRoot, inheritEnv: false });

const SUM = "function run(input){ return input.a + input.b; }";
const ADDS = { name: "adds 2 and 3", input: { a: 2, b: 3 }, expected: 5 };
const tool = (name: string, fields: Partial<ForgedTool> = {}): ForgedTool => ({ name, description: "adds a and b", code: SUM, tests: [ADDS], ...fields });
const yes: ForgedToolTestGate = { approve: async () => ({ approved: true }) };

/** A fake sandbox whose node reports `version`: it answers the probe and the link check, and runs the tool as `reply`. */
function fakeSandbox(version = "22.23.3", reply: (timeoutMs: number) => { exitCode: number; stdout?: string; timedOut?: boolean } = () => ({ exitCode: 0, stdout: "5" })) {
  const toolRuns: { readonly timeoutMs: number; readonly args: readonly string[] }[] = [];
  const box: ForgeSandbox = {
    async run({ args = [], timeoutMs = 0 }) {
      if (args[0] === "-e" && args[1]?.includes("process.versions.node") === true) return { exitCode: 0, stdout: JSON.stringify([version, "/work/root"]) };
      if (!args.some((arg) => arg.includes("function run"))) return { exitCode: 0, stdout: "" }; // the link check
      toolRuns.push({ timeoutMs, args });
      return reply(timeoutMs);
    }
  };
  return { box, toolRuns };
}

describe("approval: asked once per tool, before any of its tests runs", () => {
  it("one ask per tool, in order, each before that tool's first run; a refused tool runs nothing and gives the gate's reason", async () => {
    const { box, toolRuns } = fakeSandbox();
    const asked: { readonly name: string; readonly tests: number; readonly runsBefore: number }[] = [];
    const gate: ForgedToolTestGate = {
      approve: async (t, tests) => {
        asked.push({ name: t.name, tests, runsBefore: toolRuns.length });
        return t.name === "refused_tool" ? { approved: false, reason: "REASON FROM THE GATE" } : { approved: true };
      }
    };
    const result = await testForgedTools(box, [tool("first_tool", { tests: [ADDS, ADDS] }), tool("refused_tool"), tool("third_tool")], gate);
    expect(asked).toEqual([{ name: "first_tool", tests: 2, runsBefore: 0 }, { name: "refused_tool", tests: 1, runsBefore: 2 }, { name: "third_tool", tests: 1, runsBefore: 2 }]);
    expect(toolRuns).toHaveLength(3);
    expect(result).toEqual({ passed: [{ tool: tool("first_tool", { tests: [ADDS, ADDS] }), tests: 2 }, { tool: tool("third_tool"), tests: 1 }], refused: [{ name: "refused_tool", reason: "REASON FROM THE GATE" }] });
  });

  it("no test, or a malformed one, is refused before anyone is asked", async () => {
    let asked = 0;
    const result = await testForgedTools(fakeSandbox().box, [tool("no_tests", { tests: [] })], { approve: async () => { asked += 1; return { approved: true }; } });
    expect(asked).toBe(0);
    expect(result.refused).toHaveLength(1);
  });
});

describe("approval: the session's own gate decides, exactly as for a call of the tool", () => {
  const gateSandbox = sandbox();
  const gateFor = (mode: ChatPermissionMode) => (confirm: (request: ChatConfirmRequest) => Promise<boolean>) =>
    makeChatApproveTool({ confirm, stdout: { write: () => true } } as unknown as ChatCommandIo, true, gateSandbox, false, () => [], undefined, undefined, () => mode);
  const attached = forgedToolsAsDefinitions([{ ...tool("sum_pair"), testResultDigest: forgedToolTestDigest(tool("sum_pair")) }], fakeSandbox().box)[0]!;
  const callRequest = { id: "c1", callId: "c1", toolName: attached.name, arguments: { a: 1, b: 2 }, reason: "on-risk", risk: "high" as const, annotations: attached.annotations! };

  it.each([
    ["default", true, true],
    ["auto-edit", true, true],
    ["full-access", false, true],
    ["plan", false, false]
  ] as const)("%s mode: the tests ask %s, and a call of the tool asks the same", async (mode, asks, approvedWithYes) => {
    const cards: ChatConfirmRequest[] = [];
    const confirm = async (request: ChatConfirmRequest): Promise<boolean> => { cards.push(request); return true; };
    const verdict = await forgedToolTestApproval({ gate: gateFor(mode), confirm })(tool("sum_pair"), 2);
    expect(cards.length).toBe(asks ? 1 : 0);
    expect(verdict.approved).toBe(approvedWithYes);
    if (asks) expect(cards[0]!.command).toContain('sum_pair run="its 2 tests in the forge sandbox, network denied, before it is saved"');
    const callCards: ChatConfirmRequest[] = [];
    await gateFor(mode)(async (request) => { callCards.push(request); return true; })(callRequest);
    expect(callCards.length).toBe(cards.length);
  });

  it("a denied card refuses with the gate's own reason", async () => {
    const verdict = await forgedToolTestApproval({ gate: gateFor("default"), confirm: async () => false })(tool("sum_pair"), 1);
    expect(verdict).toEqual({ approved: false, reason: "its tests were not approved, so they did not run: Declined: high-risk tool request not confirmed (destructive_tool)." });
  });

  it("headless (no card): a mode that would ask is refused with that reason; a mode that would not ask still runs", async () => {
    expect(await forgedToolTestApproval({ gate: gateFor("default") })(tool("sum_pair"), 1)).toEqual({ approved: false, reason: FORGED_TOOL_TESTS_HEADLESS_REASON });
    expect(FORGED_TOOL_TESTS_HEADLESS_REASON).toBe("its tests need approval in this session's approval mode, and nobody can answer an approval card in this run (headless), so they did not run");
    expect(await forgedToolTestApproval({ gate: gateFor("full-access") })(tool("sum_pair"), 1)).toEqual({ approved: true });
  });

  it("the request is the tool's own name and annotations", () => {
    expect(forgedToolTestApprovalRequest(tool("sum_pair"), 1)).toMatchObject({ toolName: "sum_pair", risk: "high", annotations: attached.annotations });
  });

  it("the card carries the code the tests run and its sha256, and different code is a different request", async () => {
    const digest = createHash("sha256").update(SUM, "utf8").digest("hex");
    const request = forgedToolTestApprovalRequest(tool("sum_pair"), 1);
    expect(request.arguments).toMatchObject({ codeSha256: digest, code: SUM });
    const cards: ChatConfirmRequest[] = [];
    await forgedToolTestApproval({ gate: gateFor("default"), confirm: async (card) => { cards.push(card); return true; } })(tool("sum_pair"), 1);
    expect(`${cards[0]!.command}\n${cards[0]!.detail ?? ""}`).toContain(digest);
    expect(cards[0]!.detail ?? cards[0]!.command).toContain("input.a + input.b");
    const other = forgedToolTestApprovalRequest(tool("sum_pair", { code: "function run(input){ return input.a - input.b; }" }), 1);
    expect(other.id).not.toBe(request.id);
    expect(other.arguments["codeSha256"]).not.toBe(digest);
  });
});

describe("reach: a test runs with the network denied, in the read-confined sandbox or not at all", () => {
  let server: Server;
  let port = 0;
  let connections = 0;
  beforeAll(async () => {
    server = createServer((socket) => { connections += 1; socket.on("error", () => {}); socket.end("hello"); });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as { port: number }).port;
  });
  afterAll(async () => { await new Promise<void>((resolve) => server.close(() => resolve())); });

  const CONNECT = "async function run(input){ const net = require('node:net'); return await new Promise((ok, no) => { const s = net.connect(input.port, '127.0.0.1'); s.on('connect', () => { s.destroy(); ok('connected'); }); s.on('error', no); }); }";
  const FETCH = "async function run(input){ const r = await fetch('http://127.0.0.1:' + input.port + '/'); return r.status; }";

  it.each([
    ["a TCP connection", CONNECT, "connect"],
    ["fetch", FETCH, "fetch"]
  ])("%s fails as denied, and the server sees no connection", async (_label, code, what) => {
    const before = connections;
    const result = await testForgedTools(sandbox(), [tool("net_probe", { code, tests: [{ name: "reaches the server", input: { port }, expected: "connected" }] })], yes);
    expect(result.refused).toEqual([{ name: "net_probe", reason: `test "reaches the server" failed: the tool errored: network access is denied in the forge test sandbox (${what})` }]);
    expect(connections).toBe(before);
  }, 30_000);

  // A node whose permission model has `--allow-net` denies the network to every `--permission` run, calls included.
  it.runIf(!process.allowedNodeEnvironmentFlags.has("--allow-net"))("control: Omega does not confine a CALL's network (after its own approval), only a test's", async () => {
    const before = connections;
    expect(await runForgedTool(sandbox(), tool("net_probe", { code: CONNECT }), { port })).toEqual({ ok: true, output: "connected" });
    expect(connections).toBe(before + 1);
  }, 30_000);

  it("a sandbox whose node cannot confine reads runs no test at all", async () => {
    const { box, toolRuns } = fakeSandbox("18.18.2");
    const result = await testForgedTools(box, [tool("sum_pair")], yes);
    expect(result.refused).toEqual([{ name: "sum_pair", reason: "the forge sandbox's node cannot confine a test (it needs the stable permission model of Node 22.13+, 23.5+ or 24+), so its tests did not run" }]);
    expect(toolRuns).toEqual([]);
  });
});

describe("caps: time, output, budget and tools per turn", () => {
  it("a test that writes more than 64 KiB is stopped and refused; 60 KiB passes", async () => {
    const big = "function run(input){ return 'x'.repeat(input.n); }";
    const over = await testForgedTools(sandbox(), [tool("big_output", { code: big, tests: [{ name: "big", input: { n: 70 * 1024 }, expected: "" }] })], yes);
    expect(over.refused).toEqual([{ name: "big_output", reason: 'test "big" failed: its output passed the 64 KiB cap' }]);
    const under = await testForgedTools(sandbox(), [tool("big_output", { code: big, tests: [{ name: "big", input: { n: 60 * 1024 }, expected: "x".repeat(60 * 1024) }] })], yes);
    expect(under.passed).toHaveLength(1);
  }, 30_000);

  it("a test that never returns is stopped at the 10 s limit for one test", async () => {
    const started = Date.now();
    const result = await testForgedTools(sandbox(), [tool("spins", { code: "function run(){ for(;;){} }", tests: [{ name: "spins", input: {}, expected: 1 }] })], yes);
    expect(result.refused).toEqual([{ name: "spins", reason: 'test "spins" failed: it ran past the 10 s limit for one test' }]);
    expect(Date.now() - started).toBeLessThan(25_000);
  }, 40_000);

  it("one tool's tests share a 20 s wall-time cap: the last test gets what is left, and none starts after it", async () => {
    let clock = 0;
    const slow = fakeSandbox("22.23.3", (timeoutMs) => { clock += 15_000; return timeoutMs < 10_000 ? { exitCode: 1, timedOut: true } : { exitCode: 0, stdout: "5" }; });
    const cut = await testForgedTools(slow.box, [tool("slow_pair", { tests: [ADDS, { ...ADDS, name: "second" }] })], { ...yes, now: () => clock });
    expect(slow.toolRuns.map((r) => r.timeoutMs)).toEqual([10_000, 5_000]);
    expect(cut.refused).toEqual([{ name: "slow_pair", reason: 'test "second" failed: it ran past the 20 s wall-time cap for one tool\'s tests' }]);

    clock = 0;
    const spent = fakeSandbox("22.23.3", () => { clock += 20_000; return { exitCode: 0, stdout: "5" }; });
    const none = await testForgedTools(spent.box, [tool("slow_pair", { tests: [ADDS, { ...ADDS, name: "second" }] })], { ...yes, now: () => clock });
    expect(spent.toolRuns).toHaveLength(1);
    expect(none.refused).toEqual([{ name: "slow_pair", reason: "its tests ran past the 20 s wall-time cap for one tool (1 of 2 ran)" }]);
  });

  it("each test counts as one call against the turn's tool-call budget; a tool the budget cannot cover runs nothing", async () => {
    const budget = createTurnToolCallBudget(3);
    const { box, toolRuns } = fakeSandbox();
    const result = await testForgedTools(box, [tool("first_tool", { tests: [ADDS, ADDS] }), tool("second_tool", { tests: [ADDS, ADDS] })], { ...yes, budget });
    expect(result.passed.map((p) => p.tool.name)).toEqual(["first_tool"]);
    expect(result.refused).toEqual([{ name: "second_tool", reason: "the turn's tool-call budget has 1 call(s) left and its 2 test(s) need 2, so they did not run; offer it again next turn" }]);
    expect(budget.snapshot()).toMatchObject({ admitted: 2, remaining: 1 });
    expect(toolRuns).toHaveLength(2);
  });

  it(`at most ${MAX_FORGED_TOOLS_TESTED_PER_TURN} tools are tested per turn; the next is refused, nobody is asked about it, and it passes next turn`, async () => {
    const { box } = fakeSandbox();
    let asked = 0;
    const gate: ForgedToolTestGate = { approve: async () => { asked += 1; return { approved: true }; } };
    const five = ["tool_one", "tool_two", "tool_three", "tool_four", "tool_five"].map((name) => tool(name));
    const turn = await testForgedTools(box, five, gate);
    expect(turn.passed.map((p) => p.tool.name)).toEqual(["tool_one", "tool_two", "tool_three", "tool_four"]);
    expect(turn.refused).toEqual([{ name: "tool_five", reason: "this turn already tested 4 tools, the most one turn tests, so its tests did not run; offer it again next turn" }]);
    expect(asked).toBe(4);
    expect((await testForgedTools(box, [tool("tool_five")], gate)).passed.map((p) => p.tool.name)).toEqual(["tool_five"]);
  });

  it("a stopped turn runs no more tests", async () => {
    const stopped = new AbortController();
    stopped.abort();
    const { box, toolRuns } = fakeSandbox();
    expect((await testForgedTools(box, [tool("sum_pair")], { ...yes, signal: stopped.signal })).refused).toEqual([{ name: "sum_pair", reason: "the turn was stopped before its tests ran" }]);
    expect(toolRuns).toEqual([]);
  });
});

describe("start records: a test-result digest is saved, and a record is attached only while it matches", () => {
  it("add saves the digest; an edit to the code, the tests or the description after saving stops the record being attached", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-forged-digest-"));
    try {
      const file = resolveForgedToolStorePath(dir);
      await new ForgedToolStore(file).add([tool("sum_pair")], sandbox(), yes);
      const [record] = JSON.parse(readFileSync(file, "utf8")) as ForgedTool[];
      expect(record!.testResultDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(record!.testResultDigest).toBe(forgedToolTestDigest(tool("sum_pair")));
      expect(new ForgedToolStore(file).load().map((t) => t.name)).toEqual(["sum_pair"]);
      for (const edit of [{ code: "function run(input){ return 5; }" }, { tests: [{ ...ADDS, name: "renamed" }] }, { description: "subtracts" }]) {
        writeFileSync(file, JSON.stringify([{ ...record, ...edit }]), "utf8");
        const store = new ForgedToolStore(file);
        expect(store.load()).toEqual([]);
        expect(store.lastNotAttached).toEqual([{ name: "sum_pair", reason: "digest mismatch (the record changed after its tests passed: edited, or drifted)" }]);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
