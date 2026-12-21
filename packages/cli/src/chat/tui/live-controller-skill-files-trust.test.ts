/**
 * The full-screen chat builds its skill index at startup; in a trusted folder a project SKILL.md is in that index. The
 * grade: choosing "run reduced" on the card left the project skill's name and description in the model's instructions
 * and in `load_skill`'s names. Here the card's decision is held as the card holds it, then `applyDirectoryTrust()` runs
 * as the card calls it, and the next model request carries no project skill text in its instructions or its tools. A
 * user skill stays in both. runs a folder with no decision reduced, so the (c) cases record a trusted decision
 * first, and (d) pins that a folder with no decision keeps the project skill out of the first request.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryMemoryStore, type ModelProvider, type ModelRequest, type ModelStreamEvent } from "@omega/core";
import { createLiveTuiController } from "./live-controller.js";
import type { ChatTuiController, TuiEventHandlers } from "./types.js";
import { holdDirectoryTrustForSession, recordDirectoryTrustDecision } from "../directory-trust.js";

const PROJECT_FOLDER = "notes-folder";
const PROJECT_NAME = "quokka-notes";
const PROJECT_DESCRIPTION = "Draft QUOKKA-DESC release notes from the repository.";
const USER_NAME = "commit-style";

interface Seen { readonly instructions: string; readonly tools: string }

/** Records each request's instructions and the tools it offers, read through JSON as a provider sends them. */
class RecordingProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  readonly seen: Seen[] = [];
  private record(request: ModelRequest): void {
    const system = request.messages.filter((m) => m.role === "system").map((m) => typeof m.content === "string" ? m.content : JSON.stringify(m.content)).join("\n");
    this.seen.push({ instructions: `${request.agent.instructions ?? ""}\n${system}`, tools: JSON.stringify(request.tools ?? []) });
  }
  async generate(request: ModelRequest): Promise<{ content: string }> {
    this.record(request);
    return { content: "ok" };
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    this.record(request);
    yield { kind: "model.stream.completed", response: { content: "ok" } };
  }
}

const started: { controller: ChatTuiController; dirs: string[] }[] = [];

afterEach(async () => {
  while (started.length > 0) {
    const entry = started.pop()!;
    if (entry.controller.shutdown !== undefined) {
      await entry.controller.shutdown();
    } else {
      entry.controller.stop();
    }
    for (const dir of entry.dirs) await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  }
});

const md = (name: string, description: string, body: string): string => `---\nname: ${name}\ndescription: ${description}\n---\n${body}\n`;

function write(dir: string, folder: string, text: string): void {
  mkdirSync(path.join(dir, folder), { recursive: true });
  writeFileSync(path.join(dir, folder, "SKILL.md"), text);
}

async function startController(withUserSkill: boolean, trusted = true): Promise<{ controller: ChatTuiController; provider: RecordingProvider; workspaceRoot: string; env: NodeJS.ProcessEnv }> {
  const workspaceRoot = await mkdtemp(path.join(tmpdir(), "omega-tui-skill-trust-ws-"));
  const home = await mkdtemp(path.join(tmpdir(), "omega-tui-skill-trust-home-"));
  const claudeConfig = await mkdtemp(path.join(tmpdir(), "omega-tui-skill-trust-claude-"));
  execFileSync("git", ["-C", workspaceRoot, "init", "--quiet"], { stdio: "ignore" });
  write(path.join(workspaceRoot, ".claude", "skills"), PROJECT_FOLDER, md(PROJECT_NAME, PROJECT_DESCRIPTION, "QUOKKA-BODY: list user-visible changes."));
  if (withUserSkill) write(path.join(home, "skills"), USER_NAME, md(USER_NAME, "Write commit messages in the house style.", "Subject under 60 characters."));
  const env = { ...process.env, OMEGA_HOME: home, CLAUDE_CONFIG_DIR: claudeConfig } as NodeJS.ProcessEnv;
  delete env["OMEGA_TUI_SIM_HARD_ISOLATION"];
  delete env["OMEGA_TUI_SIM_ALLOWED_TOOLS"];
  if (trusted) recordDirectoryTrustDecision({ workspaceRoot, decision: "trusted", sessionId: "test", env });
  const handlers: TuiEventHandlers = {
    onMessage: () => {},
    onStreamDelta: () => {},
    onStreamEnd: () => {},
    onTool: () => {},
    onThinking: () => {},
    onStatus: () => {},
    onApproval: () => {},
    onModelOptions: () => {},
    onExit: () => {}
  };
  const provider = new RecordingProvider();
  const controller = createLiveTuiController({
    io: { provider, memory: new InMemoryMemoryStore(), workspace: workspaceRoot, env },
    args: ["--model", "fixture", "--no-society-auto"],
    workspaceRoot
  });
  started.push({ controller, dirs: [workspaceRoot, home, claudeConfig] });
  await controller.start(handlers);
  return { controller, provider, workspaceRoot, env };
}

async function nextRequest(controller: ChatTuiController, provider: RecordingProvider, text: string): Promise<Seen> {
  const before = provider.seen.length;
  controller.submit(text);
  await vi.waitFor(() => expect(provider.seen.length).toBeGreaterThan(before), { timeout: 15_000 });
  return provider.seen[before]!;
}

function expectNoProjectSkill(seen: Seen): void {
  for (const text of [seen.instructions, seen.tools]) {
    expect(text).not.toContain(PROJECT_NAME);
    expect(text).not.toContain("QUOKKA-DESC");
  }
}

describe("(c) live controller: run reduced on the trust card drops the project skill from the next request", () => {
  it("with no user skill: the index built at startup loses the project skill after the card decides reduced", async () => {
    const { controller, provider, workspaceRoot, env } = await startController(false);
    expect((await nextRequest(controller, provider, "first")).instructions).toContain(PROJECT_NAME);
    holdDirectoryTrustForSession({ workspaceRoot, decision: "reduced", env });
    controller.applyDirectoryTrust?.();
    const second = await nextRequest(controller, provider, "second");
    expectNoProjectSkill(second);
    expect((JSON.parse(second.tools) as { name: string }[]).map((tool) => tool.name)).not.toContain("load_skill");
    expect(controller.listLearnedSkills?.().join("\n") ?? "").not.toContain("QUOKKA-DESC");
  }, 90_000);

  it("with a user skill: the user skill stays in the instructions and in load_skill", async () => {
    const { controller, provider, workspaceRoot, env } = await startController(true);
    const first = await nextRequest(controller, provider, "first");
    expect(first.instructions).toContain(PROJECT_NAME);
    expect(first.instructions).toContain(USER_NAME);
    holdDirectoryTrustForSession({ workspaceRoot, decision: "reduced", env });
    controller.applyDirectoryTrust?.();
    const second = await nextRequest(controller, provider, "second");
    expectNoProjectSkill(second);
    expect(second.instructions).toContain(`- ${USER_NAME} (skill file · user `);
    expect(second.tools).toContain(USER_NAME);
  }, 90_000);
});

describe("(d) live controller: a folder with no trust decision runs reduced from the start", () => {
  it("undecided at start: the first request carries the user skill and no project skill", async () => {
    const { controller, provider } = await startController(true, false);
    const first = await nextRequest(controller, provider, "first");
    expectNoProjectSkill(first);
    expect(first.instructions).toContain(`- ${USER_NAME} (skill file · user `);
    expect(first.tools).toContain(USER_NAME);
    expect(controller.listLearnedSkills?.().join("\n") ?? "").not.toContain("QUOKKA-DESC");
  }, 90_000);
});
