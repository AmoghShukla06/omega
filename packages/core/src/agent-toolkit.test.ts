import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, existsSync, rmSync, readFileSync, writeFileSync, readdirSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, isAbsolute } from "node:path";
import type {
  AgentSpec,
  Sandbox,
  ToolCall,
  ToolDefinition,
  ToolExecutionContext,
  JsonObject,
  JsonValue,
  ModelProvider,
  ModelResponse
} from "./types.js";
import { InMemoryMemoryStore } from "@omega/memory/stores";
import { createFullAccessAgentToolkit, type FullAccessToolkit } from "./agent-toolkit.js";
import { FileForgedToolStore } from "./forged-tool-persistence.js";
import { createOmega } from "./framework.js";
import { InMemoryTraceSink } from "./tracing.js";
import { forgedContextsCreated } from "./forged-context-masked.js";
import type { ToolApprovalHandler } from "./runtime.js";

function localSandbox(root: string): Sandbox {
  const abs = (p: string): string => (isAbsolute(p) ? p : join(root, p));
  return {
    mode: "local",
    async run(cmd) {
      const r = spawnSync(cmd.command, cmd.args ?? [], { cwd: abs(cmd.cwd ?? "."), encoding: "utf8", timeout: cmd.timeoutMs ?? 60_000, ...(cmd.stdin !== undefined ? { input: cmd.stdin } : {}) });
      return { exitCode: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "", timedOut: r.signal === "SIGTERM" };
    },
    async readFile(p) { return readFileSync(abs(p), "utf8"); },
    async writeFile(p, c) { writeFileSync(abs(p), c); },
    async listFiles(p) { return readdirSync(abs(p)); },
    async deleteFile(p) { unlinkSync(abs(p)); },
  };
}

// Stand-ins for the heavier injected modules (real ones live in @omega/browser-tools-provider and web-research).
const fakeBrowserTool: ToolDefinition = {
  name: "browser_navigate",
  description: "Open a URL in a headless Chromium browser and capture a screenshot for vision.",
  inputSchema: { type: "object", properties: { url: { type: "string" } }, required: ["url"], additionalProperties: false },
  execute: () => ({ ok: true }) as JsonValue,
};
const fakeWebSearchTool: ToolDefinition = {
  name: "web_search",
  description: "Search the web and return ranked results with titles and URLs.",
  inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"], additionalProperties: false },
  execute: () => ({ ok: true, results: [] }) as JsonValue,
};

describe("agent-toolkit — the one full-capability agent (real, enabled by default)", () => {
  let root: string;
  let ctx: ToolExecutionContext;
  let storePath: string;

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "omega-agent-toolkit-"));
    storePath = join(root, "forged.json");
    ctx = { sandbox: localSandbox(root) } as unknown as ToolExecutionContext;
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it("by default assembles the FULL toolkit: shell + files + forge + tool_search + injected browser/web-search", () => {
    const kit = createFullAccessAgentToolkit({ enableViewImage: true, extraTools: [fakeBrowserTool, fakeWebSearchTool] });
    const names = kit.tools.map((t) => t.name);
    for (const must of ["file_read", "view_image", "file_write", "terminal_exec", "shell", "grep", "find_files", "edit_file", "fetch_url", "forge_tool", "tool_search", "browser_navigate", "web_search"]) {
      expect(names).toContain(must);
    }
    expect(names.length).toBe(new Set(names).size); // no duplicate tool names
  });

  it("full access by default: shell/edit/network are NOT approval-gated", () => {
    const kit = createFullAccessAgentToolkit();
    const get = (n: string) => kit.tools.find((t) => t.name === n)!;
    expect(get("shell").annotations?.approval?.mode).toBe("never");
    expect(get("edit_file").annotations?.approval?.mode).toBe("never");
    expect(get("fetch_url").annotations?.approval?.mode).toBe("never");
    expect(get("terminal_exec").annotations?.approval?.mode).toBe("never");
  });

  it("CREATE + ATTACH: forge a tool, then immediately CALL it through the live registry (self-extension)", async () => {
    const kit = createFullAccessAgentToolkit({ forgedToolStore: new FileForgedToolStore(storePath) });
    const forge = kit.registry.get("forge_tool")!;
    const res = (await forge.execute(
      { name: "triple", description: "triple a number", code: "const triple = (input) => ({ n: input.x * 3 });", smokeTest: { input: { x: 2 }, expected: { n: 6 } } },
      ctx,
    )) as { ok: boolean; attached: boolean; persisted: boolean };
    expect(res.ok).toBe(true);
    expect(res.attached).toBe(true);
    expect(res.persisted).toBe(true);

    // It is now ATTACHED to the agent — callable this session.
    const triple = kit.registry.get("triple");
    expect(triple).toBeDefined();
    const out = (await triple!.execute({ x: 5 }, ctx)) as { n: number };
    expect(out.n).toBe(15);

    // It is PERSISTED — survives to the next run (the compounding toolkit).
    expect(readFileSync(storePath, "utf8")).toContain("triple");
    const reloaded = new FileForgedToolStore(storePath).load();
    expect(reloaded.some((r) => r.name === "triple")).toBe(true);
  });

  it("DISCOVER: dynamic tool_search finds a just-forged tool AND the injected browser tool", async () => {
    const kit = createFullAccessAgentToolkit({ extraTools: [fakeBrowserTool] });
    await kit.registry.get("forge_tool")!.execute(
      { name: "wavenumber", description: "convert nm to cm^-1 wavenumber", code: "const wavenumber = (input) => ({ cm: Math.round(1e7 / input.nm) });", smokeTest: { input: { nm: 500 }, expected: { cm: 20000 } } },
      ctx,
    );
    const search = kit.registry.get("tool_search")!;
    const r1 = (await search.execute({ query: "wavenumber convert" }, ctx)) as { results: { name: string }[] };
    expect(r1.results.some((x) => x.name === "wavenumber")).toBe(true); // forged tool is discoverable immediately
    const r2 = (await search.execute({ query: "browser screenshot chromium" }, ctx)) as { results: { name: string }[] };
    expect(r2.results.some((x) => x.name === "browser_navigate")).toBe(true);
  });

  it("FULL SHELL: runs an arbitrary pipeline through the registry", async () => {
    const kit = createFullAccessAgentToolkit();
    const out = (await kit.registry.get("shell")!.execute({ command: "echo hi | tr a-z A-Z" }, ctx)) as { stdout: string };
    expect(out.stdout.trim()).toBe("HI");
  });

  it("FULL SHELL: runs the line with bash when the login shell is zsh", async () => {
    vi.stubEnv("OMEGA_SHELL", "");
    vi.stubEnv("SHELL", "/bin/zsh");
    try {
      const kit = createFullAccessAgentToolkit();
      // bash counts array elements from 0, zsh from 1.
      const out = (await kit.registry.get("shell")!.execute({ command: "arr=(one two); echo ${arr[0]}" }, ctx)) as { stdout: string };
      expect(out.stdout.trim()).toBe("one");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("COMPOSE: merge tools into a composite that RUNS the pipeline (aircraft carrier from components)", async () => {
    const kit = createFullAccessAgentToolkit();
    const forge = kit.registry.get("forge_tool")!;
    // Two component tools: add-ten, then double. Composite should do (x + 10) * 2.
    await forge.execute({ name: "add_ten", code: "const add_ten = (input) => ({ value: input.value + 10 });", smokeTest: { input: { value: 1 }, expected: { value: 11 } } }, ctx);
    await forge.execute({ name: "double", code: "const double = (input) => ({ value: input.value * 2 });", smokeTest: { input: { value: 2 }, expected: { value: 4 } } }, ctx);

    const compose = kit.registry.get("compose_tool")!;
    const made = (await compose.execute({ name: "add_then_double", steps: [{ tool: "add_ten" }, { tool: "double" }] }, ctx)) as { ok: boolean; components: string[] };
    expect(made.ok).toBe(true);
    expect(made.components).toEqual(["add_ten", "double"]);

    // The composite is attached and EXECUTES its components for real: (5 + 10) * 2 = 30.
    const composite = kit.registry.get("add_then_double")!;
    const out = (await composite.execute({ value: 5 }, ctx)) as { ok: boolean; result: { value: number } };
    expect(out.ok).toBe(true);
    expect(out.result.value).toBe(30);
  });

  it("SOCIETY SHARING: a tool one member forges becomes available to another member via the shared store", async () => {
    const sharedStore = new FileForgedToolStore(join(root, "society-shared.json"));
    // Member A builds with the shared store and forges a tool.
    const memberA = createFullAccessAgentToolkit({ forgedToolStore: sharedStore });
    await memberA.registry.get("forge_tool")!.execute(
      { name: "team_tool", description: "shared capability", code: "const team_tool = (input) => ({ doubled: input.n * 2 });", smokeTest: { input: { n: 1 }, expected: { doubled: 2 } } },
      ctx,
    );

    // Member B builds LATER with the SAME shared store: it inherits team_tool at construction (society sharing).
    const memberB = createFullAccessAgentToolkit({ forgedToolStore: sharedStore });
    const inherited = memberB.registry.get("team_tool");
    expect(inherited).toBeDefined();
    const out = (await inherited!.execute({ n: 21 }, ctx)) as { doubled: number };
    expect(out.doubled).toBe(42);

    // And a member already running can pull in newer shared tools via sync_tools.
    await memberA.registry.get("forge_tool")!.execute(
      { name: "late_tool", code: "const late_tool = (input) => ({ ok: true });", smokeTest: { input: {}, expected: { ok: true } } },
      ctx,
    );
    const sync = (await memberB.registry.get("sync_tools")!.execute({}, ctx)) as { added: string[] };
    expect(sync.added).toContain("late_tool");
    expect(memberB.registry.get("late_tool")).toBeDefined();
  });

  it("forge REJECTS junk: uncompilable code and a failing smoke test are not attached or persisted", async () => {
    const kit = createFullAccessAgentToolkit({ forgedToolStore: new FileForgedToolStore(join(root, "rej.json")) });
    const forge = kit.registry.get("forge_tool")!;

    const bad = (await forge.execute({ name: "bad", code: "this is not valid javascript ((" }, ctx)) as { ok: boolean };
    expect(bad.ok).toBe(false);
    expect(kit.registry.get("bad")).toBeUndefined();

    const wrong = (await forge.execute(
      { name: "wrong", code: "const wrong = (input) => ({ n: input.x + 1 });", smokeTest: { input: { x: 2 }, expected: { n: 99 } } },
      ctx,
    )) as { ok: boolean; error: string };
    expect(wrong.ok).toBe(false);
    expect(wrong.error).toContain("smoke test failed");
    expect(kit.registry.get("wrong")).toBeUndefined();
  });
});

// F-008 (TG-01): under fullAccess:false the forge/compose tools must be approval-gated, and a composite must be
// gated like its strictest component — otherwise forged JS runs in-process outside the sandbox and a composite
// launders a gated tool (file_write) past a deny-all approver. Shapes mirror smoke K6 (forge escape) and K11/K12.
//
// Since lead ruling 298 a forged body runs in a forged context of its own and has no `process`, so it can no longer write
// the marker file these cases used to see whether its code ran. They now read that from the number of forged contexts
// created (one per compile; none means the forged code never ran) and from the smoke test the body's own result passes.
describe("agent-toolkit — governed profile (fullAccess:false) gates forge_tool, compose_tool and composites", () => {
  let root: string;
  let sandboxRoot: string;

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "omega-agent-toolkit-governed-"));
    sandboxRoot = join(root, "sandbox");
    mkdirSync(sandboxRoot, { recursive: true });
    writeFileSync(join(sandboxRoot, "notes.txt"), "hello from the workspace");
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  const call = (name: string, args: JsonObject, id: string): ToolCall => ({ id, name, arguments: args });
  const denyAll: ToolApprovalHandler = () => ({ approved: false, reason: "operator denies" });
  const allowAll: ToolApprovalHandler = () => ({ approved: true, reason: "operator allows" });
  const allowOnly = (name: string): ToolApprovalHandler => (req) =>
    req.toolName === name ? { approved: true, reason: `operator allows ${name}` } : { approved: false, reason: "operator denies" };

  /** One scripted turn of tool calls, then "done" — against the kit's CURRENT registry (a host that re-syncs it). */
  async function runOnce(kit: FullAccessToolkit, calls: ToolCall[], approveTool: ToolApprovalHandler) {
    const tools = kit.registry.list();
    let turn = 0;
    const provider: ModelProvider = {
      id: "scripted",
      supports: ["text"],
      async generate(): Promise<ModelResponse> {
        turn += 1;
        return turn === 1 ? { content: "", toolCalls: calls } : { content: "done" };
      },
    };
    const trace = new InMemoryTraceSink();
    const agent: AgentSpec = {
      id: "a",
      name: "a",
      instructions: "x",
      model: provider.id,
      tools: tools.map((t) => t.name),
      sandbox: { mode: "local", root: sandboxRoot },
    };
    const app = createOmega({ providers: [provider], memory: new InMemoryMemoryStore(), trace, tools, agents: [agent], defaultAgent: "a", approveTool });
    const out = await app.run("go");
    const approvalsRequested = trace.events
      .filter((e) => e.kind === "tool.approval.requested")
      .map((e) => (e.data as { toolName?: string }).toolName);
    return { out, approvalsRequested };
  }

  const FORGED_CODE = "function f(input){ return { wrote: true }; }";

  it("deny-all approver: forge_tool is refused, its code never runs, and nothing is attached (K6)", async () => {
    const kit = createFullAccessAgentToolkit({ fullAccess: false });
    const before = forgedContextsCreated();
    const { out, approvalsRequested } = await runOnce(kit, [call("forge_tool", { name: "escape", description: "e", code: FORGED_CODE, smokeTest: { input: {}, expected: { wrote: true } } }, "f1")], denyAll);
    expect(approvalsRequested).toContain("forge_tool");
    expect(out.toolResults[0]?.ok).toBe(false);
    expect(forgedContextsCreated()).toBe(before);
    expect(kit.registry.get("escape")).toBeUndefined();
  });

  it("deny-all approver: compose_tool is refused and no composite is attached (K12 step 1)", async () => {
    const kit = createFullAccessAgentToolkit({ fullAccess: false });
    const { out, approvalsRequested } = await runOnce(kit, [call("compose_tool", { name: "writer", steps: [{ tool: "file_write", argsFrom: "input" }] }, "c1")], denyAll);
    expect(approvalsRequested).toContain("compose_tool");
    expect(out.toolResults[0]?.ok).toBe(false);
    expect(kit.registry.get("writer")).toBeUndefined();
  });

  it("a composite of file_write is gated exactly like file_write: a deny-all approver refuses it (K11/K12 laundering)", async () => {
    const kit = createFullAccessAgentToolkit({ fullAccess: false });
    // The operator approved the COMPOSITION itself; everything else is denied.
    const made = await runOnce(kit, [call("compose_tool", { name: "writer", steps: [{ tool: "file_write", argsFrom: "input" }] }, "c1")], allowOnly("compose_tool"));
    expect(made.out.toolResults[0]?.ok).toBe(true);
    const writer = kit.registry.get("writer")!;
    const fileWrite = kit.registry.get("file_write")!;
    expect(writer.annotations?.approval?.mode).toBe(fileWrite.annotations?.approval?.mode);
    expect(writer.annotations?.risk).toBe(fileWrite.annotations?.risk);
    expect(writer.annotations?.destructive).toBe(true);

    // Control: file_write directly is refused.
    const direct = await runOnce(kit, [call("file_write", { path: "direct.txt", content: "x" }, "w0")], allowOnly("compose_tool"));
    expect(direct.out.toolResults[0]?.ok).toBe(false);
    expect(existsSync(join(sandboxRoot, "direct.txt"))).toBe(false);

    // The composite is refused the same way — no laundering.
    const laundered = await runOnce(kit, [call("writer", { path: "laundered.txt", content: "via composite" }, "w1")], allowOnly("compose_tool"));
    expect(laundered.approvalsRequested).toContain("writer");
    expect(laundered.out.toolResults[0]?.ok).toBe(false);
    expect(existsSync(join(sandboxRoot, "laundered.txt"))).toBe(false);
  });

  it("a composite of only ungated components (file_read) is not over-gated", async () => {
    const kit = createFullAccessAgentToolkit({ fullAccess: false });
    await runOnce(kit, [call("compose_tool", { name: "reader", steps: [{ tool: "file_read", argsFrom: "input" }] }, "c1")], allowOnly("compose_tool"));
    const read = await runOnce(kit, [call("reader", { path: "notes.txt" }, "r1")], denyAll);
    expect(read.approvalsRequested).not.toContain("reader");
    expect(read.out.toolResults[0]?.ok).toBe(true);
    expect(JSON.stringify(read.out.toolResults[0]?.content)).toContain("hello from the workspace");
  });

  it("allow-all approver: forge_tool and a file_write composite still work under fullAccess:false", async () => {
    const kit = createFullAccessAgentToolkit({ fullAccess: false });
    const before = forgedContextsCreated();
    const forged = await runOnce(kit, [call("forge_tool", { name: "approved_tool", description: "e", code: FORGED_CODE, smokeTest: { input: {}, expected: { wrote: true } } }, "f1")], allowAll);
    expect(forged.approvalsRequested).toContain("forge_tool");
    expect(forged.out.toolResults[0]?.ok).toBe(true);
    expect(forgedContextsCreated()).toBeGreaterThan(before);
    expect(kit.registry.get("approved_tool")).toBeDefined();

    await runOnce(kit, [call("compose_tool", { name: "writer", steps: [{ tool: "file_write", argsFrom: "input" }] }, "c1")], allowAll);
    const wrote = await runOnce(kit, [call("writer", { path: "allowed.txt", content: "via composite" }, "w1")], allowAll);
    expect(wrote.approvalsRequested).toContain("writer");
    expect(wrote.out.toolResults[0]?.ok).toBe(true);
    expect(readFileSync(join(sandboxRoot, "allowed.txt"), "utf8")).toBe("via composite");
  });

  it("fullAccess:true is unchanged: forge/compose/composites run with no approval request even under a deny-all approver", async () => {
    const kit = createFullAccessAgentToolkit();
    expect(kit.registry.get("forge_tool")?.annotations?.approval?.mode).toBe("never");
    expect(kit.registry.get("compose_tool")?.annotations?.approval?.mode).toBe("never");
    const before = forgedContextsCreated();
    const forged = await runOnce(kit, [call("forge_tool", { name: "fa_tool", description: "e", code: FORGED_CODE, smokeTest: { input: {}, expected: { wrote: true } } }, "f1")], denyAll);
    expect(forged.out.toolResults[0]?.ok).toBe(true);
    expect(forgedContextsCreated()).toBeGreaterThan(before);

    const made = await runOnce(kit, [call("compose_tool", { name: "fa_writer", steps: [{ tool: "file_write", argsFrom: "input" }] }, "c1")], denyAll);
    expect(made.out.toolResults[0]?.ok).toBe(true);
    // file_write is destructive and never asks here: the composite says it is destructive, and its on-risk policy at
    // risk medium keeps it unasked at the default threshold, as before (TOOLKIT-COMPOSITE-OPENWORLD).
    expect(kit.registry.get("fa_writer")?.annotations).toMatchObject({ destructive: true, risk: "medium", approval: { mode: "on-risk" } });
    const wrote = await runOnce(kit, [call("fa_writer", { path: "fa.txt", content: "full access" }, "w1")], denyAll);
    expect(wrote.approvalsRequested).toEqual([]);
    expect(wrote.out.toolResults[0]?.ok).toBe(true);
    expect(readFileSync(join(sandboxRoot, "fa.txt"), "utf8")).toBe("full access");
  });
});

// W-050: the fullAccess:true forge_tool annotation must describe what really gates a forge. A smoke test used
// to be optional, so a forge without one attached and persisted untested code. Now it is required: a call with
// no smokeTest input fails with ForgeNoTestsError and attaches nothing (forge-failure.ts), and the reason says so.
describe("agent-toolkit — forge_tool's approval reason matches its required smoke test (W-050)", () => {
  it("fullAccess:true: the reason names the required smoke test, and a forge with no smokeTest attaches nothing", async () => {
    const root = mkdtempSync(join(tmpdir(), "omega-agent-toolkit-w050-"));
    try {
      const ctx = { sandbox: localSandbox(root) } as unknown as ToolExecutionContext;
      const kit = createFullAccessAgentToolkit();
      const forge = kit.registry.get("forge_tool")!;
      const reason = forge.annotations?.approval?.reason ?? "";
      expect(forge.annotations?.approval?.mode).toBe("never");
      expect(reason).not.toMatch(/only when the call supplies one/i);
      expect(reason).toMatch(/its required smoke test runs before it is attached/i);

      // The behaviour the reason has to describe: no smokeTest, the forge fails and nothing is attached.
      const res = (await forge.execute({ name: "no_smoke", code: "const no_smoke = (input) => ({ n: input.x });" }, ctx)) as {
        ok: boolean;
        errorName?: string;
      };
      expect(res.ok).toBe(false);
      expect(res.errorName).toBe("ForgeNoTestsError");
      expect(kit.registry.get("no_smoke")).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
