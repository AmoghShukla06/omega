import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  InMemoryDurableRunStore,
  type ModelProvider,
  type ModelRequest,
  type ModelStreamEvent,
} from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { recordDirectoryTrustDecision } from "../directory-trust.js";
import { createLiveTuiController } from "./live-controller.js";
import { tuiTurnQueueOf } from "./turn-queue.js";
import type { ChatTuiController, TuiEventHandlers, TuiMessage, TuiStatus } from "./types.js";

const SKEPTIC = {
  content:
    'VERDICT: CORRECT\n{"deliverables":[],"statedCheck":null,"properties":[],"examples":[],"requiredMechanisms":[],"mechanismGroundings":[],"sizeLimits":[]}',
} as const;

class ScriptedProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  private side(request: ModelRequest): boolean {
    return [
      "harness-skeptic",
      "omega-executed-spec-verifier",
      "chat-model-skeptic-verifier",
    ].includes(request.agent.id);
  }
  async generate(request: ModelRequest): Promise<{ content: string }> {
    return this.side(request) ? SKEPTIC : { content: "Noted." };
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.side(request) ? SKEPTIC : { content: "Noted." };
    yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }
}

function collector(): {
  handlers: TuiEventHandlers;
  messages: TuiMessage[];
  status: Partial<TuiStatus>[];
} {
  const messages: TuiMessage[] = [];
  const status: Partial<TuiStatus>[] = [];
  const handlers: TuiEventHandlers = {
    onMessage: (m) => messages.push(m),
    onStreamDelta: () => {},
    onStreamEnd: () => {},
    onTool: () => {},
    onThinking: () => {},
    onStatus: (s) => status.push(s),
    onApproval: () => {},
    onModelOptions: () => {},
    onSocietyTree: () => {},
    onExit: () => {},
  };
  return { handlers, messages, status };
}

const settled = (status: readonly Partial<TuiStatus>[]) =>
  status.filter((item) => item.settledTurn === true).length;

describe("the TUI memory store follows chat.memory.backends", () => {
  let workspaceRoot: string;
  let brainDir: string;
  let controller: ChatTuiController | undefined;
  beforeEach(async () => {
    workspaceRoot = await mkdtemp(path.join(tmpdir(), "omega-tui-memory-routes-"));
    execFileSync("git", ["-C", workspaceRoot, "init", "--quiet"], { stdio: "ignore" });
    brainDir = await mkdtemp(path.join(tmpdir(), "omega-tui-memory-routes-brain-"));
  });
  afterEach(async () => {
    if (controller?.shutdown !== undefined) await controller.shutdown();
    else controller?.stop();
    controller = undefined;
    await rm(workspaceRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
    await rm(brainDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  });

  it("writes a routed scope to its configured file, as line-mode chat does", async () => {
    await mkdir(path.join(workspaceRoot, ".omega"), { recursive: true });
    await writeFile(
      path.join(workspaceRoot, ".omega", "chat.config.json"),
      JSON.stringify({
        memory: {
          backends: [{ type: "file", path: ".omega/session-memory.json", scopes: ["session"] }],
        },
      }),
    );
    // The project's own routes apply only in a trusted directory.
    const env = { ...process.env, OMEGA_HOME: brainDir };
    recordDirectoryTrustDecision({ workspaceRoot, decision: "trusted", sessionId: "test", env });
    const c = collector();
    controller = createLiveTuiController({
      io: {
        env,
        provider: new ScriptedProvider(),
        sessionStore: new InMemoryDurableRunStore(),
        workspace: workspaceRoot,
      },
      args: ["--model", "fixture", "--brain-dir", brainDir],
      workspaceRoot,
    });
    await controller.start(c.handlers);
    controller.submit("The deploy window is Friday at noon.");
    await vi.waitFor(() => expect(settled(c.status)).toBe(1), { timeout: 20_000 });

    expect(c.messages.some((m) => m.text.includes("TUI-TURN-001"))).toBe(false);
    await vi.waitFor(
      () =>
        expect(existsSync(path.join(workspaceRoot, ".omega", "session-memory.json"))).toBe(true),
      { timeout: 5_000 },
    );

    controller.dispatchSlash?.("/memory");
    await vi.waitFor(
      () => expect(c.messages.some((m) => m.text.includes("session-memory.json"))).toBe(true),
      { timeout: 20_000 },
    );
  }, 60_000);

  it("saves no queued prompt once the running chat turns incognito", async () => {
    const sessionStore = new InMemoryDurableRunStore();
    const c = collector();
    controller = createLiveTuiController({
      io: {
        env: { ...process.env, OMEGA_HOME: brainDir },
        provider: new ScriptedProvider(),
        sessionStore,
        workspace: workspaceRoot,
      },
      args: ["--model", "fixture", "--brain-dir", brainDir],
      workspaceRoot,
    });
    await controller.start(c.handlers);
    const queue = tuiTurnQueueOf(controller)!;
    const saved = async () => JSON.stringify(await sessionStore.list());
    queue.add("An ordinary follow-up");
    await vi.waitFor(async () => expect(await saved()).toContain("An ordinary follow-up"));

    controller.dispatchSlash?.("/incognito");
    await vi.waitFor(
      () => expect(c.messages.some((m) => m.text.includes("Incognito is on"))).toBe(true),
      { timeout: 20_000 },
    );
    queue.add("A private follow-up");
    await controller.shutdown?.();
    controller = undefined;
    expect(await saved()).not.toContain("A private follow-up");
  }, 60_000);

  it("refuses /ingest once the running chat turns incognito, and saves no copy of the file", async () => {
    const document = path.join(workspaceRoot, "report.pdf");
    await writeFile(document, "%PDF-1.4\n% private\n%%EOF\n");
    const c = collector();
    controller = createLiveTuiController({
      io: {
        env: { ...process.env, OMEGA_HOME: brainDir },
        provider: new ScriptedProvider(),
        sessionStore: new InMemoryDurableRunStore(),
        workspace: workspaceRoot,
      },
      args: ["--model", "fixture", "--brain-dir", brainDir],
      workspaceRoot,
    });
    await controller.start(c.handlers);
    controller.dispatchSlash?.("/incognito");
    await vi.waitFor(
      () => expect(c.messages.some((m) => m.text.includes("Incognito is on"))).toBe(true),
      { timeout: 20_000 },
    );
    controller.dispatchSlash?.(`/ingest ${document}`);
    await vi.waitFor(
      () => expect(c.messages.some((m) => m.text.includes("Nothing was ingested"))).toBe(true),
      { timeout: 20_000 },
    );
    expect(existsSync(path.join(workspaceRoot, ".omega", "media-vault"))).toBe(false);
  }, 60_000);
});
