/**
 * Model history must match the screen when a turn ends without an accepted reply: a failed turn,
 * an interrupt before any text, a draft shown before the turn failed. An interrupt leaves a fixed
 * marker after the request; a failed turn leaves one failure row (plus any partial it showed). Sending the same request again (/retry, /continue) appends a new attempt and
 * leaves the unanswered copy and its marker in place, as /retry promises. The withheld-draft rows
 * are covered in turn-failure-disposition.test.ts.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type Message,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
} from "@omega/core";
import { createLiveTuiController } from "./live-controller.js";
import { restoreModelHistory } from "../session-controls.js";
import { withoutSettledSteeringRows } from "../transcript-turns.js";
import { TOOL_LOOP_NO_ANSWER_HEADLINE } from "./turn-failure-disposition.js";
import { collector, settledCount } from "./settle-fixture.test-helper.js";
import type { ChatTuiController } from "./types.js";
import {
  TURN_INTERRUPTED_NO_REPLY_MARKER,
  TURN_FAILED_CUT_OFF_MARKER,
} from "../turn-history-markers.js";

const SKEPTIC_RESPONSE: ModelResponse = {
  content:
    'VERDICT: CORRECT\n{"deliverables":[],"statedCheck":null,"properties":[],"examples":[],"requiredMechanisms":[],"mechanismGroundings":[],"sizeLimits":[]}',
};

/** A finished paragraph, so the controller settles it on screen before the tool card. */
const DRAFT = "DRAFT_CANARY the answer is 42.\n\n";

const isSideCall = (request: ModelRequest): boolean =>
  request.agent.id === "harness-skeptic" ||
  request.agent.id === "omega-executed-spec-verifier" ||
  request.agent.id === "chat-model-skeptic-verifier" ||
  request.agent.id === "chat-metacognition-monitor";

const text = (message: Message): string =>
  typeof message.content === "string" ? message.content : JSON.stringify(message.content);

/** The user/assistant/system rows a main-agent request carried, after its own system prompt. */
function conversationRows(request: ModelRequest): string[] {
  return request.messages
    .slice(request.messages.findIndex((message) => message.role !== "system"))
    .filter(
      (message) =>
        message.role === "user" || message.role === "assistant" || message.role === "system",
    )
    .map((message) => `${message.role}: ${text(message)}`);
}

/**
 * Per request (by the user text):
 *  - "hold …" the first time: no text, wait for the abort; later times: answer.
 *  - "fail …" the first time: throw; later times: answer.
 *  - "draft …": stream a draft, call a tool, then reply with nothing (the runtime fails the turn).
 *  - "loop …": call the same tool every time and never answer (omega stops the loop and withholds the turn).
 *  - anything else: answer.
 */
class ScriptedProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  readonly requests: ModelRequest[] = [];
  private readonly seen = new Map<string, number>();
  /** How many requests are holding (or held) until their abort. */
  holds = 0;
  private loops = 0;

  async generate(request: ModelRequest): Promise<ModelResponse> {
    return isSideCall(request) ? SKEPTIC_RESPONSE : { content: "unused" };
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    if (isSideCall(request)) {
      yield { kind: "model.stream.completed", response: SKEPTIC_RESPONSE };
      return;
    }
    this.requests.push(request);
    // The runtime's own nudges (an empty reply, the tool convergence guard) are not the operator's request.
    const users = request.messages.filter(
      (message) =>
        message.role === "user" &&
        !text(message).startsWith("Your previous reply was empty") &&
        !text(message).startsWith("[tool convergence guard]"),
    );
    const user = text(users.at(-1)!);
    const count = (this.seen.get(user) ?? 0) + 1;
    const lastUser = request.messages.lastIndexOf(users.at(-1)!);
    const afterTool = request.messages
      .slice(lastUser + 1)
      .some((message) => message.role === "tool" || message.role === "user");
    if (!afterTool) this.seen.set(user, count);
    if (user.startsWith("hold") && count === 1) {
      this.holds += 1;
      await new Promise<void>((resolve) => {
        const signal = request.signal;
        if (signal === undefined || signal.aborted) return resolve();
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
      return;
    }
    if (user.startsWith("fail") && count === 1) {
      throw Object.assign(new Error("upstream rejected the request"), { status: 400 });
    }
    if (user.startsWith("draft")) {
      if (!afterTool) {
        yield { kind: "model.stream.delta", content: DRAFT };
        const toolCall = {
          id: "read-1",
          name: "file_read",
          arguments: { path: "missing-file.txt" },
        };
        yield { kind: "model.stream.tool_call", toolCall };
        yield {
          kind: "model.stream.completed",
          response: { content: DRAFT, toolCalls: [toolCall] },
        };
        return;
      }
      yield { kind: "model.stream.completed", response: { content: "" } };
      return;
    }
    // The runtime may restate the request after its guard (a fresh start, anchored to the goal).
    if (/^(?:\[ANCHOR:GOAL\] )?loop/u.test(user)) {
      this.loops += 1;
      const toolCall = {
        id: `loop-${this.loops}`,
        name: "file_read",
        arguments: { path: "missing-file.txt" },
      };
      yield { kind: "model.stream.tool_call", toolCall };
      yield { kind: "model.stream.completed", response: { content: "", toolCalls: [toolCall] } };
      return;
    }
    const reply = `answered: ${user}`;
    yield { kind: "model.stream.delta", content: reply };
    yield { kind: "model.stream.completed", response: { content: reply } };
  }
}

describe("model history after a turn with no accepted reply", () => {
  let controller: ChatTuiController | undefined;
  afterEach(async () => {
    await controller?.shutdown?.();
    controller = undefined;
  });

  async function start(provider: ModelProvider) {
    const c = collector();
    const sessionStore = new InMemoryDurableRunStore();
    const live = createLiveTuiController({
      io: {
        provider,
        memory: new InMemoryMemoryStore(),
        sessionStore,
        workspace: process.cwd(),
      },
      args: ["--model", "fixture", "--max-retries", "0", "--no-society-auto"],
      workspaceRoot: process.cwd(),
    });
    controller = live;
    await live.start(c.handlers);
    live.setWorkflowMode?.("direct");
    return { live, c, sessionStore };
  }

  it("an interrupt before any text leaves a no-reply marker, and /continue appends a new attempt after it", async () => {
    const provider = new ScriptedProvider();
    const { live, c } = await start(provider);
    live.submit("hold alpha");
    await vi.waitFor(() => expect(provider.holds).toBe(1), { timeout: 20_000 });
    await live.interrupt();
    expect(live.resumeInterrupted?.()).toBe(true);
    await vi.waitFor(() => expect(settledCount(c.status)).toBeGreaterThanOrEqual(1), {
      timeout: 20_000,
    });
    const rows = conversationRows(provider.requests.at(-1)!);
    expect(rows.filter((row) => !row.startsWith("system: [MEMORY CONTEXT")).slice(-3)).toEqual([
      "user: hold alpha",
      `system: ${TURN_INTERRUPTED_NO_REPLY_MARKER}`,
      "user: hold alpha",
    ]);

    live.submit("hold bravo");
    await vi.waitFor(() => expect(provider.holds).toBe(2), { timeout: 20_000 });
    await live.interrupt();
    live.submit("charlie");
    await vi.waitFor(() => expect(settledCount(c.status)).toBeGreaterThanOrEqual(2), {
      timeout: 20_000,
    });
    const next = conversationRows(provider.requests.at(-1)!);
    const bravo = next.indexOf("user: hold bravo");
    expect(bravo).toBeGreaterThanOrEqual(0);
    expect(next[bravo + 1]).toBe(`system: ${TURN_INTERRUPTED_NO_REPLY_MARKER}`);
    expect(next.filter((row) => row.startsWith("user: ")).at(-1)).toBe("user: charlie");
  }, 45_000);

  it("a failed turn leaves one failure row, and /retry appends a new attempt after it", async () => {
    const provider = new ScriptedProvider();
    const { live, c } = await start(provider);
    live.submit("fail delta");
    await vi.waitFor(() => expect(settledCount(c.status)).toBeGreaterThanOrEqual(1), {
      timeout: 20_000,
    });
    live.submit("echo");
    await vi.waitFor(() => expect(settledCount(c.status)).toBeGreaterThanOrEqual(2), {
      timeout: 20_000,
    });
    const afterFailure = conversationRows(provider.requests.at(-1)!);
    const failed = afterFailure.indexOf("user: fail delta");
    expect(afterFailure[failed + 1]).toBe("assistant: Turn failed: upstream rejected the request");

    live.submit("fail foxtrot");
    await vi.waitFor(() => expect(settledCount(c.status)).toBeGreaterThanOrEqual(3), {
      timeout: 20_000,
    });
    const before = provider.requests.length;
    live.dispatchSlash?.("/retry");
    // /retry settles its own busy period before the retry turn starts, so wait for that turn's
    // request and its settle too (5 settles: the command's plus the retry turn's).
    await vi.waitFor(
      () => {
        expect(provider.requests.length).toBeGreaterThan(before);
        expect(settledCount(c.status)).toBeGreaterThanOrEqual(5);
      },
      { timeout: 20_000 },
    );
    const retried = conversationRows(provider.requests.at(-1)!);
    // The failed attempt keeps its one failure row; the retry follows it once.
    expect(retried.filter((row) => !row.startsWith("system: [MEMORY CONTEXT")).slice(-3)).toEqual([
      "user: fail foxtrot",
      "assistant: Turn failed: upstream rejected the request",
      "user: fail foxtrot",
    ]);
  }, 45_000);

  it("a turn that fails after a draft was shown keeps that draft in history with a cut-off marker", async () => {
    const provider = new ScriptedProvider();
    const { live, c } = await start(provider);
    live.submit("draft golf");
    await vi.waitFor(() => expect(settledCount(c.status)).toBeGreaterThanOrEqual(1), {
      timeout: 20_000,
    });
    const shown = JSON.stringify(
      c.messages.map((message) => [message.id, message.role, message.text.slice(0, 160)]),
    );
    expect(
      c.messages.some(
        (message) => message.role === "assistant" && message.text.includes("DRAFT_CANARY"),
      ),
      shown,
    ).toBe(true);
    expect(
      c.messages.some((message) => message.text.startsWith("Message failed")),
      shown,
    ).toBe(true);
    live.submit("hotel");
    await vi.waitFor(() => expect(settledCount(c.status)).toBeGreaterThanOrEqual(2), {
      timeout: 20_000,
    });
    const rows = conversationRows(provider.requests.at(-1)!);
    const draft = rows.indexOf("user: draft golf");
    expect(rows[draft + 1]).toBe(`assistant: ${DRAFT}`);
    expect(rows[draft + 2], shown).toBe(`system: ${TURN_FAILED_CUT_OFF_MARKER}`);
  }, 45_000);

  /** The rows from `user: <request>` up to the next user row. */
  const turnRows = (rows: readonly string[], request: string): string[] => {
    const start = rows.indexOf(`user: ${request}`);
    expect(start, JSON.stringify(rows)).toBeGreaterThanOrEqual(0);
    const next = rows.findIndex((row, index) => index > start && row.startsWith("user: "));
    return rows.slice(start, next < 0 ? undefined : next);
  };

  it.each([
    { disposition: "no reply", request: "fail india" },
    { disposition: "cut off", request: "draft juliet" },
    { disposition: "discard", request: "loop kilo" },
  ])(
    "a $disposition failure gives the model and the saved session the same single failure row",
    async ({ disposition, request }) => {
      const provider = new ScriptedProvider();
      const { live, c, sessionStore } = await start(provider);
      live.submit(request);
      await vi.waitFor(() => expect(settledCount(c.status)).toBeGreaterThanOrEqual(1), {
        timeout: 20_000,
      });
      const saved = async (): Promise<string[]> => {
        const records = await sessionStore.list();
        // The saved steering rows (the tool guard's nudge) are left out of the next request by design.
        const history = withoutSettledSteeringRows(
          records.flatMap((record) => restoreModelHistory(record)),
        );
        return turnRows(
          history.map((message) => `${message.role}: ${text(message)}`),
          request,
        );
      };
      // The failure row is upgraded and saved after the settle frame.
      await vi.waitFor(
        async () => expect((await saved()).at(-1)).toMatch(/^assistant: Turn failed: /u),
        { timeout: 20_000 },
      );
      live.submit("lima");
      await vi.waitFor(() => expect(settledCount(c.status)).toBeGreaterThanOrEqual(2), {
        timeout: 20_000,
      });
      const sent = turnRows(
        conversationRows(provider.requests.at(-1)!).filter(
          (row) => !row.startsWith("system: [MEMORY CONTEXT"),
        ),
        request,
      );
      expect(sent).toEqual(await saved());
      expect(sent.filter((row) => row.startsWith("assistant: Turn failed: "))).toHaveLength(1);
      expect(sent.at(-1)).toMatch(/^assistant: Turn failed: /u);
      expect(sent.join("\n")).not.toContain("got no reply");
      if (disposition === "no reply") {
        expect(sent).toEqual([
          `user: ${request}`,
          "assistant: Turn failed: upstream rejected the request",
        ]);
      } else if (disposition === "cut off") {
        expect(sent.slice(1, 3)).toEqual([
          `assistant: ${DRAFT}`,
          `system: ${TURN_FAILED_CUT_OFF_MARKER}`,
        ]);
        expect(sent.at(-1)).not.toContain("Partial answer:");
      } else {
        expect(
          c.messages.map((message) => message.text),
          JSON.stringify(sent),
        ).toContainEqual(expect.stringContaining(TOOL_LOOP_NO_ANSWER_HEADLINE));
        expect(sent).toEqual([
          `user: ${request}`,
          "assistant: Turn failed: Omega stopped the turn's tool calls and the model returned no answer.",
        ]);
      }
    },
    45_000,
  );
});
