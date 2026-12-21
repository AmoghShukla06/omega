import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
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
import { ChatApp } from "./App.js";
import { createLiveTuiController } from "./live-controller.js";
import { streamWithdrawalNotice } from "./live-controller-stream-draft.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { collector, createGitTestWorkspace, type SettleCollector } from "./settle-fixture.test-helper.js";
import * as sessionRuntime from "../session-runtime.js";
import type { ChatTuiController, TuiEventHandlers, TuiStatus } from "./types.js";

// No runtime/verifier/admission gate is mocked. Only home-login discovery is isolated.
vi.mock("../reusable-login.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../reusable-login.js")>()),
  detectReusableLogins: () => [],
}));

function gate() {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => { open = resolve; });
  return { wait, open };
}

const DRAFT = "WITHDRAWN_DRAFT_MUST_NOT_SURVIVE";
const STATUS: TuiStatus = {
  model: "fixture", sandbox: true, turn: 0, inputTokens: 0, outputTokens: 0,
  costUsd: 0, costPriced: false, bgTasks: 0, busy: false, statusLabel: "ready",
};

/**
 * Drive the real core retraction: a provisional text delta is followed by a nonterminal
 * tool-bearing response. Core withdraws it before running the read-only tool. The repair
 * then blocks, leaving a real window for Esc or failure with no accepted replacement.
 */
class RetractingProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  readonly finishDraft = gate();
  readonly finishRepair = gate();
  readonly requests: ModelRequest[] = [];
  holdDraft = false;
  repairStarted = false;
  private calls = 0;

  async generate(request: ModelRequest): Promise<ModelResponse> {
    if (request.agent.id.includes("skeptic") || request.agent.id === "omega-executed-spec-verifier") {
      return { content: "VERDICT: CORRECT" };
    }
    return { content: "successor accepted" };
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    this.requests.push(request);
    const call = ++this.calls;
    if (call === 1) {
      yield { kind: "model.stream.delta", content: DRAFT };
      if (this.holdDraft) await this.finishDraft.wait;
      // No provider-supplied retraction: the real runtime must derive it from this response.
      yield { kind: "model.stream.completed", response: {
        content: "",
        toolCalls: [{ id: "read-fixture", name: "file_read", arguments: { path: "note.txt" } }],
      } };
      return;
    }
    if (call === 2) {
      this.repairStarted = true;
      await new Promise<void>((resolve) => {
        if (request.signal?.aborted) { resolve(); return; }
        const done = () => { request.signal?.removeEventListener("abort", done); resolve(); };
        request.signal?.addEventListener("abort", done, { once: true });
        void this.finishRepair.wait.then(done);
      });
      throw new Error("fixture repair failed before replacement");
    }
    yield { kind: "model.stream.delta", content: "successor accepted" };
    yield { kind: "model.stream.completed", response: { content: "successor accepted" } };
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

async function fixture() {
  const workspace = await createGitTestWorkspace("omega-lc60-custody-");
  const home = await mkdtemp(path.join(tmpdir(), "omega-lc60-home-"));
  vi.stubEnv("OMEGA_HOME", home);
  vi.stubEnv("OMEGA_BRAIN_DIR", path.join(home, "brain"));
  vi.stubEnv("OMEGA_TUI_AUTO_COMPACT", "0");
  await writeFile(path.join(workspace, "note.txt"), "read-only fixture\n");
  const provider = new RetractingProvider();
  const controller = createLiveTuiController({
    io: { provider, memory: new InMemoryMemoryStore(), sessionStore: new InMemoryDurableRunStore(), workspace },
    args: ["--model", "fixture", "--session", "custody", "--no-society-auto", "--max-retries", "0"],
    workspaceRoot: workspace,
  });
  disposers.push(async () => {
    provider.finishDraft.open();
    provider.finishRepair.open();
    controller.interrupt();
    if (controller.shutdown !== undefined) await controller.shutdown(); else controller.stop();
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
  await vi.waitFor(() => expect(c?.status.some((s) => s.sessionReady)).toBe(true), { timeout: 20_000 });
  controller.setWorkflowMode?.("direct");
  return { controller, provider, c: c!, ...view };
}

/** The withdrawal notice for the nonterminal verifier retraction: a discard, in plain copy, never the raw reason code. */
function isVerifierWithdrawal(m: { readonly id: string; readonly text: string; readonly liveStream?: string }): boolean {
  return m.liveStream === "discard" && m.id.startsWith("stream-withdrawn-")
    && m.text === streamWithdrawalNotice("nonterminal_verifier_response") && m.text === "Draft reply withdrawn."
    && !m.text.includes("nonterminal_verifier_response");
}

async function assertNoWithdrawnHistory(controller: ChatTuiController, provider: RetractingProvider) {
  controller.submit("successor please say hello");
  await vi.waitFor(() => expect(provider.requests.some((r) => r.messages.some((m) =>
    m.role === "user" && typeof m.content === "string" && m.content.includes("successor please say hello")
  ))).toBe(true), { timeout: 15_000 });
  const next = provider.requests.find((r) => r.messages.some((m) =>
    m.role === "user" && typeof m.content === "string" && m.content.includes("successor please say hello")
  ))!;
  expect(next.messages.filter((m) => m.role === "assistant").map((m) => JSON.stringify(m.content)).join("\n"))
    .not.toContain(DRAFT);
  const transcript = await controller.loadSessionTranscript!("custody");
  expect(transcript.filter((m) => m.role === "assistant").map((m) => m.text).join("\n")).not.toContain(DRAFT);
}

describe("real ChatApp retraction custody", () => {
  it.each([
    { verbose: false, painted: false, ending: "interrupt" },
    { verbose: false, painted: true, ending: "failure" },
    { verbose: true, painted: false, ending: "interrupt" },
    { verbose: true, painted: true, ending: "failure" },
  ] as const)("withdraws in verbose=$verbose painted=$painted before $ending", async ({ verbose, painted, ending }) => {
    const f = await fixture();
    if (verbose) {
      f.stdin.write("/verbose verbose");
      await vi.waitFor(() => expect(f.lastFrame()).toContain("/verbose verbose"));
      f.stdin.write("\r");
      await vi.waitFor(() => expect(f.lastFrame()).toContain("output mode: verbose"));
    }
    f.provider.holdDraft = painted;
    f.controller.submit("read note.txt and explain it");
    if (painted) {
      await vi.waitFor(() => expect(f.lastFrame()).toContain(DRAFT), { timeout: 15_000 });
      f.provider.finishDraft.open();
    }
    await vi.waitFor(() => expect(f.provider.repairStarted).toBe(true), { timeout: 15_000 });
    expect(f.c.streamed.join("")).toContain(DRAFT);
    expect(f.c.messages.some((m) => isVerifierWithdrawal(m)))
      .toBe(true);
    // The rejected text must already be gone while the replacement is pending, not just
    // cleared incidentally by a later failure card or accepted final answer.
    await vi.waitFor(() => expect(f.lastFrame()).not.toContain(DRAFT));
    if (ending === "interrupt") {
      f.stdin.write("\u001b");
      await vi.waitFor(() => expect(f.c.status.some((s) => s.statusLabel === "interrupted")).toBe(true));
    } else {
      f.provider.finishRepair.open();
      await vi.waitFor(() => expect(f.c.status.some((s) => s.settledTurn)).toBe(true), { timeout: 15_000 });
    }
    await vi.waitFor(() => expect(f.lastFrame()).not.toContain(DRAFT));
    await assertNoWithdrawnHistory(f.controller, f.provider);
  }, 60_000);

  it("an old persistence completion cannot erase its successor's draft custody", async () => {
    const oldCompletion = gate();
    const persist = sessionRuntime.persistChatExecutionCompositionAttestation;
    let held = false;
    let holdNext = true;
    let deliveredOldCompletion = false;
    // Execute the genuine attestation verification AND store write first. Delay only delivery
    // of its completion to the old caller, after the store's serialization lock is released.
    // This is an asynchronous persistence fault schedule, not a fake admission or durability pass.
    vi.spyOn(sessionRuntime, "persistChatExecutionCompositionAttestation").mockImplementation(async (...args) => {
      const hold = holdNext;
      holdNext = false;
      const result = await persist(...args);
      if (hold) {
        expect(result).toBe(true);
        held = true;
        await oldCompletion.wait;
        deliveredOldCompletion = true;
      }
      return result;
    });
    const f = await fixture();
    // Cleanup is LIFO: release this await before shutdown, even if a schedule assertion fails.
    disposers.push(async () => { oldCompletion.open(); });
    f.provider.holdDraft = true;
    f.controller.submit("old turn waiting for persistence completion");
    await vi.waitFor(() => expect(held).toBe(true), { timeout: 15_000 });
    f.controller.interrupt();
    f.controller.submit("read note.txt and explain it");
    await vi.waitFor(() => expect(f.lastFrame()).toContain(DRAFT), { timeout: 15_000 });
    oldCompletion.open();
    await vi.waitFor(() => expect(deliveredOldCompletion).toBe(true));
    await new Promise<void>((resolve) => setImmediate(resolve));
    f.provider.finishDraft.open();
    await vi.waitFor(() => expect(f.provider.repairStarted).toBe(true), { timeout: 15_000 });
    // Collector-level oracle isolates tracker ownership from the independent compact UI filter.
    expect(f.c.messages.some((m) => isVerifierWithdrawal(m)))
      .toBe(true);
    f.controller.interrupt();
    await vi.waitFor(() => expect(f.lastFrame()).not.toContain(DRAFT));
    await assertNoWithdrawnHistory(f.controller, f.provider);
  }, 60_000);
});
