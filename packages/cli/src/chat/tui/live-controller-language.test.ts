// /language sets the session's language preference; the reply-language line the model gets each turn must follow it,
// not only the environment the chat started with. Deterministic fixture through createLiveTuiController with a
// scripted provider and an in-memory store. Synthetic data only.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
} from "@omega/core";
import { CHAT_AGENT_ID } from "../agent-runtime.js";
import { localeReplyInstruction } from "../locale.js";
import { createLiveTuiController } from "./live-controller.js";
import type { ChatTuiController, TuiEventHandlers, TuiStatus } from "./types.js";

class CaptureProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  readonly chatRequests: ModelRequest[] = [];
  async generate(request: ModelRequest): Promise<ModelResponse> {
    return {
      content: request.agent.id === "chat-model-skeptic-verifier" ? "VERDICT: CORRECT" : "ok",
    };
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    if (request.agent.id === CHAT_AGENT_ID) this.chatRequests.push(request);
    yield { kind: "model.stream.delta", content: "ok" };
    yield {
      kind: "model.stream.completed",
      response: { content: "ok", usage: { inputTokens: 32, outputTokens: 2 } },
    };
  }
}

function systemOf(request: ModelRequest | undefined): string {
  return String(request?.messages.find((message) => message.role === "system")?.content ?? "");
}

describe("the full-screen chat's reply language follows /language", () => {
  let controller: ChatTuiController | undefined;
  let ws: string | undefined;
  afterEach(async () => {
    if (controller !== undefined)
      await (controller.shutdown?.() ?? Promise.resolve(controller.stop()));
    controller = undefined;
    if (ws !== undefined)
      await rm(ws, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
    ws = undefined;
  });

  it("drops the German reply line after /language en and switches it after /language es", async () => {
    ws = await mkdtemp(path.join(tmpdir(), "omega-tui-language-"));
    const workspace = ws;
    const provider = new CaptureProvider();
    const settled: number[] = [];
    const live = createLiveTuiController({
      io: {
        provider,
        memory: new InMemoryMemoryStore(),
        sessionStore: new InMemoryDurableRunStore(),
        workspace,
        env: { OMEGA_HOME: workspace, LANG: "de_DE.UTF-8" },
      },
      args: [
        "--model",
        "fixture",
        "--max-retries",
        "0",
        "--no-society-auto",
        "--project",
        "lang",
        "--session",
        "lang-1",
      ],
      workspaceRoot: workspace,
    });
    controller = live;
    const events: TuiEventHandlers = {
      onMessage: () => {},
      onStreamDelta: () => {},
      onStreamEnd: () => {},
      onTool: () => {},
      onThinking: () => {},
      onStatus: (next: Partial<TuiStatus>) => {
        if (next.busy === false && next.settledTurn === true) settled.push(settled.length);
      },
      onApproval: (request) => {
        live.resolveApproval(request.id, "deny");
      },
      onModelOptions: () => {},
      onSocietyTree: () => {},
      onExit: () => {},
    };
    await live.start(events);
    live.setWorkflowMode?.("direct");
    const turn = async (text: string): Promise<string> => {
      const before = settled.length;
      live.submit(text);
      await vi.waitFor(() => expect(settled.length).toBeGreaterThan(before), { timeout: 30_000 });
      return systemOf(provider.chatRequests.at(-1));
    };
    const german = localeReplyInstruction("de")!;
    const spanish = localeReplyInstruction("es")!;

    expect(await turn("hello")).toContain(german);
    live.dispatchSlash!("/language en");
    const english = await turn("hello again");
    expect(english).not.toContain(german);
    expect(english).not.toContain(spanish);
    live.dispatchSlash!("/language es");
    expect(await turn("hola")).toContain(spanish);
  }, 90_000);
});
