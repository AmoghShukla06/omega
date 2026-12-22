import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  EchoModelProvider,
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
  type ToolCall,
} from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import { registerHeldSecretValues } from "../connect/known-secret-values.js";
import { createLiveTuiController } from "./tui/live-controller.js";
import type { ChatTuiController, TuiEventHandlers, TuiMessage, TuiTool } from "./tui/types.js";

const SEARCH_CALL: ToolCall = {
  id: "react-search-1",
  name: "file_read",
  arguments: { path: "needle.txt" },
};

function toolCallingCapabilities(value: "yes" | "no"): NonNullable<ModelProvider["capabilities"]> {
  return { toolCalling: { value, source: "builtin" } } as NonNullable<
    ModelProvider["capabilities"]
  >;
}

class TextToolFixtureProvider implements ModelProvider {
  readonly id = "text-tool-fixture";
  readonly supports = ["text"] as const;
  readonly requests: ModelRequest[] = [];
  streamCalls = 0;

  constructor(capability: "no" | "unknown" = "unknown") {
    if (capability === "no") {
      Object.defineProperty(this, "capabilities", {
        value: toolCallingCapabilities("no"),
        enumerable: true,
      });
    }
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.requests.push(request);
    const hasObservation = request.messages.some(
      (message) =>
        message.role !== "system" &&
        typeof message.content === "string" &&
        message.content.includes("Observation:"),
    );
    return hasObservation
      ? { content: "Thought: the search found the marker.\nFinal Answer: Found needle." }
      : {
          content:
            'Thought: read the marker file.\nAction: file_read\nAction Input: {"path":"needle.txt"}',
        };
  }

  async *stream(_request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    this.streamCalls += 1;
    throw new Error("text tool-calling must use generate, not stream");
  }
}

class NativeToolFixtureProvider implements ModelProvider {
  readonly id = "native-tool-fixture";
  readonly supports = ["text"] as const;
  readonly capabilities = toolCallingCapabilities("yes");
  readonly requests: ModelRequest[] = [];
  streamCalls = 0;

  private reply(request: ModelRequest): ModelResponse {
    this.requests.push(request);
    const hasToolResult = request.messages.some((message) => message.role === "tool");
    return hasToolResult ? { content: "Found needle." } : { content: "", toolCalls: [SEARCH_CALL] };
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.reply(request);
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    this.streamCalls += 1;
    const response = this.reply(request);
    for (const toolCall of response.toolCalls ?? [])
      yield { kind: "model.stream.tool_call", toolCall };
    if (response.content !== "") yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }
}

function tuiHandlers(messages: TuiMessage[], tools: TuiTool[]): TuiEventHandlers {
  return {
    onMessage: (message) => messages.push(message),
    onStreamDelta: () => {},
    onStreamEnd: () => {},
    onTool: (tool) => tools.push(tool),
    onThinking: () => {},
    onStatus: () => {},
    onApproval: () => {},
    onModelOptions: () => {},
    onExit: () => {},
  };
}

const controllers: ChatTuiController[] = [];
const workspaces: string[] = [];

afterEach(async () => {
  await Promise.allSettled(
    controllers.splice(0).map(async (controller) => {
      if (controller.shutdown !== undefined) await controller.shutdown();
      else controller.stop();
    }),
  );
  await Promise.all(workspaces.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function startTui(provider: ModelProvider, args: readonly string[]) {
  const root = await mkdtemp(path.join(tmpdir(), "omega-text-tools-"));
  workspaces.push(root);
  execFileSync("git", ["-C", root, "init", "--quiet"], { stdio: "ignore" });
  await writeFile(path.join(root, "needle.txt"), "needle\n", "utf8");
  const messages: TuiMessage[] = [];
  const tools: TuiTool[] = [];
  const controller = createLiveTuiController({
    io: { provider, memory: new InMemoryMemoryStore(), workspace: root },
    args: ["--model", provider.id, "--lean", "--no-society-auto", ...args],
    workspaceRoot: root,
  });
  controllers.push(controller);
  await controller.start(tuiHandlers(messages, tools));
  controller.submit("Find the needle in the workspace.");
  return { messages, root, tools, controller };
}

describe("TUI text tool-calling", () => {
  it("executes a ReAct text tool call and reaches the final answer with one notice", async () => {
    const provider = new TextToolFixtureProvider("no");
    const { messages } = await startTui(provider, []);

    await vi.waitFor(
      () =>
        expect(
          messages.some(
            (message) => message.role === "assistant" && message.text.includes("Found needle."),
          ),
        ).toBe(true),
      { timeout: 15_000 },
    );
    expect(provider.requests.length).toBeGreaterThanOrEqual(2);
    expect(provider.streamCalls).toBe(0);
    expect(
      messages
        .filter((message) => message.text.includes("Text tool-calling active"))
        .map((message) => message.text),
    ).toEqual(["Text tool-calling active for text-tool-fixture; responses will not stream."]);
    expect(
      provider.requests.some((request) =>
        request.messages.some(
          (message) =>
            message.role !== "system" &&
            typeof message.content === "string" &&
            message.content.includes("Observation:"),
        ),
      ),
    ).toBe(true);
  }, 60_000);

  it.each([
    ["Add this step:\n```yaml\naction: deploy\n```\nThen push.", "action: deploy"],
    ["Thought: the user greets me.\nHello! How can I help?", "Hello! How can I help?"],
    [
      "Summary of the ticket\nAction: call the customer back on Monday.",
      "Action: call the customer back on Monday.",
    ],
  ])(
    "shows an ordinary answer after one model call: %j",
    async (reply, shown) => {
      const provider = new TextToolFixtureProvider("no");
      let calls = 0;
      provider.generate = async () => {
        calls += 1;
        return { content: reply };
      };
      const { messages } = await startTui(provider, []);
      await vi.waitFor(
        () => {
          const answer = messages.find((message) => message.role === "assistant");
          expect(answer?.text).toContain(shown);
          expect(answer?.text).not.toContain("Thought:");
        },
        { timeout: 15_000 },
      );
      expect(calls).toBe(1);
      expect(messages.some((message) => message.text.includes("TUI-TURN-001"))).toBe(false);
    },
    60_000,
  );

  it("shows a plain answer longer than the parser's limit after one model call", async () => {
    const provider = new TextToolFixtureProvider("no");
    const reply = `Start.\n${"A line of the answer.\n".repeat(3_200)}The end.`;
    expect(reply.length).toBeGreaterThan(64_000);
    let calls = 0;
    provider.generate = async () => {
      calls += 1;
      return { content: reply };
    };
    const { messages } = await startTui(provider, []);
    await vi.waitFor(
      () => {
        const answer = messages.find((message) => message.role === "assistant");
        expect(answer?.text.includes(reply)).toBe(true);
      },
      { timeout: 15_000 },
    );
    expect(calls).toBe(1);
    expect(messages.some((message) => message.text.includes("TUI-TURN-001"))).toBe(false);
  }, 60_000);

  it("gives the tool cards of two turns different ids", async () => {
    const { messages, tools, controller } = await startTui(new TextToolFixtureProvider("no"), []);
    const answers = () =>
      messages.filter(
        (message) => message.role === "assistant" && message.text.includes("Found needle."),
      ).length;
    await vi.waitFor(() => expect(answers()).toBe(1), { timeout: 15_000 });
    controller.submit("Find the needle again.");
    await vi.waitFor(() => expect(answers()).toBe(2), { timeout: 15_000 });
    const reads = tools.filter((tool) => tool.name === "file_read").map((tool) => tool.id);
    expect(new Set(reads).size).toBe(2);
  }, 60_000);

  it("opts an unknown injected route into ReAct text tool-calling explicitly", async () => {
    const provider = new TextToolFixtureProvider("unknown");
    const { messages } = await startTui(provider, ["--text-tool-calling"]);

    await vi.waitFor(
      () =>
        expect(
          messages.some(
            (message) => message.role === "assistant" && message.text.includes("Found needle."),
          ),
        ).toBe(true),
      { timeout: 15_000 },
    );
    expect(provider.streamCalls).toBe(0);
    expect(messages.some((message) => message.text.includes("Text tool-calling active"))).toBe(
      true,
    );
  }, 60_000);

  it("passes through a native tool-calling provider and keeps streaming", async () => {
    const provider = new NativeToolFixtureProvider();
    const { messages } = await startTui(provider, []);

    await vi.waitFor(
      () =>
        expect(
          messages.some(
            (message) => message.role === "assistant" && message.text.includes("Found needle."),
          ),
        ).toBe(true),
      { timeout: 15_000 },
    );
    expect(provider.requests[0]?.tools.map((tool) => tool.name)).toContain("file_read");
    expect(provider.streamCalls).toBeGreaterThan(0);
    expect(messages.some((message) => message.text.includes("Text tool-calling active"))).toBe(
      false,
    );
  }, 60_000);

  it("keeps the offline echo model answering, with or without the flag", async () => {
    for (const args of [[], ["--text-tool-calling"]]) {
      const { messages } = await startTui(new EchoModelProvider(), args);
      await vi.waitFor(
        () =>
          expect(
            messages.some(
              (message) =>
                message.role === "assistant" &&
                message.text.includes("Echo: Find the needle in the workspace."),
            ),
          ).toBe(true),
        { timeout: 15_000 },
      );
    }
  }, 60_000);

  it("runs text tool calls in line mode too, and says so on stderr", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-text-tools-line-"));
    workspaces.push(root);
    await writeFile(path.join(root, "needle.txt"), "needle\n", "utf8");
    const provider = new TextToolFixtureProvider("unknown");
    const out: string[] = [];
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    try {
      const code = await chatCommand(
        ["--no-tui", "--model", provider.id, "--lean", "--text-tool-calling"],
        {
          stdout: { write: (value: string) => out.push(value) > 0 },
          isTty: false,
          provider,
          workspace: root,
          memory: new InMemoryMemoryStore(),
          sessionStore: new InMemoryDurableRunStore(),
          env: { ...process.env, HOME: root, OMEGA_HOME: path.join(root, ".omega-home") },
          stdin: (async function* () {
            yield "Find the needle in the workspace.";
          })(),
        },
      );
      expect(code).toBe(0);
      expect(stderr.mock.calls.map(([text]) => String(text)).join("")).toContain(
        "omega chat: Text tool-calling active for text-tool-fixture; responses will not stream.",
      );
    } finally {
      stderr.mockRestore();
    }
    expect(out.join("")).toContain("Found needle.");
    expect(provider.streamCalls).toBe(0);
  }, 60_000);

  // Last: a refused held credential blocks model calls for the rest of the process.
  it("stops re-asking a malformed reply once held-credential admission is refused", async () => {
    const provider = new TextToolFixtureProvider("no");
    let calls = 0;
    provider.generate = async () => {
      calls += 1;
      expect(() => registerHeldSecretValues([1 as unknown as string])).toThrow();
      return { content: "Action: not_a_tool\nAction Input: {}" };
    };
    const { messages } = await startTui(provider, []);
    await vi.waitFor(
      () => expect(messages.some((message) => message.text.includes("held credential"))).toBe(true),
      { timeout: 15_000 },
    );
    expect(calls).toBe(1);
  }, 60_000);
});
