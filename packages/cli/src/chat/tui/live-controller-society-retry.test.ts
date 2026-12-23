/**
 * A society's refused model calls in the full-screen chat, through the real live controller: they are sent again as
 * often as in line mode, the screen is told while they wait, and Esc or a reached spend cap ends the wait.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryMemoryStore,
  ModelProviderHttpError,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
} from "@omega/core";
import { createLiveTuiController } from "./live-controller.js";
import type { ChatTuiController, TuiEventHandlers, TuiStatus } from "./types.js";

type Step = "plan" | "member" | "join" | "other";
interface Script {
  /** Refuses this send (`nth` counts one step's sends from 1) with a 429 that asks for this wait. */
  readonly refuse: (step: Step, nth: number) => number | undefined;
  readonly outputTokens?: number;
  readonly model?: string;
  readonly args?: readonly string[];
  /** The saved `maxRetries` of the project. */
  readonly saved?: number;
}

const MODEL = "gpt-4.1-mini";
const started: { controller: ChatTuiController; root: string }[] = [];
afterEach(async () => {
  while (started.length > 0) {
    const { controller, root } = started.pop()!;
    await (controller.shutdown?.() ?? controller.stop());
    for (const dir of [root, `${root}-brain`]) {
      await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
    }
  }
});

async function society(script: Script) {
  const root = await mkdtemp(path.join(tmpdir(), "omega-tui-society-retry-"));
  if (script.saved !== undefined) {
    await mkdir(path.join(root, ".omega"));
    await writeFile(
      path.join(root, ".omega", "chat.config.json"),
      JSON.stringify({ maxRetries: script.saved }),
    );
  }
  const sent: Step[] = [];
  const count = (step: Step): number => sent.filter((entry) => entry === step).length;
  const answer = (request: ModelRequest): ModelResponse => {
    const id = request.agent?.id ?? "";
    const step: Step =
      id === "elastic-decomposer"
        ? "plan"
        : id === "elastic-joiner"
          ? "join"
          : id === "chat-elastic-member"
            ? "member"
            : "other";
    sent.push(step);
    const wait = script.refuse(step, count(step));
    if (wait !== undefined) throw new ModelProviderHttpError("rate limited", 429, wait);
    const outputTokens = script.outputTokens ?? 40;
    return {
      content:
        step === "plan"
          ? JSON.stringify(["Study the first half", "Study the second half"])
          : `the ${step} answer`,
      usage: { inputTokens: 120, outputTokens, totalTokens: 120 + outputTokens },
    };
  };
  const provider: ModelProvider = {
    id: MODEL,
    supports: ["text"],
    generate: async (request) => answer(request),
    async *stream(request): AsyncIterable<ModelStreamEvent> {
      yield { kind: "model.stream.completed", response: answer(request) };
    },
  };
  const status: Partial<TuiStatus>[] = [];
  const messages: string[] = [];
  const handlers: TuiEventHandlers = {
    onMessage: (message) => messages.push(message.text),
    onStreamDelta: () => {},
    onStreamEnd: () => {},
    onTool: () => {},
    onThinking: () => {},
    onStatus: (frame) => status.push(frame),
    onApproval: () => {},
    onModelOptions: () => {},
    onExit: () => {},
  };
  const controller = createLiveTuiController({
    io: { provider, memory: new InMemoryMemoryStore(), workspace: root },
    args: [
      "--model",
      MODEL,
      "--no-society-auto",
      "--brain-dir",
      `${root}-brain`,
      ...(script.args ?? []),
    ],
    workspaceRoot: root,
  });
  started.push({ controller, root });
  await controller.start(handlers);
  controller.setSocietyElastic?.(true);
  controller.submit("Study both halves of the report and compare them.");
  const waits = (): unknown[] =>
    status.filter((frame) => "societyWait" in frame).map((frame) => frame.societyWait);
  const settled = (): Promise<void> =>
    vi.waitFor(() => expect(status.some((frame) => frame.settledTurn === true)).toBe(true), {
      timeout: 60_000,
    });
  const waiting = (): Promise<void> =>
    vi.waitFor(() => expect(waits().at(-1)).toMatchObject({ reason: "rate limited" }), {
      timeout: 30_000,
    });
  return { controller, sent, count, messages, waits, waiting, settled };
}
const firstSends =
  (step: Step, times: number, wait = 1) =>
  (at: Step, nth: number) =>
    at === step && nth <= times ? wait : undefined;

describe("a society's refused calls in the full-screen chat", () => {
  it("without a count a planning call is sent again up to six times, as in line mode, and the screen says so", async () => {
    const run = await society({ refuse: firstSends("plan", 6) });
    await run.settled();
    expect(run.count("plan")).toBe(7);
    expect(run.count("member")).toBeGreaterThanOrEqual(2);
    expect(run.waits()).toContainEqual(
      expect.objectContaining({ calls: 1, reason: "rate limited" }),
    );
    expect(run.waits().at(-1), "nothing waits once the turn is over").toBeUndefined();
  }, 90_000);

  for (const [name, script] of [
    ["--max-retries 1", { args: ["--max-retries", "1"] }],
    ["a saved maxRetries of 1", { saved: 1 }],
  ] as const) {
    it(`${name}: a planning call is sent twice`, async () => {
      const run = await society({ refuse: firstSends("plan", Infinity), ...script });
      await run.settled();
      expect(run.count("plan")).toBe(2);
    }, 90_000);
  }

  it("--max-retries 0: a planning call is sent once and nothing waits", async () => {
    const run = await society({
      refuse: firstSends("plan", Infinity),
      args: ["--max-retries", "0"],
    });
    await run.settled();
    expect(run.count("plan")).toBe(1);
    expect(run.waits()).toEqual([]);
  }, 90_000);

  it("Esc ends the wait: nothing more is sent and the screen says nothing waits", async () => {
    const run = await society({ refuse: firstSends("plan", Infinity, 2_000) });
    await run.waiting();
    await run.controller.interrupt();
    await vi.waitFor(() => expect(run.waits().at(-1)).toBeUndefined());
    await new Promise((resolve) => setTimeout(resolve, 3_500));
    expect(run.sent).toEqual(["plan"]);
  }, 90_000);

  it("a spend cap reached while a member waits: the member is not sent again", async () => {
    const run = await society({
      refuse: firstSends("member", 1, 2_000),
      outputTokens: 1_000,
      args: ["--max-budget-usd", "0.003"],
    });
    await run.waiting();
    await run.settled();
    expect(run.count("member"), "one refused send, one answer that reaches the cap").toBe(2);
    expect(run.count("join") + run.count("other")).toBe(0);
  }, 90_000);
});
