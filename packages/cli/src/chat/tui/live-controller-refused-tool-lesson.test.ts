import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  operationalLessonClassification,
  type JsonObject,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
  type ToolResult,
} from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CHAT_AGENT_ID } from "../agent-runtime.js";
import { createLiveTuiController } from "./live-controller.js";
import type { ChatTuiController, TuiEventHandlers, TuiStatus } from "./types.js";

// Every result the live controller hands to the lesson distiller and its answer, so a failure names the actual shape.
const distilled = vi.hoisted(() => [] as { result: unknown; lesson: unknown }[]);
vi.mock("@omega/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@omega/core")>();
  return {
    ...actual,
    failureMemoryFromToolResult: (
      ...args: Parameters<typeof actual.failureMemoryFromToolResult>
    ) => {
      const lesson = actual.failureMemoryFromToolResult(...args);
      distilled.push({ result: structuredClone(args[0]), lesson });
      return lesson;
    },
  };
});

const WORKSPACE = "refused-tool-lesson";
const SKEPTIC = {
  content:
    'VERDICT: CORRECT\n{"deliverables":[],"statedCheck":null,"properties":[],"examples":[],"requiredMechanisms":[],"mechanismGroundings":[],"sizeLimits":[]}',
};

/** One tool call with the given arguments on the first chat request, then a plain answer. */
class OneCallProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  readonly requests: ModelRequest[] = [];
  constructor(
    private readonly name: string,
    private readonly args: JsonObject,
  ) {}
  private answer(request: ModelRequest): ModelResponse {
    if (request.agent.id !== CHAT_AGENT_ID) return SKEPTIC;
    this.requests.push(request);
    if (!request.messages.some((m) => m.role === "tool" && m.toolCallId === "t1")) {
      return { content: "", toolCalls: [{ id: "t1", name: this.name, arguments: this.args }] };
    }
    return { content: "Noted." };
  }
  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.answer(request);
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.answer(request);
    for (const toolCall of response.toolCalls ?? [])
      yield { kind: "model.stream.tool_call", toolCall };
    if (response.content) yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }
}

describe("TUI failure lessons for calls refused before running", () => {
  let root: string;
  let workspaceRoot: string;
  let controllers: ChatTuiController[];
  beforeEach(async () => {
    distilled.length = 0;
    root = await mkdtemp(path.join(tmpdir(), "omega-refused-lesson-"));
    workspaceRoot = path.join(root, "workspace");
    await mkdir(workspaceRoot);
    await mkdir(path.join(root, "home"));
    await writeFile(path.join(workspaceRoot, "README.md"), "# demo\n\nhello\n");
    execFileSync("git", ["-C", workspaceRoot, "init", "--quiet"], { stdio: "ignore" });
    vi.stubEnv("HOME", path.join(root, "home"));
    vi.stubEnv("OMEGA_HOME", path.join(root, "omega-home"));
    vi.stubEnv("OMEGA_BRAIN_DIR", path.join(root, "brain"));
    controllers = [];
  });
  afterEach(async () => {
    for (const controller of controllers) {
      if (controller.shutdown !== undefined) await controller.shutdown();
      else controller.stop();
    }
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  });

  async function runOneCall(name: string, args: JsonObject) {
    const memory = new InMemoryMemoryStore();
    const provider = new OneCallProvider(name, args);
    const status: Partial<TuiStatus>[] = [];
    const handlers: TuiEventHandlers = {
      onMessage: () => {},
      onStatus: (s) => status.push(s),
      onStreamDelta: () => {},
      onStreamEnd: () => {},
      onTool: () => {},
      onThinking: () => {},
      onApproval: () => {},
      onModelOptions: () => {},
      onSocietyTree: () => {},
      onExit: () => {},
    };
    const controller = createLiveTuiController({
      io: {
        provider,
        memory,
        sessionStore: new InMemoryDurableRunStore(),
        workspace: workspaceRoot,
      },
      args: [
        "--model",
        "fixture",
        "--brain-dir",
        path.join(root, "brain"),
        "--session",
        `refused-${controllers.length}`,
        "--project",
        WORKSPACE,
      ],
      workspaceRoot,
    });
    controllers.push(controller);
    await controller.start(handlers);
    controller.submit("read the readme");
    await vi.waitFor(() => expect(status.some((s) => s.settledTurn === true)).toBe(true), {
      timeout: 20_000,
    });
    const toolMessage = provider.requests
      .flatMap((r) => r.messages)
      .find((m) => m.role === "tool" && m.toolCallId === "t1");
    const lessons = async () =>
      (await memory.list("agent")).filter((r) => operationalLessonClassification(r) === "native");
    return {
      toolMessage,
      lessons,
      seen: distilled.filter((d) => (d.result as ToolResult).name === name),
    };
  }

  it("writes no lesson for file_read arguments the schema refuses", async () => {
    const { toolMessage, lessons, seen } = await runOneCall("file_read", {
      path: "README.md",
      startLine: 1,
      endLine: 2,
    });
    expect(String(toolMessage?.content)).toContain("Invalid input for file_read:");
    expect(seen.length, "the refused result reached the lesson hook").toBeGreaterThan(0);
    expect(
      seen.map((d) => d.lesson),
      JSON.stringify(seen),
    ).toEqual(seen.map(() => undefined));
    expect((await lessons()).map((r) => r.content)).toEqual([]);
  }, 60_000);

  it("writes no lesson for a file_read path outside the sandbox", async () => {
    const { toolMessage, lessons, seen } = await runOneCall("file_read", {
      path: "../outside.txt",
    });
    expect(String(toolMessage?.content)).toContain("Sandbox path escapes root");
    expect(seen.length, "the refused result reached the lesson hook").toBeGreaterThan(0);
    expect(
      seen.map((d) => d.lesson),
      JSON.stringify(seen),
    ).toEqual(seen.map(() => undefined));
    expect((await lessons()).map((r) => r.content)).toEqual([]);
  }, 60_000);

  it("still writes a lesson for a call that ran and failed", async () => {
    const { lessons } = await runOneCall("file_read", { path: "missing-file.txt" });
    await vi.waitFor(
      async () =>
        expect((await lessons()).map((r) => r.content).join("\n")).toContain(
          "AVOID: command `file_read` FAILED",
        ),
      { timeout: 15_000 },
    );
  }, 60_000);
});
