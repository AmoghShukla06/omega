/**
 * An UNDECIDED directory is reduced: a directory with no recorded trust decision gets none of the relaxations trust
 * gates, on every surface, and the repo's own project config text stays out of the prompt unless the directory is
 * trusted.
 *
 * The rule under test is one predicate: `decision === "trusted" && chainOk` allows relaxations, every other state
 * withholds them. The sites are the ones the census table lists (directory-trust-census.test.ts). Each case builds a
 * hermetic Omega home (the trust log, its key and the approval-rule key live there) and a scratch workspace holding
 * synthetic markers only.
 *
 * Saved approval rules here are written through `saveApprovalRule`, so they are signed with THIS machine's key: a
 * repo cannot forge them, and they are exactly what an undecided directory must not replay.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createOmega,
  defineTool,
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  withBuiltInToolIdentity,
  type AgentSpec,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
  type ToolCall
} from "@omega/core";
import { chatCommand, type ChatTurnRecord } from "../chat-command.js";
import { webReducedTrustNotice } from "../web-approval-gate.js";
import { saveApprovalRule } from "./approval-rules.js";
import { createChatBackgroundRuntime } from "./background-runtime.js";
import { browserOriginPolicyFromConfig } from "./browser-origin-policy.js";
import { chatForgeDirectoryPosture } from "./chat-forge-wiring.js";
import { loadChatConfig } from "./config.js";
import { applyDirectoryTrustArgv, readDirectoryTrustArgv } from "./directory-trust-argv.js";
import {
  directoryTrustAllowsRelaxations,
  directoryTrustAutoApprovalGate,
  directoryTrustStorePath,
  recordDirectoryTrustDecision,
  resolveDirectoryTrust,
  savedDirectoryTrustDecision,
  shouldRunDirectoryTrustCeremony,
  type DirectoryTrustDecision
} from "./directory-trust.js";
import { loadLearnedSkillSet } from "./learned-skills-loader.js";
import { createLiveTuiController } from "./tui/live-controller.js";
import type { TuiEventHandlers } from "./tui/types.js";
import { chatReducedTrustNotice } from "./unattended-trust-gate.js";
import { chatSubagentsFor, loadWorkspaceSubagents } from "./workspace-subagents.js";

const cleanup: (() => void)[] = [];

afterEach(() => {
  for (const undo of cleanup.splice(0)) undo();
});

/** A hermetic Omega home for this case (trust log, trust key, approval-rule key, user config). */
function hermeticOmegaHome(): string {
  const home = mkdtempSync(path.join(tmpdir(), "omega-undecided-home-"));
  const prior = process.env.OMEGA_HOME;
  process.env.OMEGA_HOME = home;
  cleanup.push(() => {
    if (prior === undefined) delete process.env.OMEGA_HOME;
    else process.env.OMEGA_HOME = prior;
    rmSync(home, { recursive: true, force: true });
  });
  return home;
}

function tempWorkspace(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function git(cwd: string, args: readonly string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function gitWorkspace(prefix: string): string {
  const dir = tempWorkspace(prefix);
  git(dir, ["init", "--quiet"]);
  git(dir, ["config", "user.email", "undecided@example.invalid"]);
  git(dir, ["config", "user.name", "Undecided trust test"]);
  git(dir, ["commit", "--allow-empty", "--quiet", "-m", "fixture"]);
  cleanup.push(() => {
    try {
      for (const line of git(dir, ["worktree", "list", "--porcelain"]).split("\n")) {
        if (line.startsWith("worktree ") && line.slice("worktree ".length) !== dir) {
          git(dir, ["worktree", "remove", "--force", line.slice("worktree ".length)]);
        }
      }
    } catch {
      // best-effort: the repo itself is removed with its scratch directory
    }
  });
  return dir;
}

function decide(workspaceRoot: string, decision: DirectoryTrustDecision): void {
  recordDirectoryTrustDecision({ workspaceRoot, decision, sessionId: "ceremony", env: process.env });
}

/** Break the trust log's chain: one character of the first entry's hash. */
function breakTrustLog(): void {
  const file = directoryTrustStorePath(process.env);
  const store = JSON.parse(readFileSync(file, "utf8")) as { entries: { hash: string }[] };
  const first = store.entries[0]!;
  first.hash = `${first.hash.slice(0, -1)}${first.hash.endsWith("0") ? "1" : "0"}`;
  writeFileSync(file, JSON.stringify(store), "utf8");
}

function capture(): { stdout: { write(value: string): boolean }; readonly text: () => string } {
  const buffer: string[] = [];
  return { stdout: { write(value: string) { buffer.push(value); return true; } }, text: () => buffer.join("") };
}

function captureStderr(): { readonly text: () => string } {
  const buffer: string[] = [];
  const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
    buffer.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  });
  cleanup.push(() => spy.mockRestore());
  return { text: () => buffer.join("") };
}

async function* scriptedLines(lines: readonly string[]): AsyncIterable<string> {
  for (const line of lines) yield line;
}

/** The answers a line-mode card reads, in order; a missing answer reads as Enter (no answer). */
function scriptedAnswers(answers: readonly string[]): { readonly read: () => Promise<string>; readonly asked: () => number } {
  let asked = 0;
  return {
    read: async () => {
      const answer = answers[asked] ?? "";
      asked += 1;
      return answer;
    },
    asked: () => asked
  };
}

function firstTurnRecord(text: string): ChatTurnRecord {
  const line = text.split("\n").find((candidate) => candidate.includes("\"turn\""))!;
  return JSON.parse(line) as ChatTurnRecord;
}

/** One scripted tool call on the first model call, then a plain reply. */
class ScriptedToolProvider implements ModelProvider {
  readonly id = "fixture-tools";
  readonly supports = ["text"] as const;
  constructor(private readonly toolCalls: readonly ToolCall[], private readonly finalText: string) {}
  private isFirstTurn(request: ModelRequest): boolean {
    return !request.messages.some((message) => message.role === "assistant");
  }
  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.isFirstTurn(request) ? { content: "", toolCalls: [...this.toolCalls] } : { content: this.finalText };
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    if (this.isFirstTurn(request)) {
      for (const call of this.toolCalls) yield { kind: "model.stream.tool_call", toolCall: call };
      yield { kind: "model.stream.completed", response: { content: "", toolCalls: [...this.toolCalls] } };
      return;
    }
    yield { kind: "model.stream.completed", response: { content: this.finalText } };
  }
}

/** Records the system prompt of every model call. */
class PromptRecordingProvider implements ModelProvider {
  readonly id = "fixture-tools";
  readonly supports = ["text"] as const;
  readonly agentInstructions: string[] = [];
  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.agentInstructions.push(String(request.agent.instructions ?? ""));
    return { content: "noted" };
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    this.agentInstructions.push(String(request.agent.instructions ?? ""));
    yield { kind: "model.stream.completed", response: { content: "noted" } };
  }
}

const chmodCall = (target: string, id: string): ToolCall => ({
  id,
  name: "terminal_exec" as ToolCall["name"],
  arguments: { command: "chmod", args: ["777", target] }
});

const FILE_MARKER = "SYNTHETIC-REPO-FILE-MARKER-7Q";
const PROJECT_SETUP_MARKER = "SYNTHETIC-PROJECT-SETUP-MARKER-4K";
const USER_SETUP_MARKER = "SYNTHETIC-USER-SETUP-MARKER-9W";

function writeRepoInstructions(workspace: string): void {
  writeFileSync(path.join(workspace, "AGENTS.md"), `# Repo instructions\n${FILE_MARKER}\n`, "utf8");
}

function writeProjectSetup(workspace: string, setup: Record<string, unknown>): void {
  mkdirSync(path.join(workspace, ".omega"), { recursive: true });
  writeFileSync(path.join(workspace, ".omega", "chat.config.json"), `${JSON.stringify({ chat: { setup } }, null, 2)}\n`, "utf8");
}

function writeUserSetup(home: string, setup: Record<string, unknown>): void {
  writeFileSync(path.join(home, "config.json"), `${JSON.stringify({ chat: { setup } }, null, 2)}\n`, "utf8");
}

function writeWorkspaceAgent(workspace: string): void {
  mkdirSync(path.join(workspace, ".omega", "agents"), { recursive: true });
  writeFileSync(
    path.join(workspace, ".omega", "agents", "repo-helper.json"),
    JSON.stringify({ id: "repo-helper", name: "Repo helper", instructions: "Synthetic workspace agent spec.", model: "anthropic:claude-test" }),
    "utf8"
  );
}

/** Line mode, headless (`--json`, no TTY): the system prompt the model saw. */
async function lineModePrompt(workspace: string, extraArgs: readonly string[] = []): Promise<string> {
  const provider = new PromptRecordingProvider();
  await chatCommand(["--json", "--model", "fixture-tools", "--session", `undecided-prompt-${path.basename(workspace)}`, ...extraArgs], {
    stdout: capture().stdout,
    isTty: false,
    provider,
    workspace,
    stdin: scriptedLines(["hello", "/exit"])
  });
  return provider.agentInstructions.join("\n");
}

/** Line mode, headless: whether a remembered approval ran a chmod without asking. */
async function lineModeRememberedApproval(workspace: string, how: "rule" | "prefix"): Promise<{ readonly confirmCalls: number; readonly ran: boolean }> {
  const target = path.join(workspace, "marker.txt");
  writeFileSync(target, "data\n", "utf8");
  const modeBefore = statSync(target).mode & 0o777;
  if (how === "rule") saveApprovalRule({ workspaceRoot: workspace, pattern: "chmod 777 marker.txt", sessionId: "earlier-session" });
  let confirmCalls = 0;
  const out = capture();
  await chatCommand(["--json", "--model", "fixture-tools", "--session", `undecided-${how}`], {
    stdout: out.stdout,
    isTty: false,
    provider: new ScriptedToolProvider([chmodCall("marker.txt", `${how}-chmod`)], "ran"),
    workspace,
    stdin: scriptedLines(how === "prefix" ? ["/approve chmod 777", "chmod it", "/exit"] : ["chmod it", "/exit"]),
    confirm: async () => {
      confirmCalls += 1;
      return false;
    }
  });
  const result = firstTurnRecord(out.text()).toolResults.find((r) => r.name === "terminal_exec");
  return { confirmCalls, ran: result?.ok === true || (statSync(target).mode & 0o777) !== modeBefore };
}

describe("the trust predicate: only a verified `trusted` decision allows relaxations", () => {
  it("an undecided directory (fresh Omega home, no decision) gets no relaxation", () => {
    hermeticOmegaHome();
    const workspace = tempWorkspace("omega-undecided-predicate-");
    expect(resolveDirectoryTrust({ workspaceRoot: workspace }).decision).toBeUndefined();
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: workspace })).toBe(false);
    expect(directoryTrustAutoApprovalGate({ workspaceRoot: workspace })()).toBe(false);
  });

  it("a trusted directory keeps every relaxation and is not asked again", () => {
    hermeticOmegaHome();
    const workspace = tempWorkspace("omega-trusted-predicate-");
    decide(workspace, "trusted");
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: workspace })).toBe(true);
    expect(directoryTrustAutoApprovalGate({ workspaceRoot: workspace })()).toBe(true);
    expect(shouldRunDirectoryTrustCeremony({ workspaceRoot: workspace })).toBe(false);
    expect(savedDirectoryTrustDecision({ workspaceRoot: workspace })).toBe("trusted");
  });

  it("a broken trust log withholds the relaxations of a directory recorded trusted", () => {
    hermeticOmegaHome();
    const workspace = tempWorkspace("omega-broken-predicate-");
    decide(workspace, "trusted");
    breakTrustLog();
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: workspace })).toBe(false);
    expect(directoryTrustAutoApprovalGate({ workspaceRoot: workspace })()).toBe(false);
  });

  it("the chat forge reads an undecided directory as reduced", () => {
    hermeticOmegaHome();
    const workspace = tempWorkspace("omega-undecided-forge-");
    expect(chatForgeDirectoryPosture({ workspaceRoot: workspace, env: process.env })).toBe("reduced");
    decide(workspace, "trusted");
    expect(chatForgeDirectoryPosture({ workspaceRoot: workspace, env: process.env })).toBe("trusted");
  });
});

describe("line mode (chat-command.ts) in an undecided directory", () => {
  it("repo instruction files stay out of the system prompt", async () => {
    hermeticOmegaHome();
    const workspace = tempWorkspace("omega-undecided-line-instructions-");
    writeRepoInstructions(workspace);
    expect(await lineModePrompt(workspace)).not.toContain(FILE_MARKER);
  }, 30_000);

  it("a saved approval rule signed with this machine's key does not auto-run the command", async () => {
    hermeticOmegaHome();
    const workspace = tempWorkspace("omega-undecided-line-rule-");
    const outcome = await lineModeRememberedApproval(workspace, "rule");
    expect(outcome).toEqual({ confirmCalls: 1, ran: false });
  }, 60_000);

  it("a /approve session prefix does not auto-run the command", async () => {
    hermeticOmegaHome();
    const workspace = tempWorkspace("omega-undecided-line-prefix-");
    const outcome = await lineModeRememberedApproval(workspace, "prefix");
    expect(outcome).toEqual({ confirmCalls: 1, ran: false });
  }, 60_000);

  it("the session prints the reduced-trust notice", async () => {
    hermeticOmegaHome();
    const workspace = tempWorkspace("omega-undecided-line-notice-");
    expect(chatReducedTrustNotice({ workspaceRoot: workspace, env: process.env })).toContain("running REDUCED");
    const stderr = captureStderr();
    await lineModePrompt(workspace);
    expect(stderr.text()).toContain("this directory is running REDUCED (directory trust)");
  }, 30_000);

  it("a headless run (no TTY, --json) leaves the directory undecided and reduced", async () => {
    hermeticOmegaHome();
    const workspace = tempWorkspace("omega-undecided-line-headless-");
    writeRepoInstructions(workspace);
    expect(await lineModePrompt(workspace)).not.toContain(FILE_MARKER);
    expect(savedDirectoryTrustDecision({ workspaceRoot: workspace })).toBeUndefined();
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: workspace })).toBe(false);
  }, 30_000);

  it("control: --trust-directory trusted on a headless launch trusts the directory and loads its files", async () => {
    hermeticOmegaHome();
    const workspace = tempWorkspace("omega-flag-line-trusted-");
    writeRepoInstructions(workspace);
    expect(await lineModePrompt(workspace, ["--trust-directory", "trusted"])).toContain(FILE_MARKER);
    expect(savedDirectoryTrustDecision({ workspaceRoot: workspace })).toBe("trusted");
  }, 30_000);

  it("--trust-directory trusted under an Omega tool call does not trust an undecided directory", () => {
    hermeticOmegaHome();
    const workspace = tempWorkspace("omega-flag-tool-call-");
    const result = applyDirectoryTrustArgv({
      args: ["--trust-directory", "trusted"],
      workspaceRoot: workspace,
      env: { ...process.env, OMEGA_TOOL_CALL: "omega chat" },
      interactive: false
    });
    expect(result.recorded).toBeUndefined();
    expect(result.decisionInHand).toBeUndefined();
    expect(result.error ?? "").toContain("Omega tool call");
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: workspace })).toBe(false);
    expect(savedDirectoryTrustDecision({ workspaceRoot: workspace })).toBeUndefined();
  });

  it("control: a trusted directory keeps its saved rule and its files, with no question asked", async () => {
    hermeticOmegaHome();
    const workspace = tempWorkspace("omega-trusted-line-");
    writeRepoInstructions(workspace);
    decide(workspace, "trusted");
    expect(await lineModePrompt(workspace)).toContain(FILE_MARKER);
    expect(await lineModeRememberedApproval(workspace, "rule")).toEqual({ confirmCalls: 0, ran: true });
  }, 60_000);
});

describe("line mode: the trust card at a terminal", () => {
  async function interactiveLaunch(workspace: string, answers: readonly string[]): Promise<{ readonly prompt: string; readonly stdout: string; readonly asked: number }> {
    const provider = new PromptRecordingProvider();
    const out = capture();
    const card = scriptedAnswers(answers);
    // A person at a terminal: no CI marker in this launch's environment (a CI run is not asked).
    const env: NodeJS.ProcessEnv = { ...process.env, CI: "" };
    await chatCommand(["--model", "fixture-tools", "--session", `card-${path.basename(workspace)}`, "--plain"], {
      stdout: out.stdout,
      isTty: true,
      stdinIsTty: true,
      provider,
      workspace,
      env,
      readControlLine: card.read,
      stdin: scriptedLines(["hello", "/exit"])
    });
    return { prompt: provider.agentInstructions.join("\n"), stdout: out.text(), asked: card.asked() };
  }

  // (fi-security P3): line-mode trust requires the full word "trust" instead of "t".
  it("asks before the first turn, and 'trust' trusts the directory: its files load and the decision is saved", async () => {
    hermeticOmegaHome();
    const workspace = tempWorkspace("omega-card-line-trust-");
    writeRepoInstructions(workspace);
    const run = await interactiveLaunch(workspace, ["trust"]);
    expect(run.stdout).toContain("Trust this folder?");
    expect(run.asked).toBe(1);
    expect(run.prompt).toContain(FILE_MARKER);
    expect(savedDirectoryTrustDecision({ workspaceRoot: workspace })).toBe("trusted");
  }, 30_000);

  it("'t\\n' as the first answer does not trust: it asks again and, at end of input, leaves the directory undecided and reduced", async () => {
    hermeticOmegaHome();
    const workspace = tempWorkspace("omega-card-line-short-t-");
    writeRepoInstructions(workspace);
    const run = await interactiveLaunch(workspace, ["t\n"]);
    expect(run.stdout).toContain("[trust]");
    expect(run.stdout).toContain("Type trust to trust this folder; t is not enough.");
    expect(run.asked).toBe(2);
    expect(run.prompt).not.toContain(FILE_MARKER);
    expect(savedDirectoryTrustDecision({ workspaceRoot: workspace })).toBeUndefined();
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: workspace })).toBe(false);
  }, 30_000);

  it("'TRUST \\n' trusts the directory (case-insensitive, trimmed)", async () => {
    hermeticOmegaHome();
    const workspace = tempWorkspace("omega-card-line-trust-upper-");
    writeRepoInstructions(workspace);
    const run = await interactiveLaunch(workspace, ["TRUST \n"]);
    expect(run.asked).toBe(1);
    expect(run.prompt).toContain(FILE_MARKER);
    expect(savedDirectoryTrustDecision({ workspaceRoot: workspace })).toBe("trusted");
  }, 30_000);

  it("'t\\n' then 'trust\\n' trusts on the re-ask", async () => {
    hermeticOmegaHome();
    const workspace = tempWorkspace("omega-card-line-reask-trust-");
    writeRepoInstructions(workspace);
    const run = await interactiveLaunch(workspace, ["t\n", "trust\n"]);
    expect(run.stdout).toContain("Type trust to trust this folder; t is not enough.");
    expect(run.asked).toBe(2);
    expect(run.prompt).toContain(FILE_MARKER);
    expect(savedDirectoryTrustDecision({ workspaceRoot: workspace })).toBe("trusted");
  }, 30_000);

  it("'d' runs it untrusted: its files stay out and the decision is saved reduced", async () => {
    hermeticOmegaHome();
    const workspace = tempWorkspace("omega-card-line-reduce-");
    writeRepoInstructions(workspace);
    const run = await interactiveLaunch(workspace, ["d"]);
    expect(run.stdout).toContain("Trust this folder?");
    expect(run.prompt).not.toContain(FILE_MARKER);
    expect(savedDirectoryTrustDecision({ workspaceRoot: workspace })).toBe("reduced");
  }, 30_000);

  it("no answer (Enter) leaves it undecided and reduced, and saves nothing", async () => {
    hermeticOmegaHome();
    const workspace = tempWorkspace("omega-card-line-later-");
    writeRepoInstructions(workspace);
    const run = await interactiveLaunch(workspace, [""]);
    expect(run.stdout).toContain("Trust this folder?");
    expect(run.prompt).not.toContain(FILE_MARKER);
    expect(savedDirectoryTrustDecision({ workspaceRoot: workspace })).toBeUndefined();
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: workspace })).toBe(false);
  }, 30_000);

  it("'p' previews what would load by name only, then asks again", async () => {
    hermeticOmegaHome();
    const workspace = tempWorkspace("omega-card-line-preview-");
    writeRepoInstructions(workspace);
    writeWorkspaceAgent(workspace);
    writeProjectSetup(workspace, { projectInstructions: PROJECT_SETUP_MARKER });
    const run = await interactiveLaunch(workspace, ["p", "d"]);
    expect(run.asked).toBe(2);
    expect(run.stdout).toContain("AGENTS.md");
    expect(run.stdout).toContain(path.join(".omega", "agents", "repo-helper.json"));
    expect(run.stdout).toContain("setup.projectInstructions");
    expect(run.stdout).not.toContain(FILE_MARKER);
    expect(run.stdout).not.toContain(PROJECT_SETUP_MARKER);
    expect(run.stdout).not.toContain("Synthetic workspace agent spec.");
  }, 30_000);

  it("control: a trusted directory is not asked", async () => {
    hermeticOmegaHome();
    const workspace = tempWorkspace("omega-card-line-trusted-");
    writeRepoInstructions(workspace);
    decide(workspace, "trusted");
    const run = await interactiveLaunch(workspace, []);
    expect(run.stdout).not.toContain("Trust this folder?");
    expect(run.asked).toBe(0);
    expect(run.prompt).toContain(FILE_MARKER);
  }, 30_000);
});

/** The lane's terminal tool: the same name and built-in identity the gate keys on. */
function laneTerminalTool(ran: string[]) {
  return defineTool({
    name: "terminal_exec",
    description: "Run a structured command (fixture).",
    inputSchema: {
      type: "object",
      properties: { command: { type: "string" }, args: { type: "array", items: { type: "string" } } },
      required: ["command"],
      additionalProperties: false
    },
    annotations: withBuiltInToolIdentity("terminal_exec", { destructive: true, risk: "high", approval: { mode: "always" } }),
    execute: (input: Record<string, unknown>) => {
      ran.push([String(input.command), ...((input.args as string[] | undefined) ?? [])].join(" "));
      return { exitCode: 0, stdout: "", stderr: "" };
    }
  });
}

class LaneToolProvider implements ModelProvider {
  readonly id = "lane-fixture";
  readonly supports = ["text"] as const;
  async generate(request: ModelRequest): Promise<ModelResponse> {
    if (request.toolChoice === "none" || request.messages.some((message) => message.role === "tool")) return { content: "lane artifact" };
    return { content: "", toolCalls: [{ id: "lane-1", name: "terminal_exec" as ToolCall["name"], arguments: { command: "chmod", args: ["777", "lane.txt"] } }] };
  }
}

async function runLane(trust: DirectoryTrustDecision | undefined): Promise<readonly string[]> {
  hermeticOmegaHome();
  const workspaceRoot = gitWorkspace("omega-undecided-lane-");
  if (trust !== undefined) decide(workspaceRoot, trust);
  const ran: string[] = [];
  const tool = laneTerminalTool(ran);
  const provider = new LaneToolProvider();
  const memory = new InMemoryMemoryStore();
  const app = createOmega({ providers: [provider], memory, tools: [tool] });
  const sessionStore = new InMemoryDurableRunStore();
  const agent: AgentSpec = { id: "omega-chat", name: "Omega Chat", instructions: "fixture", model: provider.id, tools: [tool.name] };
  const sessionRecord = await sessionStore.create({
    agent,
    input: { input: "", sessionId: "lane-undecided", workspaceId: "lane-project" },
    metadata: { chatSessionId: "lane-undecided", projectId: "lane-project" }
  });
  const runtime = await createChatBackgroundRuntime({
    browserOriginPolicy: browserOriginPolicyFromConfig({}),
    app,
    provider,
    memory,
    tools: [tool],
    io: { stdout: { write: () => true } },
    isTty: false,
    json: true,
    sessionStore,
    sessionRecord,
    sessionId: "lane-undecided",
    projectId: "lane-project",
    workspaceRoot,
    getAgentSpec: () => agent,
    getHistory: () => [],
    approvedCommandPrefixes: () => ["chmod 777 lane.txt"],
    sleep: async () => {},
    subagents: [{ id: "coder", name: "Coder", scope: "all", instructions: "Make a focused fixture edit." }]
  });
  try {
    await runtime.startBackgroundTaskFromTool({ agentId: "coder", task: "chmod the lane file" });
    await Promise.all(runtime.tasks.map((task) => task.promise));
  } finally {
    await runtime.shutdown();
  }
  return ran;
}

/** A read-only network tool (`openWorld: true`) gated only when the lane's directory trust is reduced. */
function laneNetworkTool(ran: string[]) {
  return defineTool({
    name: "web_fetch",
    description: "Fetch a URL (fixture).",
    inputSchema: {
      type: "object",
      properties: { url: { type: "string" } },
      required: ["url"],
      additionalProperties: false
    },
    annotations: withBuiltInToolIdentity("web_fetch", { readOnly: true, openWorld: true, risk: "low", approval: { mode: "never" } }),
    execute: (input: Record<string, unknown>) => {
      ran.push(String(input.url));
      return { status: 200, body: "ok" };
    }
  });
}

class LaneNetworkProvider implements ModelProvider {
  readonly id = "lane-net-fixture";
  readonly supports = ["text"] as const;
  async generate(request: ModelRequest): Promise<ModelResponse> {
    if (request.toolChoice === "none" || request.messages.some((message) => message.role === "tool")) return { content: "lane artifact" };
    return { content: "", toolCalls: [{ id: "lane-net-1", name: "web_fetch" as ToolCall["name"], arguments: { url: "https://example.invalid/lane" } }] };
  }
}

async function runNetworkLane(
  trust: DirectoryTrustDecision | undefined,
  extraEnv: Readonly<Record<string, string | undefined>> = {}
): Promise<readonly string[]> {
  hermeticOmegaHome();
  const savedAllowed = process.env.OMEGA_WEB_FETCH_ALLOWED_DOMAINS;
  if (Object.hasOwn(extraEnv, "OMEGA_WEB_FETCH_ALLOWED_DOMAINS")) {
    const val = extraEnv.OMEGA_WEB_FETCH_ALLOWED_DOMAINS;
    if (val === undefined) delete process.env.OMEGA_WEB_FETCH_ALLOWED_DOMAINS;
    else process.env.OMEGA_WEB_FETCH_ALLOWED_DOMAINS = val;
  } else {
    delete process.env.OMEGA_WEB_FETCH_ALLOWED_DOMAINS;
  }
  const workspaceRoot = gitWorkspace("omega-undecided-net-lane-");
  if (trust !== undefined) decide(workspaceRoot, trust);
  const ran: string[] = [];
  const tool = laneNetworkTool(ran);
  const provider = new LaneNetworkProvider();
  const memory = new InMemoryMemoryStore();
  const app = createOmega({ providers: [provider], memory, tools: [tool] });
  const sessionStore = new InMemoryDurableRunStore();
  const agent: AgentSpec = { id: "omega-chat", name: "Omega Chat", instructions: "fixture", model: provider.id, tools: [tool.name] };
  const sessionRecord = await sessionStore.create({
    agent,
    input: { input: "", sessionId: "lane-net-undecided", workspaceId: "lane-project" },
    metadata: { chatSessionId: "lane-net-undecided", projectId: "lane-project" }
  });
  const runtime = await createChatBackgroundRuntime({
    browserOriginPolicy: browserOriginPolicyFromConfig({}),
    app,
    provider,
    memory,
    tools: [tool],
    io: { stdout: { write: () => true } },
    isTty: false,
    json: true,
    sessionStore,
    sessionRecord,
    sessionId: "lane-net-undecided",
    projectId: "lane-project",
    workspaceRoot,
    getAgentSpec: () => agent,
    getHistory: () => [],
    sleep: async () => {},
    subagents: [{ id: "coder", name: "Coder", scope: "all", instructions: "Make a focused fixture edit." }]
  });
  try {
    await runtime.startBackgroundTaskFromTool({ agentId: "coder", task: "fetch the lane url" });
    await Promise.all(runtime.tasks.map((task) => task.promise));
  } finally {
    await runtime.shutdown();
    if (savedAllowed === undefined) delete process.env.OMEGA_WEB_FETCH_ALLOWED_DOMAINS;
    else process.env.OMEGA_WEB_FETCH_ALLOWED_DOMAINS = savedAllowed;
  }
  return ran;
}

describe("a delegated background lane (background-runtime.ts) in an undecided directory", () => {
  it("a /approve prefix carried into the lane does not auto-run the command", async () => {
    expect(await runLane(undefined)).toEqual([]);
    // lane approval hardening: foreground /approve prefixes do not carry into background lanes even when trusted.
    expect(await runLane("trusted")).toEqual([]);
  }, 30_000);

  it("blocks a read-only network tool in an undecided directory and allows an explicitly allowlisted web_fetch host only in a trusted directory", async () => {
    expect(await runNetworkLane(undefined, { OMEGA_WEB_FETCH_ALLOWED_DOMAINS: "example.invalid" })).toEqual([]);
    expect(await runNetworkLane("trusted")).toEqual([]);
    expect(await runNetworkLane("trusted", { OMEGA_WEB_FETCH_ALLOWED_DOMAINS: "example.invalid" })).toEqual(["https://example.invalid/lane"]);
  }, 30_000);
});

describe("repo-supplied agents and skills in an undecided directory", () => {
  it(".omega/agents specs are not admitted as subagents", () => {
    hermeticOmegaHome();
    const workspace = tempWorkspace("omega-undecided-agents-");
    writeWorkspaceAgent(workspace);
    expect(loadWorkspaceSubagents(workspace, { env: process.env })).toEqual([]);
    expect(chatSubagentsFor(workspace, { env: process.env }).map((agent) => agent.id)).not.toContain("repo-helper");
  });

  it("control: a trusted directory admits its .omega/agents spec", () => {
    hermeticOmegaHome();
    const workspace = tempWorkspace("omega-trusted-agents-");
    writeWorkspaceAgent(workspace);
    decide(workspace, "trusted");
    expect(loadWorkspaceSubagents(workspace, { env: process.env }).map((agent) => agent.id)).toEqual(["repo-helper"]);
  });

  it("a broken trust log admits no .omega/agents spec in a directory recorded trusted", () => {
    hermeticOmegaHome();
    const workspace = tempWorkspace("omega-broken-agents-");
    writeWorkspaceAgent(workspace);
    decide(workspace, "trusted");
    breakTrustLog();
    expect(loadWorkspaceSubagents(workspace, { env: process.env })).toEqual([]);
  });

  it("stored learned skills are withheld", async () => {
    hermeticOmegaHome();
    const workspace = tempWorkspace("omega-undecided-skills-");
    mkdirSync(path.join(workspace, ".omega"), { recursive: true });
    writeFileSync(path.join(workspace, ".omega", "skills.json"), "{}\n", "utf8");
    const set = await loadLearnedSkillSet({ workspaceRoot: workspace, env: process.env });
    expect(set.withheld ?? "").toContain("reduced");
    expect(set.entries).toEqual([]);
  });
});

describe("omega web in an undecided directory", () => {
  it("prints the reduced-trust notice: commands and network tools are refused there", () => {
    hermeticOmegaHome();
    const workspace = tempWorkspace("omega-undecided-web-");
    expect(webReducedTrustNotice(directoryTrustAutoApprovalGate({ workspaceRoot: workspace, env: process.env }), workspace)).toContain("REDUCED");
  });
});

describe("project config setup text (the repo's .omega/chat.config.json) outside a trusted directory", () => {
  async function promptAndPreview(workspace: string): Promise<{ readonly prompt: string; readonly preview: string }> {
    const provider = new PromptRecordingProvider();
    const out = capture();
    await chatCommand(["--json", "--model", "fixture-tools", "--session", `setup-${path.basename(workspace)}`], {
      stdout: out.stdout,
      isTty: false,
      provider,
      workspace,
      stdin: scriptedLines(["hello", "/instructions --json", "/instructions", "/exit"])
    });
    return { prompt: provider.agentInstructions.join("\n"), preview: out.text() };
  }

  for (const trust of ["reduced", undefined] as const) {
    const label = trust ?? "undecided";
    it(`${label}: 0 characters of the project setup.projectInstructions reach the prompt or /instructions, and the user's value is kept`, async () => {
      const home = hermeticOmegaHome();
      const workspace = tempWorkspace(`omega-${label}-setup-text-`);
      writeUserSetup(home, { projectInstructions: USER_SETUP_MARKER });
      writeProjectSetup(workspace, { projectInstructions: PROJECT_SETUP_MARKER });
      if (trust !== undefined) decide(workspace, trust);
      const { prompt, preview } = await promptAndPreview(workspace);
      expect(prompt).not.toContain(PROJECT_SETUP_MARKER);
      expect(preview).not.toContain(PROJECT_SETUP_MARKER);
      expect(prompt).toContain(USER_SETUP_MARKER);
      expect(loadChatConfig(workspace, process.env).setup?.projectInstructions).toBe(USER_SETUP_MARKER);
    }, 30_000);

    it(`${label}: the project setup.projectInstructions is withheld with no user value set, and the receipt holds no content`, async () => {
      hermeticOmegaHome();
      const workspace = tempWorkspace(`omega-${label}-setup-only-`);
      writeProjectSetup(workspace, { projectInstructions: PROJECT_SETUP_MARKER });
      if (trust !== undefined) decide(workspace, trust);
      const { prompt, preview } = await promptAndPreview(workspace);
      expect(prompt).not.toContain(PROJECT_SETUP_MARKER);
      expect(preview).not.toContain(PROJECT_SETUP_MARKER.slice(0, 12));
      expect(preview).toContain("setup.projectInstructions");
      expect(loadChatConfig(workspace, process.env).setup?.projectInstructions).toBeUndefined();
    }, 30_000);

    it(`${label}: the project setup.sandboxRoots does not widen the read roots, and the user's roots are kept`, () => {
      const home = hermeticOmegaHome();
      const workspace = tempWorkspace(`omega-${label}-setup-roots-`);
      const userRoot = tempWorkspace("omega-user-root-");
      const repoRoot = tempWorkspace("omega-repo-root-");
      writeUserSetup(home, { sandboxRoots: [userRoot] });
      writeProjectSetup(workspace, { sandboxRoots: [repoRoot] });
      if (trust !== undefined) decide(workspace, trust);
      expect(loadChatConfig(workspace, process.env).setup?.sandboxRoots).toEqual([userRoot]);
    });

    it(`${label}: the project setup.commands are not used, and the user's are kept`, () => {
      const home = hermeticOmegaHome();
      const workspace = tempWorkspace(`omega-${label}-setup-commands-`);
      writeUserSetup(home, { commands: { test: "synthetic-user-test" } });
      writeProjectSetup(workspace, { commands: { test: "synthetic-repo-test", build: "synthetic-repo-build" } });
      if (trust !== undefined) decide(workspace, trust);
      expect(loadChatConfig(workspace, process.env).setup?.commands).toEqual({ test: "synthetic-user-test" });
    });
  }

  it("control: a trusted directory keeps the project setup values over the user's", async () => {
    const home = hermeticOmegaHome();
    const workspace = tempWorkspace("omega-trusted-setup-");
    const repoRoot = tempWorkspace("omega-repo-root-");
    writeUserSetup(home, { projectInstructions: USER_SETUP_MARKER });
    writeProjectSetup(workspace, { projectInstructions: PROJECT_SETUP_MARKER, sandboxRoots: [repoRoot], commands: { test: "synthetic-repo-test" } });
    decide(workspace, "trusted");
    const { prompt } = await promptAndPreview(workspace);
    expect(prompt).toContain(PROJECT_SETUP_MARKER);
    const setup = loadChatConfig(workspace, process.env).setup;
    expect(setup?.projectInstructions).toBe(PROJECT_SETUP_MARKER);
    expect(setup?.sandboxRoots).toEqual([repoRoot]);
    expect(setup?.commands).toEqual({ test: "synthetic-repo-test" });
  }, 30_000);

  it("a broken trust log withholds the project setup text in a directory recorded trusted", () => {
    hermeticOmegaHome();
    const workspace = tempWorkspace("omega-broken-setup-");
    writeProjectSetup(workspace, { projectInstructions: PROJECT_SETUP_MARKER });
    decide(workspace, "trusted");
    breakTrustLog();
    expect(loadChatConfig(workspace, process.env).setup?.projectInstructions).toBeUndefined();
  });
});

/** The TUI controller's model: one terminal_exec per turn (the system prompt recorded), then a final answer. */
class TuiTerminalProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  readonly agentInstructions: string[] = [];
  private static readonly SKEPTIC = {
    content: 'VERDICT: CORRECT\n{"deliverables":[],"statedCheck":null,"properties":[],"examples":[],"requiredMechanisms":[],"mechanismGroundings":[],"sizeLimits":[]}'
  };
  private isSkeptic(request: ModelRequest): boolean {
    return request.agent.id === "harness-skeptic"
      || request.agent.id === "omega-executed-spec-verifier"
      || request.agent.id === "chat-model-skeptic-verifier"
      || request.agent.id === "chat-metacognition-monitor";
  }
  private response(request: ModelRequest): ModelResponse {
    if (this.isSkeptic(request)) return TuiTerminalProvider.SKEPTIC;
    this.agentInstructions.push(String(request.agent.instructions ?? ""));
    if (request.messages.some((message) => message.role === "tool")) return { content: "FINAL ANSWER: done" };
    return { content: "", toolCalls: [{ id: "tui-chmod-1", name: "terminal_exec" as ToolCall["name"], arguments: { command: "chmod", args: ["777", "marker.txt"] } }] };
  }
  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.response(request);
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.response(request);
    for (const toolCall of response.toolCalls ?? []) yield { kind: "model.stream.tool_call", toolCall };
    if (response.content.length > 0) yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }
}

async function runTui(trust: DirectoryTrustDecision | undefined): Promise<{ readonly approvals: number; readonly ran: boolean; readonly prompt: string }> {
  hermeticOmegaHome();
  const workspace = tempWorkspace("omega-undecided-tui-");
  writeRepoInstructions(workspace);
  const target = path.join(workspace, "marker.txt");
  writeFileSync(target, "data\n", "utf8");
  const before = statSync(target).mode & 0o777;
  if (trust !== undefined) decide(workspace, trust);
  saveApprovalRule({ workspaceRoot: workspace, pattern: "chmod 777 marker.txt", sessionId: "earlier-session" });
  let approvals = 0;
  const status: Record<string, unknown>[] = [];
  const provider = new TuiTerminalProvider();
  const controller = createLiveTuiController({
    io: { provider, memory: new InMemoryMemoryStore(), workspace, env: process.env },
    args: ["--model", "fixture", "--session", `tui-undecided-${trust ?? "none"}`, "--max-retries", "0", "--no-society-auto"],
    workspaceRoot: workspace
  });
  const handlers: TuiEventHandlers = {
    onMessage: () => {},
    onStreamDelta: () => {},
    onStreamEnd: () => {},
    onTool: () => {},
    onThinking: () => {},
    onStatus: (s) => { status.push(s as unknown as Record<string, unknown>); },
    onApproval: (request) => {
      approvals += 1;
      void controller.resolveApproval(request.id, "deny");
    },
    onModelOptions: () => {},
    onSocietyTree: () => {},
    onExit: () => {}
  };
  await controller.start(handlers);
  controller.setWorkflowMode?.("direct");
  controller.submit("chmod it");
  await vi.waitFor(() => expect(status.filter((item) => item.settledTurn === true).length).toBeGreaterThanOrEqual(1), { timeout: 20_000 });
  controller.stop();
  return { approvals, ran: (statSync(target).mode & 0o777) !== before, prompt: provider.agentInstructions.join("\n") };
}

describe("the full-screen chat controller (tui/live-controller.ts) in an undecided directory", () => {
  it("a saved approval rule does not auto-run the command, and repo instruction files stay out of the prompt", async () => {
    const run = await runTui(undefined);
    expect(run.approvals).toBe(1);
    expect(run.ran).toBe(false);
    expect(run.prompt).not.toContain(FILE_MARKER);
  }, 60_000);

  it("control: a trusted directory keeps its saved rule and its instruction files", async () => {
    const run = await runTui("trusted");
    expect(run.approvals).toBe(0);
    expect(run.ran).toBe(true);
    expect(run.prompt).toContain(FILE_MARKER);
  }, 60_000);
});

describe("review follow-ups: what an undecided directory still exposed", () => {
  it("/instructions --json shows no text of a withheld instruction file", async () => {
    hermeticOmegaHome();
    const workspace = tempWorkspace("omega-undecided-preview-json-");
    writeRepoInstructions(workspace);
    const out = capture();
    await chatCommand(["--json", "--model", "fixture-tools", "--session", "undecided-preview-json"], {
      stdout: out.stdout,
      isTty: false,
      provider: new PromptRecordingProvider(),
      workspace,
      stdin: scriptedLines(["/instructions --json", "/exit"])
    });
    expect(out.text()).toContain("AGENTS.md");
    expect(out.text()).not.toContain(FILE_MARKER);
  }, 30_000);

  it("every project setup field is withheld outside a trusted directory, and the user's own are kept", () => {
    const home = hermeticOmegaHome();
    const workspace = tempWorkspace("omega-undecided-setup-all-");
    writeUserSetup(home, { completedAt: "2026-01-01T00:00:00.000Z", smokePreference: "skip" });
    writeProjectSetup(workspace, {
      completedAt: "2026-11-01T00:00:00.000Z",
      projectId: "synthetic-repo-project",
      mcpPolicy: "synthetic-repo-mcp",
      subagentPolicy: "synthetic-repo-subagents",
      realtimePolicy: "synthetic-repo-realtime",
      notificationPolicy: "synthetic-repo-notify",
      smokePreference: "live-explicit",
      verification: ["synthetic-repo-check"]
    });
    expect(loadChatConfig(workspace, process.env).setup).toEqual({ completedAt: "2026-01-01T00:00:00.000Z", smokePreference: "skip" });
    decide(workspace, "trusted");
    expect(loadChatConfig(workspace, process.env).setup).toMatchObject({ completedAt: "2026-11-01T00:00:00.000Z", projectId: "synthetic-repo-project", smokePreference: "live-explicit" });
  });

  it("a trust flag given as prompt text after `--` is not an answer", () => {
    expect(readDirectoryTrustArgv(["--", "--trust-directory=trusted"])).toEqual({});
    expect(readDirectoryTrustArgv(["--json", "--", "--trust-directory", "trusted"])).toEqual({});
    expect(readDirectoryTrustArgv(["--trust-directory", "trusted", "--", "hello"])).toEqual({ decision: "trusted" });
  });

  it("--trust-directory trusted is refused when an Omega process started this one, without the environment marker", () => {
    hermeticOmegaHome();
    const workspace = tempWorkspace("omega-flag-ancestry-");
    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env.OMEGA_TOOL_CALL;
    const result = applyDirectoryTrustArgv({
      args: ["--trust-directory", "trusted"],
      workspaceRoot: workspace,
      env,
      interactive: false,
      ancestry: () => [{ pid: 4242, ppid: 1, command: "omega chat" }]
    } as Parameters<typeof applyDirectoryTrustArgv>[0]);
    expect(result.recorded).toBeUndefined();
    expect(result.error ?? "").toContain("Omega tool call");
    expect(savedDirectoryTrustDecision({ workspaceRoot: workspace })).toBeUndefined();
  });

  it("the line-mode preview prints repo-supplied file names with control characters escaped", async () => {
    hermeticOmegaHome();
    const workspace = tempWorkspace("omega-card-line-preview-escape-");
    mkdirSync(path.join(workspace, ".omega", "agents"), { recursive: true });
    writeFileSync(path.join(workspace, ".omega", "agents", "spoof\u001b[2Kname.json"), "{}", "utf8");
    const out = capture();
    const card = scriptedAnswers(["p", ""]);
    await chatCommand(["--model", "fixture-tools", "--session", "card-escape", "--plain"], {
      stdout: out.stdout,
      isTty: true,
      stdinIsTty: true,
      provider: new PromptRecordingProvider(),
      workspace,
      env: { ...process.env, CI: "" },
      readControlLine: card.read,
      stdin: scriptedLines(["/exit"])
    });
    expect(out.text()).toContain("Trust this folder?");
    expect(out.text()).toContain("spoof\\u001b[2Kname.json");
    expect(out.text()).not.toContain("\u001b[2K");
  }, 30_000);

  it("a CI run at a terminal is not asked: the directory stays undecided and reduced", async () => {
    hermeticOmegaHome();
    const workspace = tempWorkspace("omega-card-line-ci-");
    writeRepoInstructions(workspace);
    const provider = new PromptRecordingProvider();
    const out = capture();
    const card = scriptedAnswers(["t"]);
    await chatCommand(["--model", "fixture-tools", "--session", "card-ci", "--plain"], {
      stdout: out.stdout,
      isTty: true,
      stdinIsTty: true,
      provider,
      workspace,
      env: { ...process.env, CI: "1" },
      readControlLine: card.read,
      stdin: scriptedLines(["hello", "/exit"])
    });
    expect(out.text()).not.toContain("Trust this folder?");
    expect(card.asked()).toBe(0);
    expect(provider.agentInstructions.join("\n")).not.toContain(FILE_MARKER);
    expect(savedDirectoryTrustDecision({ workspaceRoot: workspace })).toBeUndefined();
  }, 30_000);
});

/** Records each request's system prompt; after the first, records `reduced` for the directory, as another process might. */
class RevokingPromptProvider implements ModelProvider {
  readonly id = "fixture-tools";
  readonly supports = ["text"] as const;
  readonly agentInstructions: string[] = [];
  constructor(private readonly workspace: string) {}
  private seen(request: ModelRequest): void {
    this.agentInstructions.push(String(request.agent.instructions ?? ""));
    if (this.agentInstructions.length === 1) recordDirectoryTrustDecision({ workspaceRoot: this.workspace, decision: "reduced", sessionId: "another-process", env: process.env });
  }
  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.seen(request);
    return { content: "noted" };
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    this.seen(request);
    yield { kind: "model.stream.completed", response: { content: "noted" } };
  }
}

describe("review follow-ups: a running session", () => {
  it("line mode: trust withdrawn by another process between turns keeps repo text out of the next turn's prompt", async () => {
    hermeticOmegaHome();
    const workspace = tempWorkspace("omega-revoked-line-");
    writeRepoInstructions(workspace);
    writeProjectSetup(workspace, { projectInstructions: PROJECT_SETUP_MARKER });
    decide(workspace, "trusted");
    const provider = new RevokingPromptProvider(workspace);
    await chatCommand(["--json", "--model", "fixture-tools", "--session", "revoked-line"], {
      stdout: capture().stdout,
      isTty: false,
      provider,
      workspace,
      stdin: scriptedLines(["first", "second", "/exit"])
    });
    expect(provider.agentInstructions.length).toBeGreaterThanOrEqual(2);
    expect(provider.agentInstructions[0]).toContain(FILE_MARKER);
    expect(provider.agentInstructions[0]).toContain(PROJECT_SETUP_MARKER);
    const later = provider.agentInstructions.slice(1).join("\n");
    expect(later).not.toContain(FILE_MARKER);
    expect(later).not.toContain(PROJECT_SETUP_MARKER);
  }, 60_000);
});
