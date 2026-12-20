import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { describe, expect, it } from "vitest";
import { createBaselineBashTools } from "./baseline-bash-tools.js";
import {
  normalizedRequestOrigin,
  replayedReasoningChars,
  withChatCompletionsReasoning,
  withoutChatCompletionsReasoning
} from "./chat-completions-reasoning.js";
import { ContextOverflowGuard } from "./context-overflow-guard.js";
import { createOmega } from "./index.js";
import { ModelProviderHttpError } from "./model-provider-http-error.js";
import { ChatCompletionsCompatibleProvider } from "./models.js";
import { RuntimeContextManager } from "./runtime-context-manager.js";
import { buildPreFinishVerifyPrompt } from "./runtime-tool-guidance.js";
import { THINKING_ONLY_ANSWER_NUDGE, THINKING_ONLY_METADATA, THINKING_ONLY_NUDGE } from "./thinking-only-reask.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { AgentSpec, Message, ModelProvider, ModelRequest, ModelResponse, Sandbox, ToolDefinition, ToolExecutionContext } from "./types.js";

function simpleAgent(id: string, model: string, tools: string[] = []): AgentSpec {
  return {
    id,
    name: id,
    instructions: "Complete the task accurately.",
    model,
    tools,
    sandbox: { mode: "none" }
  };
}

function localSandbox(root: string, env?: NodeJS.ProcessEnv): Sandbox {
  const abs = (p: string): string => (isAbsolute(p) ? p : join(root, p));
  return {
    mode: "local",
    async run(cmd) {
      const r = spawnSync(cmd.command, cmd.args ?? [], {
        cwd: abs(cmd.cwd ?? "."),
        encoding: "utf8",
        timeout: cmd.timeoutMs ?? 60_000,
        ...(env !== undefined ? { env } : {}),
        ...(cmd.stdin !== undefined ? { input: cmd.stdin } : {})
      });
      return { exitCode: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "", timedOut: r.signal === "SIGTERM" };
    },
    async readFile(p) { return readFileSync(abs(p), "utf8"); },
    async readFileBytes(p, maxBytes) {
      const bytes = readFileSync(abs(p));
      return maxBytes === undefined ? bytes : bytes.subarray(0, maxBytes);
    },
    async writeFile(p, c) { writeFileSync(abs(p), c); },
    async listFiles(p) { return readdirSync(abs(p)); },
    async deleteFile(p) { unlinkSync(abs(p)); }
  };
}

describe("SOTA Runtime Parity Fixes", () => {
  it("skips unread metacognition side-calls when skipUnreadMetacognition is true and lowConfidence is undefined", async () => {
    let calls = 0;
    const manager = new RuntimeContextManager({
      thresholds: {
        compactAtTokenFraction: 0.7,
        consolidateAtEpisodicPressure: 1_000_000,
        stuckRepeatCount: 4,
        stallTurns: 6,
        maxFreshStarts: 3
      },
      windowMax: 100_000,
      metacognition: {
        id: "test-meta",
        assessConfidence: async () => {
          calls += 1;
          return { confidence: 0.2, rationale: "low" };
        }
      },
      engageMinTokens: 0,
      skipUnreadMetacognition: true
    });

    const review = await manager.reviewTurn({
      turn: 3,
      lastAction: "shell",
      lastOutcome: "shell: failed",
      anchor: { systemPrompt: "sys", goal: "fix bug", constraints: [] },
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: "fix bug" }
      ],
      estTokens: 20_000,
      rotSignals: [],
      repeatCount: 2,
      turnsSinceCoreProgress: 2,
      sandboxId: "sbx"
    });

    expect(calls).toBe(0);
    expect(review.fokSource).toBe("proxy");
  });

  it("still consults metacognition under skipUnreadMetacognition once lowConfidence reads the answer", async () => {
    let calls = 0;
    const manager = new RuntimeContextManager({
      thresholds: {
        compactAtTokenFraction: 0.7,
        consolidateAtEpisodicPressure: 1_000_000,
        stuckRepeatCount: 4,
        stallTurns: 6,
        maxFreshStarts: 3,
        lowConfidence: 0.3
      },
      windowMax: 100_000,
      metacognition: {
        id: "test-meta",
        assessConfidence: async () => {
          calls += 1;
          return { confidence: 0.05, rationale: "low" };
        }
      },
      engageMinTokens: 0,
      skipUnreadMetacognition: true
    });

    const review = await manager.reviewTurn({
      turn: 3,
      lastAction: "shell",
      lastOutcome: "shell: failed",
      anchor: { systemPrompt: "sys", goal: "fix bug", constraints: [] },
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: "fix bug" }
      ],
      estTokens: 20_000,
      recallCoverage: 0.5,
      rotSignals: [],
      repeatCount: 2,
      repeatedToolKey: "shell",
      turnsSinceCoreProgress: 2,
      sandboxId: "sbx"
    });

    // Rule 5 reads the answer: the model's low confidence pulls the estimate under lowConfidence.
    expect(calls).toBe(1);
    expect(review.fokSource).toBe("model");
    expect(review.fok).toBeLessThan(0.3);
    expect(review.decision.action).toBe("freshStart");
  });

  it("escapes no-op compaction loops even when transcriptSummarizer is absent", async () => {
    const manager = new RuntimeContextManager({
      thresholds: {
        compactAtTokenFraction: 0.5,
        consolidateAtEpisodicPressure: 1_000_000,
        stuckRepeatCount: 3,
        stallTurns: 10,
        maxFreshStarts: 2
      },
      windowMax: 1_000,
      noopCompactEscapeThreshold: 3
    });

    const input = {
      turn: 1,
      lastAction: "file_read",
      lastOutcome: "file_read: ok",
      anchor: { systemPrompt: "sys", goal: "solve", constraints: [] },
      messages: [
        { role: "system" as const, content: "sys" },
        { role: "user" as const, content: "solve" },
        { role: "assistant" as const, content: "a".repeat(2_000) }
      ],
      estTokens: 800,
      rotSignals: [],
      repeatedToolKey: "file_read:a.ts",
      repeatCount: 4,
      turnsSinceCoreProgress: 1,
      sandboxId: "sbx"
    };

    const r1 = await manager.reviewTurn({ ...input, turn: 1 });
    expect(r1.decision.action).toBe("compact");
    expect(r1.compactedMessages).toBeUndefined();

    const r2 = await manager.reviewTurn({ ...input, turn: 2 });
    expect(r2.decision.action).toBe("compact");

    const r3 = await manager.reviewTurn({ ...input, turn: 3 });
    expect(r3.decision.action).toBe("freshStart");
    expect(r3.freshStartMessages).toBeDefined();
  });

  it("Stage-0 strips older replayed Chat Completions reasoning before receipting tool outputs", () => {
    const guard = new ContextOverflowGuard();
    const bigReasoning = "R".repeat(8_000);
    const oldAssistant: Message = {
      role: "assistant",
      content: "",
      toolCalls: withChatCompletionsReasoning(
        [{ id: "c1", name: "file_read", arguments: { path: "a.ts" } }],
        { reasoningContent: bigReasoning },
        "https://api.example.test/v1|model-a"
      )
    };
    const oldTool: Message = { role: "tool", name: "file_read", toolCallId: "c1", content: "X".repeat(1_600) };
    const newestAssistant: Message = {
      role: "assistant",
      content: "",
      toolCalls: withChatCompletionsReasoning(
        [{ id: "c2", name: "file_read", arguments: { path: "b.ts" } }],
        { reasoningContent: "keep-newest" },
        "https://api.example.test/v1|model-a"
      )
    };
    const newestTool: Message = { role: "tool", name: "file_read", toolCallId: "c2", content: "Y".repeat(200) };
    const transcript: Message[] = [
      { role: "system", content: "sys" },
      { role: "user", content: "work" },
      oldAssistant,
      oldTool,
      newestAssistant,
      newestTool
    ];

    const fitted = guard.fit({
      providerId: "p1",
      limits: { inputTokens: { value: 1_500, source: "catalog" } },
      messages: transcript,
      tools: [],
      run: { transcript, start: 2 }
    });

    expect(fitted.trim).toBeDefined();
    expect(fitted.trim?.reasoningStripped).toBe(1);
    expect(fitted.trim?.receipted).toBe(0);
    expect(fitted.trim?.dropped).toBe(0);
    expect(replayedReasoningChars(fitted.messages[2]!)).toBe(0);
    expect(replayedReasoningChars(fitted.messages[4]!)).toBe("keep-newest".length);
    expect(withoutChatCompletionsReasoning(oldTool)).toBe(oldTool);
  });

  it("recovers from HTTP 413 payload-too-large rejections via refitAfterRejection", () => {
    const guard = new ContextOverflowGuard();
    const transcript: Message[] = [
      { role: "system", content: "sys" },
      { role: "user", content: "work" },
      { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "shell", arguments: { command: "ls" } }] },
      { role: "tool", name: "shell", toolCallId: "c1", content: "Z".repeat(16_000) },
      { role: "assistant", content: "", toolCalls: [{ id: "c2", name: "shell", arguments: { command: "pwd" } }] },
      { role: "tool", name: "shell", toolCallId: "c2", content: "/work" }
    ];

    const request = {
      providerId: "p413",
      limits: undefined,
      messages: transcript,
      tools: [],
      run: { transcript, start: 2 }
    };
    guard.fit(request);

    const err413 = new ModelProviderHttpError("HTTP 413 Payload Too Large: request body-too-large", 413);
    const refitted = guard.refitAfterRejection(err413, request);
    expect(refitted).toBeDefined();
    expect(refitted?.trim).toBeDefined();
    expect(refitted!.trim!.estimatedTokensAfter).toBeLessThan(refitted!.trim!.estimatedTokens);
    expect(refitted!.trim!.receipted).toBeGreaterThanOrEqual(1);
  });

  it("replayReasoningRecentTurns caps replayed reasoning on Chat Completions wire requests to the newest K assistant turns", async () => {
    const bodies: Array<{ messages: Array<Record<string, unknown>> }> = [];
    const origin = normalizedRequestOrigin("https://api.example.test/v1", "reason-model");
    const provider = new ChatCompletionsCompatibleProvider({
      id: "cc-recent",
      baseUrl: "https://api.example.test/v1",
      model: "reason-model",
      apiKey: "test-key",
      replayReasoningRecentTurns: 1,
      fetch: async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)) as { messages: Array<Record<string, unknown>> });
        return new Response(JSON.stringify({
          id: "cmpl-1",
          choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "done" } }],
          usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 }
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
    });

    await provider.generate({
      agent: simpleAgent("a", "cc-recent"),
      tools: [],
      modalities: ["text"],
      messages: [
        { role: "user", content: "hi" },
        {
          role: "assistant",
          content: "",
          toolCalls: withChatCompletionsReasoning(
            [{ id: "t1", name: "shell", arguments: { command: "echo 1" } }],
            { reasoningContent: "older-thought" },
            origin
          )
        },
        { role: "tool", name: "shell", toolCallId: "t1", content: "1" },
        {
          role: "assistant",
          content: "",
          toolCalls: withChatCompletionsReasoning(
            [{ id: "t2", name: "shell", arguments: { command: "echo 2" } }],
            { reasoningContent: "latest-thought" },
            origin
          )
        },
        { role: "tool", name: "shell", toolCallId: "t2", content: "2" }
      ]
    });

    expect(bodies).toHaveLength(1);
    const wireAssistants = bodies[0]!.messages.filter((m) => m.role === "assistant");
    expect(wireAssistants).toHaveLength(2);
    expect(wireAssistants[0]?.reasoning_content).toBeUndefined();
    expect(wireAssistants[1]?.reasoning_content).toBe("latest-thought");
  });

  it("onModelCallLimit: 'finish_after_tools' executes tool calls on the final model call before stopping cleanly", async () => {
    let executed = 0;
    let modelCalls = 0;
    const mutateTool: ToolDefinition = {
      name: "write_state",
      description: "Mutate state.",
      inputSchema: { type: "object", properties: { value: { type: "string" } }, required: ["value"] },
      execute: async (args) => {
        executed += 1;
        return { ok: true, saved: args.value };
      }
    };
    const provider: ModelProvider = {
      id: "p-limit",
      supports: ["text"],
      async generate(): Promise<ModelResponse> {
        modelCalls += 1;
        return {
          content: "saving now",
          toolCalls: [{ id: `c${modelCalls}`, name: "write_state", arguments: { value: `v${modelCalls}` } }]
        };
      }
    };
    const trace = new InMemoryTraceSink();
    const omega = createOmega({
      providers: [provider],
      tools: [mutateTool],
      trace,
      maxTurns: 10,
      maxModelCalls: 2,
      onModelCallLimit: "finish_after_tools"
    });

    const output = await omega.runtime.run(simpleAgent("a", "p-limit", ["write_state"]), { input: "save twice" });
    expect(modelCalls).toBe(2);
    expect(executed).toBe(2);
    expect(output.stopReason).toBe("model_call_limit");
    expect(output.toolResults.every((r) => r.ok)).toBe(true);
    const limitEvent = trace.events.find((e) => e.kind === "run.model_call_limit");
    expect(limitEvent?.data?.behavior).toBe("finish_after_tools");
  });

  it("injects [BUDGET] warning when maxModelCalls is tighter than maxTurns (and >= 5)", async () => {
    const seenSystems: string[][] = [];
    let call = 0;
    const pingTool: ToolDefinition = {
      name: "ping",
      description: "Ping.",
      inputSchema: { type: "object" },
      execute: async () => ({ ok: true })
    };
    const provider: ModelProvider = {
      id: "p-budget",
      supports: ["text"],
      async generate(request: ModelRequest): Promise<ModelResponse> {
        call += 1;
        seenSystems.push(
          request.messages
            .filter((m) => m.role === "system" && typeof m.content === "string")
            .map((m) => String(m.content))
        );
        if (call < 6) {
          return { content: "", toolCalls: [{ id: `p${call}`, name: "ping", arguments: {} }] };
        }
        return { content: "done" };
      }
    };
    const trace = new InMemoryTraceSink();
    const omega = createOmega({
      providers: [provider],
      tools: [pingTool],
      trace,
      maxTurns: 50,
      maxModelCalls: 6,
      onModelCallLimit: "finish_after_tools"
    });

    await omega.runtime.run(simpleAgent("a", "p-budget", ["ping"]), { input: "loop" });
    expect(seenSystems[0]?.some((s) => s.includes("[BUDGET]"))).toBe(false);
    expect(seenSystems[3]?.some((s) => s.includes("[BUDGET]"))).toBe(false);
    expect(seenSystems[4]?.some((s) => s.includes("[BUDGET]") && s.includes("2 model calls remain"))).toBe(true);
    expect(seenSystems[5]?.some((s) => s.includes("[BUDGET]") && s.includes("1 model call remain"))).toBe(true);
    expect(trace.events.some((e) => e.kind === "runtime.budget_warning" && e.data?.limitSource === "maxModelCalls")).toBe(true);
  });

  it("post-tool thinkingOnly re-ask uses THINKING_ONLY_ANSWER_NUDGE with toolChoice: 'none'", async () => {
    const requests: ModelRequest[] = [];
    let call = 0;
    const inspectTool: ToolDefinition = {
      name: "inspect",
      description: "Inspect.",
      inputSchema: { type: "object" },
      execute: async () => ({ answer: 42 })
    };
    const provider: ModelProvider = {
      id: "p-think",
      supports: ["text"],
      async generate(request: ModelRequest): Promise<ModelResponse> {
        call += 1;
        requests.push(request);
        if (call === 1) return { content: "", toolCalls: [{ id: "i1", name: "inspect", arguments: {} }] };
        if (call === 2) return { content: "", metadata: THINKING_ONLY_METADATA };
        return { content: "The answer is 42." };
      }
    };
    const omega = createOmega({ providers: [provider], tools: [inspectTool], maxTurns: 6 });
    const out = await omega.runtime.run(simpleAgent("a", "p-think", ["inspect"]), { input: "what is it?" });
    expect(out.content).toBe("The answer is 42.");
    expect(requests).toHaveLength(3);
    expect(requests[2]!.toolChoice).toBe("none");
    expect(requests[2]!.messages.at(-1)).toEqual({ role: "user", content: THINKING_ONLY_ANSWER_NUDGE });
    expect(THINKING_ONLY_ANSWER_NUDGE).not.toBe(THINKING_ONLY_NUDGE);
  });

  it("verifyBeforeFinish mode: 'any_mutation' nudges once after domain mutations and clears on read-only check", async () => {
    const prompts: Message[][] = [];
    let call = 0;
    const updateRecord: ToolDefinition = {
      name: "update_record",
      description: "Update a record.",
      inputSchema: { type: "object" },
      execute: async () => ({ updated: true })
    };
    const getRecord: ToolDefinition = {
      name: "get_record",
      description: "Read a record.",
      inputSchema: { type: "object" },
      annotations: { readOnly: true },
      execute: async () => ({ status: "updated" })
    };
    const provider: ModelProvider = {
      id: "p-any-mut",
      supports: ["text"],
      async generate(request: ModelRequest): Promise<ModelResponse> {
        call += 1;
        prompts.push([...request.messages]);
        if (call === 1) return { content: "", toolCalls: [{ id: "u1", name: "update_record", arguments: {} }] };
        if (call === 2) return { content: "Done updating." };
        if (call === 3) return { content: "", toolCalls: [{ id: "g1", name: "get_record", arguments: {} }] };
        return { content: "Verified and done." };
      }
    };
    const omega = createOmega({ providers: [provider], tools: [updateRecord, getRecord], maxTurns: 8 });
    const out = await omega.runtime.run(
      simpleAgent("a", "p-any-mut", ["update_record", "get_record"]),
      { input: "update and confirm" },
      { verifyBeforeFinish: { maxContinuations: 1, mode: "any_mutation" } }
    );

    expect(out.content).toBe("Verified and done.");
    expect(call).toBe(4);
    const nudge = prompts[2]!.at(-1);
    expect(nudge?.role).toBe("user");
    expect(String(nudge?.content)).toContain("check the current state against every requirement");
  });

  it("baseline-bash-tools grep propagates real searcher errors and find_files prunes .git/node_modules", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omega-sota-bash-"));
    try {
      mkdirSync(join(dir, ".git"), { recursive: true });
      mkdirSync(join(dir, "node_modules", "pkg"), { recursive: true });
      mkdirSync(join(dir, "src"), { recursive: true });
      writeFileSync(join(dir, ".git", "HEAD"), "ref: refs/heads/main\n");
      writeFileSync(join(dir, "node_modules", "pkg", "index.js"), "needle\n");
      writeFileSync(join(dir, "src", "app.ts"), "export const x = 1;\n");

      const sandbox = localSandbox(dir);
      const tools = createBaselineBashTools();
      const grepTool = tools.find((t) => t.name === "grep")!;
      const ctx = { sandbox } as unknown as ToolExecutionContext;

      const badGrep = await grepTool.execute({ pattern: "x", path: "does-not-exist-dir" }, ctx) as { exitCode: number };
      expect(badGrep.exitCode).not.toBe(0);

      const noMatchGrep = await grepTool.execute({ pattern: "NO_SUCH_TOKEN_999", path: "src" }, ctx) as { exitCode: number };
      expect(noMatchGrep.exitCode).toBe(0);

      // Force the POSIX `find` fallback by disabling loginShell and using a PATH without `rg`
      // (Ubuntu runners often install `rg` into `/usr/bin/rg`, so build a minimal bin dir without it).
      const noRgBin = mkdtempSync(join(tmpdir(), "omega-no-rg-bin-"));
      try {
        for (const cmd of ["sh", "bash", "find", "sort", "head", "sed", "tr", "awk", "cut", "xargs", "env"]) {
          for (const candidate of [`/usr/bin/${cmd}`, `/bin/${cmd}`]) {
            if (existsSync(candidate)) {
              symlinkSync(candidate, join(noRgBin, cmd));
              break;
            }
          }
        }
        writeFileSync(join(dir, ".env"), "SECRET=1\n");
        mkdirSync(join(dir, ".hidden"), { recursive: true });
        writeFileSync(join(dir, ".hidden", "x.ts"), "export const h = 1;\n");
        const noRgTools = createBaselineBashTools({ loginShell: false });
        const noRgFind = noRgTools.find((t) => t.name === "find_files")!;
        const findOnlyCtx = {
          sandbox: localSandbox(dir, { ...process.env, PATH: noRgBin })
        } as unknown as ToolExecutionContext;
        const found = await noRgFind.execute({ name: "*", path: "." }, findOnlyCtx) as { paths: string[]; engine: string };
        expect(found.engine).toBe("find");
        expect(found.paths.some((p) => p.includes("src/app.ts"))).toBe(true);
        expect(found.paths.some((p) => p.includes(".git/") || p.includes("node_modules/"))).toBe(false);
        expect(found.paths.some((p) => p.includes(".env") || p.includes(".hidden/"))).toBe(false);
        const foundSub = await noRgFind.execute({ name: "*.ts", path: "./src" }, findOnlyCtx) as { paths: string[]; engine: string };
        expect(foundSub.engine).toBe("find");
        expect(foundSub.paths.some((p) => p.includes("app.ts"))).toBe(true);
        const foundHidden = await noRgFind.execute({ name: "*.ts", path: ".", includeHidden: true }, findOnlyCtx) as { paths: string[]; engine: string };
        expect(foundHidden.engine).toBe("find");
        expect(foundHidden.paths.some((p) => p.includes(".hidden/x.ts"))).toBe(true);
      } finally {
        rmSync(noRgBin, { recursive: true, force: true });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("replayedReasoningChars measures logical reasoning text without double-counting duplicate fields or JSON wrappers", () => {
    const body = "a".repeat(200);
    const msg: Message = {
      role: "assistant",
      content: "",
      toolCalls: [{
        id: "c1",
        name: "shell",
        arguments: { command: "pwd" },
        providerMetadata: {
          chatCompletions: {
            reasoningContent: body,
            reasoning: body,
            reasoningDetails: [{ type: "reasoning.text", text: body, format: "unknown", index: 0 }]
          }
        }
      }]
    };
    expect(replayedReasoningChars(msg)).toBe(200);
  });

  it("buildPreFinishVerifyPrompt keeps default API prompt byte-identical and uses executed workspace audit when workspaceVerification is true", () => {
    const apiPrompt = buildPreFinishVerifyPrompt(0);
    expect(apiPrompt).toContain("No duplicates: NEVER repeat");
    expect(apiPrompt).toContain("do not call any tools—confirm and provide your final answer");

    const codingPrompt = buildPreFinishVerifyPrompt(2, { workspaceVerification: true });
    expect(codingPrompt).toContain("independent executed audit");
    expect(codingPrompt).toContain("run a thorough verification command with tools right now");
    expect(codingPrompt).toContain("2 tool calls returned an error");
  });

  it("ContextOverflowGuard proactively Stage-0 strips oldest replayed reasoning before crossing maxRequestBytes while preserving KV-cache prefix stability", () => {
    const guard = new ContextOverflowGuard({ maxRequestBytes: 12_000, refillFraction: 0.75 });
    const origin = normalizedRequestOrigin("https://api.example.test/v1", "big-1m-model");
    const transcript: Message[] = [
      { role: "system", content: "sys" },
      { role: "user", content: "task" }
    ];
    for (let i = 0; i < 4; i += 1) {
      transcript.push({
        role: "assistant",
        content: "",
        toolCalls: withChatCompletionsReasoning(
          [{ id: `c${i}`, name: "shell", arguments: { command: `echo ${i}` } }],
          { details: [{ type: "reasoning.text", text: `turn-${i}-` + "R".repeat(3_500), format: "unknown", index: 0 }] },
          origin
        )
      });
      transcript.push({ role: "tool", name: "shell", toolCallId: `c${i}`, content: `ok-${i}` });
    }
    const limits = { contextTokens: { value: 1_000_000, source: "catalog" as const } };
    const first = guard.fit({ providerId: "p-1m", limits, messages: transcript, tools: [], run: { transcript, start: 2 } });
    expect(first.trim).toMatchObject({ limitSource: "payload_bytes", receipted: 0, dropped: 0, fits: true });
    expect(first.trim!.reasoningStripped).toBeGreaterThanOrEqual(2);
    // Oldest turns stripped, newest assistant turn's reasoning stays intact.
    expect(replayedReasoningChars(first.messages[2]!)).toBe(0);
    expect(replayedReasoningChars(first.messages[first.messages.length - 2]!)).toBeGreaterThan(3_500);

    // Next small turn stays below 12_000 bytes with zero further mutation (prefix stays KV-cached).
    transcript.push({ role: "assistant", content: "", toolCalls: [{ id: "c4", name: "shell", arguments: { command: "echo 4" } }] });
    transcript.push({ role: "tool", name: "shell", toolCallId: "c4", content: "ok-4" });
    const second = guard.fit({ providerId: "p-1m", limits, messages: transcript, tools: [], run: { transcript, start: 2 } });
    expect(second.trim).toBeUndefined();
    expect(second.messages.slice(0, first.messages.length)).toEqual(first.messages);

    // Passing maxRequestBytes: 0 disables the proactive payload cap cleanly.
    const disabled = new ContextOverflowGuard({ maxRequestBytes: 0 }).fit({ providerId: "p-1m", limits, messages: transcript, tools: [], run: { transcript, start: 2 } });
    expect(disabled.trim).toBeUndefined();
    expect(disabled.messages).toBe(transcript);
  });

  it("runs one in-context pre_finish_verify when verifyGate falls back without contractVerifier", async () => {
    const requests: ModelRequest[] = [];
    let reqIdx = 0;
    const provider: ModelProvider = {
      id: "pre-finish-gate-fallback",
      supports: ["text"],
      async generate(req: ModelRequest): Promise<ModelResponse> {
        requests.push({ ...req, messages: [...req.messages] });
        const idx = reqIdx++;
        if (idx === 0) return { content: "", toolCalls: [{ id: "w1", name: "file_write", arguments: { path: "app.py", content: "x=1" } }] };
        if (idx === 1) {
          return {
            content: "",
            toolCalls: Array.from({ length: 7 }, (_, j) => ({ id: `s${j}`, name: "shell", arguments: { command: `python3 app.py --case ${j}` } }))
          };
        }
        if (idx === 2) {
          return { content: "", toolCalls: [{ id: "s_rec", name: "shell", arguments: { command: "python3 app.py --verify" } }] };
        }
        return { content: "All cases verified." };
      }
    };
    const writeTool: ToolDefinition = {
      name: "file_write",
      mutating: true,
      description: "Write file",
      inputSchema: { type: "object" },
      async execute() { return { ok: true }; }
    };
    const shellTool: ToolDefinition = {
      name: "shell",
      mutating: true,
      description: "Run shell",
      inputSchema: { type: "object" },
      async execute() { return { exitCode: 0, stdout: "ok", stderr: "" }; }
    };
    const trace = new InMemoryTraceSink();
    const agent = simpleAgent("pf-agent", provider.id, ["file_write", "shell"]);
    const omega = createOmega({
      providers: [provider],
      tools: [writeTool, shellTool],
      trace,
      maxTurns: 10
    });
    const out = await omega.runtime.run(
      agent,
      { input: "Build app.py and check edge cases", sessionId: "pf-gate-fallback" },
      {
        verifyGate: {
          entryPointsFound: () => false,
          invokesEntryPoint: () => false,
          graderPathsAbsent: () => true,
          testsRan: () => false
        }
      }
    );
    expect(out.content).toBe("All cases verified.");
    expect(requests).toHaveLength(5);
    expect(trace.events.filter((e) => e.kind === "model.pre_finish_verify.continued")).toHaveLength(1);
  });

  it("keeps messages[0] byte-immutable on Turn 0 when injecting modelCallBudget opening guidance", async () => {
    const seenSystemZero: string[] = [];
    let idx = 0;
    const provider: ModelProvider = {
      id: "immutable-sys0",
      supports: ["text"],
      async generate(req: ModelRequest): Promise<ModelResponse> {
        seenSystemZero.push(String(req.messages[0]?.content ?? ""));
        idx += 1;
        if (idx === 1) return { content: "", toolCalls: [{ id: "t1", name: "shell", arguments: { command: "echo hi" } }] };
        return { content: "done" };
      }
    };
    const shellTool: ToolDefinition = {
      name: "shell",
      description: "Run shell",
      inputSchema: { type: "object" },
      async execute() { return { exitCode: 0, stdout: "hi", stderr: "" }; }
    };
    const omega = createOmega({
      providers: [provider],
      tools: [shellTool],
      maxTurns: 20,
      maxModelCalls: 10
    });
    const out = await omega.runtime.run(
      simpleAgent("sys0-agent", provider.id, ["shell"]),
      { input: "Run echo hi", sessionId: "sys0-immutable" }
    );
    expect(out.content).toBe("done");
    expect(seenSystemZero).toHaveLength(2);
    expect(seenSystemZero[0]).toBe(seenSystemZero[1]);
  });

  it("steps down first output-truncation recovery from configured high effort to medium", async () => {
    const requests: ModelRequest[] = [];
    let reqIdx = 0;
    const provider: ModelProvider = {
      id: "trunc-effort-stepdown",
      supports: ["text"],
      async generate(req: ModelRequest): Promise<ModelResponse> {
        requests.push({ ...req, messages: [...req.messages] });
        const idx = reqIdx++;
        if (idx === 0) {
          return {
            content: "",
            raw: { finishReason: "length" },
            metadata: { ...THINKING_ONLY_METADATA },
            usage: { inputTokens: 200, outputTokens: 20_000, reasoningTokens: 20_000 }
          };
        }
        return { content: "Recovered cleanly." };
      }
    };
    const shellTool: ToolDefinition = {
      name: "shell",
      description: "Run shell",
      inputSchema: { type: "object" },
      async execute() { return { exitCode: 0, stdout: "ok", stderr: "" }; }
    };
    const omega = createOmega({
      providers: [provider],
      tools: [shellTool],
      maxTurns: 10
    });
    const out = await omega.runtime.run(
      simpleAgent("trunc-agent", provider.id, ["shell"]),
      { input: "Run task", sessionId: "trunc-effort-stepdown" },
      { modelSettings: { reasoningEffort: "high" } }
    );
    expect(out.content).toBe("Recovered cleanly.");
    expect(requests).toHaveLength(2);
    expect(requests[0]!.reasoningEffort).toBe("high");
    expect(requests[1]!.reasoningEffort).toBe("medium");
  });

  it("omits reasoningEffort on output-truncation recovery when no effort is configured", async () => {
    const requests: ModelRequest[] = [];
    let reqIdx = 0;
    const provider: ModelProvider = {
      id: "trunc-effort-unconfigured",
      supports: ["text"],
      async generate(req: ModelRequest): Promise<ModelResponse> {
        requests.push({ ...req, messages: [...req.messages] });
        const idx = reqIdx++;
        if (idx === 0) {
          return {
            content: "partial text",
            raw: { finishReason: "length" },
            usage: { inputTokens: 200, outputTokens: 1_000 }
          };
        }
        return { content: "Recovered cleanly without injected effort." };
      }
    };
    const shellTool: ToolDefinition = {
      name: "shell",
      description: "Run shell",
      inputSchema: { type: "object" },
      async execute() { return { exitCode: 0, stdout: "ok", stderr: "" }; }
    };
    const omega = createOmega({
      providers: [provider],
      tools: [shellTool],
      maxTurns: 10
    });
    const out = await omega.runtime.run(
      simpleAgent("trunc-unconfigured-agent", provider.id, ["shell"]),
      { input: "Run task", sessionId: "trunc-effort-unconfigured" }
    );
    expect(out.content).toBe("Recovered cleanly without injected effort.");
    expect(requests).toHaveLength(2);
    expect(requests[0]!.reasoningEffort).toBeUndefined();
    expect(requests[1]!.reasoningEffort).toBeUndefined();
    expect(Object.hasOwn(requests[1]!, "reasoningEffort")).toBe(false);
  });

});
