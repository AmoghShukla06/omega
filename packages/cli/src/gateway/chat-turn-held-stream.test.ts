import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryDurableRunStore, InMemoryMemoryStore,
  type ModelProvider, type ModelRequest, type ModelResponse, type ModelStreamEvent,
} from "@omega/core";
import type { ChatTuiController, TuiMessage } from "../chat/tui/types.js";
import { createChatTurnRunner } from "./chat-turn.js";
import { chatReplyForFailedTurn } from "./gateway-turn-policy.js";

interface Observation {
  controller: ChatTuiController;
  messages: TuiMessage[];
  deltas: string[];
  args: readonly string[];
  streamEnds: number;
  settled: number;
  completionAudit: string | undefined;
  headless: boolean | undefined;
}
const observed = vi.hoisted(() => ({ turns: [] as Observation[] }));

// Observe the REAL controller; do not inject events, replace the runtime or relax its gates.
// Keeping its shutdown handle lets the fixture await cleanup instead of racing stop() with rm().
vi.mock("../chat/tui/live-controller.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../chat/tui/live-controller.js")>();
  return {
    ...actual,
    createLiveTuiController(options: Parameters<typeof actual.createLiveTuiController>[0]) {
      const controller = actual.createLiveTuiController(options);
      const observation: Observation = {
        controller, messages: [], deltas: [], streamEnds: 0, settled: 0,
        args: options.args,
        completionAudit: options.completionAudit, headless: options.headless,
      };
      observed.turns.push(observation);
      return {
        ...controller,
        start: (handlers: Parameters<ChatTuiController["start"]>[0]) => controller.start({
          ...handlers,
          onMessage: (message) => { observation.messages.push(message); handlers.onMessage(message); },
          onStreamDelta: (delta) => { observation.deltas.push(delta); handlers.onStreamDelta(delta); },
          onStreamEnd: () => { observation.streamEnds += 1; handlers.onStreamEnd(); },
          onStatus: (status) => {
            if (status.settledTurn === true) observation.settled += 1;
            handlers.onStatus(status);
          },
        }),
      };
    },
  };
});

const ANSWER = "Hello from the gateway.";
const PROVISIONAL = "I wrote goodbye into notes.txt.";
const FINAL = "I wrote hello into notes.txt.";
const SOURCE = { platform: "telegram", chatId: "42", userId: "42", chatType: "dm" as const };

function scriptedProvider(options: { repair?: "accept" | "refute"; streaming?: boolean; fail?: boolean } = {}) {
  const state = { skepticCalls: 0, emitted: [] as string[], repairRequested: false };
  let wrote = false;
  const respond = (request: ModelRequest): ModelResponse => {
    if (options.fail) throw new Error("fixture provider unavailable");
    if (request.agent.id === "chat-model-skeptic-verifier") {
      state.skepticCalls += 1;
      return { content: state.skepticCalls === 1 || options.repair === "refute"
        ? "VERDICT: WRONG\nFLAW: The greeting claim needs correction."
        : "VERDICT: CORRECT" };
    }
    if (options.repair !== undefined && !wrote) {
      wrote = true;
      return { content: "", toolCalls: [{ id: "greeting-write", name: "file_write", arguments: {
        path: "notes.txt", content: "hello\n",
      } }] };
    }
    if (request.messages.some((message) => message.role === "user"
      && typeof message.content === "string" && message.content.includes("[ADVERSARIAL-VERIFY]"))) {
      state.repairRequested = true;
    }
    return { content: options.repair === undefined ? ANSWER : state.skepticCalls === 0 ? PROVISIONAL : FINAL };
  };
  const provider: ModelProvider = {
    id: "fixture", supports: ["text"],
    async generate(request) { return respond(request); },
    ...(options.streaming === false ? {} : {
      async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
        const response = respond(request);
        yield { kind: "model.stream.started" };
        for (const toolCall of response.toolCalls ?? []) yield { kind: "model.stream.tool_call", toolCall };
        if (typeof response.content === "string" && response.content.length > 0) {
          state.emitted.push(response.content);
          yield { kind: "model.stream.delta", content: response.content.slice(0, 6) };
          yield { kind: "model.stream.delta", content: response.content.slice(6) };
        }
        yield { kind: "model.stream.completed", response };
      },
    }),
  };
  return { provider, state };
}

const roots: string[] = [];
afterEach(async () => {
  try {
    for (const { controller } of observed.turns.splice(0)) {
      if (controller.shutdown !== undefined) await controller.shutdown();
      else controller.stop();
    }
    for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  } finally {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  }
});

const VERIFY_REPAIRS = 1;
const CORE_DEFAULT_CONTINUATIONS = 2;

async function fixture(provider: ModelProvider, args: string[] = []) {
  const homeBefore = process.env.HOME;
  const root = await mkdtemp(path.join(tmpdir(), "omega-gateway-held-stream-"));
  roots.push(root);
  const workspace = path.join(root, "workspace");
  await mkdir(workspace);
  const env = {
    OMEGA_HOME: path.join(root, "omega-home"),
    OMEGA_BRAIN_DIR: path.join(root, "brain"),
    OMEGA_TUI_AUTO_COMPACT: "0",
    OMEGA_NO_SLEEP_INHIBITOR: "1",
    OMEGA_CHAT_VERIFY_RETRIES: String(VERIFY_REPAIRS),
    // These unrelated answer-content checks are disabled in the existing verifier fixture too.
    OMEGA_SOURCE_DIVERSITY_GATE: "0",
    OMEGA_ANSWER_CONTRACT_AUDIT: "0",
  };
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  const noNetwork = vi.fn(async () => { throw new Error("network is forbidden in this fixture"); });
  vi.stubGlobal("fetch", noNetwork);
  const failures: string[] = [];
  const runner = await createChatTurnRunner({
    args: ["--model", "fixture", "--no-society-auto", "--max-retries", "0", ...args],
    io: { provider, memory: new InMemoryMemoryStore(), sessionStore: new InMemoryDurableRunStore(),
      workspace, env, fetch: noNetwork, isTty: false, stdinIsTty: false },
    workspaceRoot: workspace, sessionId: "held-stream", onFailedTurn: (text) => { failures.push(text); },
  });
  const observation = observed.turns.at(-1)!;
  expect(observation.completionAudit).toBe("full");
  expect(observation.headless).toBe(true);
  return {
    workspace, observation, failures,
    async run(text: string) {
      const settledBefore = observation.settled;
      const reply = await runner.runTurn({ sessionKey: "telegram:42", text, source: SOURCE });
      await vi.waitFor(() => expect(observation.settled).toBeGreaterThan(settledBefore), { timeout: 20_000 });
      expect(process.env.HOME).toBe(homeBefore);
      expect(noNetwork).not.toHaveBeenCalled();
      return reply;
    },
  };
}

function authoritativeAnswer(observation: Observation): string | undefined {
  return observation.messages.filter((message) => message.role === "assistant").at(-1)?.text;
}

describe("gateway replies across held and non-streamed answers", () => {
  it("returns the final assistant answer when the conversational verifier withholds all deltas", async () => {
    const { provider, state } = scriptedProvider();
    const f = await fixture(provider);
    const reply = await f.run("hello");
    expect(state.emitted).toContain(ANSWER);
    expect(state.skepticCalls).toBe(0); // typed conversational abstention, not a verified stream release
    expect(f.observation.deltas).toEqual([]);
    expect(authoritativeAnswer(f.observation)).toBe(ANSWER);
    expect(f.observation.streamEnds).toBe(1);
    expect(reply).toBe(ANSWER); // base returns '(no response)' instead
    expect(f.failures).toEqual([]);
  }, 60_000);

  it.each(["accept", "refute"] as const)("never returns the retracted draft after an audit repair (%s)", async (repair) => {
    const { provider, state } = scriptedProvider({ repair });
    // Only the scripted file_write is requested; its target is inside this disposable workspace.
    const f = await fixture(provider, ["--full-access"]);
    const reply = await f.run("Write a greeting into notes.txt.");
    expect(await readFile(path.join(f.workspace, "notes.txt"), "utf8")).toBe("hello\n");
    expect(state.emitted).toContain(PROVISIONAL);
    expect(state.emitted).toContain(FINAL);
    expect(state.repairRequested).toBe(true);
    // Acceptance ends the check sequence; continued refutation spends core's default continuation budget.
    const continuations = repair === "refute" ? CORE_DEFAULT_CONTINUATIONS : 0;
    expect(state.skepticCalls).toBe(1 + VERIFY_REPAIRS + continuations);
    expect(f.observation.deltas.join("")).not.toContain(PROVISIONAL);
    expect(authoritativeAnswer(f.observation)).toBe(FINAL);
    expect(f.observation.streamEnds).toBe(1); // not one end per model call or retraction
    expect(reply).toBe(FINAL);
    expect(reply).not.toContain(PROVISIONAL);
    expect(f.failures).toEqual([]);
  }, 60_000);

  it("keeps plain ungated streamed replies unchanged across turns", async () => {
    const { provider } = scriptedProvider();
    const f = await fixture(provider, ["--lean"]);
    expect(await f.run("hello")).toBe(ANSWER);
    expect(f.observation.deltas.join("")).toBe(ANSWER);
    expect(await f.run("hello again")).toBe(ANSWER);
    expect(f.observation.deltas.join("")).toBe(ANSWER + ANSWER);
    expect(f.observation.streamEnds).toBe(2);
  }, 60_000);

  it("returns the terminal answer of a generate-only provider without synthesizing raw deltas", async () => {
    const { provider } = scriptedProvider({ streaming: false });
    const f = await fixture(provider);
    const reply = await f.run("hello");
    expect(authoritativeAnswer(f.observation)).toBe(ANSWER);
    expect(reply).toBe(ANSWER);
  }, 60_000);

  it("keeps the system-message fallback and failure redaction when no answer was accepted", async () => {
    const { provider } = scriptedProvider({ fail: true });
    const f = await fixture(provider);
    const reply = await f.run("hello");
    expect(authoritativeAnswer(f.observation)).toBeUndefined();
    expect(f.failures).toHaveLength(1);
    expect(reply).toBe(chatReplyForFailedTurn(f.failures[0]!).chat);
    expect(reply).toMatch(/^Message (failed|stopped)/u);
  }, 60_000);
});


describe("gateway --new-session runner rebuilds", () => {
  it("restores the same durable conversation through two real chat-turn runners", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-gateway-new-session-"));
    roots.push(root);
    const workspace = path.join(root, "workspace");
    await mkdir(workspace);
    const env = {
      OMEGA_HOME: path.join(root, "omega-home"),
      OMEGA_BRAIN_DIR: path.join(root, "brain"),
      OMEGA_TUI_AUTO_COMPACT: "0",
      OMEGA_NO_SLEEP_INHIBITOR: "1",
      OMEGA_CHAT_VERIFY_RETRIES: "0",
      OMEGA_SOURCE_DIVERSITY_GATE: "0",
      OMEGA_ANSWER_CONTRACT_AUDIT: "0",
    };
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    const noNetwork = vi.fn(async () => { throw new Error("network is forbidden in this fixture"); });
    vi.stubGlobal("fetch", noNetwork);
    const seen: string[][] = [];
    const provider: ModelProvider = {
      id: "fixture", supports: ["text"],
      async generate(request) {
        seen.push(request.messages.filter((message) => message.role === "user").map((message) =>
          typeof message.content === "string" ? message.content : JSON.stringify(message.content)));
        return { content: "ok" };
      }
    };
    const sessionStore = new InMemoryDurableRunStore();
    const memory = new InMemoryMemoryStore();
    const args = ["--model", "fixture", "--no-society-auto", "--max-retries", "0", "--lean", "--new-session"];
    const makeRunner = () => createChatTurnRunner({
      args,
      io: { provider, memory, sessionStore, workspace, env, fetch: noNetwork, isTty: false, stdinIsTty: false },
      workspaceRoot: workspace,
      sessionId: "gateway-telegram-42",
      freshSessionId: "gateway-telegram-42-run-test",
    });
    const run = async (runner: Awaited<ReturnType<typeof makeRunner>>, text: string) => {
      const observation = observed.turns.at(-1)!;
      const settledBefore = observation.settled;
      await runner.runTurn({ sessionKey: "telegram:42", text, source: SOURCE });
      await vi.waitFor(() => expect(observation.settled).toBeGreaterThan(settledBefore), { timeout: 20_000 });
    };

    await run(await makeRunner(), "first");
    const firstObservation = observed.turns.at(-1)!;
    firstObservation.controller.stop();
    await run(await makeRunner(), "second");

    const expectedArgs = ["--model", "fixture", "--no-society-auto", "--max-retries", "0", "--lean", "--session", "gateway-telegram-42-run-test"];
    expect(observed.turns.slice(-2).map(({ args: captured }) => captured)).toEqual([expectedArgs, expectedArgs]);
    expect(seen.some((messages) => messages.some((message) => message.includes("first"))
      && messages.some((message) => message.includes("second")))).toBe(true);
    expect(noNetwork).not.toHaveBeenCalled();
  }, 60_000);
});
