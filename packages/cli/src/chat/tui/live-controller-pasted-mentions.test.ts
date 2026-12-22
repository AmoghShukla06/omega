import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
} from "@omega/core";
import { createLiveTuiController } from "./live-controller.js";
import type { ChatTuiController, TuiEventHandlers, TuiMessage } from "./types.js";

/** Answers every turn and keeps the last user message of each request. */
class RecordingProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  readonly asked: string[] = [];
  #answer(request: ModelRequest): ModelResponse {
    this.asked.push(
      JSON.stringify(
        request.messages.filter((message) => message.role === "user").at(-1)?.content ?? "",
      ),
    );
    return { content: "read it." };
  }
  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.#answer(request);
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.#answer(request);
    yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }
}

const dirs: string[] = [];
const saved = new Map<string, string | undefined>();
let controller: ChatTuiController | undefined;
let workspace = "";

beforeEach(async () => {
  const root = await mkdtemp(path.join(tmpdir(), "omega-pasted-mentions-"));
  dirs.push(root);
  for (const [key, value] of Object.entries({
    OMEGA_HOME: path.join(root, "home"),
    OMEGA_BRAIN_DIR: path.join(root, "brain"),
  })) {
    saved.set(key, process.env[key]);
    process.env[key] = value;
  }
  workspace = await mkdtemp(path.join(root, "work-"));
  await writeFile(path.join(workspace, "notes.txt"), "CONTENT-OF-NOTES\n");
  await writeFile(path.join(workspace, "typed.txt"), "CONTENT-OF-TYPED\n");
  await writeFile(
    path.join(workspace, "shot.png"),
    Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGBgAAAABQABpfZFQAAAAABJRU5ErkJggg==",
      "base64",
    ),
  );
});
afterEach(async () => {
  await (controller?.shutdown?.() ?? Promise.resolve(controller?.stop()));
  controller = undefined;
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  for (const dir of dirs.splice(0))
    await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
});

async function ask(
  text: string,
  pasted: readonly string[],
): Promise<{ readonly sent: string; readonly notices: string }> {
  const provider = new RecordingProvider();
  const messages: TuiMessage[] = [];
  let settled = 0;
  const live = createLiveTuiController({
    io: { provider, memory: new InMemoryMemoryStore(), workspace },
    args: ["--model", "fixture", "--max-retries", "0", "--no-society-auto"],
    workspaceRoot: workspace,
  });
  controller = live;
  const handlers: TuiEventHandlers = {
    onMessage: (message) => messages.push(message),
    onStreamDelta: () => {},
    onStreamEnd: () => {},
    onTool: () => {},
    onThinking: () => {},
    onStatus: (next) => {
      if (next.busy === false && next.settledTurn === true) settled += 1;
    },
    onApproval: (request) => {
      void live.resolveApproval(request.id, "deny");
    },
    onModelOptions: () => {},
    onSocietyTree: () => {},
    onExit: () => {},
  };
  await live.start(handlers);
  live.setWorkflowMode?.("direct");
  live.notePastedText?.(pasted);
  live.submit(text);
  await vi.waitFor(() => expect(settled).toBeGreaterThanOrEqual(1), { timeout: 20_000 });
  return {
    sent: provider.asked.find((asked) => asked.includes("what is wrong")) ?? "",
    notices: messages
      .filter((message) => message.role === "system")
      .map((message) => message.text)
      .join("\n"),
  };
}

const log = [
  "12:00:01 WARN could not stat @notes.txt retrying",
  ...Array.from({ length: 10 }, (_, i) => `12:00:0${i % 10}   INFO  step ${i}`),
  "12:00:09 WARN no preview for ./shot.png",
].join("\n");

describe("a pasted log that contains @words and image paths", () => {
  it("goes to the model as it is, and attaches nothing", async () => {
    const { sent, notices } = await ask(`${log}\nwhat is wrong in this log?`, [log]);
    expect(JSON.parse(sent)).toContain(log);
    expect(sent).not.toContain("CONTENT-OF-NOTES");
    expect(sent).not.toContain("Referenced files");
    expect(notices).not.toMatch(/included|image/u);
  }, 30_000);

  it("still attaches the file typed next to it", async () => {
    const { sent, notices } = await ask(`what is wrong here, see @typed.txt ${log}`, [log]);
    expect(sent).toContain("CONTENT-OF-TYPED");
    expect(sent).not.toContain("CONTENT-OF-NOTES");
    expect(notices).toContain("included typed.txt");
  }, 30_000);

  it("still attaches a mention when nothing was pasted", async () => {
    const { sent } = await ask("what is wrong in @notes.txt", []);
    expect(sent).toContain("CONTENT-OF-NOTES");
  }, 30_000);
});
