/**
 * PPOLL-RUNTIME, clean prototype: the changed reads return what they returned before. Seeded (mulberry32) inputs drive
 * the runtime's and the MCP server's approval rule, the approval decision helpers, the input-schema check, the built-in
 * tools' input reads and the run identity copies (OmegaRuntime.run, the workflow runner, nested workflows, a handoff
 * hop, the automatic memory writes and recall). Every outcome, refusals and their messages included, is hashed into one
 * SHA-256 per family. The digests were printed by this file at 92d890d09 (P-POLL B2.3), before the fix, and are pinned
 * here: a change of behaviour on a clean Object.prototype changes a digest. Minted ids are replaced by `<minted>`.
 *
 * Inputs include what a plain object never holds: annotations, a policy or a decision held by a class's prototype or an
 * `Object.create` base, which the approval reads still honour (declared-field.ts). The verify repair adds two families,
 * printed at 92d890d09 the same way: `shapes` (annotations, policies, decisions, run inputs and tool inputs held by a
 * class, a base object, a Proxy's `get` trap, a forwarding Proxy or another realm) and `webAndToolkit` (`web_search`,
 * `web_fetch`, `web_fetch_many`, `tool_search` and `forge_tool`).
 */
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { InMemoryMemoryStore } from "@omega/memory/stores";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFullAccessAgentToolkit } from "../agent-toolkit.js";
import { approvalEditedArguments, approvalEditedResult, changedArgumentKeys, settleApprovalDecision } from "../approval-arguments.js";
import { createBaselineBashTools } from "../baseline-bash-tools.js";
import { agent, agentStep, createOmega, defineWorkflow, inputStep, outputStep, subworkflowStep, toolStep } from "../framework.js";
import { createMcpToolServer } from "../mcp-server.js";
import { ProviderRegistry } from "../models.js";
import { createCorePersonalTools } from "../personal-tools.js";
import { OMEGA_HANDOFF_TOOL_NAME, OmegaRuntime } from "../runtime.js";
import { validateAgainstSchema } from "../tool-contract.js";
import { ToolRegistry } from "../tools.js";
import type { AgentSpec, JsonObject, JsonValue, ModelProvider, ModelRequest, ModelResponse, ToolApprovalRequest, ToolDefinition, ToolExecutionContext } from "../types.js";
import { createWebFetchManyTool, createWebFetchTool, createWebSearchTool } from "../web-research.js";

// A tool result's metadata carries `durationMs` from Date.now(): one frozen instant keeps every digest off the wall clock
// (the runs that matched the pinned digests measured 0 ms; P-POLL B2 verify repair, the H5 class).
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-10-23T00:00:00.000Z"));
});
afterEach(() => {
  vi.useRealTimers();
});
// The shell tool spawns the shell OMEGA_SHELL or SHELL resolves; the default keeps the recorded runs host-independent.
beforeEach(() => { vi.stubEnv("OMEGA_SHELL", ""); vi.stubEnv("SHELL", ""); });
afterEach(() => { vi.unstubAllEnvs(); });

/** The digests printed at 92d890d09 (before the fix). */
const DIGESTS: Record<string, string> = {
  approvalRule: "68dada54182a8cf9b2ea8171eba06ea1b2a963ddcc95a322e30fbe78f8a964aa",
  decisions: "7284ccc94df6bf2482fe9c8fdc5c87094d8bc604c80a9d96e6eb588faba4d03a",
  schema: "1fef8b6125bdca1d64c0fbbbed28f0f0aa30e8895173f2471460f3bd5791731e",
  // Re-recorded at port round 4b. toolInputs and shapes: only fetch_url lines changed (4 of 300, 2 of 360), port 4a's
  // fetch_url (L02-F01, in 7368f77b2: "resolves the host where the agent runs, and connects directly") with the
  // stand-in DNS above; webAndToolkit: only forge_tool lines changed (7 of 160), FORGE-STUB (e24aa7bc3, "The full-access
  // toolkit's forge_tool requires a smokeTest with an input and an expected"). Every other line equals PPOLL-RUNTIME's
  // lane dump (scratch/ppoll-runtime/repair/dump-head, which hashes to the digests before). Before: b3512bf1, 9df6c08e, 5526aa49.
  // Re-recorded for edit_file write-readback: toolInputs (1 of 300 lines) and shapes (2 of 275) differ only by the added
  // `"verification":{"status":"verified"}` in edit_file outcomes, once the stub sandboxes persist writes. Before: 943aa7f9, c6ccfa1a.
  // Re-recorded for edit_file fail-closed missing strings: clean origin/main (32e8bf60ce) already produced
  // 6fba0555... (toolInputs) and 6fdc6ea5... (shapes); against that baseline, this change alters exactly 6 of 300
  // toolInputs lines (all edit_file: i=204, 208, 264 missing edits[0].oldString; i=231, 240 missing oldString; i=232
  // missing newString, which previously silently deleted "alpha" with ok:true and now fails closed) and 6 of 275 shapes
  // lines (all edit_file: i=4, 32, 44, 83 missing oldString/both; i=82, 109 missing newString). Before: 17d74e9e, 4e21d1f7.
  // Re-recorded for file_write's `overwrite` input (a write that would delete most of a file needs it): against clean
  // origin/main, exactly 19 of 300 toolInputs lines and 4 of 275 shapes lines differ, all file_write calls that send
  // `overwrite`, and only by the schema check no longer listing `/overwrite` as "is not an allowed property"; every
  // outcome, run and write is unchanged. Before: a8bca10b, e7993c5a.
  // Re-recorded for the hash /undo checks: 2 of 300 toolInputs lines (i=87, 268, file_write) and 3 of 275 shapes lines
  // (edit_file) differ only by the added `previousSha256` in the evidence. Before: a8bca10b, e7993c5a.
  // With both changes 21 toolInputs and 6 shapes lines differ from a8bca10b and e7993c5a (one shapes line carries both).
  toolInputs: "18db37a3f5fe4b8a398c7f9218be33fa61067d2ee1f7cf5532e94cb2104df601",
  runIdentity: "85adf0c8358e932a525e68d765e75ccaf9267c36dd0359b4285d3b6e75c6fe96",
  // Lead ruling 192 (PPOLL-DECLARED): `shapes` is the family's lines whose values no get-trap-only Proxy holds (275 of
  // 360). Its digest, printed from 02d2b5c89's lines, is unchanged; all 360 lines there digest to the 9df6c08e... this
  // file pinned. The 85 lines with a get-trap-only holder are `shapesTrap`, printed here; they digest to 2b5f92bf... at
  // 02d2b5c89 (the approval and owner-scope reads took the trap's answer there). PPOLL-DECLARED.md lists the 48 that changed.
  // Re-pinned at the 4cd port (orchestrator, B1 checkpoint): these 275 lines sit on port 4b's re-recorded family, and
  // exactly 2 of them (i=29 and i=88, both fetch_url) differ from 02d2b5c89's, carrying port 4a's fetch_url outcome.
  // Both cited: port 4b's re-recording 21d289086f, and port 4a's fetch_url change (L02-F01, in 7368f77b2).
  shapes: "d6c039ad5c7f3cdb9f682c26ae6af36309455770c63cc262523c50da8bf8f277",
  // Re-recorded for the versioned web_fetch contract: 64 of 160 lines differ only by the added
  // `"protocol":"omega-web-fetch/v1"` and stable `code` fields, and 2 invalid-query lines by the
  // `web_fetch:` (no longer `web_fetch failed:`) prefix. Every other line is unchanged. Before: 1de39004.
  webAndToolkit: "b680aebb0d6977efdae9e4cd866efc28770c2d3aa33b6fd77f5bd004bbfebc57",
  // Lead ruling 318 (PPOLL-DECLARED-c, Q1): a refusal names the tool, so 25 of these 85 lines differ from 72a6f0b507's (which
  // digest to b846d651...) only by ` (tool "act")` or ` (tool "echo")` after the holder; re-recorded from those lines.
  // Lead ruling 365 (4): a definition whose name only its get trap answers is named by the name it is registered under, so
  // 14 more lines (holder "The tool definition") differ from 455def90cf's (which digest to 3410f9ad...) only by
  // ` (tool "act")`; re-recorded from those lines.
  // Approvals A1 (respond decision): a refused decision now resolves with an explicit approved: false, so 14 of these 85
  // lines (part "decision", a get-trap-only holder) gain `"approved":false` before their unchanged reason; every other
  // line equals 269cfb1e's, which digest to 2e16f0e4... Re-recorded from those lines.
  // Re-recorded for the unified diff's EOF marker (SC-005 in 4033975443: "emit `\ No newline at end of file` in
  // `unified-diff.ts`"): exactly 1 of these 85 lines (i=66, part "input", file_write held by a get trap) differs from
  // v1.0.0's (2e036f70c0), its evidence diff now marking that neither side ends in a newline. The same change moved 3
  // toolInputs and 4 shapes lines, and the find_files rg argument changes (4033975443, 7c43bd78f) 18 more toolInputs
  // lines: the 32e8bf60ce baseline above. The failing `shapes` check hid this one until it was re-pinned. Before: 3dc672cf.
  shapesTrap: "16330c2415c94d13cf55f19e168acea7657ae30cac1be09902cb667d0be3d552"
};

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = <T,>(rand: () => number, items: readonly T[]): T => items[Math.floor(rand() * items.length)]!;
const MINTED = /\b(session|run|trace|approval|mcp_call|mcp_session|wfrun|workflow_run|ctxrec|memory|mem)_[A-Za-z0-9-]+/gu;
// fetch_url's curl summary marker is random per call (port 4a's L02-F01 guard): one placeholder.
const normalize = (value: unknown): string => JSON.stringify(value ?? null).replace(MINTED, "$1_<minted>").replace(/omega-fetch-url-[0-9a-f]{16}/gu, "omega-fetch-url-<marker>");
/** Stand-in DNS for example.test (port 4a's fetch_url resolves the host itself before curl runs): no lookup leaves the process. */
const standInResolve = async (): Promise<Array<{ address: string; family: 4 }>> => [{ address: "93.184.215.14", family: 4 }];
function digestOf(lines: readonly string[]): string {
  return createHash("sha256").update(lines.join("\n")).digest("hex");
}
function check(family: string, lines: readonly string[]): void {
  const digest = digestOf(lines);
  if (process.env.PPRT_DUMP !== undefined) writeFileSync(`${process.env.PPRT_DUMP}/${family}.jsonl`, `${lines.join("\n")}\n`);
  if (DIGESTS[family] === "RECORD") console.log(`DIGEST ${family} ${digest} (${lines.length} lines)`);
  else expect(digest, `${family} (${lines.length} lines)`).toBe(DIGESTS[family]);
}
const own = (value: object, field: string): unknown => (Object.hasOwn(value, field) ? (value as Record<string, unknown>)[field] : undefined);
const spec = (tools: readonly string[]): AgentSpec => ({ id: "operator", name: "Operator", instructions: "Act.", model: "scripted", tools: [...tools], sandbox: { mode: "none" } });
function callingModel(name: string, args: JsonObject): ModelProvider {
  return {
    id: "scripted",
    supports: ["text"],
    async generate(request: ModelRequest): Promise<ModelResponse> {
      return request.messages.some((message) => message.role === "tool") ? { content: "done" } : { content: "", toolCalls: [{ id: "c1", name, arguments: args }] };
    }
  };
}

/** A value held one of four ways: absent, own, by a class's prototype (a getter), or by an Object.create base. */
function holder(rand: () => number, fields: Record<string, unknown>): object {
  const how = pick(rand, ["own", "own", "own", "class", "base"] as const);
  if (how === "own") return { ...fields };
  if (how === "base") return Object.create(fields) as object;
  const proto = {};
  for (const [key, value] of Object.entries(fields)) Object.defineProperty(proto, key, { get: () => value, enumerable: false, configurable: true });
  return Object.create(proto) as object;
}

describe("PPOLL-RUNTIME clean-prototype digests (recorded at 92d890d09)", () => {
  it("approvalRule: the runtime's and the MCP server's approval decisions", async () => {
    const rand = mulberry32(0x5eed01);
    const lines: string[] = [];
    for (let i = 0; i < 160; i += 1) {
      const policyFields: Record<string, unknown> = {};
      const mode = pick(rand, [undefined, "never", "always", "on-risk", "on-risk"]);
      if (mode !== undefined) policyFields.mode = mode;
      if (rand() < 0.5) policyFields.reason = `Policy reason ${i}.`;
      const annotationFields: Record<string, unknown> = { title: "Tool" };
      const risk = pick(rand, [undefined, "low", "medium", "high", "critical"]);
      if (risk !== undefined) annotationFields.risk = risk;
      const destructive = pick(rand, [undefined, true, false]);
      if (destructive !== undefined) annotationFields.destructive = destructive;
      if (rand() < 0.6) annotationFields.approval = holder(rand, policyFields);
      const asked: string[] = [];
      const ran: string[] = [];
      const toolFields: Record<string, unknown> = {
        name: "act",
        description: "Act.",
        inputSchema: { type: "object", additionalProperties: true },
        execute: (): JsonValue => (ran.push("act"), { ok: true })
      };
      const hasAnnotations = rand() < 0.85;
      if (hasAnnotations) toolFields.annotations = holder(rand, annotationFields);
      const tool = (pick(rand, ["own", "own", "class"] as const) === "own" ? { ...toolFields } : holder(rand, toolFields)) as ToolDefinition;
      const threshold = pick(rand, ["low", "medium", "high", "critical"] as const);
      const unannotatedTools = pick(rand, ["allow", "ask"] as const);
      const decide = pick(rand, ["approve", "refuse", "none"] as const);
      const registry = new ToolRegistry().register(tool);
      const runtime = new OmegaRuntime({
        providers: new ProviderRegistry().register(callingModel("act", { n: i })),
        tools: registry,
        approvalRiskThreshold: threshold,
        unannotatedTools,
        ...(decide === "none" ? {} : { approveTool: (request: ToolApprovalRequest) => (asked.push(normalize({ reason: request.reason, risk: own(request, "risk") ?? null, annotations: own(request, "annotations") === undefined ? null : "present" })), decide === "approve" ? { approved: true, reviewerId: "r" } : { approved: false, reason: "no" }) })
      });
      const output = await runtime.run(spec(["act"]), { input: "go" });
      const server = createMcpToolServer({ tools: [tool], approvalRiskThreshold: threshold, unannotatedTools });
      lines.push(normalize({ i, asked, ran, results: output.toolResults.map((r) => ({ ok: r.ok, error: r.error ?? null, metadata: r.metadata ?? null })), withheld: server.withheld, served: server.tools }));
    }
    check("approvalRule", lines);
  });

  it("decisions: settleApprovalDecision, approvalEditedArguments, approvalEditedResult, changedArgumentKeys", () => {
    const rand = mulberry32(0x5eed02);
    const lines: string[] = [];
    const tool: ToolDefinition = { name: "echo", description: "Echo.", inputSchema: { type: "object", properties: { text: { type: "string" }, n: { type: "number" } }, additionalProperties: false }, execute: () => ({ ok: true }) };
    for (let i = 0; i < 400; i += 1) {
      const original: JsonObject = pick(rand, [{ text: "a" }, { text: "a", n: 1 }, {}, { n: 2 }]);
      const fields: Record<string, unknown> = {};
      const approved = pick(rand, [true, true, false, 1, undefined]);
      if (approved !== undefined) fields.approved = approved;
      const args = pick(rand, [undefined, original, { text: "b" }, { text: 3 }, { extra: true }, ["x"], "text", { text: "a", n: 1 }]);
      if (args !== undefined) fields.arguments = args;
      if (rand() < 0.5) fields.reason = `why ${i}`;
      if (rand() < 0.3) fields.reviewerId = `rev-${i % 3}`;
      if (rand() < 0.3) fields.metadata = { posture: pick(rand, ["plan", "sandbox-policy", "other"]) };
      const decision = holder(rand, fields) as never;
      const settled = settleApprovalDecision(rand() < 0.9 ? tool : undefined, original, decision);
      const edited = approvalEditedArguments(original, decision);
      const result = approvalEditedResult({ id: "c", name: "echo", ok: true, content: { ok: true } }, original, settled.resolved);
      lines.push(normalize({ i, resolved: settled.resolved, trace: settled.editTrace, detail: settled.editDetail ?? null, edited: edited ?? null, result, keys: changedArgumentKeys(original, (edited ?? original) as JsonObject) }));
    }
    check("decisions", lines);
  });

  it("schema: validateAgainstSchema's required and properties checks", () => {
    const rand = mulberry32(0x5eed03);
    const lines: string[] = [];
    const KEYS = ["url", "limit", "name", "extra"];
    for (let i = 0; i < 500; i += 1) {
      const properties: JsonObject = {};
      for (const key of KEYS) if (rand() < 0.7) properties[key] = pick(rand, [{ type: "string" }, { type: "number" }, { type: "boolean" }, {}]);
      const required = KEYS.filter(() => rand() < 0.4);
      const schema: JsonObject = { type: "object", properties, ...(required.length > 0 ? { required } : {}), ...(rand() < 0.5 ? { additionalProperties: false } : {}) };
      const valueFields: Record<string, unknown> = {};
      for (const key of KEYS) if (rand() < 0.5) valueFields[key] = pick(rand, ["s", 1, true, null, undefined]);
      lines.push(normalize({ i, result: validateAgainstSchema({ ...valueFields }, schema) }));
    }
    check("schema", lines);
  });

  // No difference on a clean prototype since the verify repair (HIGH-3; the P-POLL B2 verify repair's H4 on B2's line):
  // the schema check reads a field the input holds through its own class or base object (`Object.create(base)`, a class
  // instance) as `value[key]` did at 92d890d09, so it satisfies `required` and is checked; only a field Object.prototype
  // holds is absent.
  it("a field an input holds through its base object counts, as before the fix", () => {
    const schema: JsonObject = { type: "object", properties: { url: { type: "string" } }, required: ["url"] };
    expect(validateAgainstSchema(Object.create({ url: "https://example.test/" }), schema).valid).toBe(true);
    expect(validateAgainstSchema(Object.create({ url: 5 }), schema).valid).toBe(false);
    expect(validateAgainstSchema({ url: "https://example.test/" }, schema).valid).toBe(true);
  });

  it("toolInputs: the built-in tools' input reads", async () => {
    const rand = mulberry32(0x5eed04);
    const lines: string[] = [];
    const bash = createBaselineBashTools({ cwd: "/work", fetchUrlResolve: standInResolve });
    const personal = createCorePersonalTools({ defaultTimeoutMs: 5_000 });
    const tools = new Map([...bash, ...personal].map((tool) => [tool.name, tool]));
    for (let i = 0; i < 300; i += 1) {
      const name = pick(rand, ["shell", "edit_file", "fetch_url", "terminal_exec", "file_delete", "file_move", "file_write", "file_list", "grep", "find_files"]);
      const input: JsonObject = {};
      const maybe = (key: string, values: readonly JsonValue[]) => { if (rand() < 0.6) input[key] = pick(rand, values); };
      maybe("command", ["pwd", "ls", "", 3]);
      maybe("cwd", ["sub", "", 1]);
      maybe("timeoutMs", [10, -1, "x", 1e9]);
      maybe("stdin", ["in", ""]);
      maybe("url", ["https://example.test/a", "", 5]);
      maybe("timeoutSec", [1, 0, 99, "9"]);
      maybe("path", ["a.txt", "", "dir", 7]);
      maybe("oldString", ["alpha", "a", ""]);
      maybe("newString", ["beta", "", 1]);
      maybe("replaceAll", [true, false, "yes"]);
      maybe("edits", [[{ oldString: "alpha", newString: "z" }], [], [{ newString: "q" }], "x"]);
      maybe("recursive", [true, false]);
      maybe("from", ["a.txt", ""]);
      maybe("to", ["b.txt"]);
      maybe("overwrite", [true, false]);
      maybe("copy", [true, false]);
      maybe("content", ["aGVsbG8=", "text", 4]);
      maybe("encoding", ["utf8", "base64", "hex"]);
      maybe("args", [["-l"], [], "x", [1]]);
      maybe("pattern", ["alp", ""]);
      maybe("name", ["*.txt"]);
      const runs: JsonValue[] = [];
      const writes: JsonValue[] = [];
      let aTxt = "alpha a a"; // persists like a real sandbox, so a write-readback sees the written bytes
      const sandbox = {
        mode: "local",
        async run(request: Record<string, unknown>) {
          runs.push({ command: request.command as string, args: (own(request, "args") ?? null) as JsonValue, cwd: (own(request, "cwd") ?? null) as JsonValue, timeoutMs: (own(request, "timeoutMs") ?? null) as JsonValue, stdin: (own(request, "stdin") ?? null) as JsonValue });
          return { exitCode: 0, stdout: "a.txt\n", stderr: "" };
        },
        async readFile(path: string) { if (path !== "a.txt") throw new Error(`ENOENT: ${path}`); return aTxt; },
        async readFileBytes(path: string, maxBytes?: number) {
          if (path !== "a.txt") throw new Error(`ENOENT: ${path}`);
          return Buffer.from(aTxt, "utf8").subarray(0, maxBytes);
        },
        async writeFile(path: string, content: string) { writes.push({ op: "writeFile", path, content }); if (path === "a.txt") aTxt = content; },
        async writeFileBytes(path: string, bytes: Uint8Array) { writes.push({ op: "writeFileBytes", path, bytes: bytes.length }); },
        async deleteFile(path: string) { if (path === "dir") throw new Error(`EISDIR: illegal operation on a directory, unlink '${path}'`); writes.push({ op: "deleteFile", path }); },
        async deleteDirectory(path: string, options: { recursive: boolean }) { if (!options.recursive) throw new Error("ENOTEMPTY"); writes.push({ op: "deleteDirectory", path }); },
        async moveFile(from: string, to: string, options: { overwrite?: boolean }) { writes.push({ op: "moveFile", from, to, overwrite: options.overwrite === true }); },
        async listFiles() { return ["a.txt"]; }
      };
      const context = { runId: "r", traceId: "t", sessionId: "s", agent: spec([]), sandbox, remember: async () => undefined, learn: async () => undefined } as unknown as ToolExecutionContext;
      let outcome: unknown;
      try {
        outcome = await tools.get(name)!.execute(input, context);
      } catch (error) {
        outcome = { threw: error instanceof Error ? error.message : String(error) };
      }
      const valid = validateAgainstSchema(input, tools.get(name)!.inputSchema);
      lines.push(normalize({ i, name, input, outcome, runs, writes, valid }));
    }
    check("toolInputs", lines);
  });

  it("runIdentity: OmegaRuntime.run, workflows, nested workflows, a handoff hop, automatic memory", async () => {
    const rand = mulberry32(0x5eed05);
    const lines: string[] = [];
    const idValue = (key: string) => pick(rand, [undefined, undefined, "own-undefined", "", `${key}-a`, `${key}-b`]);
    const idsOf = (): Record<string, unknown> => {
      const ids: Record<string, unknown> = {};
      for (const key of ["sessionId", "userId", "orgId", "workspaceId"]) {
        const value = idValue(key);
        if (value === "own-undefined") ids[key] = undefined;
        else if (value !== undefined) ids[key] = value;
      }
      return ids;
    };
    const ownIds = (value: object): JsonValue => Object.fromEntries(["sessionId", "userId", "orgId", "workspaceId"].map((key) => [key, Object.hasOwn(value, key) ? ((value as Record<string, unknown>)[key] ?? "<own undefined>") as JsonValue : "<absent>"]));
    for (let i = 0; i < 60; i += 1) {
      const seen: JsonValue[] = [];
      const whoami: ToolDefinition = { name: "whoami", description: "Who.", inputSchema: { type: "object", additionalProperties: true }, annotations: { readOnly: true, approval: { mode: "never" } }, execute: (_input, context) => (seen.push(ownIds(context)), { ok: true }) };
      const ids = idsOf();
      const kind = pick(rand, ["runtime", "workflow", "handoff", "memory"] as const);
      if (kind === "runtime") {
        const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(callingModel("whoami", {})), tools: new ToolRegistry().register(whoami) });
        const output = await runtime.run(spec(["whoami"]), { input: "who", ...ids } as never);
        lines.push(normalize({ i, kind, ids, seen, sessionId: output.sessionId }));
      } else if (kind === "workflow") {
        const teller = agent({ id: "teller", name: "Teller", instructions: "Check.", model: "scripted", tools: [whoami] });
        const child = defineWorkflow({ id: "child", name: "Child", steps: [inputStep(), agentStep("inner", teller), outputStep("done", { inputFrom: "nodes.inner.content" })] });
        const flow = defineWorkflow({ id: "parent", name: "Parent", steps: [inputStep(), toolStep("direct", whoami), agentStep("teller", teller), subworkflowStep("child", child), outputStep("final", { inputFrom: "nodes.child" })] });
        const app = createOmega({ providers: [callingModel("whoami", {})], tools: [whoami], agents: [teller], autoTracing: false });
        const { orgId: _org, ...workflowIds } = ids;
        const output = await app.runWorkflow(flow, "who", workflowIds as never);
        lines.push(normalize({ i, kind, ids: workflowIds, seen, status: output.status, steps: output.steps.length }));
      } else if (kind === "handoff") {
        const inputs: JsonValue[] = [];
        const model: ModelProvider = {
          id: "desk",
          supports: ["text"],
          async generate(request: ModelRequest): Promise<ModelResponse> {
            if (request.messages.filter((message) => message.role === "user").length > 0 && !request.messages.some((message) => message.role === "tool")) inputs.push(request.agent.id);
            return request.agent.id === "security" ? { content: "Handled." } : { content: "Routing.", toolCalls: [{ id: "h1", name: OMEGA_HANDOFF_TOOL_NAME, arguments: { agent: "security", reason: "r" } }] };
          }
        };
        const security = agent({ id: "security", name: "Security", instructions: "Secure.", model: "desk", tools: [whoami] });
        const app = createOmega({ providers: [model], tools: [whoami], agents: [agent({ id: "triage", name: "Triage", instructions: "Route.", model: "desk", handoffs: ["security"] }), security], defaultAgent: "triage", autoTracing: false });
        const output = await app.run("help", { maxHandoffs: 1, ...ids } as never);
        lines.push(normalize({ i, kind, ids, agent: output.agentId, sessionId: output.sessionId, chain: own(output.metadata ?? {}, "handoffChain") ?? null, inputs }));
      } else {
        const store = new InMemoryMemoryStore();
        await store.put({ scope: "user", ownerId: "userId-a", content: "A prefers aisle seats.", tags: ["memory"], importance: 0.9 });
        await store.put({ scope: "workspace", workspaceId: "workspaceId-b", content: "B workspace uses tabs.", tags: ["memory"], importance: 0.8 });
        let prompt = "";
        const model = { id: "scripted", supports: ["text"], async generate(request: ModelRequest): Promise<ModelResponse> { prompt = JSON.stringify(request.messages); return { content: "done" }; } } as unknown as ModelProvider;
        const runtime = new OmegaRuntime({ memory: store, providers: new ProviderRegistry().register(model) } as never);
        const concierge = agent({ name: "Concierge", instructions: "Answer.", model: "scripted", memory: { enabled: true, scopes: ["user", "session", "workspace"], writeUserMessages: true, writeAssistantMessages: true } } as never);
        await runtime.run(((concierge as { spec?: unknown }).spec ?? concierge) as never, { input: "seats and tabs", ...ids } as never);
        const writes = (await store.list()).filter((record) => record.scope === "session").map((record) => ({ ownerId: own(record, "ownerId") ?? null, orgId: own(record, "orgId") ?? null, workspaceId: own(record, "workspaceId") ?? null, content: record.content }));
        lines.push(normalize({ i, kind, ids, recalledA: prompt.includes("A prefers aisle"), recalledB: prompt.includes("B workspace uses tabs"), writes }));
      }
    }
    check("runIdentity", lines);
  });

  it("shapes: class, base, Proxy and other-realm holders of annotations, policies, decisions, run inputs and tool inputs", async () => {
    const rand = mulberry32(0x5eed06);
    const lines: string[] = [];
    const recorded = recordingContext();
    // The approval rule and the decision, through the runtime and the MCP server.
    for (let i = 0; i < 80; i += 1) {
      const policyFields: Record<string, unknown> = {};
      const mode = pick(rand, [undefined, "never", "always", "on-risk"]);
      if (mode !== undefined) policyFields.mode = mode;
      if (rand() < 0.5) policyFields.reason = `Policy reason ${i}.`;
      const annotationFields: Record<string, unknown> = { title: "Tool" };
      const risk = pick(rand, [undefined, "low", "high", "critical"]);
      if (risk !== undefined) annotationFields.risk = risk;
      const destructive = pick(rand, [undefined, true, false]);
      if (destructive !== undefined) annotationFields.destructive = destructive;
      const howPolicy = pick(rand, SHAPES);
      if (rand() < 0.6) annotationFields.approval = shaped(howPolicy, policyFields);
      const howAnnotations = pick(rand, SHAPES);
      const ran: string[] = [];
      const asked: string[] = [];
      const toolFields: Record<string, unknown> = { name: "act", description: "Act.", inputSchema: { type: "object", additionalProperties: true }, execute: (): JsonValue => (ran.push("act"), { ok: true }) };
      if (rand() < 0.9) toolFields.annotations = shaped(howAnnotations, annotationFields);
      const howTool = pick(rand, CODE_SHAPES);
      const tool = shaped(howTool, toolFields) as ToolDefinition;
      const threshold = pick(rand, ["low", "medium", "high"] as const);
      const unannotatedTools = pick(rand, ["allow", "ask"] as const);
      const decide = pick(rand, ["approve", "refuse", "edit", "none"] as const);
      const howDecision = pick(rand, SHAPES);
      const decision = (): never => shaped(howDecision, decide === "approve" ? { approved: true, reviewerId: "r" } : decide === "edit" ? { approved: true, arguments: { n: -i } } : { approved: false, reason: "no" }) as never;
      let outcome: unknown;
      try {
        const runtime = new OmegaRuntime({
          providers: new ProviderRegistry().register(callingModel("act", { n: i })),
          tools: new ToolRegistry().register(tool),
          approvalRiskThreshold: threshold,
          unannotatedTools,
          ...(decide === "none" ? {} : { approveTool: (request: ToolApprovalRequest) => (asked.push(normalize({ reason: request.reason, risk: own(request, "risk") ?? null })), decision()) })
        });
        const output = await runtime.run(spec(["act"]), { input: "go" });
        const server = createMcpToolServer({ tools: [tool], approvalRiskThreshold: threshold, unannotatedTools, ...(decide === "none" ? {} : { approveTool: decision }) });
        const reply = await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "act", arguments: { n: i } } });
        outcome = { results: output.toolResults.map((r) => ({ ok: r.ok, error: r.error ?? null, metadata: r.metadata ?? null })), withheld: server.withheld, reply };
      } catch (error) {
        outcome = { threw: error instanceof Error ? error.message : String(error) };
      }
      lines.push(normalize({ part: "rule", i, howTool, howAnnotations, howPolicy, decide, howDecision, asked, ran, outcome }));
    }
    // The decision helpers.
    const echo: ToolDefinition = { name: "echo", description: "Echo.", inputSchema: { type: "object", properties: { text: { type: "string" } }, additionalProperties: false }, execute: () => ({ ok: true }) };
    for (let i = 0; i < 120; i += 1) {
      const original: JsonObject = pick(rand, [{ text: "a" }, {}]);
      const fields: Record<string, unknown> = {};
      const approved = pick(rand, [true, false, undefined]);
      if (approved !== undefined) fields.approved = approved;
      const args = pick(rand, [undefined, original, { text: "b" }, { text: 3 }]);
      if (args !== undefined) fields.arguments = args;
      if (rand() < 0.5) fields.reason = `why ${i}`;
      if (rand() < 0.3) fields.reviewerId = `rev-${i % 3}`;
      if (rand() < 0.3) fields.metadata = { posture: pick(rand, ["plan", "other"]) };
      const how = pick(rand, SHAPES);
      const decision = shaped(how, fields) as never;
      const settled = settleApprovalDecision(echo, original, decision);
      const edited = approvalEditedArguments(original, decision);
      const result = approvalEditedResult({ id: "c", name: "echo", ok: true, content: { ok: true } }, original, settled.resolved);
      lines.push(normalize({ part: "decision", i, how, fields, resolved: settled.resolved, trace: settled.editTrace, edited: edited ?? null, result }));
    }
    // A run input that holds its ids itself, through a class or a base object, by a Proxy or from another realm.
    for (let i = 0; i < 40; i += 1) {
      const ids: Record<string, unknown> = {};
      for (const key of ["sessionId", "userId", "orgId", "workspaceId"]) if (rand() < 0.6) ids[key] = pick(rand, ["", `${key}-a`, `${key}-b`]);
      const how = pick(rand, SHAPES);
      const seen: JsonValue[] = [];
      const whoami: ToolDefinition = { name: "whoami", description: "Who.", inputSchema: { type: "object", additionalProperties: true }, annotations: { readOnly: true, approval: { mode: "never" } }, execute: (_input, context) => (seen.push(Object.fromEntries(["sessionId", "userId", "orgId", "workspaceId"].map((key) => [key, (own(context, key) ?? "<absent>") as JsonValue]))), { ok: true }) };
      const store = new InMemoryMemoryStore();
      await store.put({ scope: "user", ownerId: "userId-a", content: "A prefers aisle seats.", tags: ["memory"], importance: 0.9 });
      await store.put({ scope: "workspace", workspaceId: "workspaceId-b", content: "B workspace uses tabs.", tags: ["memory"], importance: 0.8 });
      let firstPrompt: string | undefined;
      const model = { id: "scripted", supports: ["text"], async generate(request: ModelRequest): Promise<ModelResponse> { firstPrompt ??= JSON.stringify(request.messages); return request.messages.some((message) => message.role === "tool") ? { content: "done" } : { content: "", toolCalls: [{ id: "c1", name: "whoami", arguments: {} }] }; } } as unknown as ModelProvider;
      const runtime = new OmegaRuntime({ memory: store, providers: new ProviderRegistry().register(model), tools: new ToolRegistry().register(whoami) } as never);
      const memorySpec = { ...spec(["whoami"]), memory: { enabled: true, scopes: ["user", "session", "workspace"], writeUserMessages: true } } as unknown as AgentSpec;
      let outcome: unknown;
      try {
        const output = await runtime.run(memorySpec, shaped(how, { ...ids, input: "seats and tabs" }) as never);
        const writes = (await store.list()).filter((record) => record.scope === "session").map((record) => ({ ownerId: own(record, "ownerId") ?? null, orgId: own(record, "orgId") ?? null, workspaceId: own(record, "workspaceId") ?? null, content: record.content }));
        outcome = { seen, sessionId: output.sessionId, recalledA: (firstPrompt ?? "").includes("A prefers aisle"), recalledB: (firstPrompt ?? "").includes("B workspace uses tabs"), writes };
      } catch (error) {
        outcome = { threw: error instanceof Error ? error.message : String(error) };
      }
      lines.push(normalize({ part: "identity", i, how, ids, outcome }));
    }
    // A tool input held the same ways, through the built-in tools and the schema check.
    const tools = new Map([...createBaselineBashTools({ cwd: "/work", fetchUrlResolve: standInResolve }), ...createCorePersonalTools({ defaultTimeoutMs: 5_000 })].map((tool) => [tool.name, tool]));
    for (let i = 0; i < 120; i += 1) {
      const name = pick(rand, ["shell", "edit_file", "fetch_url", "terminal_exec", "file_delete", "file_move", "file_write", "file_read"]);
      const fields: Record<string, unknown> = {};
      const maybe = (key: string, values: readonly JsonValue[]) => { if (rand() < 0.6) fields[key] = pick(rand, values); };
      maybe("command", ["pwd", ""]);
      maybe("cwd", ["sub", ""]);
      maybe("timeoutMs", [10, "x"]);
      maybe("url", ["https://example.test/a", ""]);
      maybe("timeoutSec", [1, 99]);
      maybe("path", ["a.txt", "dir"]);
      maybe("oldString", ["alpha", "a"]);
      maybe("newString", ["beta", ""]);
      maybe("replaceAll", [true, false]);
      maybe("recursive", [true, false]);
      maybe("from", ["a.txt"]);
      maybe("to", ["b.txt"]);
      maybe("overwrite", [true, false]);
      maybe("content", ["aGVsbG8=", "text"]);
      maybe("encoding", ["utf8", "base64"]);
      maybe("args", [["-l"], []]);
      maybe("lineNumbers", [true, false]);
      const how = pick(rand, SHAPES);
      const input = shaped(how, fields) as JsonObject;
      const { context, runs, writes } = recorded(name === "edit_file");
      let outcome: unknown;
      try {
        outcome = await tools.get(name)!.execute(input, context);
      } catch (error) {
        outcome = { threw: error instanceof Error ? error.message : String(error) };
      }
      lines.push(normalize({ part: "input", i, name, how, fields, outcome, runs, writes, valid: validateAgainstSchema(input, tools.get(name)!.inputSchema) }));
    }
    // A line whose tool, annotations, policy, decision, run input or tool input only a get trap answers.
    const trapHeld = (line: string): boolean => /"how(?:Tool|Annotations|Policy|Decision)?":"trap"/u.test(line);
    check("shapes", lines.filter((line) => !trapHeld(line)));
    check("shapesTrap", lines.filter(trapHeld));
  });

  it("webAndToolkit: web_search, web_fetch, web_fetch_many, tool_search and forge_tool", async () => {
    const rand = mulberry32(0x5eed07);
    const lines: string[] = [];
    const fetchPort = { id: "recording", async fetchPage(url: string, opts?: { maxChars?: number }) { return { url, title: "Page", text: `maxChars=${String(opts === undefined ? "none" : own(opts, "maxChars") ?? "none")}`, truncated: false }; } };
    const searchPort = {
      id: "recording",
      async search(query: string, opts?: { count?: number }) {
        if (query === "fail") throw new Error("backend down");
        return [{ title: `count=${String(opts === undefined ? "none" : own(opts, "count") ?? "none")}`, url: "https://example.test/result", snippet: query }];
      }
    };
    const context = recordingContext()().context;
    for (let i = 0; i < 160; i += 1) {
      const name = pick(rand, ["web_search", "web_fetch", "web_fetch_many", "tool_search", "forge_tool"] as const);
      const fields: Record<string, unknown> = {};
      const maybe = (key: string, values: readonly JsonValue[]) => { if (rand() < 0.55) fields[key] = pick(rand, values); };
      maybe("query", ["omega", "", 3, "fail", { page: 2 }, { tag: ["a", "b"] }]);
      maybe("count", [1, 5, "9"]);
      maybe("url", ["https://example.test/a", "ftp://example.test/", "", 7]);
      maybe("maxChars", [10, "20", 0]);
      maybe("requests", [[{ url: "https://example.test/b" }], [], "x", [{ url: "https://example.test/c", query: { q: 1 } }, 5]]);
      maybe("limit", [1, 3, "2"]);
      maybe("name", ["dbl", "", "1bad", "tool_search"]);
      maybe("code", [DOUBLE, "", "not code"]);
      maybe("smokeTest", [{ input: { x: 2 }, expected: { n: 4 } }, { input: { x: 2 }, expected: { n: 5 } }, { expected: { n: 4 } }, { input: {} }, "x"]);
      maybe("description", ["Doubles.", 4]);
      maybe("inputSchema", [{ x: { type: "number" } }, ["x"], null]);
      const how = pick(rand, SHAPES);
      const input = shaped(how, fields) as JsonObject;
      const kit = createFullAccessAgentToolkit({ enableCompose: false });
      const tool = name === "web_search" ? createWebSearchTool(searchPort, { retries: 0 }) : name === "web_fetch" ? createWebFetchTool(fetchPort) : name === "web_fetch_many" ? createWebFetchManyTool(fetchPort) : kit.registry.get(name)!;
      let outcome: unknown;
      try {
        outcome = await tool.execute(input, context);
      } catch (error) {
        outcome = { threw: error instanceof Error ? error.message : String(error) };
      }
      const forged = name === "forge_tool" && typeof fields.name === "string" && fields.name !== "tool_search" ? kit.registry.get(fields.name) : undefined;
      lines.push(normalize({ i, name, how, fields, outcome, forged: forged === undefined ? null : { description: forged.description, inputSchema: forged.inputSchema } }));
    }
    check("webAndToolkit", lines);
  });
});

/** How a family's fields are held: own, by a class's getters, by an Object.create base, by a Proxy's get trap alone, by
 * a Proxy that forwards to an own copy, or by an object another realm (a vm context) parsed from the fields' JSON. */
const SHAPES = ["own", "class", "base", "trap", "forward", "realm"] as const;
/** The shapes a value holding a function can take (a vm context cannot parse one from JSON). */
const CODE_SHAPES = ["own", "class", "base", "trap", "forward"] as const;
function shaped(how: (typeof SHAPES)[number], fields: Record<string, unknown>): object {
  if (how === "own") return { ...fields };
  if (how === "base") return Object.create(fields) as object;
  if (how === "class") {
    const proto = {};
    for (const [key, value] of Object.entries(fields)) Object.defineProperty(proto, key, { get: () => value, enumerable: false, configurable: true });
    return Object.create(proto) as object;
  }
  if (how === "trap") return new Proxy({}, { get: (target, key, receiver) => (typeof key === "string" && Object.hasOwn(fields, key) ? fields[key] : Reflect.get(target, key, receiver)) });
  if (how === "forward") return new Proxy({ ...fields }, {});
  return runInNewContext("JSON.parse(source)", { source: JSON.stringify(fields) }) as object;
}
const DOUBLE = "const dbl = (input) => ({ n: (typeof input.x === 'number' ? input.x : 2) * 2 });";

/** A context whose sandbox records what the tools ask of it; each call of the returned function starts a fresh record. */
function recordingContext(): (editBytes?: boolean) => { readonly context: ToolExecutionContext; readonly runs: JsonValue[]; readonly writes: JsonValue[] } {
  return (editBytes = false) => {
    const runs: JsonValue[] = [];
    const writes: JsonValue[] = [];
    let aTxt = "alpha a a"; // persists like a real sandbox, so a write-readback sees the written bytes
    const sandbox = {
      mode: "local",
      async run(request: Record<string, unknown>) {
        runs.push({ command: (own(request, "command") ?? null) as JsonValue, args: (own(request, "args") ?? null) as JsonValue, cwd: (own(request, "cwd") ?? null) as JsonValue, timeoutMs: (own(request, "timeoutMs") ?? null) as JsonValue, stdin: (own(request, "stdin") ?? null) as JsonValue });
        return { exitCode: 0, stdout: "a.txt\n", stderr: "" };
      },
      async readFile(path: string) { if (path !== "a.txt") throw new Error(`ENOENT: ${path}`); return aTxt; },
      // Keep file_read's pinned missing-byte-capability control; only edit_file needs the adapter.
      readFileBytes: editBytes ? async (path: string, maxBytes?: number) => {
        if (path !== "a.txt") throw new Error(`ENOENT: ${path}`);
        return Buffer.from(aTxt, "utf8").subarray(0, maxBytes);
      } : undefined,
      async writeFile(path: string, content: string) { writes.push({ op: "writeFile", path, content }); if (path === "a.txt") aTxt = content; },
      async writeFileBytes(path: string, bytes: Uint8Array) { writes.push({ op: "writeFileBytes", path, bytes: bytes.length }); },
      async deleteFile(path: string) { if (path === "dir") throw new Error(`EISDIR: illegal operation on a directory, unlink '${path}'`); writes.push({ op: "deleteFile", path }); },
      async deleteDirectory(path: string, options: { recursive: boolean }) { if (!options.recursive) throw new Error("ENOTEMPTY"); writes.push({ op: "deleteDirectory", path }); },
      async moveFile(from: string, to: string, options: { overwrite?: boolean }) { writes.push({ op: "moveFile", from, to, overwrite: options.overwrite === true }); },
      async listFiles() { return ["a.txt"]; }
    };
    const context = { runId: "r", traceId: "t", sessionId: "s", agent: spec([]), sandbox, remember: async () => undefined, learn: async () => undefined } as unknown as ToolExecutionContext;
    return { context, runs, writes };
  };
}
