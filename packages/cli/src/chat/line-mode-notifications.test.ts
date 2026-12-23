import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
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

  constructor(private readonly finish: "text" | "throw" = "text") {}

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
    if (this.finish === "throw") throw new Error("fetch failed");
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

const ESC = "\u001b";
const stderrTty = Object.getOwnPropertyDescriptor(process.stderr, "isTTY");

describe("line-mode notifications", () => {
  let root: string | undefined;

  afterEach(() => {
    vi.restoreAllMocks();
    if (stderrTty !== undefined) Object.defineProperty(process.stderr, "isTTY", stderrTty);
    else delete (process.stderr as { isTTY?: boolean }).isTTY;
    if (root !== undefined) rmSync(root, { recursive: true, force: true });
    root = undefined;
  });

  /** A headless run, as in CI: stdin empty, stdout and stderr redirected to files. */
  async function headlessRun(args: readonly string[], provider: ModelProvider): Promise<{ stdout: string; stderr: string }> {
    root = mkdtempSync(path.join(tmpdir(), "omega-line-notify-"));
    Object.defineProperty(process.stderr, "isTTY", { value: false, configurable: true });
    let stdout = "";
    let stderr = "";
    vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
      stderr += String(chunk);
      return true;
    });
    await chatCommand(
      ["--no-tui", "--model", "fixture-notify", "--session", "line-notify-headless", ...args, "list the workspace"],
      {
        stdout: { isTTY: false, write: (value: string) => { stdout += value; return true; } },
        isTty: false,
        stdin: Readable.from([]),
        env: {
          HOME: path.join(root, "home"),
          OMEGA_HOME: path.join(root, "omega-home"),
          OMEGA_BRAIN_DIR: path.join(root, "brain"),
          OMEGA_NO_UPDATE_CHECK: "1",
        },
        provider,
        workspace: root,
        memory: new InMemoryMemoryStore(),
        sessionStore: new InMemoryDurableRunStore(),
      },
    );
    return { stdout, stderr };
  }

  it.each([[[] as string[]], [["--json"]]])("writes no terminal escapes when stdout and stderr are files: %j", async (args) => {
    const { stdout, stderr } = await headlessRun(args, new ToolThenTextProvider());
    expect(stdout).toContain("done");
    expect(stdout).not.toContain(ESC);
    expect(stderr).not.toContain(ESC);
  }, 60_000);

  it("gives a failed --json turn a plain stderr line and no escapes", async () => {
    const { stdout, stderr } = await headlessRun(["--json"], new ToolThenTextProvider("throw"));
    expect(stdout).toContain('"error"');
    expect(stdout).not.toContain(ESC);
    expect(stderr).not.toContain(ESC);
    expect(stderr.split("\n").filter((line) => line.startsWith("omega chat: turn 1 failed"))).toEqual([
      "omega chat: turn 1 failed: couldn't reach the AI provider. The JSON record's \"error\" field has the details.",
    ]);
  }, 60_000);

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
