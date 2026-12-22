import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
} from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import { TURN_LIMIT_NOTICE } from "./tui/live-activity.js";
import { createLiveTuiController } from "./tui/live-controller.js";
import type { ChatTuiController, TuiEventHandlers, TuiMessage, TuiStatus } from "./tui/types.js";

const CHECKERS = ["harness-skeptic", "omega-executed-spec-verifier", "chat-model-skeptic-verifier"];

/** Reads one more file in every round until the run lets it call no more tools. */
function reader(files: number): ModelProvider {
  const answer = (request: ModelRequest): ModelResponse => {
    if (CHECKERS.includes(request.agent.id)) return { content: "VERDICT: CORRECT\n{}" };
    const read = request.messages.filter((message) => message.role === "tool").length;
    if (read >= files || request.toolChoice === "none") return { content: `read ${read}` };
    const call = { id: `read-${read}`, name: "file_read", arguments: { path: `f${read}.txt` } };
    return { content: "", toolCalls: [call] };
  };
  return {
    id: "fixture",
    supports: ["text"],
    generate: async (request) => answer(request),
    async *stream(request): AsyncIterable<ModelStreamEvent> {
      const response = answer(request);
      for (const toolCall of response.toolCalls ?? []) {
        yield { kind: "model.stream.tool_call", toolCall };
      }
      if (response.content.length > 0) {
        yield { kind: "model.stream.delta", content: response.content };
      }
      yield { kind: "model.stream.completed", response };
    },
  };
}

describe("a turn --max-turns cut short", () => {
  let workspace: string;
  let controller: ChatTuiController | undefined;

  beforeEach(() => {
    workspace = mkdtempSync(path.join(tmpdir(), "omega-turn-limit-"));
    for (let i = 0; i < 6; i += 1) writeFileSync(path.join(workspace, `f${i}.txt`), `line ${i}\n`);
    vi.stubEnv("HOME", workspace);
    vi.stubEnv("OMEGA_HOME", path.join(workspace, ".omega-home"));
  });
  afterEach(async () => {
    await controller?.shutdown?.();
    controller = undefined;
    vi.unstubAllEnvs();
    rmSync(workspace, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  });

  async function finishedRecord(files: number) {
    let stdout = "";
    const flags = ["--json", "--events", "--model", "fixture", "--no-learning", "--max-turns", "2"];
    const code = await chatCommand([...flags, "read the files"], {
      workspace,
      isTty: false,
      provider: reader(files),
      memory: new InMemoryMemoryStore(),
      sessionStore: new InMemoryDurableRunStore(),
      stdout: {
        write(value) {
          stdout += value;
          return true;
        },
      },
    });
    expect(code).toBe(0);
    return JSON.parse(stdout.trimEnd().split("\n").at(-1)!);
  }

  it("carries stop_reason on run.finished", async () => {
    expect(await finishedRecord(6)).toMatchObject({
      type: "run.finished",
      status: "completed",
      stop_reason: "turn_limit",
    });
    expect(await finishedRecord(1)).not.toHaveProperty("stop_reason");
  });

  it("says so in the full-screen chat", async () => {
    const messages: TuiMessage[] = [];
    let settled = 0;
    const handlers: TuiEventHandlers = {
      onMessage: (message) => messages.push(message),
      onStreamDelta: () => {},
      onStreamEnd: () => {},
      onTool: () => {},
      onThinking: () => {},
      onStatus: (status: Partial<TuiStatus>) => {
        if (status.settledTurn === true) settled += 1;
      },
      onApproval: () => {},
      onModelOptions: () => {},
      onSocietyTree: () => {},
      onExit: () => {},
    };
    controller = createLiveTuiController({
      io: {
        provider: reader(6),
        memory: new InMemoryMemoryStore(),
        sessionStore: new InMemoryDurableRunStore(),
        workspace,
      },
      args: [
        "--model",
        "fixture",
        "--max-turns",
        "2",
        "--brain-dir",
        path.join(workspace, "brain"),
      ],
      workspaceRoot: workspace,
    });
    await controller.start(handlers);
    controller.submit("read the files");
    await vi.waitFor(() => expect(settled).toBe(1), { timeout: 20_000 });
    expect(messages.filter((message) => message.text === TURN_LIMIT_NOTICE)).toMatchObject([
      { role: "system" },
    ]);
  }, 60_000);
});
