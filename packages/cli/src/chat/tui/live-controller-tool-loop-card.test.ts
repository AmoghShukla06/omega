import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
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
  HOST_REJECTED_ANSWER_HEADLINE,
  TOOL_LOOP_NO_ANSWER_HEADLINE,
} from "./turn-failure-disposition.js";
import type { ChatTuiController, TuiEventHandlers, TuiMessage, TuiStatus } from "./types.js";

/**
 * A model that only ever re-reads README.md. Side calls (no tools offered: the metacognitive monitor, verifiers)
 * get text, as the stub server answers them; the run's own context manager then ends the loop with no answer.
 */
class ToolLoopProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  private calls = 0;

  private respond(request: ModelRequest): ModelResponse {
    if (request.tools.length === 0) {
      const prompt = request.messages.map((message) => String(message.content)).join("\n");
      if (prompt.includes("VERDICT:")) return { content: "VERDICT: CORRECT" };
      if (prompt.includes('"confidence"'))
        return { content: '{"confidence": 0.9, "rationale": "side call"}' };
      return { content: "side call" };
    }
    this.calls += 1;
    return {
      content: "",
      toolCalls: [{ id: `r${this.calls}`, name: "file_read", arguments: { path: "README.md" } }],
    };
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.respond(request);
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.respond(request);
    for (const toolCall of response.toolCalls ?? [])
      yield { kind: "model.stream.tool_call", toolCall };
    if (response.content.length > 0)
      yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }
}

describe("live controller — a model that keeps repeating one tool call and never answers", () => {
  let ws: string | undefined;
  let controller: ChatTuiController | undefined;
  afterEach(async () => {
    if (controller !== undefined) {
      await (controller.shutdown?.() ?? Promise.resolve(controller.stop()));
      controller = undefined;
    }
    if (ws !== undefined) {
      await rm(ws, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
      ws = undefined;
    }
  });

  it("shows the tool-loop card, not the withheld-draft card", async () => {
    ws = await mkdtemp(path.join(tmpdir(), "omega-tool-loop-card-"));
    execFileSync("git", ["-C", ws, "init", "--quiet"], { stdio: "ignore" });
    await writeFile(path.join(ws, "README.md"), "hello\n");
    const messages: TuiMessage[] = [];
    const settled: number[] = [];
    const live = createLiveTuiController({
      io: { provider: new ToolLoopProvider(), memory: new InMemoryMemoryStore(), workspace: ws },
      args: ["--model", "fixture", "--max-retries", "0", "--no-society-auto"],
      workspaceRoot: ws,
    });
    controller = live;
    const events: TuiEventHandlers = {
      onMessage: (message) => {
        messages.push(message);
      },
      onStreamDelta: () => {},
      onStreamEnd: () => {},
      onTool: () => {},
      onThinking: () => {},
      onStatus: (next: Partial<TuiStatus>) => {
        if (next.busy === false && next.settledTurn === true) settled.push(Date.now());
      },
      onApproval: (request) => {
        live.resolveApproval(request.id, "once");
      },
      onModelOptions: () => {},
      onSocietyTree: () => {},
      onExit: () => {},
    };
    await live.start(events);
    live.setWorkflowMode?.("direct");

    live.submit("read README.md forever");
    await vi.waitFor(() => expect(settled.length).toBeGreaterThanOrEqual(1), { timeout: 30_000 });
    const cards = messages
      .filter((message) => message.role === "system" && !message.verboseOnly)
      .map((message) => message.text);
    const shown = cards.join("\n---\n");
    expect(shown).toContain(TOOL_LOOP_NO_ANSWER_HEADLINE);
    expect(shown).not.toContain(HOST_REJECTED_ANSWER_HEADLINE);
  }, 60_000);
});
