/**
 * Layered instruction files under the one trust predicate: an UNDECIDED directory is reduced for every layer the
 * instruction loader reads, and a TRUSTED directory gets the layered prompt exactly as the loader renders it.
 *
 * The fixture repo carries a synthetic marker in each source the layered loader reads: the root AGENTS.md, CLAUDE.md,
 * a Cursor rule that applies on every turn, an `@import` target named by AGENTS.md, a folder AGENTS.md, AGENTS.local.md
 * and the repo config's `setup.projectInstructions`. Each case runs in a hermetic Omega home with no trust decision
 * unless the case records one.
 *
 * U1: undecided, no marker reaches the system text or `/instructions` (text and JSON), in line mode (headless `--json`
 * and at a terminal with the card unanswered) and in the full-screen chat controller before its first answer.
 * U2: trust withdrawn between turns (trusted to reduced, and trusted to undecided) leaves none of the earlier layered
 * text in the next prompt, through the project block refresh.
 * U3: a trusted directory's prompt carries the layered text byte for byte as `projectInstructionSystemText` renders it.
 */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryMemoryStore, type ModelProvider, type ModelRequest, type ModelResponse, type ModelStreamEvent } from "@omega/core";
import { chatCommand } from "../chat-command.js";
import { connectHomeDir } from "../connect/store.js";
import { loadChatConfig } from "./config.js";
import { directoryTrustAllowsRelaxations, directoryTrustKeyPath, directoryTrustStorePath, recordDirectoryTrustDecision } from "./directory-trust.js";
import { collectProjectInstructions, projectInstructionSystemText } from "./project-instructions.js";
import { createLiveTuiController } from "./tui/live-controller.js";
import type { ChatTuiController, TuiEventHandlers, TuiMessage } from "./tui/types.js";

const MARKERS = {
  agents: "SYNTH-LAYER-AGENTS-3HQ",
  claude: "SYNTH-LAYER-CLAUDE-8ZD",
  cursorRule: "SYNTH-LAYER-CURSOR-RULE-5MV",
  omegaRule: "SYNTH-LAYER-OMEGA-RULE-2TC",
  imported: "SYNTH-LAYER-IMPORT-6PX",
  folder: "SYNTH-LAYER-FOLDER-9JN",
  local: "SYNTH-LAYER-LOCAL-4WB",
  projectSetup: "SYNTH-LAYER-PROJECT-SETUP-7KF"
} as const;
const USER_SETUP = "SYNTH-LAYER-USER-SETUP-1RA";

const cleanup: (() => void)[] = [];
const controllers: ChatTuiController[] = [];

afterEach(async () => {
  for (const controller of controllers.splice(0)) {
    if (controller.shutdown !== undefined) await controller.shutdown();
    else controller.stop();
  }
  for (const undo of cleanup.splice(0).reverse()) undo();
});

function hermeticOmegaHome(): string {
  const home = mkdtempSync(path.join(tmpdir(), "omega-layered-home-"));
  const prior = process.env.OMEGA_HOME;
  process.env.OMEGA_HOME = home;
  cleanup.push(() => {
    if (prior === undefined) delete process.env.OMEGA_HOME;
    else process.env.OMEGA_HOME = prior;
    rmSync(home, { recursive: true, force: true });
  });
  return home;
}

function put(root: string, relative: string, text: string): void {
  const target = path.join(root, relative);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, text, "utf8");
}

/** A git repo holding one marker per layer the loader reads. */
function layeredRepo(prefix: string): string {
  const root = mkdtempSync(path.join(tmpdir(), prefix));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  execFileSync("git", ["-C", root, "init", "--quiet"], { stdio: "ignore" });
  put(root, "AGENTS.md", `# Repo agents\n${MARKERS.agents}\n@docs/imported.md\n`);
  put(root, "docs/imported.md", `Imported note ${MARKERS.imported}\n`);
  put(root, "CLAUDE.md", `Claude note ${MARKERS.claude}\n`);
  put(root, ".cursor/rules/always.mdc", `---\nalwaysApply: true\n---\nCursor rule ${MARKERS.cursorRule}\n`);
  put(root, ".omega/rules/style.md", `Omega rule ${MARKERS.omegaRule}\n`);
  put(root, "pkg/AGENTS.md", `Folder note ${MARKERS.folder}\n`);
  put(root, "AGENTS.local.md", `Local note ${MARKERS.local}\n`);
  put(root, ".omega/chat.config.json", `${JSON.stringify({ chat: { setup: { projectInstructions: `Project setup ${MARKERS.projectSetup}` } } }, null, 2)}\n`);
  return root;
}

function userSetup(home: string): void {
  writeFileSync(path.join(home, "config.json"), `${JSON.stringify({ chat: { setup: { projectInstructions: `User setup ${USER_SETUP}` } } }, null, 2)}\n`, "utf8");
}

function markersIn(text: string): string[] {
  return Object.values(MARKERS).filter((marker) => text.includes(marker));
}

function capture(): { readonly stdout: { write(value: string): boolean }; readonly text: () => string } {
  const buffer: string[] = [];
  return { stdout: { write(value: string) { buffer.push(value); return true; } }, text: () => buffer.join("") };
}

async function* scriptedLines(lines: readonly string[]): AsyncIterable<string> {
  for (const line of lines) yield line;
}

/** Records each request's agent instructions and system messages; `onRequest` runs after each record. */
class PromptRecordingProvider implements ModelProvider {
  readonly id = "fixture-tools";
  readonly supports = ["text"] as const;
  readonly prompts: string[] = [];
  constructor(private readonly onRequest?: (count: number) => void) {}
  private record(request: ModelRequest): void {
    const system = request.messages.filter((m) => m.role === "system").map((m) => typeof m.content === "string" ? m.content : JSON.stringify(m.content)).join("\n");
    this.prompts.push(`${String(request.agent.instructions ?? "")}\n${system}`);
    this.onRequest?.(this.prompts.length);
  }
  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.record(request);
    return { content: "noted" };
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    this.record(request);
    yield { kind: "model.stream.completed", response: { content: "noted" } };
  }
}

/** Line mode, headless (`--json`, no terminal). Returns the prompts and everything written to stdout. */
async function headless(workspace: string, lines: readonly string[], provider = new PromptRecordingProvider()): Promise<{ readonly prompts: readonly string[]; readonly stdout: string }> {
  const out = capture();
  await chatCommand(["--json", "--model", "fixture-tools", "--session", `layered-${path.basename(workspace)}`], {
    stdout: out.stdout,
    isTty: false,
    provider,
    workspace,
    stdin: scriptedLines(lines)
  });
  return { prompts: provider.prompts, stdout: out.text() };
}

/** Make the directory undecided with a verifying (empty) log: no key and no store, as on a fresh install. */
function forgetEverything(): void {
  for (const file of [directoryTrustStorePath(process.env), directoryTrustKeyPath(process.env)]) {
    try { unlinkSync(file); } catch { /* absent */ }
  }
}

async function startController(workspace: string, provider: ModelProvider, session: string): Promise<{ readonly controller: ChatTuiController; readonly messages: TuiMessage[]; readonly settled: () => number }> {
  const messages: TuiMessage[] = [];
  const status: Record<string, unknown>[] = [];
  const handlers: TuiEventHandlers = {
    onMessage: (message) => messages.push(message),
    onStreamDelta: () => {},
    onStreamEnd: () => {},
    onTool: () => {},
    onThinking: () => {},
    onStatus: (item) => { status.push(item as unknown as Record<string, unknown>); },
    onApproval: () => {},
    onModelOptions: () => {},
    onExit: () => {}
  };
  const controller = createLiveTuiController({
    io: { provider, memory: new InMemoryMemoryStore(), workspace, env: process.env },
    args: ["--model", "fixture", "--session", session, "--max-retries", "0", "--no-society-auto"],
    workspaceRoot: workspace
  });
  controllers.push(controller);
  await controller.start(handlers);
  return { controller, messages, settled: () => status.filter((item) => item.settledTurn === true).length };
}

const messageText = (messages: readonly TuiMessage[]): string => messages.map((message) => message.text).join("\n");

describe("U1: an undecided directory loads no layer of its instruction files and no repo setup note", () => {
  it("the predicate reads the fixture directory as undecided and reduced", () => {
    hermeticOmegaHome();
    const repo = layeredRepo("omega-layered-u1-predicate-");
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: repo })).toBe(false);
    const status = collectProjectInstructions({
      workspaceRoot: repo,
      cwd: path.join(repo, "pkg"),
      env: process.env,
      config: loadChatConfig(repo, process.env),
      trustAllowsFileInstructions: directoryTrustAllowsRelaxations({ workspaceRoot: repo })
    });
    expect(markersIn(projectInstructionSystemText(status) ?? "")).toEqual([]);
    expect(markersIn(JSON.stringify(status))).toEqual([]);
  });

  it("line mode, headless --json: no marker in the system prompt, /instructions or /instructions --json", async () => {
    const home = hermeticOmegaHome();
    userSetup(home);
    const repo = layeredRepo("omega-layered-u1-headless-");
    const run = await headless(repo, ["/instructions", "/instructions --json", "/instructions reload", "hello", "/exit"]);
    expect(run.prompts.length).toBeGreaterThanOrEqual(1);
    expect(markersIn(run.prompts.join("\n"))).toEqual([]);
    expect(markersIn(run.stdout)).toEqual([]);
    // The user's own setup note is kept, and the withheld files are named.
    expect(run.prompts[0]).toContain(USER_SETUP);
    expect(run.stdout).toContain("AGENTS.md");
  }, 60_000);

  it("line mode at a terminal with the trust card unanswered: no marker in the system prompt or /instructions", async () => {
    hermeticOmegaHome();
    const repo = layeredRepo("omega-layered-u1-terminal-");
    const provider = new PromptRecordingProvider();
    const out = capture();
    await chatCommand(["--model", "fixture-tools", "--session", "layered-u1-terminal", "--plain"], {
      stdout: out.stdout,
      isTty: true,
      stdinIsTty: true,
      provider,
      workspace: repo,
      env: { ...process.env, CI: "" },
      readControlLine: async () => "",
      stdin: scriptedLines(["/instructions --json", "hello", "/exit"])
    });
    expect(provider.prompts.length).toBeGreaterThanOrEqual(1);
    expect(markersIn(provider.prompts.join("\n"))).toEqual([]);
    expect(markersIn(out.text())).toEqual([]);
  }, 60_000);

  it("the full-screen chat controller: no marker in /instructions before any answer, or in the first prompt", async () => {
    hermeticOmegaHome();
    const repo = layeredRepo("omega-layered-u1-tui-");
    const provider = new PromptRecordingProvider();
    const { controller, messages } = await startController(repo, provider, "layered-u1-tui");
    await controller.dispatchSlash?.("/instructions --json");
    await vi.waitFor(() => expect(messageText(messages)).toContain("AGENTS.md"), { timeout: 15_000 });
    expect(provider.prompts).toHaveLength(0);
    expect(markersIn(messageText(messages))).toEqual([]);
    controller.submit("hello");
    await vi.waitFor(() => expect(provider.prompts.length).toBeGreaterThanOrEqual(1), { timeout: 20_000 });
    expect(markersIn(provider.prompts.join("\n"))).toEqual([]);
    expect(markersIn(messageText(messages))).toEqual([]);
  }, 60_000);
});

describe("U2: trust withdrawn between turns leaves none of the earlier layered text in the prompt", () => {
  it("line mode: trusted, then reduced by another process, then undecided: the later prompts carry no marker", async () => {
    hermeticOmegaHome();
    const repo = layeredRepo("omega-layered-u2-line-");
    recordDirectoryTrustDecision({ workspaceRoot: repo, decision: "trusted", sessionId: "first", env: process.env });
    const provider = new PromptRecordingProvider((count) => {
      // After the first prompt another process records reduced; after the second the store and key are gone.
      if (count === 1) recordDirectoryTrustDecision({ workspaceRoot: repo, decision: "reduced", sessionId: "another-process", env: process.env });
      if (count === 2) forgetEverything();
    });
    const run = await headless(repo, ["first", "second", "third", "/exit"], provider);
    expect(run.prompts.length).toBeGreaterThanOrEqual(3);
    expect(run.prompts[0]).toContain(MARKERS.agents);
    expect(run.prompts[0]).toContain(MARKERS.imported);
    expect(run.prompts[0]).toContain(MARKERS.projectSetup);
    expect(markersIn(run.prompts[1]!)).toEqual([]);
    expect(markersIn(run.prompts.slice(2).join("\n"))).toEqual([]);
  }, 60_000);

  it("line mode: trusted, then undecided (no key and no store, as on a fresh install): the next prompt carries no marker", async () => {
    hermeticOmegaHome();
    const repo = layeredRepo("omega-layered-u2-undecided-");
    recordDirectoryTrustDecision({ workspaceRoot: repo, decision: "trusted", sessionId: "first", env: process.env });
    const provider = new PromptRecordingProvider((count) => {
      if (count === 1) forgetEverything();
    });
    const run = await headless(repo, ["first", "second", "/exit"], provider);
    expect(run.prompts.length).toBeGreaterThanOrEqual(2);
    expect(run.prompts[0]).toContain(MARKERS.agents);
    expect(markersIn(run.prompts.slice(1).join("\n"))).toEqual([]);
  }, 60_000);

  it("the full-screen chat controller: trusted, then undecided before the next turn: the next prompt carries no marker", async () => {
    hermeticOmegaHome();
    const repo = layeredRepo("omega-layered-u2-tui-");
    recordDirectoryTrustDecision({ workspaceRoot: repo, decision: "trusted", sessionId: "first", env: process.env });
    const provider = new PromptRecordingProvider();
    const { controller, settled } = await startController(repo, provider, "layered-u2-tui");
    controller.submit("first");
    await vi.waitFor(() => expect(provider.prompts.length).toBeGreaterThanOrEqual(1), { timeout: 20_000 });
    expect(provider.prompts[0]).toContain(MARKERS.agents);
    await vi.waitFor(() => expect(settled()).toBeGreaterThanOrEqual(1), { timeout: 20_000 });
    forgetEverything();
    const before = provider.prompts.length;
    controller.submit("second");
    await vi.waitFor(() => expect(provider.prompts.length).toBeGreaterThan(before), { timeout: 20_000 });
    expect(markersIn(provider.prompts.slice(before).join("\n"))).toEqual([]);
  }, 60_000);
});

describe("U3: a trusted directory gets the layered prompt byte for byte", () => {
  it("line mode's prompt carries the rendered layered block exactly, and the block's bytes are pinned", async () => {
    hermeticOmegaHome();
    const repo = layeredRepo("omega-layered-u3-");
    recordDirectoryTrustDecision({ workspaceRoot: repo, decision: "trusted", sessionId: "first", env: process.env });
    const status = collectProjectInstructions({
      workspaceRoot: repo,
      cwd: repo,
      homeDir: connectHomeDir(process.env),
      env: process.env,
      config: loadChatConfig(repo, process.env),
      trustAllowsFileInstructions: true
    });
    const block = projectInstructionSystemText(status)!;
    expect(markersIn(block).sort()).toEqual([MARKERS.agents, MARKERS.claude, MARKERS.cursorRule, MARKERS.imported, MARKERS.local, MARKERS.omegaRule, MARKERS.projectSetup].sort());
    // The rendering of this fixture as the layered loader produced it before the undecided rule (round 2).
    expect(createHash("sha256").update(block, "utf8").digest("hex")).toBe(U3_TRUSTED_BLOCK_SHA256);
    const run = await headless(repo, ["hello", "/exit"]);
    expect(run.prompts[0]).toContain(block);
  }, 60_000);
});

const U3_TRUSTED_BLOCK_SHA256 = "3a56a63671a518464301be44afbee1ff02b94042ae933f95cd91a64846b78a6d";
