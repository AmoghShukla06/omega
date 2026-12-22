import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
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
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chatCommand, type ChatConfirmRequest } from "../chat-command.js";
import { createLiveTuiController } from "./tui/live-controller.js";
import type { ChatTuiController, TuiEventHandlers, TuiMessage } from "./tui/types.js";
import { ORCHESTRATION_SCRIPT_TOOL_NAME } from "./orchestration-script-tool.js";

const PROMPT = "What is the sum of the first 20 primes? Use code.";
const SCRIPT_CALL = {
  id: "ref1156-script-call",
  name: ORCHESTRATION_SCRIPT_TOOL_NAME,
  arguments: { script: "return 1;" },
};

class RecordingProvider implements ModelProvider {
  readonly id = "ref1156-fixture";
  readonly supports = ["text"] as const;
  readonly main: ModelRequest[] = [];
  constructor(private readonly callOnlyWhenOffered = false) {}

  private reply(request: ModelRequest): ModelResponse {
    if (request.agent.id !== "omega-chat") return { content: "fixture" };
    this.main.push(request);
    const offered = request.tools.some((tool) => tool.name === ORCHESTRATION_SCRIPT_TOOL_NAME);
    if (this.callOnlyWhenOffered && offered && this.main.length === 1)
      return { content: "", toolCalls: [SCRIPT_CALL] };
    return { content: "done" };
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.reply(request);
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.reply(request);
    for (const toolCall of response.toolCalls ?? [])
      yield { kind: "model.stream.tool_call", toolCall };
    if (response.content !== "") yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }
}

async function* inputLines(lines: readonly string[]): AsyncIterable<string> {
  for (const line of lines) yield line;
}

const workspaces: string[] = [];
const controllers: ChatTuiController[] = [];
// The fixtures read process.env (no io.env), so an operator's OMEGA_ORCHESTRATION_SCRIPTS must not leak in:
// each case turns scripts on or off only through its own launch flags.
const savedScriptsEnv = process.env.OMEGA_ORCHESTRATION_SCRIPTS;
beforeEach(() => {
  delete process.env.OMEGA_ORCHESTRATION_SCRIPTS;
});

afterEach(async () => {
  if (savedScriptsEnv === undefined) delete process.env.OMEGA_ORCHESTRATION_SCRIPTS;
  else process.env.OMEGA_ORCHESTRATION_SCRIPTS = savedScriptsEnv;
  await Promise.allSettled(
    controllers.splice(0).map(async (controller) => {
      if (controller.shutdown !== undefined) await controller.shutdown();
      else controller.stop();
    }),
  );
  await Promise.all(workspaces.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function lineTurn(
  enabled: boolean,
  provider: RecordingProvider,
  confirm?: (request: ChatConfirmRequest) => Promise<boolean>,
) {
  const root = await mkdtemp(path.join(tmpdir(), "omega-ref1156-line-"));
  workspaces.push(root);
  execFileSync("git", ["-C", root, "init", "--quiet"], { stdio: "ignore" });
  const output: string[] = [];
  const args = [
    "--model",
    "fixture",
    "--session",
    `ref1156-${enabled ? "on" : "off"}`,
    ...(enabled ? ["--orchestration-scripts"] : []),
  ];
  await chatCommand(args, {
    stdout: {
      write: (chunk: string) => {
        output.push(chunk);
        return true;
      },
    },
    isTty: true,
    stdinIsTty: true,
    provider,
    workspace: root,
    memory: new InMemoryMemoryStore(),
    sessionStore: new InMemoryDurableRunStore(),
    stdin: inputLines([PROMPT, "/exit"]),
    ...(confirm !== undefined ? { confirm } : {}),
  });
  return output.join("");
}

function tuiHandlers(messages: TuiMessage[]): TuiEventHandlers {
  return {
    onMessage: (message) => messages.push(message),
    onStreamDelta: () => {},
    onStreamEnd: () => {},
    onTool: () => {},
    onThinking: () => {},
    onStatus: () => {},
    onApproval: () => {},
    onModelOptions: () => {},
    onSocietyTree: () => {},
    onExit: () => {},
  };
}

describe("orchestration tool discoverability", () => {
  it("offers code scripts in the first physical line-mode request for the plain default request", async () => {
    const provider = new RecordingProvider();
    await lineTurn(true, provider);
    expect(
      provider.main[0]?.messages.some(
        (message) =>
          message.role === "user" &&
          typeof message.content === "string" &&
          message.content === PROMPT,
      ),
    ).toBe(true);
    expect(provider.main[0]?.tools.map((tool) => tool.name)).toContain(
      ORCHESTRATION_SCRIPT_TOOL_NAME,
    );
  }, 60_000);

  it("does not add the script tool to a scripts-off line-mode request", async () => {
    const provider = new RecordingProvider();
    await lineTurn(false, provider);
    expect(
      provider.main[0]?.messages.some(
        (message) =>
          message.role === "user" &&
          typeof message.content === "string" &&
          message.content === PROMPT,
      ),
    ).toBe(true);
    expect(provider.main[0]?.tools.map((tool) => tool.name)).not.toContain(
      ORCHESTRATION_SCRIPT_TOOL_NAME,
    );
  }, 60_000);

  it("offers a script-driving model the default-deny approval card in line mode", async () => {
    const asked: ChatConfirmRequest[] = [];
    const provider = new RecordingProvider(true);
    await lineTurn(true, provider, async (request) => {
      asked.push(request);
      return false;
    });
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({
      kind: "orchestration-script",
      command: ORCHESTRATION_SCRIPT_TOOL_NAME,
      risk: "high",
      grants: [],
    });
    expect(asked[0]?.detail).toContain("return 1;");
  }, 60_000);

  it("offers code scripts in the first physical TUI request for the plain default request", async () => {
    const provider = new RecordingProvider();
    const root = await mkdtemp(path.join(tmpdir(), "omega-ref1156-tui-"));
    workspaces.push(root);
    execFileSync("git", ["-C", root, "init", "--quiet"], { stdio: "ignore" });
    const messages: TuiMessage[] = [];
    const controller = createLiveTuiController({
      io: { provider, memory: new InMemoryMemoryStore(), workspace: root },
      args: ["--model", "fixture", "--no-society-auto", "--orchestration-scripts"],
      workspaceRoot: root,
    });
    controllers.push(controller);
    await controller.start(tuiHandlers(messages));
    controller.submit(PROMPT);
    await vi.waitFor(() => expect(provider.main.length).toBeGreaterThan(0), { timeout: 15_000 });
    expect(provider.main[0]?.tools.map((tool) => tool.name)).toContain(
      ORCHESTRATION_SCRIPT_TOOL_NAME,
    );
  }, 60_000);

  it("does not add the script tool to a scripts-off TUI request", async () => {
    const provider = new RecordingProvider();
    const root = await mkdtemp(path.join(tmpdir(), "omega-ref1156-tui-off-"));
    workspaces.push(root);
    execFileSync("git", ["-C", root, "init", "--quiet"], { stdio: "ignore" });
    const controller = createLiveTuiController({
      io: { provider, memory: new InMemoryMemoryStore(), workspace: root },
      args: ["--model", "fixture", "--no-society-auto"],
      workspaceRoot: root,
    });
    controllers.push(controller);
    await controller.start(tuiHandlers([]));
    controller.submit(PROMPT);
    await vi.waitFor(() => expect(provider.main.length).toBeGreaterThan(0), { timeout: 15_000 });
    expect(provider.main[0]?.tools.map((tool) => tool.name)).not.toContain(
      ORCHESTRATION_SCRIPT_TOOL_NAME,
    );
  }, 60_000);
});
