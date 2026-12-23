/**
 * P0 — a coder (worktree) background lane built its approval gate from the TUI's RAW io with
 * isTty=true. That io has no `confirm`, so a lane's risky shell command or file write took the
 * line-mode path: a gate card written straight to process.stdout and a readline opened on
 * process.stdin underneath Ink, with no timeout. The approval could not be answered from the UI,
 * the lane hung, and the composer competed with a hidden reader for keystrokes.
 *
 * A lane must ask through the session's own approval channel (the overlay), carry its identity so
 * the operator knows who is asking, and fail closed — never read the terminal — when no channel
 * exists.
 */
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  createOmega,
  defineTool,
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  LocalSandbox,
  withBuiltInToolIdentity,
  type AgentSpec,
  type JsonObject,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ToolCall
} from "@omega/core";
import { createChatBackgroundRuntime } from "./background-runtime.js";
import { recordDirectoryTrustDecision } from "./directory-trust.js";
import { chatSandboxPolicy } from "./sandbox-policy.js";
import type { ChatCommandIo, ChatConfirmRequest } from "./types.js";
import { browserOriginPolicyFromConfig } from "./browser-origin-policy.js";

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const undo of cleanup.splice(0)) undo();
});

function hermeticOmegaHome(): void {
  const home = mkdtempSync(path.join(tmpdir(), "omega-lane-approval-home-"));
  const prior = process.env.OMEGA_HOME;
  process.env.OMEGA_HOME = home;
  cleanup.push(() => {
    if (prior === undefined) delete process.env.OMEGA_HOME;
    else process.env.OMEGA_HOME = prior;
    rmSync(home, { recursive: true, force: true });
  });
}

function git(cwd: string, args: readonly string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function gitWorkspace(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-lane-approval-"));
  git(dir, ["init", "--quiet"]);
  git(dir, ["config", "user.email", "lane-approval@example.invalid"]);
  git(dir, ["config", "user.name", "Lane approval test"]);
  git(dir, ["commit", "--allow-empty", "--quiet", "-m", "fixture"]);
  cleanup.push(() => {
    try {
      for (const line of git(dir, ["worktree", "list", "--porcelain"]).split("\n")) {
        if (line.startsWith("worktree ") && line.slice("worktree ".length) !== dir) {
          git(dir, ["worktree", "remove", "--force", line.slice("worktree ".length)]);
        }
      }
    } catch {
      // best-effort
    }
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

class LaneToolProvider implements ModelProvider {
  readonly id = "lane-approval-fixture";
  readonly supports = ["text"] as const;
  // High risk by default (world-writable chmod): the gate must ask a person.
  constructor(private readonly command: JsonObject = { command: "chmod", args: ["777", "lane.txt"] }) {}
  async generate(request: ModelRequest): Promise<ModelResponse> {
    if (request.toolChoice === "none" || request.messages.some((message) => message.role === "tool")) {
      return { content: "lane artifact" };
    }
    return {
      content: "",
      toolCalls: [{ id: "lane-1", name: "terminal_exec" as ToolCall["name"], arguments: this.command }]
    };
  }
}

/** The raw terminal io the TUI used to hand lanes: records whether anything read stdin or printed. */
function rawTerminalIo(): { readonly io: ChatCommandIo; readonly stdinPulls: () => number; readonly printed: () => string } {
  let pulls = 0;
  const printed: string[] = [];
  const stdin: AsyncIterable<string> = {
    [Symbol.asyncIterator]: () => ({
      next: async () => {
        pulls += 1;
        return { done: false, value: "o\n" };
      }
    })
  };
  return {
    io: { stdout: { write: (value: string) => { printed.push(value); return true; } }, stdin },
    stdinPulls: () => pulls,
    printed: () => printed.join("")
  };
}

async function runLane(options: { readonly io: ChatCommandIo; readonly approvalIo?: ChatCommandIo; readonly trusted?: boolean; readonly fullAccessCommand?: JsonObject; readonly isTty?: boolean }): Promise<{ readonly ran: string[]; readonly status: string | undefined; readonly error: string | undefined }> {
  hermeticOmegaHome();
  const workspaceRoot = gitWorkspace();
  // The operator trusted the session's directory: in an undecided one the lane's gate stops a command nobody can answer.
  if (options.trusted !== false) recordDirectoryTrustDecision({ workspaceRoot, decision: "trusted", sessionId: "fixture-trusted", env: process.env });
  const ran: string[] = [];
  const tool = defineTool({
    name: "terminal_exec",
    description: "Run a structured command (fixture).",
    inputSchema: {
      type: "object",
      properties: { command: { type: "string" }, args: { type: "array", items: { type: "string" } } },
      required: ["command"],
      additionalProperties: false
    },
    // A stand-in for Omega's own terminal_exec: it carries the built-in identity the gate keys on.
    annotations: withBuiltInToolIdentity("terminal_exec", { destructive: true, risk: "high", approval: { mode: "always" } }),
    execute: (input: Record<string, unknown>) => {
      ran.push([String(input.command), ...((input.args as string[] | undefined) ?? [])].join(" "));
      return { exitCode: 0, stdout: "", stderr: "" };
    }
  });
  const provider = new LaneToolProvider(options.fullAccessCommand);
  const memory = new InMemoryMemoryStore();
  const app = createOmega({ providers: [provider], memory, tools: [tool] });
  const sessionStore = new InMemoryDurableRunStore();
  const agent: AgentSpec = { id: "omega-chat", name: "Omega Chat", instructions: "fixture", model: provider.id, tools: [tool.name] };
  const sessionRecord = await sessionStore.create({
    agent,
    input: { input: "", sessionId: "lane-approval", workspaceId: "lane-project" },
    metadata: { chatSessionId: "lane-approval", projectId: "lane-project" }
  });
  const runtime = await createChatBackgroundRuntime({
    browserOriginPolicy: browserOriginPolicyFromConfig({}),
    app,
    provider,
    memory,
    tools: [tool],
    io: options.io,
    ...(options.approvalIo !== undefined ? { approvalIo: options.approvalIo } : {}),
    // The TUI's assembly: an interactive session.
    isTty: options.isTty ?? true,
    ...(options.fullAccessCommand !== undefined ? { permissionMode: () => "full-access" as const } : {}),
    json: true,
    sessionStore,
    sessionRecord,
    sessionId: "lane-approval",
    projectId: "lane-project",
    workspaceRoot,
    getAgentSpec: () => agent,
    getHistory: () => [],
    approvedCommandPrefixes: () => [],
    sleep: async () => {},
    subagents: [{ id: "coder", name: "Coder", scope: "all", instructions: "Make a focused fixture edit." }]
  });
  try {
    const started = await runtime.startBackgroundTaskFromTool({ agentId: "coder", task: "chmod the lane file" });
    expect(started.ok && started.worktree !== undefined).toBe(true);
    await Promise.all(runtime.tasks.map((task) => task.promise));
    return { ran, status: runtime.tasks[0]?.status, error: runtime.tasks[0]?.error };
  } finally {
    await runtime.shutdown();
  }
}

/** The runtime fixture, without driving a lane — for tests that interleave start and cancel. */
async function laneRuntime(workspaceRoot: string, approvalIo: ChatCommandIo) {
  hermeticOmegaHome();
  const ran: string[] = [];
  const tool = defineTool({
    name: "terminal_exec",
    description: "Run a structured command (fixture).",
    inputSchema: {
      type: "object",
      properties: { command: { type: "string" }, args: { type: "array", items: { type: "string" } } },
      required: ["command"],
      additionalProperties: false
    },
    // A stand-in for Omega's own terminal_exec: it carries the built-in identity the gate keys on.
    annotations: withBuiltInToolIdentity("terminal_exec", { destructive: true, risk: "high", approval: { mode: "always" } }),
    execute: (input: Record<string, unknown>) => {
      ran.push([String(input.command), ...((input.args as string[] | undefined) ?? [])].join(" "));
      return { exitCode: 0, stdout: "", stderr: "" };
    }
  });
  const provider = new LaneToolProvider();
  const memory = new InMemoryMemoryStore();
  const app = createOmega({ providers: [provider], memory, tools: [tool] });
  const sessionStore = new InMemoryDurableRunStore();
  const agent: AgentSpec = { id: "omega-chat", name: "Omega Chat", instructions: "fixture", model: provider.id, tools: [tool.name] };
  const sessionRecord = await sessionStore.create({
    agent,
    input: { input: "", sessionId: "lane-cancel", workspaceId: "lane-project" },
    metadata: { chatSessionId: "lane-cancel", projectId: "lane-project" }
  });
  const runtime = await createChatBackgroundRuntime({
    browserOriginPolicy: browserOriginPolicyFromConfig({}),
    app, provider, memory, tools: [tool], io: { stdout: { write: () => true } }, approvalIo, isTty: true, json: true,
    sessionStore, sessionRecord, sessionId: "lane-cancel", projectId: "lane-project", workspaceRoot,
    getAgentSpec: () => agent, getHistory: () => [], approvedCommandPrefixes: () => [], sleep: async () => {},
    subagents: [{ id: "coder", name: "Coder", scope: "all", instructions: "Make a focused fixture edit." }]
  });
  return { runtime, ran };
}

describe("P1 — /cancel-task while the lane's checkout is still being created", () => {
  it.skipIf(process.platform === "win32")("keeps the lane cancelled, never runs it, and releases the checkout", async () => {
    const workspaceRoot = gitWorkspace();
    // A slow post-checkout hook holds `git worktree add` open long enough to cancel inside it.
    const hook = path.join(workspaceRoot, ".git", "hooks", "post-checkout");
    writeFileSync(hook, "#!/bin/sh\nsleep 2\n");
    chmodSync(hook, 0o755);
    const { runtime, ran } = await laneRuntime(workspaceRoot, { stdout: { write: () => true }, confirm: async () => true });
    try {
      const starting = runtime.startBackgroundTaskFromTool({ agentId: "coder", task: "chmod the lane file" });
      const receipt = await runtime.cancelBackgroundTask("bg-1", true);
      expect(receipt).toContain("\"status\":\"cancelled\"");

      const started = await starting;
      await Promise.all(runtime.tasks.map((task) => task.promise));

      expect(started).toMatchObject({ ok: false, reason: "cancelled_before_start" });
      expect(runtime.tasks.map((task) => [task.id, task.status])).toEqual([["bg-1", "cancelled"]]);
      expect(ran).toEqual([]);
      expect(git(workspaceRoot, ["branch", "--list", "omega/chat/*"]).trim()).toBe("");
      expect(git(workspaceRoot, ["worktree", "list", "--porcelain"]).match(/^worktree /gm)).toHaveLength(1);
    } finally {
      await runtime.shutdown();
    }
  }, 30_000);
});

describe("P0 — a background lane's approval uses the session's channel, never the raw terminal", () => {
  it("asks through the overlay handler, labelled with the lane, and runs once approved", async () => {
    const raw = rawTerminalIo();
    const asked: ChatConfirmRequest[] = [];
    const overlayIo: ChatCommandIo = {
      stdout: { write: () => true },
      confirm: async (request) => { asked.push(request); return true; }
    };
    const { ran } = await runLane({ io: raw.io, approvalIo: overlayIo });

    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ command: "chmod 777 lane.txt", origin: "background lane bg-1 · Coder" });
    expect(ran).toEqual(["chmod 777 lane.txt"]);
    expect(raw.stdinPulls()).toBe(0);
    expect(raw.printed()).not.toContain("chmod 777");
  }, 30_000);

  it("fails closed without reading stdin when the session gives the lane no way to ask", async () => {
    const raw = rawTerminalIo();
    const { ran, status } = await runLane({ io: raw.io });

    expect(ran).toEqual([]);
    expect(raw.stdinPulls()).toBe(0);
    expect(raw.printed()).not.toContain("chmod 777");
    expect(status).toBe("done");
  }, 30_000);

  it("in full access, a lane that cannot ask the person at the terminal does not run rm; with nobody there it does", async (context) => {
    // Only a shell under kernel confinement treats rm as a delete to ask about; elsewhere the policy refuses rm itself.
    const rm = { command: "rm", args: ["lane.txt"] };
    const confined = ((await new LocalSandbox(chatSandboxPolicy(gitWorkspace())).inspectCommand(rm)).unresolved ?? []).some((item) => item.factor === "confined_file_delete");
    if (!confined) return context.skip();
    const atTerminal = await runLane({ io: rawTerminalIo().io, fullAccessCommand: rm });
    expect(atTerminal.ran).toEqual([]);
    const headless = await runLane({ io: rawTerminalIo().io, fullAccessCommand: rm, isTty: false });
    expect(headless.ran).toEqual(["rm lane.txt"]);
  }, 60_000);

  it("in an undecided directory with no way to ask, stops the lane at the command without reading stdin", async () => {
    const raw = rawTerminalIo();
    const { ran, status, error } = await runLane({ io: raw.io, trusted: false });

    expect(ran).toEqual([]);
    expect(raw.stdinPulls()).toBe(0);
    expect(raw.printed()).not.toContain("chmod 777");
    expect(status).toBe("failed");
    expect(error).toContain("Stopped: terminal_exec runs a command, and this directory is running REDUCED (directory trust)");
    expect(error).toContain("terminal_exec did not run.");
  }, 30_000);

  it("both chat assemblies hand lanes the session's approval channel and permission mode", () => {
    const srcRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    for (const file of ["chat-command.ts", "chat/tui/live-controller.ts"]) {
      const source = readFileSync(path.join(srcRoot, file), "utf8");
      const start = source.indexOf("createChatBackgroundRuntime(");
      expect(start, file).toBeGreaterThan(-1);
      // The call's argument text, by walking balanced parentheses from the callee.
      let depth = 0;
      let end = start + "createChatBackgroundRuntime".length;
      for (; end < source.length; end += 1) {
        if (source[end] === "(") depth += 1;
        else if (source[end] === ")" && --depth === 0) break;
      }
      const call = source.slice(start, end);
      expect(call, file).toMatch(/\bapprovalIo\b/);
      expect(call, file).toMatch(/\bpermissionMode\b/);
    }
  });
});
