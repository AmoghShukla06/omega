import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type {
  Message,
  MemoryPolicy,
  ModelProvider,
  Sandbox,
  SandboxDirectoryEntry,
  ToolDefinition
} from "@omega/core";
import { withBuiltInToolIdentity } from "@omega/core";
import {
  CHAT_AGENT_ID,
  CHAT_FIND_FILES_TIMEOUT_MS,
  CHAT_TOOL_OUTPUT_MAX_CHARS,
  CHAT_TOOL_OUTPUT_MIN_CHARS,
  chatAgent,
  chatToolOutputChars,
  chatMemoryPolicy,
  chatSearchTool,
  chatTools,
  createDelegateSocietyWiring,
  latestAssistantMessageText,
  nthLatestAssistantMessageText,
  resolveMemoryStorePath,
  resolveProjectId
} from "./agent-runtime.js";
import { chatMemberBaseAgentSpec } from "./agent-runtime.js";
import { buildToolCapableSocietyMemberAgent, memberSafeTools } from "../society/tool-member-runner.js";
import { resolveChatForgedToolStorePath } from "./chat-forge-wiring.js";
import { resolveSessionStorePath } from "./session-controls.js";
import { resolveChatToolSurface } from "./tool-surface.js";
import { createChatVisualizationTool } from "./viz-tool.js";

/** The `OMEGA_CHAT_TOOL_SURFACE=full` opt-out: every tool shown, every organ's guidance in the prompt. */
function fullSurface(tools: readonly ToolDefinition[]) {
  return { toolSurface: resolveChatToolSurface({ env: { OMEGA_CHAT_TOOL_SURFACE: "full" }, tools }) };
}

describe("chat agent runtime helpers", () => {
  it("scales tool output with the active model window and clamps both ends", () => {
    const provider = (contextTokens: number): ModelProvider => ({
      id: `window-${contextTokens}`,
      supports: ["text"],
      limits: { contextTokens: { value: contextTokens, source: "builtin" } },
      generate: async () => ({ content: "" }),
    });

    expect(chatToolOutputChars(provider(16_000))).toBe(CHAT_TOOL_OUTPUT_MIN_CHARS);
    expect(chatToolOutputChars(provider(180_000))).toBe(18_000);
    expect(chatToolOutputChars(provider(1_048_576))).toBe(CHAT_TOOL_OUTPUT_MAX_CHARS);
  });

  it("rebuilds the cap when chat tools are rebuilt for a different model", () => {
    const small = {
      id: "small-window",
      supports: ["text"] as const,
      limits: { contextTokens: { value: 16_000, source: "builtin" as const } },
      generate: async () => ({ content: "" }),
    } satisfies ModelProvider;
    const large = {
      id: "large-window",
      supports: ["text"] as const,
      limits: { contextTokens: { value: 1_048_576, source: "builtin" as const } },
      generate: async () => ({ content: "" }),
    } satisfies ModelProvider;

    expect(chatToolOutputChars(small)).toBe(CHAT_TOOL_OUTPUT_MIN_CHARS);
    expect(chatToolOutputChars(large)).toBe(CHAT_TOOL_OUTPUT_MAX_CHARS);
    expect(chatTools(small)).not.toBe(chatTools(large));
  });

  it("rebuilds shell output limits after a model switch", async () => {
    const output = "x".repeat(20_000);
    const provider = (contextTokens: number): ModelProvider => ({
      id: `switch-window-${contextTokens}`,
      supports: ["text"],
      limits: { contextTokens: { value: contextTokens, source: "builtin" } },
      generate: async () => ({ content: "" }),
    });
    const sandbox = {
      mode: "local",
      run: async () => ({ exitCode: 0, stdout: output, stderr: "", timedOut: false }),
      writeFile: async () => undefined,
      listFiles: async () => [],
    } as unknown as Sandbox;
    const runShell = async (contextTokens: number) => {
      const shell = chatTools(provider(contextTokens)).find((tool) => tool.name === "shell")!;
      return await shell.execute({ command: "printf output" }, { sandbox } as never) as { stdout: string };
    };

    const small = await runShell(16_000);
    const large = await runShell(1_048_576);
    expect(small.stdout).toContain("Output too long to show whole");
    expect(large.stdout).toBe(output);
  });

  it("bounds broad file search, skips repository noise, and reports traversal telemetry", async () => {
    const listings = new Map<string, readonly SandboxDirectoryEntry[]>([
      [".", [
        { name: ".git", kind: "directory" },
        { name: ".omega", kind: "directory" },
        { name: "dist", kind: "directory" },
        { name: "node_modules", kind: "directory" },
        { name: "README.md", kind: "file", size: 20 },
        { name: "huge.txt", kind: "file", size: 20 * 1024 * 1024 },
        { name: "src", kind: "directory" }
      ]],
      ["src", [{ name: "index.ts", kind: "file", size: 24 }]]
    ]);
    const content = new Map([
      ["README.md", "needle in the readme"],
      ["src/index.ts", "export const needle = 1;"]
    ]);
    const listed: string[] = [];
    const listingOptions: Array<{
      readonly maxFileMetadataEntries?: number;
      readonly metadataDeadlineAtMs?: number;
    } | undefined> = [];
    const read: string[] = [];
    const sandbox = {
      mode: "local",
      listEntries: async (
        target: string,
        options?: {
          readonly maxFileMetadataEntries?: number;
          readonly metadataDeadlineAtMs?: number;
        }
      ) => {
        listed.push(target);
        listingOptions.push(options);
        const entries = listings.get(target);
        if (entries === undefined) throw new Error(`unexpected directory: ${target}`);
        return entries;
      },
      listFiles: async () => { throw new Error("metadata listing should be used"); },
      readFile: async () => { throw new Error("bounded byte reads should be used"); },
      readFileBytes: async (target: string, maxBytes?: number) => {
        read.push(target);
        const value = content.get(target);
        if (value === undefined) throw new Error(`unexpected file: ${target}`);
        return Buffer.from(value).subarray(0, maxBytes);
      }
    } as unknown as Sandbox;

    const result = await chatSearchTool().execute(
      { query: "needle", path: "." },
      { sandbox } as never
    ) as {
      hits: number;
      matches: Array<{ path: string }>;
      telemetry: {
        excludedDirectories: number;
        skippedLargeFiles: number;
        scannedFiles: number;
        stopReasons: string[];
      };
    };

    expect(listed).toEqual([".", "src"]);
    expect(listingOptions.map((options) => options?.maxFileMetadataEntries)).toEqual([5_000, 4_998]);
    expect(listingOptions[0]?.metadataDeadlineAtMs).toEqual(listingOptions[1]?.metadataDeadlineAtMs);
    expect(listingOptions[0]?.metadataDeadlineAtMs).toEqual(expect.any(Number));
    expect(read).toEqual(["README.md", "src/index.ts"]);
    expect(result.hits).toBe(2);
    expect(result.matches.map((match) => match.path)).toEqual(["README.md", "src/index.ts"]);
    expect(result.telemetry).toMatchObject({
      excludedDirectories: 4,
      skippedLargeFiles: 1,
      scannedFiles: 2,
      stopReasons: []
    });
  });

  it("caps an unknown-size file at the per-file byte budget instead of reading it whole", async () => {
    let requestedBytes = 0;
    const sandbox = {
      mode: "local",
      listEntries: async () => [{ name: "payload.dat", kind: "file" }],
      listFiles: async () => [],
      readFile: async () => { throw new Error("unbounded read must not run"); },
      readFileBytes: async (_target: string, maxBytes?: number) => {
        requestedBytes = maxBytes ?? 0;
        return new Uint8Array(requestedBytes).fill(65);
      }
    } as unknown as Sandbox;

    const result = await chatSearchTool().execute(
      { query: "needle" },
      { sandbox } as never
    ) as {
      hits: number;
      telemetry: { limits: { maxFileBytes: number }; skippedLargeFiles: number; readBytes: number };
    };

    expect(requestedBytes).toBe(result.telemetry.limits.maxFileBytes + 1);
    expect(result.hits).toBe(0);
    expect(result.telemetry.skippedLargeFiles).toBe(1);
    expect(result.telemetry.readBytes).toBe(requestedBytes);
  });

  it("settles at the wall-clock bound when directory listing never resolves", async () => {
    vi.useFakeTimers();
    try {
      const sandbox = {
        mode: "local",
        listEntries: async () => await new Promise<readonly SandboxDirectoryEntry[]>(() => {}),
        listFiles: async () => [],
        readFile: async () => "",
      } as unknown as Sandbox;
      const pending = chatSearchTool().execute({ query: "needle" }, { sandbox } as never) as Promise<{
        truncated?: boolean;
        telemetry: { stopReasons: string[] };
      }>;

      await vi.advanceTimersByTimeAsync(5_001);
      await expect(pending).resolves.toMatchObject({
        truncated: true,
        telemetry: { stopReasons: ["time_limit"] },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not read a partial directory sample when bounded enumeration hits its deadline", async () => {
    let reads = 0;
    const sandbox = {
      mode: "local",
      listEntriesBounded: async () => ({
        entries: [{ name: "partial.txt", kind: "file" as const, size: 7 }],
        complete: false,
        truncated: true,
        enumeratedEntries: 10,
        stopReason: "deadline" as const
      }),
      listEntries: async () => { throw new Error("unbounded fallback must not run"); },
      listFiles: async () => { throw new Error("name-only fallback must not run"); },
      readFile: async () => { reads += 1; return "needle"; },
      readFileBytes: async () => { reads += 1; return Buffer.from("needle"); }
    } as unknown as Sandbox;

    const result = await chatSearchTool().execute(
      { query: "needle" },
      { sandbox } as never
    ) as { hits: number; truncated?: boolean; telemetry: { stopReasons: string[] } };

    expect(reads).toBe(0);
    expect(result).toMatchObject({
      hits: 0,
      truncated: true,
      telemetry: { stopReasons: ["time_limit"] }
    });
  });

  it("settles at the wall-clock bound when a bounded file read never resolves", async () => {
    vi.useFakeTimers();
    try {
      const sandbox = {
        mode: "local",
        listEntries: async () => [{ name: "stalled.txt", kind: "file", size: 10 }],
        listFiles: async () => [],
        readFile: async () => "",
        readFileBytes: async () => await new Promise<Uint8Array>(() => {}),
      } as unknown as Sandbox;
      const pending = chatSearchTool().execute({ query: "needle" }, { sandbox } as never) as Promise<{
        truncated?: boolean;
        telemetry: { stopReasons: string[] };
      }>;

      await vi.advanceTimersByTimeAsync(5_001);
      await expect(pending).resolves.toMatchObject({
        truncated: true,
        telemetry: { stopReasons: ["time_limit"] },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects a catastrophic-backtracking regular expression before scanning", async () => {
    const sandbox = {
      mode: "local",
      listEntries: async () => [],
      listFiles: async () => [],
      readFile: async () => "",
    } as unknown as Sandbox;

    await expect(chatSearchTool().execute(
      { query: "(a+)+$", regex: true },
      { sandbox } as never,
    )).rejects.toThrow(/unsafe backtracking/i);
  });

  it("preserves useful regular-expression search through the isolated matcher", async () => {
    const content = "first line\nneedle 42\nneedle nope";
    const sandbox = {
      mode: "local",
      listEntries: async () => [{ name: "sample.txt", kind: "file", size: content.length }],
      listFiles: async () => [],
      readFile: async () => { throw new Error("bounded byte reads should be used"); },
      readFileBytes: async () => Buffer.from(content),
    } as unknown as Sandbox;

    const result = await chatSearchTool().execute(
      { query: "^needle\\s+\\d+$", regex: true },
      { sandbox } as never,
    ) as { hits: number; matches: Array<{ line: number; text: string }> };

    expect(result.hits).toBe(1);
    expect(result.matches).toEqual([{ path: "sample.txt", line: 2, text: "needle 42" }]);
  });

  it("terminates an accepted overlapping-quantifier regex without blocking the event loop", async () => {
    const adversarialLine = "a".repeat(100_000);
    const sandbox = {
      mode: "local",
      listEntries: async () => [{ name: "adversarial.txt", kind: "file", size: adversarialLine.length }],
      listFiles: async () => [],
      readFile: async () => { throw new Error("bounded byte reads should be used"); },
      readFileBytes: async () => Buffer.from(adversarialLine),
    } as unknown as Sandbox;

    const startedAt = performance.now();
    const result = await chatSearchTool().execute(
      { query: "a+a+a+a+a+b", regex: true },
      { sandbox } as never,
    ) as {
      hits: number;
      truncated?: boolean;
      telemetry: { stopReasons: string[]; elapsedMs: number };
    };
    const wallClockMs = performance.now() - startedAt;

    expect(result).toMatchObject({
      hits: 0,
      truncated: true,
      telemetry: { stopReasons: ["time_limit"] },
    });
    expect(result.telemetry.elapsedMs).toBeLessThan(2_000);
    expect(wallClockMs).toBeLessThan(2_000);
  }, 5_000);

  it("marks file search reusable until a workspace mutation", () => {
    expect(chatSearchTool().annotations).toMatchObject({
      readOnly: true,
      idempotent: true,
      repeatPolicy: "reuse-until-mutation"
    });
  });

  it("derives project ids and memory-store paths from chat args", () => {
    expect(resolveProjectId([], "/work/omega")).toBe("omega");
    const sharedArgs = ["--memory-store", "/shared/chat-memory.json"];
    const projectId = resolveProjectId(sharedArgs, "/work/omega");
    expect(projectId).toMatch(/^omega-[0-9a-f]{12}$/);
    expect(resolveProjectId(sharedArgs, "/work/omega")).toBe(projectId);
    expect(resolveProjectId(sharedArgs, "/other/omega")).not.toBe(projectId);
    expect(resolveProjectId(["--session-store", "/shared/chat-sessions.json"], "/work/omega")).toBe(projectId);
    expect(projectId).not.toContain("/work");
    expect(resolveProjectId(["--project", "custom"], "/work/omega")).toBe("custom");
    expect(resolveProjectId(["--workspace-id", "workspace-1"], "/work/omega")).toBe("workspace-1");

    expect(resolveMemoryStorePath([], "/work/omega")).toBe(path.join("/work/omega", ".omega", "chat-memory.json"));
    expect(resolveMemoryStorePath(["--memory-store", "state/memory.json"], "/work/omega")).toBe(
      path.resolve("/work/omega", "state/memory.json")
    );
    expect(resolveMemoryStorePath(["--memory-store", "/var/tmp/memory.json"], "/work/omega")).toBe(
      path.resolve("/var/tmp/memory.json")
    );
  });

  it("creates a visualization tool on the normal chat surface", () => {
    const provider: ModelProvider = {
      id: "fake-provider",
      supports: ["text"],
      generate: async () => ({ content: "" }),
    };
    const tool = createChatVisualizationTool(provider);

    expect(tool.name).toBe("create_visualization");
    expect(tool.inputSchema.required).toEqual(["prompt"]);
    expect(tool.mutating).toBe(true);
    expect(tool.annotations).toMatchObject({
      approval: { mode: "always" },
    });
    expect(chatTools(provider).filter((candidate) => candidate.name === tool.name)).toHaveLength(1);
  });

  it("keeps chat-memory, chat-sessions, and forged-tools isolated per workspace when OMEGA_HOME is set", () => {
    const sharedHomeEnv: NodeJS.ProcessEnv = { OMEGA_HOME: "/home/u/.omega" };
    const projA = "/work/projA";
    const projB = "/work/projB";

    const memA = resolveMemoryStorePath([], projA, sharedHomeEnv);
    const memB = resolveMemoryStorePath([], projB, sharedHomeEnv);
    expect(memA).toBe(path.join(projA, ".omega", "chat-memory.json"));
    expect(memB).toBe(path.join(projB, ".omega", "chat-memory.json"));
    expect(memA).not.toBe(memB);

    const sessA = resolveSessionStorePath([], projA, sharedHomeEnv);
    const sessB = resolveSessionStorePath([], projB, sharedHomeEnv);
    expect(sessA).toBe(path.join(projA, ".omega", "chat-sessions.json"));
    expect(sessB).toBe(path.join(projB, ".omega", "chat-sessions.json"));
    expect(sessA).not.toBe(sessB);

    const forgeA = resolveChatForgedToolStorePath([], projA, sharedHomeEnv);
    const forgeB = resolveChatForgedToolStorePath([], projB, sharedHomeEnv);
    expect(forgeA).toEqual({ path: path.join(projA, ".omega", "forged-tools.json"), explicit: false });
    expect(forgeB).toEqual({ path: path.join(projB, ".omega", "forged-tools.json"), explicit: false });
    expect(forgeA.path).not.toBe(forgeB.path);

    // Explicit opt-in sandbox state directory redirects all three stores, while CLI flags still win.
    const stateEnv: NodeJS.ProcessEnv = { OMEGA_HOME: "/home/u/.omega", OMEGA_CHAT_STATE_DIR: "/tmp/sandbox-state" };
    expect(resolveMemoryStorePath([], projA, stateEnv)).toBe(path.join(path.resolve("/tmp/sandbox-state"), "chat-memory.json"));
    expect(resolveSessionStorePath([], projA, stateEnv)).toBe(path.join(path.resolve("/tmp/sandbox-state"), "chat-sessions.json"));
    expect(resolveChatForgedToolStorePath([], projA, stateEnv)).toEqual({
      path: path.join(path.resolve("/tmp/sandbox-state"), "forged-tools.json"),
      explicit: false
    });
    expect(resolveMemoryStorePath(["--memory-store", "custom/mem.json"], projA, stateEnv)).toBe(path.resolve(projA, "custom/mem.json"));
    expect(resolveSessionStorePath(["--session-store", "custom/sess.json"], projA, stateEnv)).toBe(path.resolve(projA, "custom/sess.json"));
    expect(resolveChatForgedToolStorePath(["--forged-tool-store", "custom/forge.json"], projA, stateEnv)).toEqual({
      path: path.resolve(projA, "custom/forge.json"),
      explicit: true
    });
  });

  it("keys public state roots by the absolute workspace path", () => {
    const env: NodeJS.ProcessEnv = { OMEGA_STATE_DIR: "/tmp/omega-state" };
    const memory = resolveMemoryStorePath([], "/work/projA", env);
    const session = resolveSessionStorePath([], "/work/projA", env);
    expect(memory).toMatch(/^\/tmp\/omega-state\/projects\/[0-9a-f]{16}\/chat-memory\.json$/u);
    expect(session).toBe(path.join(path.dirname(memory), "chat-sessions.json"));
    expect(resolveMemoryStorePath([], "/work/projB", env)).not.toBe(memory);

    // XDG_STATE_HOME alone keeps the workspace default, so existing history stays where it was.
    const xdg = { XDG_STATE_HOME: "/tmp/xdg-state" } as NodeJS.ProcessEnv;
    expect(resolveMemoryStorePath([], "/work/projA", xdg)).toBe(path.join("/work/projA", ".omega", "chat-memory.json"));
  });

  it("constructs exactly one delegate_to_society tool, wired or unwired", () => {
    const provider: ModelProvider = {
      id: "fake-provider",
      supports: ["text"],
      generate: async () => ({ content: "" }),
    };
    const count = (tools: readonly ToolDefinition[]): number =>
      tools.filter((tool) => tool.name === "delegate_to_society").length;

    expect(count(chatTools(provider))).toBe(1);
    expect(count(chatTools(provider, { delegateSociety: createDelegateSocietyWiring() }))).toBe(1);
  });

  it("bounds interactive find_files independently while preserving explicit unbounded release mode", async () => {
    const provider: ModelProvider = {
      id: "fake-provider",
      supports: ["text"],
      generate: async () => ({ content: "" }),
    };
    const observedTimeouts: Array<number | undefined> = [];
    const sandbox = {
      mode: "local",
      run: async (command: { readonly timeoutMs?: number }) => {
        observedTimeouts.push(command.timeoutMs);
        return { exitCode: 0, stdout: "src/index.ts\n", stderr: "", timedOut: false };
      },
      readFile: async () => { throw new Error("not used"); },
      writeFile: async () => { throw new Error("not used"); },
      listFiles: async () => { throw new Error("not used"); },
    } as Sandbox;
    const executeFind = async (tools: readonly ToolDefinition[]): Promise<void> => {
      const findFiles = tools.find((tool) => tool.name === "find_files")!;
      await findFiles.execute({ name: "**/*.ts", path: "." }, { sandbox } as never);
    };

    await executeFind(chatTools(provider));
    await executeFind(chatTools(provider, { defaultTimeoutMs: 0 }));

    expect(observedTimeouts).toEqual([CHAT_FIND_FILES_TIMEOUT_MS, 0]);
  });

  it("exposes governed local image inspection in the normal chat toolkit", () => {
    const provider: ModelProvider = {
      id: "vision-provider",
      supports: ["text", "image"],
      toolResultMedia: ["image"],
      generate: async () => ({ content: "" })
    };
    const viewer = chatTools(provider).find((tool) => tool.name === "view_image");
    expect(viewer?.annotations).toMatchObject({
      readOnly: true,
      approval: { mode: "never" }
    });
  });

  it("withholds view_image when image input exists but tool-result media is unsupported", () => {
    const provider: ModelProvider = {
      id: "image-input-only-provider",
      supports: ["text", "image"],
      generate: async () => ({ content: "" })
    };
    expect(chatTools(provider).some((tool) => tool.name === "view_image")).toBe(false);
  });

  it("withholds view_image when tool-result media is declared but image input is unsupported", () => {
    const provider: ModelProvider = {
      id: "image-output-only-provider",
      supports: ["text"],
      toolResultMedia: ["image"],
      generate: async () => ({ content: "" })
    };
    expect(chatTools(provider).some((tool) => tool.name === "view_image")).toBe(false);
  });

  it("mounts wide_research once, callable on the chat provider's model route", async () => {
    const calls: string[] = [];
    const provider: ModelProvider = {
      id: "fake-provider",
      supports: ["text"],
      generate: async (request) => {
        const content = request.messages[0]?.content;
        calls.push(typeof content === "string" ? content : "");
        return { content: "item answer", usage: { inputTokens: 3, outputTokens: 2 } };
      },
    };
    const tools = chatTools(provider);
    const wideResearch = tools.filter((tool) => tool.name === "wide_research");
    expect(wideResearch).toHaveLength(1);

    const out = (await wideResearch[0]!.execute(
      { items: ["acme", "globex"], instruction: "One-line profile of" },
      {} as never
    )) as { total: number; succeeded: number; failed: number; concurrency: number };
    expect(out).toMatchObject({ total: 2, succeeded: 2, failed: 0 });
    expect(out.concurrency).toBeGreaterThanOrEqual(1);
    expect(calls).toEqual(["One-line profile of\n\nItem: acme", "One-line profile of\n\nItem: globex"]);
  });

  it("returns the latest assistant text from mixed history", () => {
    const history: Message[] = [
      { role: "user", content: "hello" },
      { role: "assistant", content: "first" },
      { role: "user", content: "again" },
      { role: "assistant", content: [{ type: "text", text: "structured" }] }
    ];

    expect(latestAssistantMessageText(history)).toBe(JSON.stringify([{ type: "text", text: "structured" }]));
    expect(nthLatestAssistantMessageText(history, 1)).toBe(JSON.stringify([{ type: "text", text: "structured" }]));
    expect(nthLatestAssistantMessageText(history, 2)).toBe("first");
    expect(nthLatestAssistantMessageText(history, 3)).toBe("");
    expect(latestAssistantMessageText([{ role: "user", content: "no assistant" }])).toBe("");
  });

  it("builds the chat agent spec with the stable id, memory policy, tools, and project instructions", () => {
    const tool = { name: "file_search" } as ToolDefinition;
    const agent = chatAgent("model-x", [tool], "Project rules go here.");

    expect(agent.spec.id).toBe(CHAT_AGENT_ID);
    expect(agent.spec.model).toBe("model-x");
    expect(agent.spec.tools).toEqual(["file_search"]);
    expect(agent.spec.instructions).toContain("Project rules go here.");
    expect(agent.spec.memory).toEqual(chatMemoryPolicy());
    expect(agent.spec.toolConcurrency).toBe(4);
  });

  it.each(["off", "conversational-fixed50", "conversational-model100"] as const)("keeps evidence answering opt-in for the %s chat profile", (memoryProfile) => {
    const off = chatAgent("model-x", [], undefined, { memoryProfile }).spec.memory;
    expect(off?.retrieval?.answerFromRecalledEvidence).toBeUndefined();
    for (const answerFromRecalledEvidence of [false, true]) {
      const memory = chatAgent("model-x", [], undefined, { memoryProfile, answerFromRecalledEvidence }).spec.memory;
      expect(memory).toEqual(chatMemoryPolicy(memoryProfile, answerFromRecalledEvidence));
      expect(JSON.parse(JSON.stringify(memory)).retrieval.answerFromRecalledEvidence).toBe(answerFromRecalledEvidence);
      expect(memory?.topK).toBe(off?.topK);
      expect(memory?.contextBudget).toBe(off?.contextBudget);
    }
  });

  it.each(["off", "conversational-fixed50", "conversational-model100"] as const)("ignores inherited answerFromRecalledEvidence for the %s chat profile", (memoryProfile) => {
    const baseline = chatAgent("model-x", [], undefined, { memoryProfile }).spec;
    const baselineMemory = JSON.stringify(baseline.memory);
    const descriptor = Object.getOwnPropertyDescriptor(Object.prototype, "answerFromRecalledEvidence");
    try {
      Object.defineProperty(Object.prototype, "answerFromRecalledEvidence", { value: true, configurable: true, writable: true });
      const inherited = chatAgent("model-x", [], undefined, { memoryProfile }).spec;
      expect(JSON.stringify(inherited.memory)).toBe(baselineMemory);
      expect(Object.prototype.hasOwnProperty.call(inherited.memory?.retrieval ?? {}, "answerFromRecalledEvidence")).toBe(false);
      expect(inherited.instructions).toBe(baseline.instructions);
      const own = chatAgent("model-x", [], undefined, { memoryProfile, answerFromRecalledEvidence: true }).spec.memory;
      expect(Object.prototype.hasOwnProperty.call(own?.retrieval ?? {}, "answerFromRecalledEvidence")).toBe(true);
      expect(JSON.parse(JSON.stringify(own)).retrieval.answerFromRecalledEvidence).toBe(true);
    } finally {
      if (descriptor === undefined) Reflect.deleteProperty(Object.prototype, "answerFromRecalledEvidence");
      else Object.defineProperty(Object.prototype, "answerFromRecalledEvidence", descriptor);
    }
  });

  it("keeps an explicit chat memory policy authoritative over the answer option", () => {
    for (const answerFromRecalledEvidence of [false, true]) {
      const memoryPolicy: MemoryPolicy = {
        ...chatMemoryPolicy(), retrieval: { answerFromRecalledEvidence }
      };
      const agent = chatAgent("model-x", [], undefined, {
        memoryPolicy, memoryProfile: "conversational-fixed50", answerFromRecalledEvidence: !answerFromRecalledEvidence
      });
      expect(agent.spec.memory).toBe(memoryPolicy);
    }
  });

  it("selects conversational profiles only through the host and preserves explicit policy precedence", () => {
    try {
      vi.stubEnv("OMEGA_CHAT_MEMORY_PROFILE", "");
      expect(chatAgent("model-x", []).spec.memory).toEqual(chatMemoryPolicy());
      vi.stubEnv("OMEGA_CHAT_MEMORY_PROFILE", "conversational-model100");
      expect(chatAgent("model-x", []).spec.memory).toMatchObject({
        topK: 10, contextBudget: 2048,
        retrieval: { replyPromotion: true, replyPromotionRadius: 1, selectionRerank: "off", answerTimeSelection: true, selectionPool: 100 }
      });
      const fixed = chatAgent("model-x", [], undefined, { memoryProfile: "conversational-fixed50" });
      expect(fixed.spec.memory).toMatchObject({
        topK: 10, contextBudget: 2048,
        retrieval: { replyPromotion: true, replyPromotionRadius: 1, selectionRerank: "deterministic-v1", selectionRerankPool: 50, answerTimeSelection: false }
      });
      expect(fixed.spec.memory?.retrieval).not.toHaveProperty("selectionPool");
      expect(chatAgent("model-x", [], undefined, { memoryProfile: "off" }).spec.memory).toEqual(chatMemoryPolicy());
      const explicit: MemoryPolicy = {
        enabled: true, scopes: ["session"], topK: 3, contextBudget: 80,
        retrieval: { replyPromotion: false, answerTimeSelection: false },
        writeUserMessages: false, writeAssistantMessages: false
      };
      expect(chatAgent("model-x", [], undefined, { memoryProfile: "conversational-fixed50", memoryPolicy: explicit }).spec.memory).toBe(explicit);
      vi.stubEnv("OMEGA_CHAT_MEMORY_PROFILE", "unknown-profile");
      expect(chatAgent("model-x", []).spec.memory).toEqual(chatMemoryPolicy());
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("instructs the chat agent to use Omega's society, task distribution, memory, and safety organs (full surface)", () => {
    const tools = [
      { name: "plan_task_tree" },
      { name: "run_task_tree" },
      { name: "dispatch_task_tree" },
      { name: "task_tree_receipts" },
      { name: "inspect_task_tree" },
      { name: "drive_task_tree" },
      { name: "advance_task_tree" },
      { name: "continue_task_tree" },
      { name: "run_task_tree_society" },
      { name: "run_task_tree_elastic" },
      { name: "inspect_background_tasks" },
      { name: "delegate_to_society" },
      { name: "start_background_task" },
      { name: "schedule_task" },
      { name: "workflow_status" },
      { name: "remember" },
      { name: "tool_search" },
    ] as ToolDefinition[];
    const agent = chatAgent("model-x", tools, undefined, fullSurface(tools));

    expect(agent.spec.instructions).toContain("Inspect before you edit — read the existing code/paths/tests that own a behavior before changing them.");
    expect(agent.spec.instructions).toContain("Prefer extending existing reusable components");
    expect(agent.spec.instructions).toContain("do not import or rely on benchmark-specific decomposition modules");
    expect(agent.spec.instructions).toContain("delegate_to_society");
    expect(agent.spec.instructions).toContain("plan_task_tree");
    expect(agent.spec.instructions).toContain("run_task_tree");
    expect(agent.spec.instructions).toContain("dispatch_task_tree");
    expect(agent.spec.instructions).toContain("task_tree_receipts");
    expect(agent.spec.instructions).toContain("inspect_task_tree");
    expect(agent.spec.instructions).toContain("drive_task_tree");
    expect(agent.spec.instructions).toContain("Workflow choice rubric");
    expect(agent.spec.instructions).toContain("For progress, status, failure, pause, wait");
    expect(agent.spec.instructions).toContain("instead of starting or re-planning a task tree");
    expect(agent.spec.instructions).toContain("stay direct for simple factual/conversational turns");
    expect(agent.spec.instructions).toContain("two or more organism signals");
    expect(agent.spec.instructions).toContain("Use the organism path by calling `run_task_tree` first");
    expect(agent.spec.instructions).toContain("do not manually simulate tree/society/background orchestration in prose");
    // Omega's workstream contract is for a request about Omega itself; the planner adds it (SURF-01).
    expect(agent.spec.instructions).toContain("Only a request about Omega itself");
    expect(agent.spec.instructions).toContain("so the plan follows the user's own steps");
    expect(agent.spec.instructions).not.toContain("dedicated roadmap/component, memory, and runtime workstream nodes");
    expect(agent.spec.instructions).toContain("ground the answer in receipts");
    expect(agent.spec.instructions).toContain("prefer `run_task_tree`");
    expect(agent.spec.instructions).toContain("Escalate to `run_task_tree`");
    expect(agent.spec.instructions).toContain("multi-file implementation");
    expect(agent.spec.instructions).toContain("Use the direct coordinator path for ready task-tree direct nodes");
    expect(agent.spec.instructions).toContain("drives ready direct coordinator nodes");
    expect(agent.spec.instructions).toContain("advance_task_tree");
    expect(agent.spec.instructions).toContain("continue_task_tree");
    expect(agent.spec.instructions).toContain("run_task_tree_society");
    expect(agent.spec.instructions).toContain("run_task_tree_elastic");
    expect(agent.spec.instructions).toContain("inspect_background_tasks");
    expect(agent.spec.instructions).toContain("start_background_task");
    expect(agent.spec.instructions).toContain("schedule_task");
    expect(agent.spec.instructions).toContain("continuationHint.scheduleTask.input");
    expect(agent.spec.instructions).toContain("remember");
    expect(agent.spec.instructions).toContain("tool_search");
    expect(agent.spec.instructions).toContain("approval gates");
  });

  it("keeps organ tools executable but out of the default prompt, naming them once for tool_search", () => {
    const tools = [
      { name: "file_read" },
      { name: "shell" },
      { name: "run_task_tree" },
      { name: "drive_task_tree" },
      { name: "inspect_task_tree" },
      { name: "delegate_to_society" },
      { name: "safety_status" },
      { name: "browser_open" },
      { name: "tool_search" },
    ] as ToolDefinition[];
    const agent = chatAgent("model-x", tools, undefined, {
      toolSurface: resolveChatToolSurface({ env: {}, tools }),
    });

    // Executable: the runtime's callable check reads spec.tools, so every registered tool stays there.
    expect(agent.spec.tools).toEqual(tools.map((tool) => tool.name));
    // Not escalated to: no organism rubric, no per-organ sections, no "full capability stack" push.
    expect(agent.spec.instructions).not.toContain("Workflow choice rubric");
    expect(agent.spec.instructions).not.toContain("Escalate to `run_task_tree`");
    expect(agent.spec.instructions).not.toContain("Use `safety_status`");
    expect(agent.spec.instructions).not.toContain("drive a REAL web browser");
    expect(agent.spec.instructions).not.toContain("full Omega capability stack");
    // Discoverable: one short section names the deferred families and how to load them.
    expect(agent.spec.instructions).toContain("# Tools");
    expect(agent.spec.instructions).toContain("load on demand");
    expect(agent.spec.instructions).toContain("`run_task_tree`");
    expect(agent.spec.instructions).toContain("browser automation");
    // Core coding guidance and the sandbox's protected paths stay in the base prompt.
    expect(agent.spec.instructions).toContain("Inspect before you edit — read the existing code/paths/tests that own a behavior before changing them.");
    expect(agent.spec.instructions).toContain("Protected local paths are denied by the chat sandbox");
  });

  it("gives society members a prompt built from THEIR tools, not the lean chat surface", () => {
    // Members inherit the base agent's instructions, but their requests are never narrowed: they
    // see every member-safe tool. The lean chat prompt would tell them their list is the core
    // subset and drop the browser read-first / IRREVERSIBLE rules they rely on.
    // Omega's own read-only tools carry the built-in identity; a member gets no other tool's bare read-only claim
    // (lead ruling 183, `countsAsReadOnlyTool`).
    const readOnly = (name: string) => withBuiltInToolIdentity(name, { readOnly: true });
    const tools = [
      { name: "file_read", annotations: readOnly("file_read") },
      { name: "shell" },
      { name: "browser_open", annotations: readOnly("browser_open") },
      { name: "safety_status", annotations: readOnly("safety_status") },
      { name: "run_task_tree" },
      { name: "tool_search", annotations: readOnly("tool_search") },
    ] as ToolDefinition[];
    const agent = chatAgent("model-x", tools, "PROJECT RULE: use pnpm.", {
      toolSurface: resolveChatToolSurface({ env: {}, tools }),
    });
    expect(agent.spec.instructions).not.toContain("drive a REAL web browser");

    const memberTools = memberSafeTools(tools);
    // The defect: a member built straight from the lean chat spec.
    const inherited = buildToolCapableSocietyMemberAgent({ baseAgent: agent.spec, tools: memberTools });
    expect(inherited.instructions).not.toContain("drive a REAL web browser");
    expect(inherited.instructions).toContain("load on demand");

    const base = chatMemberBaseAgentSpec(agent.spec, memberTools);
    const member = buildToolCapableSocietyMemberAgent({ baseAgent: base, tools: memberTools });
    expect(member.instructions).toContain("drive a REAL web browser");
    expect(member.instructions).toContain("IRREVERSIBLE");
    expect(member.instructions).toContain("Use `safety_status`");
    expect(member.instructions).toContain("PROJECT RULE: use pnpm.");
    expect(member.instructions).toContain("--- Your role on this task ---");
    expect(member.instructions).not.toContain("load on demand");
    expect(member.instructions).not.toContain("Workflow choice rubric");
    expect(base.tools).toEqual(agent.spec.tools);

    // Copies still resolve: the TUI's provider-route snapshot restores a spread copy after a failover
    // rollback, and a session record round-trips the spec through JSON.
    const spreadCopy = { ...agent.spec, tools: [...(agent.spec.tools ?? [])] };
    expect(chatMemberBaseAgentSpec(spreadCopy, memberTools).instructions).toBe(base.instructions);
    const jsonCopy = JSON.parse(JSON.stringify(agent.spec)) as typeof agent.spec;
    expect(chatMemberBaseAgentSpec(jsonCopy, memberTools).instructions).toBe(base.instructions);

    // A spec chatAgent did not build (an RSI-evolved one) and the full surface pass through unchanged.
    const evolved = { ...agent.spec, instructions: "EVOLVED" };
    expect(chatMemberBaseAgentSpec(evolved, memberTools)).toBe(evolved);
    const full = chatAgent("model-x", tools, undefined, fullSurface(tools));
    expect(chatMemberBaseAgentSpec(full.spec, memberTools)).toBe(full.spec);
  });

  it("frames identity, autonomy, verification, and communication doctrine even with no tools", () => {
    const agent = chatAgent("model-x", []);
    expect(agent.spec.instructions).toContain("# Who you are");
    expect(agent.spec.instructions).toContain("autonomous agent");
    expect(agent.spec.instructions).toContain("# Autonomy");
    expect(agent.spec.instructions).toContain("# Verify before you claim");
    expect(agent.spec.instructions).toContain("# How you communicate");
  });

  it("renders ambient operating context and supplied session posture", () => {
    const withEnvironment = chatAgent("model-x", [], undefined, {
      cwd: "/work/repo",
      date: "2026-07-08",
      permissionMode: "default",
      browserAutonomy: "auto",
    });
    expect(withEnvironment.spec.instructions).toContain("# Operating environment");
    expect(withEnvironment.spec.instructions).toContain("Working directory: /work/repo");
    expect(withEnvironment.spec.instructions).toContain("Today's date: 2026-07-08");
    expect(withEnvironment.spec.instructions).toContain("Active model: model-x");
    expect(withEnvironment.spec.instructions).toContain("Approval posture: default");
    expect(withEnvironment.spec.instructions).toContain("Browser autonomy: auto");

    const ambient = chatAgent("model-y", []);
    expect(ambient.spec.instructions).toContain("# Operating environment");
    expect(ambient.spec.instructions).toContain("Active model: model-y");
    expect(ambient.spec.instructions).not.toContain("Today's date:");
    expect(ambient.spec.instructions).not.toContain("Approval posture:");
  });

  it("advertises browser operating guidance only when browser tools are present", () => {
    const browserTools = [{ name: "browser_open" } as ToolDefinition];
    const withBrowser = chatAgent("model-x", browserTools, undefined, fullSurface(browserTools));
    expect(withBrowser.spec.instructions).toContain("drive a REAL web browser");
    expect(withBrowser.spec.instructions).toContain("Read-first");
    expect(withBrowser.spec.instructions).toContain("IRREVERSIBLE");

    const withoutBrowser = chatAgent("model-x", [{ name: "file_search" } as ToolDefinition]);
    expect(withoutBrowser.spec.instructions).not.toContain("drive a REAL web browser");
  });

  it("does not advertise capability tools that are absent from the active tool list", () => {
    const agent = chatAgent("model-x", [{ name: "file_search" } as ToolDefinition]);

    expect(agent.spec.instructions).not.toContain("delegate_to_society");
    expect(agent.spec.instructions).not.toContain("plan_task_tree");
    expect(agent.spec.instructions).not.toContain("run_task_tree");
    expect(agent.spec.instructions).not.toContain("dispatch_task_tree");
    expect(agent.spec.instructions).not.toContain("task_tree_receipts");
    expect(agent.spec.instructions).not.toContain("inspect_task_tree");
    expect(agent.spec.instructions).not.toContain("drive_task_tree");
    expect(agent.spec.instructions).not.toContain("advance_task_tree");
    expect(agent.spec.instructions).not.toContain("continue_task_tree");
    expect(agent.spec.instructions).not.toContain("run_task_tree_society");
    expect(agent.spec.instructions).not.toContain("run_task_tree_elastic");
    expect(agent.spec.instructions).not.toContain("Workflow choice rubric");
    expect(agent.spec.instructions).not.toContain("inspect_background_tasks");
    expect(agent.spec.instructions).not.toContain("start_background_task");
    expect(agent.spec.instructions).not.toContain("schedule_task");
    expect(agent.spec.instructions).not.toContain("forge_tool");
  });
});
