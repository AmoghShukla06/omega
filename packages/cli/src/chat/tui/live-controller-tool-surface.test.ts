import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chromiumExecutableAvailable } from "@omega/browser-tools-provider";

// agent-platform-tools.ts registers browser tools only when Chromium is installed.
// This suite measures the complete assembly, not the runner image's browser cache. Keep the
// real provider and schemas; control only its availability probe (no browser is launched).
vi.mock("@omega/browser-tools-provider", async (importOriginal) => ({
  ...await importOriginal<typeof import("@omega/browser-tools-provider")>(),
  chromiumExecutableAvailable: vi.fn(() => true),
}));
beforeEach(() => { vi.mocked(chromiumExecutableAvailable).mockReturnValue(true); });
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryMemoryStore,
  type Message,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
} from "@omega/core";
import { createLiveTuiController } from "./live-controller.js";
import type { ChatTuiController, TuiEventHandlers, TuiMessage } from "./types.js";

/**
 * The REAL TUI chat assembly (tools, status organs, autonomy lanes, browser, organs, prompt) with a
 * scripted model, measuring what the main chat model is actually sent.
 */

const SKEPTIC_IDS = new Set(["harness-skeptic", "omega-executed-spec-verifier", "chat-model-skeptic-verifier"]);
const SKEPTIC_REPLY: ModelResponse = { content: "VERDICT: CORRECT\n{}" };

/** The mission's default core surface: coding + research tools (no MCP servers configured here). */
const DEFAULT_TOOLS = [
  "edit_file",
  "file_delete",
  "file_list",
  "file_move",
  "file_read",
  "file_write",
  "find_files",
  "grep",
  "recall",
  "remember",
  "shell",
  "terminal_exec",
  "tool_search",
  "web_fetch",
  "web_search",
];

/** Physical size of a main request: message text plus function schemas as a vendor serializes them. */
function physicalChars(request: ModelRequest): number {
  const messages = request.messages
    .map((message) => typeof message.content === "string" ? message.content : JSON.stringify(message.content))
    .join("");
  const tools = request.tools
    .map((tool) => JSON.stringify({ type: "function", name: tool.name, description: tool.description, parameters: tool.inputSchema }))
    .join(",");
  return messages.length + tools.length;
}

type Script = (request: ModelRequest, step: number) => ModelResponse;

class ScriptedProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  readonly main: ModelRequest[] = [];
  constructor(private readonly script: Script) {}
  private reply(request: ModelRequest): ModelResponse {
    if (SKEPTIC_IDS.has(request.agent.id)) return SKEPTIC_REPLY;
    if (request.agent.id !== "omega-chat") return { content: "ok" };
    this.main.push(request);
    return this.script(request, this.main.length);
  }
  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.reply(request);
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.reply(request);
    for (const toolCall of response.toolCalls ?? []) yield { kind: "model.stream.tool_call", toolCall };
    if (typeof response.content === "string" && response.content.length > 0) {
      yield { kind: "model.stream.delta", content: response.content };
    }
    yield { kind: "model.stream.completed", response };
  }
}

function handlers(messages: TuiMessage[], deltas: string[]): TuiEventHandlers {
  return {
    onMessage: (message) => messages.push(message),
    onStreamDelta: (text) => deltas.push(text),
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

const workspaces: string[] = [];
const controllers: ChatTuiController[] = [];

async function startController(provider: ModelProvider): Promise<{ deltas: string[]; messages: TuiMessage[]; controller: ChatTuiController; workspaceRoot: string }> {
  const workspaceRoot = await mkdtemp(path.join(tmpdir(), "omega-tool-surface-"));
  workspaces.push(workspaceRoot);
  execFileSync("git", ["-C", workspaceRoot, "init", "--quiet"], { stdio: "ignore" });
  const controller = createLiveTuiController({
    io: { provider, memory: new InMemoryMemoryStore(), workspace: workspaceRoot },
    args: ["--model", "fixture", "--no-society-auto"],
    workspaceRoot,
  });
  controllers.push(controller);
  const deltas: string[] = [];
  const messages: TuiMessage[] = [];
  await controller.start(handlers(messages, deltas));
  controller.setWorkflowMode?.("direct");
  return { deltas, messages, controller, workspaceRoot };
}

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.allSettled(controllers.splice(0).map(async (controller) => {
    if (controller.shutdown !== undefined) await controller.shutdown();
    else controller.stop();
  }));
  await Promise.all(workspaces.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

/** The real `safety_status` receipt, not a denial or an unknown-tool error. */
function safetyStatusExecuted(message: Message | undefined): boolean {
  if (message === undefined || typeof message.content !== "string") return false;
  try {
    const parsed = JSON.parse(message.content) as { readonly ok?: unknown; readonly protocol?: unknown };
    return parsed.ok === true && parsed.protocol === "omega-chat-safety-status-tool/v0";
  } catch {
    return false;
  }
}

const toolNames = (request: ModelRequest): string[] => request.tools.map((tool) => tool.name).sort();
const systemText = (request: ModelRequest): string =>
  request.messages.filter((message) => message.role === "system").map((message) => String(message.content)).join("\n");

describe("chat tool surface on the real TUI assembly", () => {
  it("sends pinned /add content to the TUI model turn", async () => {
    const provider = new ScriptedProvider(() => ({ content: "done" }));
    const { controller, messages, workspaceRoot } = await startController(provider);
    await writeFile(path.join(workspaceRoot, "pinned.txt"), "PINNED_TUI_CONTENT");

    controller.dispatchSlash?.("/add pinned.txt");
    await vi.waitFor(() => expect(messages.some((message) => message.text.includes("pinned context"))).toBe(true), { timeout: 5_000 });
    controller.submit("Use the pinned file.");
    await vi.waitFor(() => expect(provider.main.length).toBeGreaterThan(0), { timeout: 10_000 });

    const requestText = provider.main[0]!.messages.map((message) => String(message.content)).join("\\n");
    expect(requestText).toContain("PINNED_TUI_CONTENT");
    expect(requestText).toContain("Use the pinned file.");
  }, 60_000);

  it("sends a coding turn only the core tools and a prompt under 25K chars", async () => {
    const provider = new ScriptedProvider(() => ({ content: "done" }));
    const { controller } = await startController(provider);
    controller.submit("Fix the off-by-one bug in src/range.ts so range(0,3) returns [0,1,2].");
    await vi.waitFor(() => expect(provider.main.length).toBeGreaterThan(0), { timeout: 10_000 });

    const first = provider.main[0]!;
    expect(toolNames(first)).toEqual(DEFAULT_TOOLS);
    expect(physicalChars(first)).toBeLessThan(25_000);
    console.info(`tool-surface core: ${physicalChars(first)} physical chars, ${first.tools.length} tools`);
    const system = systemText(first);
    expect(system).not.toContain("Workflow choice rubric");
    expect(system).not.toContain("Escalate to `run_task_tree`");
    expect(system).not.toContain("Use the full Omega capability stack");
    expect(system).not.toContain("For reports and dashboards");
    expect(system).not.toContain("a real browser you can drive");
    expect(system).toContain("load on demand");
    // Deferred, not removed: the agent still carries every registered tool, so each stays executable.
    expect(first.agent.tools).toEqual(expect.arrayContaining(["run_task_tree", "safety_status", "browser_open"]));
  }, 60_000);

  it.each([
    "The button does not render in the browser; fix src/Button.tsx so it shows its label.",
    "Fix the lexer bug in packages/cli/src/chat/task-tree-direct/run.ts that drops the last token.",
    "Rename the subagent class in src/agents/subagent.ts to Worker and update its imports.",
    "The worker runs in the background and leaks memory; find the leak in src/worker.ts.",
    "Run the task tree tests and fix what fails.",
    "Use the browser API to detect dark mode in src/theme.ts.",
  ])("keeps the lean surface for the coding request %j", async (text) => {
    const provider = new ScriptedProvider(() => ({ content: "done" }));
    const { controller } = await startController(provider);
    controller.submit(text);
    await vi.waitFor(() => expect(provider.main.length).toBeGreaterThan(0), { timeout: 10_000 });

    const first = provider.main[0]!;
    expect(toolNames(first)).toEqual(DEFAULT_TOOLS);
    expect(physicalChars(first)).toBeLessThan(25_000);
  }, 60_000);

  it("sends a tool found with a free-text tool_search on the next request, and it executes", async () => {
    // Free text, no `names`: safety_status is registered AFTER tool_search is created, so this is the
    // path that used to return a bare {name, score} row for every late-bound status organ.
    const provider = new ScriptedProvider((request, step) => {
      if (step === 1) {
        return {
          content: "",
          toolCalls: [{ id: "find-1", name: "tool_search", arguments: { query: "approval sandbox safety posture" } }],
        };
      }
      if (step === 2) return { content: "", toolCalls: [{ id: "posture-1", name: "safety_status", arguments: {} }] };
      const result = request.messages.find((message: Message) => message.role === "tool" && message.toolCallId === "posture-1");
      return { content: safetyStatusExecuted(result) ? "POSTURE-READ" : "POSTURE-MISSING" };
    });
    const { controller, deltas } = await startController(provider);
    controller.submit("What approval posture is this session in?");
    await vi.waitFor(() => expect(provider.main.length).toBeGreaterThanOrEqual(3), { timeout: 15_000 });
    await vi.waitFor(() => expect(deltas.join("")).toContain("POSTURE-"), { timeout: 15_000 });

    const [first, second, third] = provider.main;
    expect(toolNames(first!)).not.toContain("safety_status");
    const found = second!.messages.find((message: Message) => message.role === "tool" && message.name === "tool_search");
    const rows = JSON.parse(String(found?.content)).results as { name: string }[];
    expect(rows.find((row) => row.name === "safety_status")).toMatchObject({
      description: expect.stringMatching(/\S/u),
      inputSchema: expect.objectContaining({ type: "object" }),
    });
    expect(toolNames(second!)).toContain("safety_status");
    expect(systemText(second!)).toContain("Use `safety_status`");
    // The load adds that family's guidance only; the base doctrine is not repeated.
    expect(systemText(second!).split("# Who you are")).toHaveLength(2);
    expect(toolNames(third!)).toContain("safety_status");
    const executed = third!.messages.find((message: Message) => message.role === "tool" && message.toolCallId === "posture-1");
    expect(safetyStatusExecuted(executed)).toBe(true);
    expect(deltas.join("")).toContain("POSTURE-READ");
  }, 60_000);

  it("accepts an exact `names` tool_search load with no query", async () => {
    const provider = new ScriptedProvider((request, step) => {
      if (step === 1) {
        return { content: "", toolCalls: [{ id: "load-1", name: "tool_search", arguments: { names: ["safety_status"] } }] };
      }
      const result = request.messages.find((message: Message) => message.role === "tool" && message.toolCallId === "load-1");
      return { content: `LOADED:${String(result?.content)}` };
    });
    const { controller, deltas } = await startController(provider);
    controller.submit("Load the safety status tool.");
    await vi.waitFor(() => expect(deltas.join("")).toContain("LOADED:"), { timeout: 15_000 });

    const second = provider.main[1]!;
    const result = second.messages.find((message: Message) => message.role === "tool" && message.toolCallId === "load-1");
    expect(JSON.parse(String(result?.content))).toMatchObject({ ok: true, results: [expect.objectContaining({ name: "safety_status" })] });
    expect(toolNames(second)).toContain("safety_status");
  }, 60_000);

  it.each(["core", "full"])("keeps the complete registered inventory when Chromium is unavailable (%s)", async (surface) => {
    vi.mocked(chromiumExecutableAvailable).mockReturnValue(false);
    vi.stubEnv("OMEGA_CHAT_TOOL_SURFACE", surface);
    const provider = new ScriptedProvider(() => ({ content: "done" }));
    const { controller } = await startController(provider);
    controller.submit("Fix the off-by-one bug in src/range.ts.");
    await vi.waitFor(() => expect(provider.main.length).toBeGreaterThan(0), { timeout: 10_000 });

    const first = provider.main[0]!;
    expect(first.agent.tools).not.toContain("browser_open");
    expect(first.agent.tools).toEqual(expect.arrayContaining(["run_task_tree", "safety_status", "workflow_status"]));
    if (surface === "full") {
      expect(toolNames(first)).toEqual([...(first.agent.tools ?? [])].sort());
      expect(systemText(first)).toContain("Workflow choice rubric");
    } else {
      expect(toolNames(first)).toEqual(DEFAULT_TOOLS);
      expect(physicalChars(first)).toBeLessThan(25_000);
      expect(systemText(first)).toContain("load on demand");
    }
  }, 60_000);

  it("restores the previous full surface with OMEGA_CHAT_TOOL_SURFACE=full", async () => {
    vi.stubEnv("OMEGA_CHAT_TOOL_SURFACE", "full");
    const provider = new ScriptedProvider(() => ({ content: "done" }));
    const { controller } = await startController(provider);
    controller.submit("Fix the off-by-one bug in src/range.ts.");
    await vi.waitFor(() => expect(provider.main.length).toBeGreaterThan(0), { timeout: 10_000 });

    const first = provider.main[0]!;
    expect(first.tools.length).toBeGreaterThan(50);
    expect(toolNames(first)).toEqual([...(first.agent.tools ?? [])].sort());
    expect(toolNames(first)).toEqual(expect.arrayContaining(["run_task_tree", "safety_status", "workflow_status", "browser_open"]));
    expect(systemText(first)).toContain("Workflow choice rubric");
    expect(systemText(first)).not.toContain("Use the full Omega capability stack");
  }, 60_000);
});
