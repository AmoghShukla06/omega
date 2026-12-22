/**
 * Line mode (`omega chat --no-tui`), a folder with no trust decision that holds a project skill. The grade (Agents
 * step 3): after a trust decision in the session, `load_skill` still could not read the project skill, which loaded only
 * after quitting and reopening `omega chat`; line mode did not answer `/trust` at all ("Unknown slash command: /trust").
 * The rule: `/trust` asks the trust card in the session, and the decision rebuilds the skill index, `load_skill` and the
 * instruction files before the next model turn, so the skill loads in the same session. Scripted model; no network call.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ModelProvider, ModelRequest, ModelResponse, ModelStreamEvent } from "@omega/core";
import { chatCommand } from "../chat-command.js";
import { recordDirectoryTrustDecision, savedDirectoryTrustDecision } from "./directory-trust.js";

const PROJECT_NAME = "quokka-notes";
const CALL_ID = "load-quokka-line-1";
const cleanup: (() => void)[] = [];

afterEach(() => {
  for (const undo of cleanup.splice(0)) undo();
});

function scratch(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function capture(): { stdout: { write(value: string): boolean }; readonly text: () => string } {
  const buffer: string[] = [];
  return { stdout: { write(value: string) { buffer.push(value); return true; } }, text: () => buffer.join("") };
}

async function* scriptedLines(lines: readonly string[]): AsyncIterable<string> {
  for (const line of lines) yield line;
}

/** Calls `load_skill` for the project skill on a message that asks for it; records each request's tools, prompt and tool message. */
class LoadingProvider implements ModelProvider {
  readonly id = "fixture-tools";
  readonly supports = ["text"] as const;
  readonly toolMessages: string[] = [];
  readonly requests: { tools: string[]; instructions: string }[] = [];
  private respond(request: ModelRequest): ModelResponse {
    this.requests.push({ tools: (request.tools ?? []).map((tool) => tool.name), instructions: String(request.agent.instructions ?? "") });
    const answered = request.messages.find((message) => message.role === "tool" && message.toolCallId === CALL_ID);
    if (answered !== undefined) {
      this.toolMessages.push(typeof answered.content === "string" ? answered.content : JSON.stringify(answered.content));
      return { content: "done" };
    }
    const lastUser = [...request.messages].reverse().find((message) => message.role === "user");
    const text = typeof lastUser?.content === "string" ? lastUser.content : JSON.stringify(lastUser?.content ?? "");
    if (text.includes("load the quokka skill")) return { content: "", toolCalls: [{ id: CALL_ID, name: "load_skill", arguments: { name: PROJECT_NAME } }] };
    return { content: "ok" };
  }
  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.respond(request);
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.respond(request);
    for (const toolCall of response.toolCalls ?? []) yield { kind: "model.stream.tool_call", toolCall };
    if (response.content.length > 0) yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }
}

describe("line mode: /trust takes effect in the live session", () => {
  it("an undecided folder with a project skill: decide later at launch, then /trust and trust, then load_skill returns the skill in the same session", async () => {
    const home = scratch("omega-line-trust-live-home-");
    const claudeConfig = scratch("omega-line-trust-live-claude-");
    const workspace = scratch("omega-line-trust-live-ws-");
    execFileSync("git", ["-C", workspace, "init", "--quiet"], { stdio: "ignore" });
    mkdirSync(path.join(workspace, ".claude", "skills", "quokka-folder"), { recursive: true });
    writeFileSync(path.join(workspace, ".claude", "skills", "quokka-folder", "SKILL.md"), `---\nname: ${PROJECT_NAME}\ndescription: Draft QUOKKA-DESC release notes.\n---\nQUOKKA-BODY: list user-visible changes.\n`);
    writeFileSync(path.join(workspace, "AGENTS.md"), "# Repo rules\nQUOKKA-AGENTS-MARKER\n");
    // A person at a terminal: no CI marker (a CI run is not asked), a hermetic Omega home and skill folders.
    const env: NodeJS.ProcessEnv = { ...process.env, CI: "", OMEGA_HOME: home, CLAUDE_CONFIG_DIR: claudeConfig };
    delete env["OMEGA_TUI_SIM_HARD_ISOLATION"];
    delete env["OMEGA_TUI_SIM_ALLOWED_TOOLS"];
    const prior = process.env.OMEGA_HOME;
    process.env.OMEGA_HOME = home;
    cleanup.push(() => { if (prior === undefined) delete process.env.OMEGA_HOME; else process.env.OMEGA_HOME = prior; });
    const provider = new LoadingProvider();
    const out = capture();
    await chatCommand(["--model", "fixture-tools", "--session", "trust-live-line", "--plain", "--max-retries", "0"], {
      stdout: out.stdout,
      isTty: true,
      stdinIsTty: true,
      provider,
      workspace,
      env,
      // The launch card: Enter decides later (the session runs reduced, nothing saved).
      readControlLine: async () => "",
      // `/trust`, its card's answer (requires the full word `trust`), then the ask.
      stdin: scriptedLines(["/trust", "trust", "x load the quokka skill and summarise it", "/exit"])
    });
    const stdout = out.text();
    expect(stdout).not.toContain("Unknown slash command: /trust");
    expect(savedDirectoryTrustDecision({ workspaceRoot: workspace, env })).toBe("trusted");
    expect(provider.requests.length).toBeGreaterThanOrEqual(1);
    const first = provider.requests[0]!;
    expect(first.tools).toContain("load_skill");
    expect(first.instructions).toContain(PROJECT_NAME);
    expect(first.instructions).toContain("QUOKKA-AGENTS-MARKER");
    expect(provider.toolMessages).toHaveLength(1);
    expect(provider.toolMessages[0]).toContain("QUOKKA-BODY: list user-visible changes.");
    expect(provider.toolMessages[0]).not.toMatch(/not permitted|runtime tool allowlist|withheld/);
    expect(stdout).not.toMatch(/SKILL_WITHHELD_BY_DIRECTORY_TRUST|Check the connection/);
  }, 90_000);

  // Another window trusts the folder while this one runs reduced. This one says so before the request that carries the
  // folder's rules, and names the skills it loaded. On stderr, so `--json` keeps one record per line on stdout.
  it("trust saved by another chat is announced on stderr before the next request", async () => {
    const home = scratch("omega-line-trust-other-home-");
    const claudeConfig = scratch("omega-line-trust-other-claude-");
    const workspace = scratch("omega-line-trust-other-ws-");
    execFileSync("git", ["-C", workspace, "init", "--quiet"], { stdio: "ignore" });
    mkdirSync(path.join(workspace, ".claude", "skills", "quokka-folder"), { recursive: true });
    writeFileSync(path.join(workspace, ".claude", "skills", "quokka-folder", "SKILL.md"), `---\nname: ${PROJECT_NAME}\ndescription: Draft QUOKKA-DESC release notes.\n---\nQUOKKA-BODY: list user-visible changes.\n`);
    writeFileSync(path.join(workspace, "AGENTS.md"), "# Repo rules\nQUOKKA-AGENTS-MARKER\n");
    const env: NodeJS.ProcessEnv = { ...process.env, OMEGA_HOME: home, CLAUDE_CONFIG_DIR: claudeConfig };
    const prior = process.env.OMEGA_HOME;
    process.env.OMEGA_HOME = home;
    cleanup.push(() => { if (prior === undefined) delete process.env.OMEGA_HOME; else process.env.OMEGA_HOME = prior; });
    const provider = new LoadingProvider();
    const stderr: string[] = [];
    const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => { stderr.push(String(chunk)); return true; });
    cleanup.push(() => spy.mockRestore());
    let errorsBeforeLastTurn = "";
    const out = capture();
    async function* lines(): AsyncIterable<string> {
      yield "first message";
      recordDirectoryTrustDecision({ workspaceRoot: workspace, decision: "trusted", sessionId: "second-chat", env });
      yield "second message";
      errorsBeforeLastTurn = stderr.join("");
      yield "third message";
    }
    await chatCommand(["--model", "fixture-tools", "--session", "trust-other-line", "--json", "--max-retries", "0"], {
      stdout: out.stdout, isTty: false, stdinIsTty: false, provider, workspace, env, stdin: lines()
    });
    expect(provider.requests[0]!.instructions).not.toContain("QUOKKA-AGENTS-MARKER");
    expect(provider.requests[1]!.instructions).toContain("QUOKKA-AGENTS-MARKER");
    const notice = "omega chat: This directory was trusted outside this chat, so this session no longer runs REDUCED (directory trust) · AGENTS.md loaded\n";
    expect(errorsBeforeLastTurn).toContain(notice);
    expect(errorsBeforeLastTurn).toContain(`omega chat: Skills loaded (directory trusted): ${PROJECT_NAME}\n`);
    expect(stderr.join("").split(notice)).toHaveLength(2);
    for (const line of out.text().trim().split("\n")) expect(() => JSON.parse(line)).not.toThrow();
  }, 90_000);
});
