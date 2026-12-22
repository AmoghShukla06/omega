/**
 * The full-screen chat, `load_skill` naming a project skill after the start trust card chose "run reduced". The grade
 * (S6): the tool card read "Tool load_skill couldn't complete. [TUI-TOOL-001] Invalid input for load_skill:
 * input.name must be one of … Check the connection and configuration, then retry.", which names neither directory trust
 * nor `/trust`. The rule: the card and the tool result the model reads name directory trust and `/trust`, carry neither
 * the skill's text nor its description, and the card drops the connection tail. runs a folder with no trust
 * decision reduced, and the skill loader keeps that folder's project skill files out at load, so the first case records
 * a trusted decision before start; the (undecided) cases pin the trust line for a folder with no decision, with and
 * without "run reduced" on the card. Scripted model; no network call.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryMemoryStore, type ModelProvider, type ModelRequest, type ModelResponse, type ModelStreamEvent } from "@omega/core";
import { createLiveTuiController } from "./live-controller.js";
import type { ChatTuiController, TuiEventHandlers, TuiStatus, TuiTool } from "./types.js";
import { holdDirectoryTrustForSession, recordDirectoryTrustDecision } from "../directory-trust.js";

const PROJECT_FOLDER = "notes-folder";
const PROJECT_NAME = "quokka-notes";
const USER_NAME = "commit-style";
const CALL_ID = "load-quokka-1";
const SKEPTIC_AGENT_IDS = new Set(["harness-skeptic", "omega-executed-spec-verifier", "chat-model-skeptic-verifier"]);
const SKEPTIC_RESPONSE: ModelResponse = {
  content: 'VERDICT: CORRECT\n{"deliverables":[],"statedCheck":null,"properties":[],"examples":[],"requiredMechanisms":[],"mechanismGroundings":[],"sizeLimits":[]}'
};

/** Calls `load_skill` for the project skill on a message that asks for it, then answers; records each tool message it reads. */
class LoadingProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  readonly toolMessages: string[] = [];
  private respond(request: ModelRequest): ModelResponse {
    if (SKEPTIC_AGENT_IDS.has(request.agent.id)) return SKEPTIC_RESPONSE;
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

const started: { controller: ChatTuiController; dirs: string[] }[] = [];

afterEach(async () => {
  while (started.length > 0) {
    const entry = started.pop()!;
    if (entry.controller.shutdown !== undefined) await entry.controller.shutdown();
    else entry.controller.stop();
    for (const dir of entry.dirs) await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  }
});

const md = (name: string, description: string, body: string): string => `---\nname: ${name}\ndescription: ${description}\n---\n${body}\n`;

function write(dir: string, folder: string, text: string): void {
  mkdirSync(path.join(dir, folder), { recursive: true });
  writeFileSync(path.join(dir, folder, "SKILL.md"), text);
}

describe("full-screen chat: load_skill on a withheld project skill names directory trust", () => {
  it("after run reduced on the trust card: the card and the model's tool result name directory trust and /trust", async () => {
    const workspaceRoot = await mkdtemp(path.join(tmpdir(), "omega-tui-skill-load-ws-"));
    const home = await mkdtemp(path.join(tmpdir(), "omega-tui-skill-load-home-"));
    const claudeConfig = await mkdtemp(path.join(tmpdir(), "omega-tui-skill-load-claude-"));
    execFileSync("git", ["-C", workspaceRoot, "init", "--quiet"], { stdio: "ignore" });
    write(path.join(workspaceRoot, ".claude", "skills"), PROJECT_FOLDER, md(PROJECT_NAME, "Draft QUOKKA-DESC release notes.", "QUOKKA-BODY: list user-visible changes."));
    write(path.join(home, "skills"), USER_NAME, md(USER_NAME, "Write commit messages in the house style.", "Subject under 60 characters."));
    const env = { ...process.env, OMEGA_HOME: home, CLAUDE_CONFIG_DIR: claudeConfig } as NodeJS.ProcessEnv;
    delete env["OMEGA_TUI_SIM_HARD_ISOLATION"];
    delete env["OMEGA_TUI_SIM_ALLOWED_TOOLS"];
    recordDirectoryTrustDecision({ workspaceRoot, decision: "trusted", sessionId: "test", env });
    const tools: TuiTool[] = [];
    const status: Partial<TuiStatus>[] = [];
    const handlers: TuiEventHandlers = {
      onMessage: () => {},
      onStreamDelta: () => {},
      onStreamEnd: () => {},
      onTool: (tool) => tools.push(tool),
      onThinking: () => {},
      onStatus: (next) => status.push(next),
      onApproval: () => {},
      onModelOptions: () => {},
      onExit: () => {}
    };
    const provider = new LoadingProvider();
    const controller = createLiveTuiController({
      io: { provider, memory: new InMemoryMemoryStore(), workspace: workspaceRoot, env },
      args: ["--model", "fixture", "--max-retries", "0", "--no-society-auto"],
      workspaceRoot
    });
    started.push({ controller, dirs: [workspaceRoot, home, claudeConfig] });
    await controller.start(handlers);
    controller.setWorkflowMode?.("direct");
    holdDirectoryTrustForSession({ workspaceRoot, decision: "reduced", env });
    controller.applyDirectoryTrust?.();
    controller.submit("x load the quokka skill and summarise it");
    await vi.waitFor(() => {
      expect(status.some((frame) => frame.busy === false && frame.settledTurn === true)).toBe(true);
    }, { timeout: 30_000 });

    const card = [...tools].reverse().find((tool) => tool.name === "load_skill" && tool.output !== undefined);
    expect(card?.output).toContain("directory runs reduced");
    expect(card?.output).toContain("/trust");
    expect(card?.output).not.toMatch(/TUI-TOOL-001|Check the connection|must be one of/);
    expect(card?.output).not.toMatch(/QUOKKA-BODY|QUOKKA-DESC/);

    expect(provider.toolMessages).toHaveLength(1);
    const seen = provider.toolMessages[0]!;
    expect(seen).toContain(`comes from this project, and this directory runs reduced (or its trust log does not verify), so its text is withheld.`);
    expect(seen).toContain("/trust");
    expect(seen).toContain("omega permissions trust-directory trusted");
    expect(seen).not.toMatch(/QUOKKA-BODY|QUOKKA-DESC|must be one of/);
  }, 90_000);

  for (const card of [undefined, "reduced"] as const) {
    it(`(undecided) a folder with no trust decision${card === undefined ? "" : ", then run reduced on the trust card"}: the card and the model's tool result name directory trust and /trust`, async () => {
      const { card: shown, toolMessages } = await loadProjectSkillUndecided(card);
      expect(shown?.output).toContain("directory runs reduced");
      expect(shown?.output).toContain("/trust");
      expect(shown?.output).not.toMatch(/TUI-TOOL-001|Check the connection|must be one of/);
      expect(shown?.output).not.toMatch(/QUOKKA-BODY|QUOKKA-DESC/);

      expect(toolMessages).toHaveLength(1);
      const seen = toolMessages[0]!;
      expect(seen).toContain(`No stored skill is loaded under the name \\"${PROJECT_NAME}\\". Loaded: ${USER_NAME}. Project skills are withheld because this directory runs reduced (or its trust log does not verify)`);
      expect(seen).toContain("/trust");
      expect(seen).toContain("omega permissions trust-directory trusted");
      expect(seen).not.toMatch(/QUOKKA-BODY|QUOKKA-DESC|must be one of/);
    }, 90_000);
  }
});

/**
 * The full-screen chat in a folder with no trust decision: the skill loader keeps the project skill folder out at load
 * and lists it by folder, so a call naming the skill gets the no-stored-skill message with the trust line. `card` is the
 * start trust card's decision, held as the card holds it, when given.
 */
async function loadProjectSkillUndecided(card: "reduced" | undefined): Promise<{ card: TuiTool | undefined; toolMessages: readonly string[] }> {
  const workspaceRoot = await mkdtemp(path.join(tmpdir(), "omega-tui-skill-load-ws-"));
  const home = await mkdtemp(path.join(tmpdir(), "omega-tui-skill-load-home-"));
  const claudeConfig = await mkdtemp(path.join(tmpdir(), "omega-tui-skill-load-claude-"));
  execFileSync("git", ["-C", workspaceRoot, "init", "--quiet"], { stdio: "ignore" });
  write(path.join(workspaceRoot, ".claude", "skills"), PROJECT_FOLDER, md(PROJECT_NAME, "Draft QUOKKA-DESC release notes.", "QUOKKA-BODY: list user-visible changes."));
  write(path.join(home, "skills"), USER_NAME, md(USER_NAME, "Write commit messages in the house style.", "Subject under 60 characters."));
  const env = { ...process.env, OMEGA_HOME: home, CLAUDE_CONFIG_DIR: claudeConfig } as NodeJS.ProcessEnv;
  delete env["OMEGA_TUI_SIM_HARD_ISOLATION"];
  delete env["OMEGA_TUI_SIM_ALLOWED_TOOLS"];
  const tools: TuiTool[] = [];
  const status: Partial<TuiStatus>[] = [];
  const handlers: TuiEventHandlers = {
    onMessage: () => {},
    onStreamDelta: () => {},
    onStreamEnd: () => {},
    onTool: (tool) => tools.push(tool),
    onThinking: () => {},
    onStatus: (next) => status.push(next),
    onApproval: () => {},
    onModelOptions: () => {},
    onExit: () => {}
  };
  const provider = new LoadingProvider();
  const controller = createLiveTuiController({
    io: { provider, memory: new InMemoryMemoryStore(), workspace: workspaceRoot, env },
    args: ["--model", "fixture", "--max-retries", "0", "--no-society-auto"],
    workspaceRoot
  });
  started.push({ controller, dirs: [workspaceRoot, home, claudeConfig] });
  await controller.start(handlers);
  controller.setWorkflowMode?.("direct");
  if (card !== undefined) {
    holdDirectoryTrustForSession({ workspaceRoot, decision: card, env });
    controller.applyDirectoryTrust?.();
  }
  controller.submit("x load the quokka skill and summarise it");
  await vi.waitFor(() => {
    expect(status.some((frame) => frame.busy === false && frame.settledTurn === true)).toBe(true);
  }, { timeout: 30_000 });
  return { card: [...tools].reverse().find((tool) => tool.name === "load_skill" && tool.output !== undefined), toolMessages: provider.toolMessages };
}
