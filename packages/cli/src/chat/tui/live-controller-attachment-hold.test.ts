/**
 * A turn whose image attachment cannot be loaded stops before any provider request: the HUD settles on
 * "attachment failed" (not "ready"), and the composer hook is told the operator typed the held message.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
} from "@omega/core";
import { createLiveTuiController } from "./live-controller.js";
import {
  cleanSessionSaveFixtures,
  openWindow,
  savedTexts,
  ScriptedModel,
  sessionWorkspace,
} from "../session-save-fixture.test-helper.js";
import { lastBusyFrame } from "./settle-fixture.test-helper.js";
import type { ChatTuiController, TuiEventHandlers, TuiMessage, TuiStatus } from "./types.js";

class RecordingProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text", "image"] as const;
  readonly requests: ModelRequest[] = [];
  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.requests.push(request);
    return { content: "ack" };
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    this.requests.push(request);
    yield { kind: "model.stream.delta", content: "ack" };
    yield { kind: "model.stream.completed", response: { content: "ack" } };
  }
}

type AttachmentFailure = Parameters<NonNullable<TuiEventHandlers["onAttachmentFailure"]>>[0];

function collector() {
  const messages: TuiMessage[] = [];
  const status: Partial<TuiStatus>[] = [];
  const attachmentFailures: AttachmentFailure[] = [];
  const handlers: TuiEventHandlers = {
    onMessage: (m) => messages.push(m),
    onStatus: (s) => status.push(s),
    onStreamDelta: () => {},
    onStreamEnd: () => {},
    onTool: () => {},
    onThinking: () => {},
    onApproval: () => {},
    onModelOptions: () => {},
    onSocietyTree: () => {},
    onExit: () => {},
    onAttachmentFailure: (failure) => attachmentFailures.push(failure),
  };
  return { handlers, messages, status, attachmentFailures };
}

afterEach(cleanSessionSaveFixtures);

const started: { controller: ChatTuiController; root: string }[] = [];
afterEach(async () => {
  while (started.length > 0) {
    const entry = started.pop()!;
    if (entry.controller.shutdown !== undefined) await entry.controller.shutdown();
    else entry.controller.stop();
    await rm(entry.root, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  }
});

describe("live TUI held image turn", () => {
  it("settles on 'attachment failed', hands the operator's message back, and sends nothing", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-tui-attachment-hold-"));
    execFileSync("git", ["-C", root, "init", "--quiet"], { stdio: "ignore" });
    const provider = new RecordingProvider();
    const c = collector();
    const controller = createLiveTuiController({
      io: { provider, memory: new InMemoryMemoryStore(), workspace: root },
      args: ["--model", "fixture", "--no-society-auto"],
      workspaceRoot: root,
    });
    started.push({ controller, root });
    await controller.start(c.handlers);

    controller.submit("@/nope/missing.png hi");
    await vi.waitFor(
      () => {
        expect(c.attachmentFailures).toHaveLength(1);
        expect(c.status.some((s) => s.statusLabel === "attachment failed")).toBe(true);
      },
      { timeout: 15_000 },
    );

    expect(c.attachmentFailures[0]).toMatchObject({
      text: "@/nope/missing.png hi",
      operator: true,
    });
    expect(c.attachmentFailures[0]!.failures.map((f) => f.ref)).toEqual(["/nope/missing.png"]);
    const held = c.status.find((s) => s.statusLabel === "attachment failed")!;
    expect(held.busy).toBe(false);
    expect(c.status.some((s) => s.statusLabel === "ready" && s.settledTurn === true)).toBe(false);
    expect(provider.requests).toHaveLength(0);
  }, 60_000);

  it("takes the held message out of the saved session too, so a resumed chat does not list it as unanswered", async () => {
    const workspace = sessionWorkspace();
    const model = new ScriptedModel((_request, call) => `answer ${call}`);
    const window = await openWindow(workspace, model, ["--session", "s1"]);
    window.controller.setWorkflowMode?.("direct");
    window.controller.submit("first question");
    await vi.waitFor(() => expect(savedTexts(workspace)).toEqual(["first question", "answer 1"]), {
      timeout: 20_000,
    });
    await vi.waitFor(() =>
      expect(lastBusyFrame(window.seen.status)).toMatchObject({ busy: false }),
    );

    window.controller.submit("@/nope/missing.png hi");
    await vi.waitFor(
      () =>
        expect(lastBusyFrame(window.seen.status)).toMatchObject({
          statusLabel: "attachment failed",
        }),
      { timeout: 20_000 },
    );
    await window.controller.shutdown?.();
    expect(savedTexts(workspace)).toEqual(["first question", "answer 1"]);
    expect(model.requests).toHaveLength(1);
  }, 60_000);
});
