/**
 * A reply cut mid-stream by the connection (a typed `ModelStreamInterruptedError` with `transportCut: true`) after
 * part of it was painted: the chat run opts into core's post-output resend, the runtime sends the call once more and
 * retracts the cut attempt (`stream_cut_after_output`), and the real ChatApp shows the resent reply in place of the
 * half-shown one, never both. Only the model provider is a fixture; the runtime, its retry layers and the App are real.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  ModelStreamInterruptedError,
  trackModelFetch,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
} from "@omega/core";
import { ChatApp } from "./App.js";
import { createLiveTuiController } from "./live-controller.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import {
  collector,
  createGitTestWorkspace,
  type SettleCollector,
} from "./settle-fixture.test-helper.js";
import type { ChatTuiController, TuiEventHandlers, TuiStatus } from "./types.js";

vi.mock("../reusable-login.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../reusable-login.js")>()),
  detectReusableLogins: () => [],
}));

function gate() {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}

const PARTIAL = "HALF_SHOWN_PARTIAL_ANSWER";
const FULL = "RESENT_COMPLETE_ANSWER";
const NOTICE = "Connection dropped mid-reply";
const STATUS: TuiStatus = {
  model: "fixture",
  sandbox: true,
  turn: 0,
  inputTokens: 0,
  outputTokens: 0,
  costUsd: 0,
  costPriced: false,
  bgTasks: 0,
  busy: false,
  statusLabel: "ready",
};

const isVerifier = (request: ModelRequest): boolean =>
  request.agent.id.includes("skeptic") || request.agent.id.includes("verifier");

/**
 * Each attempt goes through a tracked fetch, as Omega's own HTTP model clients do, so core can read the request it
 * sent (an attempt it cannot read fails closed and is never resent).
 */
const trackedFetch = trackModelFetch(
  (async () =>
    new Response("", {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    })) as unknown as typeof fetch,
);

/** Streams PARTIAL, waits until the test saw it painted, then cuts the connection; `cuts` attempts are cut. */
class CuttingProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  readonly painted = gate();
  readonly chatRequests: ModelRequest[] = [];
  cuts = 1;
  toolCallBeforeCut = false;

  async generate(request: ModelRequest): Promise<ModelResponse> {
    if (isVerifier(request)) return { content: "VERDICT: CORRECT" };
    return { content: FULL };
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    if (isVerifier(request)) {
      yield { kind: "model.stream.completed", response: { content: "VERDICT: CORRECT" } };
      return;
    }
    this.chatRequests.push(request);
    await trackedFetch("http://127.0.0.1:9/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({
        model: "fixture",
        stream: true,
        messages: [{ role: "user", content: "explain the fixture" }],
      }),
    });
    if (this.chatRequests.length <= this.cuts) {
      yield { kind: "model.stream.delta", content: PARTIAL };
      if (this.toolCallBeforeCut) {
        yield {
          kind: "model.stream.tool_call",
          toolCall: { id: "cut-read", name: "file_read", arguments: { path: "note.txt" } },
        };
      }
      await this.painted.wait;
      throw new ModelStreamInterruptedError(this.id, "chat.completions", "[DONE]", undefined, {
        eventsReceived: 1,
        bytesReceived: PARTIAL.length,
        transportCut: true,
        cause: new TypeError("terminated", {
          cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
        }),
      });
    }
    yield { kind: "model.stream.delta", content: FULL };
    yield { kind: "model.stream.completed", response: { content: FULL } };
  }
}

const { render, cleanup } = createTrackedInkRenderer();
const disposers: (() => Promise<void>)[] = [];
afterEach(async () => {
  cleanup();
  while (disposers.length > 0) await disposers.pop()!();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function fixture(extraArgs: readonly string[] = []) {
  const workspace = await createGitTestWorkspace("omega-stream-cut-");
  const home = await mkdtemp(path.join(tmpdir(), "omega-stream-cut-home-"));
  vi.stubEnv("OMEGA_HOME", home);
  vi.stubEnv("OMEGA_BRAIN_DIR", path.join(home, "brain"));
  vi.stubEnv("OMEGA_TUI_AUTO_COMPACT", "0");
  const provider = new CuttingProvider();
  const controller = createLiveTuiController({
    io: {
      provider,
      memory: new InMemoryMemoryStore(),
      sessionStore: new InMemoryDurableRunStore(),
      workspace,
    },
    args: ["--model", "fixture", "--session", "cut", "--no-society-auto", ...extraArgs],
    workspaceRoot: workspace,
  });
  disposers.push(async () => {
    provider.painted.open();
    controller.interrupt();
    if (controller.shutdown !== undefined) await controller.shutdown();
    else controller.stop();
    await rm(workspace, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  });
  let c: SettleCollector | undefined;
  const wrapped = Object.create(controller) as ChatTuiController;
  wrapped.start = (handlers: TuiEventHandlers) => {
    c = collector(handlers);
    c.handlers.onApproval = (request) => controller.resolveApproval(request.id, "once");
    return controller.start(c.handlers);
  };
  const view = render(<ChatApp controller={wrapped} initialStatus={STATUS} columns={160} />);
  await vi.waitFor(() => expect(c?.status.some((s) => s.sessionReady)).toBe(true), {
    timeout: 20_000,
  });
  controller.setWorkflowMode?.("direct");
  return { controller, provider, c: c!, ...view };
}

const occurrences = (text: string, needle: string): number => text.split(needle).length - 1;

describe("a reply cut mid-stream after it was painted", () => {
  it("is replaced by the resent reply, not shown next to it", async () => {
    const f = await fixture();
    f.controller.submit("explain the fixture");
    await vi.waitFor(() => expect(f.lastFrame()).toContain(PARTIAL), { timeout: 15_000 });
    f.provider.painted.open();
    await vi.waitFor(() => expect(f.c.status.some((s) => s.settledTurn)).toBe(true), {
      timeout: 20_000,
    });

    expect(f.provider.chatRequests).toHaveLength(2);
    await vi.waitFor(() => expect(f.lastFrame()).toContain(FULL));
    const frame = f.lastFrame() ?? "";
    expect(frame).not.toContain(PARTIAL);
    expect(occurrences(frame, FULL)).toBe(1);
    expect(frame).toContain(NOTICE);
    // One plain notice says what happened; no blank row, no cut-off marker on the replaced reply.
    const system = f.c.messages.filter((m) => m.role === "system");
    expect(system.filter((m) => m.text.includes(NOTICE))).toHaveLength(1);
    expect(system.some((m) => m.text.trim().length === 0)).toBe(false);
    const assistant = f.c.messages
      .filter((m) => m.role === "assistant")
      .map((m) => m.text)
      .join("\n");
    expect(assistant).not.toContain(PARTIAL);
    expect(occurrences(assistant, FULL)).toBe(1);
    expect(f.c.status.some((s) => s.statusLabel?.includes("replacing the cut-off reply"))).toBe(
      true,
    );

    // The cut text never becomes conversation history.
    const transcript = await f.controller.loadSessionTranscript!("cut");
    const saved = transcript
      .filter((m) => m.role === "assistant")
      .map((m) => m.text)
      .join("\n");
    expect(saved).not.toContain(PARTIAL);
    expect(occurrences(saved, FULL)).toBe(1);
  }, 60_000);

  it("closes a tool card the cut attempt streamed as not run, then shows the resent reply", async () => {
    const f = await fixture();
    f.provider.toolCallBeforeCut = true;
    f.controller.submit("explain the fixture");
    await vi.waitFor(() => expect(f.lastFrame()).toContain(PARTIAL), { timeout: 15_000 });
    f.provider.painted.open();
    await vi.waitFor(() => expect(f.c.status.some((s) => s.settledTurn)).toBe(true), {
      timeout: 20_000,
    });
    expect(f.provider.chatRequests).toHaveLength(2);
    await vi.waitFor(() => expect(f.lastFrame()).toContain(FULL));
    const frame = f.lastFrame() ?? "";
    expect(frame).toContain("Not run: the connection dropped");
    expect(frame).not.toContain("did not produce a result before the turn ended");
    expect(occurrences(frame, FULL)).toBe(1);
    // Narration the cut attempt settled above its tool card stays on screen once (it cannot be taken back).
    expect(occurrences(frame, PARTIAL)).toBe(1);

    // Neither the cut text nor the tool call that never ran reaches the next request or the saved session.
    f.controller.submit("and then?");
    await vi.waitFor(() => expect(f.provider.chatRequests).toHaveLength(3), { timeout: 15_000 });
    await vi.waitFor(
      () => expect(f.c.status.filter((s) => s.settledTurn).length).toBeGreaterThanOrEqual(2),
      {
        timeout: 20_000,
      },
    );
    const next = JSON.stringify(f.provider.chatRequests[2]!.messages);
    expect(next).toContain("and then?");
    expect(next).not.toContain("cut-read");
    expect(next).not.toContain(PARTIAL);
    const transcript = JSON.stringify(await f.controller.loadSessionTranscript!("cut"));
    expect(transcript).not.toContain("cut-read");
    expect(transcript).not.toContain(PARTIAL);
  }, 60_000);

  it("is not resent when the user turned retries off", async () => {
    const f = await fixture(["--max-retries", "0"]);
    f.controller.submit("explain the fixture");
    await vi.waitFor(() => expect(f.lastFrame()).toContain(PARTIAL), { timeout: 15_000 });
    f.provider.painted.open();
    await vi.waitFor(() => expect(f.c.status.some((s) => s.settledTurn)).toBe(true), {
      timeout: 20_000,
    });
    expect(f.provider.chatRequests).toHaveLength(1);
    expect(f.c.messages.some((m) => m.text.includes(NOTICE))).toBe(false);
  }, 60_000);

  it("is resent at most once when the resend is cut too", async () => {
    const f = await fixture();
    f.provider.cuts = 2;
    f.controller.submit("explain the fixture");
    await vi.waitFor(() => expect(f.lastFrame()).toContain(PARTIAL), { timeout: 15_000 });
    f.provider.painted.open();
    await vi.waitFor(() => expect(f.c.status.some((s) => s.settledTurn)).toBe(true), {
      timeout: 20_000,
    });
    expect(f.provider.chatRequests).toHaveLength(2);
    expect(f.c.messages.filter((m) => m.text.includes(NOTICE))).toHaveLength(1);
    // The second cut's partial is kept once, as the failed turn's partial, not twice.
    const shown = f.c.messages.map((m) => m.text).join("\n");
    expect(occurrences(shown, PARTIAL)).toBeLessThanOrEqual(1);
  }, 60_000);
});
