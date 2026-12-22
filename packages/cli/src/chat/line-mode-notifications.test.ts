import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
  type ToolCall,
} from "@omega/core";
import { chatCommand } from "../chat-command.js";

class ToolThenTextProvider implements ModelProvider {
  readonly id = "fixture-notify";
  readonly supports = ["text"] as const;
  private primaryCalls = 0;

  private response(request: ModelRequest): ModelResponse {
    if (request.agent.id !== "omega-chat") {
      return { content: "ok" };
    }
    if (this.primaryCalls++ === 0) {
      const call: ToolCall = {
        id: "notify-file-list",
        name: "file_list",
        arguments: { path: "." } as ToolCall["arguments"],
      };
      return { content: "", toolCalls: [call] };
    }
    return { content: "done" };
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.response(request);
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.response(request);
    for (const toolCall of response.toolCalls ?? []) {
      yield { kind: "model.stream.tool_call", toolCall };
    }
    if (response.content.length > 0) {
      yield { kind: "model.stream.delta", content: response.content };
    }
    yield { kind: "model.stream.completed", response };
  }
}

async function* scriptedInput(): AsyncIterable<string> {
  yield "list the workspace";
}

describe("line-mode notifications", () => {
  let root: string | undefined;

  afterEach(() => {
    if (root !== undefined) rmSync(root, { recursive: true, force: true });
    root = undefined;
  });

  it("routes a tool-using line-mode turn through the terminal notification sink", async () => {
    root = mkdtempSync(path.join(tmpdir(), "omega-line-notify-"));
    const output: string[] = [];
    await chatCommand(
      [
        "--no-tui",
        "--trust-directory",
        "trusted",
        "--model",
        "fixture-notify",
        "--session",
        "line-notify",
      ],
      {
        stdout: {
          isTTY: true,
          write: (value: string) => {
            output.push(value);
            return true;
          },
        },
        isTty: true,
        env: {
          HOME: path.join(root, "home"),
          OMEGA_HOME: path.join(root, "omega-home"),
          OMEGA_BRAIN_DIR: path.join(root, "brain"),
          OMEGA_NO_UPDATE_CHECK: "1",
        },
        provider: new ToolThenTextProvider(),
        workspace: root,
        memory: new InMemoryMemoryStore(),
        sessionStore: new InMemoryDurableRunStore(),
        stdin: scriptedInput(),
      },
    );

    expect(output.join("")).toContain("\u001b]9;Omega — finished:");
  }, 60_000);
});
