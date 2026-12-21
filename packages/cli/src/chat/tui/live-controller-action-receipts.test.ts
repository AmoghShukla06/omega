import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelStreamEvent,
} from "@omega/core";
import { CHAT_ACTION_RECEIPTS_METADATA_KEY } from "../session-controls.js";
import { createLiveTuiController } from "./live-controller.js";
import type { ChatTuiController, TuiEventHandlers, TuiStatus } from "./types.js";

const SKEPTIC_AGENT_IDS = new Set([
  "harness-skeptic",
  "omega-executed-spec-verifier",
  "chat-model-skeptic-verifier",
]);
const SKEPTIC_RESPONSE = {
  content:
    'VERDICT: CORRECT\n{"deliverables":[],"statedCheck":null,"properties":[],"examples":[],"requiredMechanisms":[],"mechanismGroundings":[],"sizeLimits":[]}',
};

/** Reads notes.txt once per "read the notes" request (call id from the request), otherwise answers "ok". */
const readingProvider: ModelProvider = {
  id: "fixture",
  supports: ["text"],
  generate: async (request: ModelRequest) =>
    SKEPTIC_AGENT_IDS.has(request.agent.id) ? SKEPTIC_RESPONSE : { content: "ok" },
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    if (SKEPTIC_AGENT_IDS.has(request.agent.id)) {
      yield { kind: "model.stream.completed", response: SKEPTIC_RESPONSE };
      return;
    }
    const lastUser = String(
      [...request.messages].reverse().find((message) => message.role === "user")?.content ?? "",
    );
    const callId = lastUser.includes("in A") ? "call-in-a" : "call-in-b";
    const readAlready = request.messages.some(
      (message) => message.role === "tool" && message.toolCallId === callId,
    );
    if (!readAlready && lastUser.includes("read the notes")) {
      const toolCall = { id: callId, name: "file_read", arguments: { path: "notes.txt" } };
      yield { kind: "model.stream.tool_call", toolCall };
      yield { kind: "model.stream.completed", response: { content: "", toolCalls: [toolCall] } };
      return;
    }
    yield { kind: "model.stream.delta", content: "ok" };
    yield { kind: "model.stream.completed", response: { content: "ok" } };
  },
};

function collector(): { handlers: TuiEventHandlers; settled: () => number } {
  const status: Partial<TuiStatus>[] = [];
  const handlers: TuiEventHandlers = {
    onMessage: () => {},
    onStreamDelta: () => {},
    onStreamEnd: () => {},
    onTool: () => {},
    onThinking: () => {},
    onStatus: (next) => status.push(next),
    onApproval: () => {},
    onModelOptions: () => {},
    onSocietyTree: () => {},
    onExit: () => {},
  };
  return { handlers, settled: () => status.filter((item) => item.settledTurn === true).length };
}

describe("TUI action receipts across a session switch", () => {
  const controllers: ChatTuiController[] = [];
  const dirs: string[] = [];
  afterEach(async () => {
    for (const controller of controllers.splice(0))
      await (controller.shutdown?.() ?? Promise.resolve(controller.stop()));
    for (const dir of dirs.splice(0))
      await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  });

  it("keeps each session's action receipts in its own record across /resume", async () => {
    const store = new InMemoryDurableRunStore();
    const workspace = await mkdtemp(path.join(tmpdir(), "omega-action-receipts-"));
    const brainDir = await mkdtemp(path.join(tmpdir(), "omega-action-receipts-brain-"));
    dirs.push(workspace, brainDir);
    await writeFile(path.join(workspace, "notes.txt"), "receipt fixture\n");
    const mk = (sid: string) => {
      const controller = createLiveTuiController({
        io: {
          provider: readingProvider,
          memory: new InMemoryMemoryStore(),
          sessionStore: store,
          workspace,
        },
        args: [
          "--model",
          "fixture",
          "--session",
          sid,
          "--brain-dir",
          brainDir,
          "--dangerously-allow-all-tools",
          "--max-retries",
          "0",
          "--no-society-auto",
        ],
        workspaceRoot: workspace,
      });
      controllers.push(controller);
      return controller;
    };

    const a = collector();
    const ctrlA = mk("receipts-session-a");
    await ctrlA.start(a.handlers);
    ctrlA.submit("hello from A");
    await vi.waitFor(() => expect(a.settled()).toBe(1), { timeout: 15_000 });

    const b = collector();
    const ctrlB = mk("receipts-session-b");
    await ctrlB.start(b.handlers);
    ctrlB.submit("read the notes");
    await vi.waitFor(() => expect(b.settled()).toBe(1), { timeout: 15_000 });
    ctrlB.dispatchSlash!("/resume receipts-session-a");
    await vi.waitFor(
      async () => {
        expect((await ctrlB.listSessions!()).find((session) => session.current)?.id).toBe(
          "receipts-session-a",
        );
      },
      { timeout: 8_000 },
    );
    ctrlB.submit("read the notes in A");
    await vi.waitFor(() => expect(b.settled()).toBe(2), { timeout: 15_000 });

    const receiptIds = async (sessionId: string) => {
      const record = (await store.list()).find(
        (candidate) => candidate.metadata?.chatSessionId === sessionId,
      );
      const raw = record?.metadata?.[CHAT_ACTION_RECEIPTS_METADATA_KEY];
      return Array.isArray(raw)
        ? raw.map((receipt) => (receipt as { callId?: string }).callId)
        : [];
    };
    // Wait for both checkpoints: A's record gets its own call once the second turn's receipts land.
    await vi.waitFor(
      async () => {
        expect(await receiptIds("receipts-session-b")).toContain("call-in-b");
        expect(await receiptIds("receipts-session-a")).toContain("call-in-a");
      },
      { timeout: 8_000 },
    );
    expect(await receiptIds("receipts-session-a")).not.toContain("call-in-b");
  }, 60_000);
});
