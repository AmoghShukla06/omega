/**
 * The full-screen chat, `load_skill` naming a withheld project skill with a key besides `name` (a model often adds one,
 * such as `reason`). The walk-lead grade: "load_skill on a withheld project skill fails as 'Invalid input … must be one
 * of "house-…' with the hint 'Check the connection and configuration, then retry.'", which names neither directory
 * trust nor /trust. The rule: the card is the trust card (TUI-TOOL-008) with `/trust`, and the model reads the trust refusal.
 * Scripted model; no network call.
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
import { holdDirectoryTrustForSession } from "../directory-trust.js";

const PROJECT_FOLDER = "notes-folder";
const PROJECT_NAME = "quokka-notes";
const USER_NAME = "house-style";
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
    if (text.includes("load the quokka skill")) return { content: "", toolCalls: [{ id: CALL_ID, name: "load_skill", arguments: { name: PROJECT_NAME, reason: "summarise the notes" } }] };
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

describe("full-screen chat: load_skill with an extra key on a withheld project skill names directory trust", () => {
  it("after run reduced: the card is the trust card with /trust and the model reads the trust refusal", async () => {
    const workspaceRoot = await mkdtemp(path.join(tmpdir(), "omega-tui-skill-extra-ws-"));
    const home = await mkdtemp(path.join(tmpdir(), "omega-tui-skill-extra-home-"));
    const claudeConfig = await mkdtemp(path.join(tmpdir(), "omega-tui-skill-extra-claude-"));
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
    holdDirectoryTrustForSession({ workspaceRoot, decision: "reduced", env });
    controller.applyDirectoryTrust?.();
    controller.submit("x load the quokka skill and summarise it");
    await vi.waitFor(() => {
      expect(status.some((frame) => frame.busy === false && frame.settledTurn === true)).toBe(true);
    }, { timeout: 30_000 });

    const card = [...tools].reverse().find((tool) => tool.name === "load_skill" && tool.output !== undefined);
    expect(card?.output).toContain("directory runs reduced");
    expect(card?.output).toContain("[TUI-TOOL-008]");
    expect(card?.output).toContain("[SKILL_WITHHELD_BY_DIRECTORY_TRUST]"); // one refusal for both paths: line mode's code and a Next line with /trust
    expect(card?.output).toContain("Next: Type /trust to trust this folder, then ask again.");
    expect(card?.output).toContain("/trust");
    expect(card?.output).not.toMatch(/TUI-TOOL-001|Check the connection|must be one of/);
    expect(card?.output).not.toMatch(/QUOKKA-BODY|QUOKKA-DESC/);

    expect(provider.toolMessages).toHaveLength(1);
    const seen = provider.toolMessages[0]!;
    expect(seen).toContain("Project skills are withheld because this directory runs reduced (or its trust log does not verify)"); // the merged wording (lead ruling): T13's refusal for a folder with no prior decision
    expect(seen).toContain("/trust");
    expect(seen).toContain("omega permissions trust-directory trusted");
    expect(seen).not.toMatch(/QUOKKA-BODY|QUOKKA-DESC|must be one of/);
  }, 90_000);
});
