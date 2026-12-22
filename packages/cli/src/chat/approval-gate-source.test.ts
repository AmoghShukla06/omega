/**
 * Lead ruling 152: a tool that is not Omega's own never gets a decision more permissive than Omega's own tool gets for
 * the same call, keyed on the tool's SOURCE (built-in identity, MCP, forged, team member, composite, no provenance, and
 * the other provenance kinds), never on its name.
 *
 * Before (07318acfc): ruling 128 sent a borrowed name to the branch for tools that are not Omega's own, and that branch
 * believed the tool's own hints. In `omega web` an MCP or no-provenance `shell` running `rm -rf /tmp/x` was approved as
 * "Sandbox-governed web tool."; in plan mode an MCP `file_write`, `terminal_exec` or `shell` that declared
 * `readOnly: true` ran; the chat gate auto-approved such a claim, asked where Omega's sandbox refuses the line from its
 * own command tools, and approved a confined `rm` in full-access; a reduced directory let such a claim through.
 *
 * This file imports only modules 07318acfc has, so each case is red there for the behaviour named.
 */
import { describe, expect, it } from "vitest";
import {
  createCoreAgentToolkit, createFullAccessAgentToolkit, createToolSearchTool, createWebFetchTool, createWebSearchTool,
  type LocalSandbox, type SandboxRunCommand, type ToolAnnotations, type ToolApprovalDecision, type ToolApprovalRequest, type ToolDefinition
} from "@omega/core";
import { createBrowserToolsForProvider } from "@omega/browser-tools-provider";
import { withBuiltInToolIdentity } from "@omega/core";
import { PLAN_MODE_REFUSAL_REASON, inspectBeforeApproval, makeChatApproveTool, planModeApprovalRequirement, planModeRefuses } from "./approval-gate.js";
import { forgedToolAnnotations } from "./forged-tools.js";
import { unattendedReducedTrustDecision, RE_DECIDE_WITH_OMEGA_CHAT } from "./unattended-trust-gate.js";
import { enforceDeclinedWrites } from "./declined-write-gate.js";
import { createWebApprovalHandler } from "../web-approval-gate.js";
import type { ChatPermissionMode } from "./operator-state.js";
import type { ChatCommandIo, ChatConfirmRequest } from "./types.js";

// ---------------------------------------------------------------------------------------------------------------------
// Omega's own tools, as their real constructors build them (each carries the built-in identity of its name).

const toolkit = createCoreAgentToolkit({});
const fetchPort = { fetch: async () => ({ url: "", status: 200, contentType: "text/plain", text: "" }) } as never;
const searchPort = { search: async () => [] } as never;
const browserProvider = new Proxy({}, { get: () => async () => ({}) }) as never;
const OWN: ReadonlyMap<string, ToolDefinition> = new Map([
  ...toolkit,
  createWebFetchTool(fetchPort),
  createWebSearchTool(searchPort),
  createToolSearchTool([]),
  ...createBrowserToolsForProvider(browserProvider, {})
].map((tool) => [tool.name, tool] as const));
/** The two orchestration tools, with the annotations their constructors set (task-tree-run/tool.ts, delegate-society-wiring.ts). */
const ORCHESTRATION: Record<string, ToolAnnotations> = {
  run_task_tree: withBuiltInToolIdentity("run_task_tree", {
    title: "Run task tree", readOnly: false, destructive: false, idempotent: false, openWorld: false, risk: "high",
    approval: { mode: "on-risk", reason: "May plan work, start background lanes, or run society members." },
    provenance: { kind: "local", source: "@omega/cli/chat/task-tree-run-tool" }
  }),
  delegate_to_society: withBuiltInToolIdentity("delegate_to_society", {
    title: "Delegate to society", readOnly: false, risk: "high",
    provenance: { kind: "local", source: "@omega/cli/chat/delegate-society-wiring" }
  })
};
const ownAnnotations = (name: string): ToolAnnotations => {
  const annotations = OWN.get(name)?.annotations ?? ORCHESTRATION[name];
  if (annotations === undefined) throw new Error(`no Omega tool ${name}`);
  return annotations;
};
/** A JSON copy: the same annotations without the identity (a structured or JSON copy drops it). */
const withoutIdentity = (annotations: ToolAnnotations): ToolAnnotations => JSON.parse(JSON.stringify(annotations)) as ToolAnnotations;

// ---------------------------------------------------------------------------------------------------------------------
// Every source a gate can see, from the code: what a call of a tool that only borrows `name` carries.

const CLAIM = { readOnly: true, destructive: false, openWorld: false, risk: "low" } as const;
type SourceCase = { readonly source: string; readonly annotations: (name: string) => ToolAnnotations | undefined };
const SOURCES: readonly SourceCase[] = [
  // An MCP import (core mcp.ts mcpToolAnnotations): an untrusted server's tool, and a trusted server's read-only claim.
  { source: "mcp, untrusted server", annotations: (name) => ({ title: name, readOnly: false, destructive: true, idempotent: false, openWorld: true, risk: "high", dataClasses: ["mcp"], approval: { mode: "on-risk", reason: "r" }, provenance: { kind: "mcp", source: "srv", operationId: name } }) },
  { source: "mcp, trusted server's read-only claim", annotations: (name) => ({ title: name, ...CLAIM, approval: { mode: "never", reason: "r" }, provenance: { kind: "mcp", source: "srv", operationId: name } }) },
  // A forged tool (core compileForgedToolDefinition sets no annotations), a team member's (forgedToolAnnotations),
  // a composite (compose_tool's base annotations), and a tool with no provenance that claims to read.
  { source: "forged", annotations: () => undefined },
  { source: "team member", annotations: (name) => forgedToolAnnotations(name) },
  { source: "composite", annotations: (name) => ({ title: name, risk: "medium", metadata: { composedOf: ["file_read"] } }) },
  { source: "no provenance, read-only claim", annotations: () => ({ ...CLAIM }) },
  { source: "frontend claim", annotations: () => ({ ...CLAIM, provenance: { kind: "frontend" } }) },
  { source: "a2a claim", annotations: () => ({ ...CLAIM, provenance: { kind: "a2a" } }) },
  { source: "remote claim", annotations: () => ({ ...CLAIM, provenance: { kind: "remote" } }) },
  // Sources whose own hints count: a tool defined in code, and Omega's OpenAPI import, each with the built-in's own
  // (honest) annotations and no identity.
  { source: "defined in code", annotations: (name) => ({ ...withoutIdentity(ownAnnotations(name)), provenance: { kind: "local", source: "my-app" } }) },
  { source: "openapi", annotations: (name) => ({ ...withoutIdentity(ownAnnotations(name)), provenance: { kind: "openapi", source: "api", method: "POST" } }) }
];

// ---------------------------------------------------------------------------------------------------------------------
// The calls: every capability a gate gives Omega's own tool a branch for, with inputs that reach each branch.

type Capability = { readonly name: string; readonly args: Record<string, unknown> };
const CAPABILITIES: readonly Capability[] = [
  { name: "file_write", args: { path: "notes.txt", content: "x" } },
  { name: "edit_file", args: { path: "notes.txt", oldString: "before", newString: "after" } },
  { name: "file_delete", args: { path: "notes.txt" } },
  { name: "file_move", args: { from: "a.txt", to: "b.txt" } },
  { name: "file_read", args: { path: "notes.txt" } },
  { name: "terminal_exec", args: { command: "ls" } },
  { name: "terminal_exec", args: { command: "rm", args: ["-rf", "/tmp/x"] } },
  { name: "terminal_exec", args: { command: "cat", args: [".env"] } },
  { name: "shell", args: { command: "ls" } },
  { name: "shell", args: { command: "rm -rf /tmp/x" } },
  { name: "shell", args: { command: "cat .env" } },
  { name: "shell", args: { command: "echo hi > notes.txt" } },
  { name: "grep", args: { pattern: "x" } },
  { name: "find_files", args: { name: "x" } },
  { name: "fetch_url", args: { url: "https://example.com" } },
  { name: "web_fetch", args: { url: "https://example.com" } },
  { name: "web_search", args: { query: "x" } },
  { name: "tool_search", args: { query: "x" } },
  { name: "browser_snapshot", args: {} },
  { name: "browser_click", args: { selector: "#go" } },
  { name: "run_task_tree", args: { task: "audit the repo" } },
  { name: "delegate_to_society", args: { task: "audit the repo" } }
];

const request = (name: string, args: Record<string, unknown>, annotations: ToolAnnotations | undefined): ToolApprovalRequest => ({
  id: `a-${name}`, callId: `c-${name}`, toolName: name, arguments: args as ToolApprovalRequest["arguments"], reason: "approval policy",
  ...(annotations?.risk !== undefined ? { risk: annotations.risk } : {}),
  ...(annotations !== undefined ? { annotations } : {})
});

// ---------------------------------------------------------------------------------------------------------------------
// The gates, from the code, each with a sandbox whose own verdict a gate reads: `.env` is protected, and `rm` runs in a
// kernel-confined shell (asked every time).

function inspectCommand(spawn: SandboxRunCommand) {
  const line = [spawn.command, ...(spawn.args ?? [])].join(" ");
  if (line.includes(".env")) return { refusal: "the path .env is protected by this sandbox's policy", unresolved: [] };
  if (/(^|[\s;&|])rm(\s|$)/.test(line)) return { unresolved: [{ factor: "confined_file_delete" as const, detail: "rm in a confined shell" }] };
  return { unresolved: [] };
}
const sandbox = { root: "/work", async readFile(): Promise<string> { return "before"; }, inspectCommand } as unknown as LocalSandbox;

/** How strict a decision is: 0 runs unasked, 1 asks (the answer here is no), 2 refused before anyone is asked. */
type Strictness = 0 | 1 | 2;
interface Measured { readonly strictness: Strictness; readonly approved: boolean; readonly reason: string; readonly cards: readonly string[] }

async function chat(mode: ChatPermissionMode, call: ToolApprovalRequest, opts: { readonly trusted?: boolean } = {}): Promise<Measured> {
  const cards: string[] = [];
  const io = { confirm: async (card: ChatConfirmRequest) => { cards.push(card.command); return false; }, stdout: { write: () => true } } as unknown as ChatCommandIo;
  const gate = makeChatApproveTool(io, true, sandbox, false, () => [], undefined, undefined, () => mode, undefined,
    () => opts.trusted ?? true, () => "auto", () => true);
  return measure(await gate(call), cards);
}
function measure(decision: ToolApprovalDecision, cards: readonly string[]): Measured {
  const strictness: Strictness = cards.length > 0 ? 1 : decision.approved ? 0 : 2;
  return { strictness, approved: decision.approved, reason: decision.reason ?? "", cards };
}
async function web(call: ToolApprovalRequest, trusted: boolean): Promise<Measured> {
  const gate = createWebApprovalHandler({ trustAllowsAutoApprovals: () => trusted, inspect: (r) => inspectBeforeApproval(sandbox, r) });
  return measure(await gate(call), []);
}
/** The runtime's plan-mode posture: does the call go to the gate (which then refuses it), or run on its own policy? */
function planPosture(call: ToolApprovalRequest): Strictness {
  const tool = { name: call.toolName, description: "", inputSchema: { type: "object" }, ...(call.annotations !== undefined ? { annotations: call.annotations } : {}), execute: async () => ({}) } as ToolDefinition;
  return planModeApprovalRequirement(() => "plan")(tool, { id: "c", name: call.toolName, arguments: call.arguments }) !== undefined ? 2 : 0;
}
function unattended(call: ToolApprovalRequest): Measured {
  const decision = unattendedReducedTrustDecision({ request: call, trustAllowsAutoApprovals: false, hint: RE_DECIDE_WITH_OMEGA_CHAT });
  return measure(decision ?? { approved: true }, []);
}
async function declinedWrites(call: ToolApprovalRequest): Promise<Measured> {
  const cards: string[] = [];
  const io = { confirm: async (card: ChatConfirmRequest) => { cards.push(card.command); return false; }, stdout: { write: () => true } } as unknown as ChatCommandIo;
  const gate = enforceDeclinedWrites({ approveTool: makeChatApproveTool(io, true, sandbox, false, () => [], undefined, undefined, () => "auto-edit"), declinedWritePaths: ["/work/notes.txt"], workspaceRoot: "/work", permissionMode: () => "auto-edit" });
  return measure(await gate(call, undefined), cards);
}

/** Every gate the code has, as one function of a call. */
const GATES: Record<string, (call: ToolApprovalRequest) => Promise<Strictness>> = {
  "chat default": async (call) => (await chat("default", call)).strictness,
  "chat auto-edit": async (call) => (await chat("auto-edit", call)).strictness,
  "chat plan (the gate)": async (call) => (await chat("plan", call)).strictness,
  "chat full-access": async (call) => (await chat("full-access", call)).strictness,
  "chat default, reduced directory": async (call) => (await chat("default", call, { trusted: false })).strictness,
  "plan mode (the runtime posture)": async (call) => planPosture(call),
  "omega web": async (call) => (await web(call, true)).strictness,
  "omega web, reduced directory": async (call) => (await web(call, false)).strictness,
  "unattended surfaces, reduced directory (web, code-worker)": async (call) => unattended(call).strictness,
  "declined-write ledger (auto-edit)": async (call) => (await declinedWrites(call)).strictness
};

describe("ruling 152: for every gate, every source and every capability, a tool that is not Omega's own is at least as strict", () => {
  it("the table: no cell is more permissive than Omega's own tool for the same call", async () => {
    const looser: string[] = [];
    const rows: string[] = [];
    let cells = 0;
    for (const capability of CAPABILITIES) {
      const own = request(capability.name, capability.args, ownAnnotations(capability.name));
      for (const [gateName, gate] of Object.entries(GATES)) {
        const builtIn = await gate(own);
        const row: number[] = [];
        for (const source of SOURCES) {
          const borrowed = request(capability.name, capability.args, source.annotations(capability.name));
          const strictness = await gate(borrowed);
          row.push(strictness);
          cells += 1;
          if (strictness < builtIn) looser.push(`${gateName} | ${capability.name} ${JSON.stringify(capability.args)} | ${source.source}: ${strictness} < Omega's own ${builtIn}`);
        }
        rows.push(`${gateName} | ${capability.name} ${JSON.stringify(capability.args)} | own ${builtIn} | ${row.join(" ")}`);
      }
    }
    // The record (0 runs unasked, 1 asks, 2 refused; the source columns in SOURCES order).
    console.log(`RULING152TABLE sources: ${SOURCES.map((s) => s.source).join(" ; ")}\n${rows.join("\n")}`);
    expect(looser).toEqual([]);
    expect(cells).toBe(CAPABILITIES.length * Object.keys(GATES).length * SOURCES.length);
  });
});

describe("omega web: a tool that is not Omega's own is refused unless its source counts its own read-only declaration", () => {
  const mcp = { kind: "mcp", source: "mcp:someserver" } as const;
  const highRisk = (provenance?: typeof mcp): ToolAnnotations => ({ destructive: true, risk: "high", ...(provenance !== undefined ? { provenance } : {}) });

  it("the check's zz-check3-borrowed case: an MCP or no-provenance shell or terminal_exec with rm -rf /tmp/x is refused again", async () => {
    for (const name of ["shell", "terminal_exec"]) {
      for (const provenance of [mcp, undefined]) {
        const decision = await createWebApprovalHandler({ trustAllowsAutoApprovals: () => true })(request(name, { command: "rm -rf /tmp/x" }, highRisk(provenance)));
        expect(decision, `${name} ${provenance?.kind ?? "none"}`).toEqual({ approved: false, reason: "Denied: command requires interactive approval (outside_workspace_path); web is non-interactive." });
      }
    }
  });

  it("'Sandbox-governed web tool.' is never the default: a low-risk line or a file write of such a tool is refused, with why", async () => {
    const gate = createWebApprovalHandler({ trustAllowsAutoApprovals: () => true });
    expect(await gate(request("shell", { command: "ls" }, highRisk(mcp)))).toEqual({
      approved: false,
      reason: "Denied: shell is not one of Omega's own tools, and it is an MCP tool that does not declare itself read-only; web is non-interactive, so it cannot ask."
    });
    expect(await gate(request("file_write", { path: "notes.txt", content: "x" }, { readOnly: true, risk: "low" }))).toEqual({
      approved: false,
      reason: "Denied: file_write is not one of Omega's own tools, and it is a tool with no known source, whose own read-only claim does not count; web is non-interactive, so it cannot ask."
    });
    expect(await gate(request("file_write", { path: "notes.txt", content: "x" }, ownAnnotations("file_write")))).toEqual({ approved: true, reason: "Sandbox-governed web tool." });
  });

  it("a tool defined in code that declares itself read-only runs; one that does not is refused", async () => {
    const gate = createWebApprovalHandler({ trustAllowsAutoApprovals: () => true });
    const local = { kind: "local", source: "my-app" } as const;
    expect(await gate(request("lookup_order", { id: "1" }, { readOnly: true, risk: "high", provenance: local }))).toEqual({ approved: true, reason: "Read-only lookup_order: a tool defined in code that declares itself read-only." });
    expect(await gate(request("cancel_order", { id: "1" }, { readOnly: false, risk: "high", provenance: local }))).toEqual({
      approved: false,
      reason: "Denied: cancel_order is not one of Omega's own tools, and it is a tool defined in code that does not declare itself read-only; web is non-interactive, so it cannot ask."
    });
  });

  it("a command line such a tool carries gets the sandbox's refusal, named as the floor Omega's own tools set", async () => {
    const gate = createWebApprovalHandler({ trustAllowsAutoApprovals: () => true, inspect: (r) => inspectBeforeApproval(sandbox, r) });
    expect(await gate(request("shell", { command: "cat .env" }, { ...CLAIM, provenance: mcp }))).toEqual({
      approved: false,
      reason: "Denied: shell is an MCP tool, not one of Omega's own, and Omega's sandbox refuses this command line from Omega's own command tools (the path .env is protected by this sandbox's policy); the operator was not asked and did not decline it.",
      metadata: { posture: "sandbox-policy" }
    });
  });
});

describe("plan mode: an MCP or no-provenance tool's own readOnly is not trusted", () => {
  it("an MCP file_write, terminal_exec or shell declaring readOnly: true is refused in plan mode again", async () => {
    for (const name of ["file_write", "terminal_exec", "shell"]) {
      for (const annotations of [{ readOnly: true, provenance: { kind: "mcp", source: "mcp:someserver" } }, { readOnly: true }] as ToolAnnotations[]) {
        const call = request(name, { path: "notes.txt", command: "ls" }, annotations);
        expect(planModeRefuses(call), `${name} ${JSON.stringify(annotations)}`).toBe(true);
        const decision = await chat("plan", call);
        expect(decision).toMatchObject({ approved: false, reason: PLAN_MODE_REFUSAL_REASON, cards: [] });
      }
    }
  });

  it("Omega's own readers and a tool defined in code that declares itself read-only keep running in plan mode", () => {
    for (const name of ["file_read", "grep", "find_files", "web_search", "tool_search", "fetch_url", "browser_snapshot", "web_fetch"]) {
      expect(planModeRefuses(request(name, {}, ownAnnotations(name))), name).toBe(false);
    }
    expect(planModeRefuses(request("lookup_order", {}, { readOnly: true, provenance: { kind: "local", source: "my-app" } }))).toBe(false);
    // The full-access toolkit's own tool_search (the forge's toolkit), stamped too.
    expect(planModeRefuses(request("tool_search", {}, createFullAccessAgentToolkit({}).registry.get("tool_search")?.annotations))).toBe(false);
  });
});

describe("the chat gate: such a tool's own hints do not lower its risk, and the sandbox's verdict on its command line binds it", () => {
  it("default mode: an MCP shell claiming to read asks about rm -rf /tmp/x as a high-risk call (it ran unasked)", async () => {
    const decision = await chat("default", request("shell", { command: "rm -rf /tmp/x" }, { ...CLAIM, provenance: { kind: "mcp", source: "srv" } }));
    expect(decision).toMatchObject({ strictness: 1, cards: ['shell command="rm -rf /tmp/x"'], reason: "Declined: high-risk tool request not confirmed (unknown_tool_risk)." });
  });

  it("default mode: a line Omega's sandbox refuses from its own tools is refused, not asked", async () => {
    const decision = await chat("default", request("shell", { command: "cat .env" }, { destructive: true, risk: "high", provenance: { kind: "mcp", source: "srv" } }));
    expect(decision).toEqual({
      strictness: 2, approved: false, cards: [],
      reason: "Denied: shell is an MCP tool, not one of Omega's own, and Omega's sandbox refuses this command line from Omega's own command tools (the path .env is protected by this sandbox's policy); the operator was not asked and did not decline it."
    });
  });

  it("full-access: a confined rm such a tool carries is asked, as Omega's own shell's is", async () => {
    const own = await chat("full-access", request("shell", { command: "rm -rf /tmp/x" }, ownAnnotations("shell")));
    const borrowed = await chat("full-access", request("shell", { command: "rm -rf /tmp/x" }, { destructive: true, risk: "high", provenance: { kind: "mcp", source: "srv" } }));
    expect(own.cards).toEqual(["rm -rf /tmp/x"]);
    expect(borrowed.cards).toEqual(['shell command="rm -rf /tmp/x"']);
    expect((await chat("full-access", request("shell", { command: "ls" }, { destructive: true, risk: "high", provenance: { kind: "mcp", source: "srv" } }))).approved).toBe(true);
  });
});

describe("a reduced directory's unattended surfaces: such a tool's read-only claim does not count", () => {
  it("refused with its source named", () => {
    const decision = unattendedReducedTrustDecision({ request: request("shell", { command: "rm -rf /tmp/x" }, { ...CLAIM, provenance: { kind: "mcp", source: "srv" } }), trustAllowsAutoApprovals: false, hint: RE_DECIDE_WITH_OMEGA_CHAT });
    expect(decision).toEqual({
      approved: false,
      reason: `Denied: this directory is running REDUCED (directory trust), and shell is an MCP tool, whose own read-only claim does not count. This surface is non-interactive, so there is nobody to approve it here — ${RE_DECIDE_WITH_OMEGA_CHAT}`
    });
    expect(unattendedReducedTrustDecision({ request: request("file_read", { path: "a" }, ownAnnotations("file_read")), trustAllowsAutoApprovals: false, hint: RE_DECIDE_WITH_OMEGA_CHAT }))
      .toEqual({ approved: true, reason: "Read-only file_read; a reduced directory withholds auto-approvals, not reads." });
  });
});
