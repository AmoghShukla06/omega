import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createProviderFromModel,
  createRetryingModelProvider,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
} from "@omega/core";
import { chatCommand } from "../chat-command.js";
import { COMPLETION_SPEC } from "../completions-templates.js";
import { chatHelpText } from "./help-text.js";
import {
  CHAT_HARD_BUDGET_EXIT_CODE,
  ChatHardBudgetExceededError,
  createChatHardBudgetController,
} from "./hard-budget.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-chat-budget-io-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function captureOutput() {
  let out = "";
  return {
    stdout: {
      isTTY: false,
      write: (chunk: string) => {
        out += chunk;
        return true;
      },
    },
    text: () => out,
  };
}

function makeStdin(content: string): AsyncIterable<string> {
  const lines = content.split(/\r?\n/u);
  return (async function* () {
    for (const line of lines) {
      if (line.length > 0) yield `${line}\n`;
    }
  })();
}

describe("chat hard USD spend cap (--max-budget-usd) and structured I/O (--input-format, --output-schema)", () => {
  it("stops further billable calls once --max-budget-usd 0.0001 is hit on a priced model and exits with code 3", async () => {
    const dir = makeTempDir();
    let calls = 0;
    const provider: ModelProvider = {
      id: "gpt-4o",
      supports: ["text"],
      async generate(_req: ModelRequest): Promise<ModelResponse> {
        calls += 1;
        return {
          content: `reply-${calls}`,
          usage: { inputTokens: 200, outputTokens: 200, totalTokens: 400 },
        };
      },
    };

    const out = captureOutput();
    const code = await chatCommand(
      [
        "--model",
        "gpt-4o",
        "--max-budget-usd",
        "0.0001",
        "--no-tui",
        "--lean",
        "--json",
        "--workspace",
        dir,
        "--no-learning",
      ],
      {
        stdin: makeStdin("turn one\nturn two\nturn three\n"),
        stdout: out.stdout,
        provider,
        env: { ...process.env, OMEGA_HOME: dir },
      },
    );

    expect(code).toBe(CHAT_HARD_BUDGET_EXIT_CODE);
    expect(calls).toBe(1);
    expect(out.text()).toContain("OMEGA_CHAT_BUDGET_EXCEEDED");
    expect(out.text()).toContain("--max-budget-usd");
  }, 15_000);

  it("counts lead, delegates, verifiers and retries toward --max-budget-usd and never retries a budget refusal", async () => {
    let physicalCalls = 0;
    const raw: ModelProvider = {
      id: "gpt-4o",
      supports: ["text"],
      async generate(req: ModelRequest): Promise<ModelResponse> {
        physicalCalls += 1;
        const prompt = req.messages
          .map((m) => (typeof m.content === "string" ? m.content : ""))
          .join(" ");
        if (prompt.includes("transient-retry") && physicalCalls === 2) {
          throw Object.assign(new Error("transient 503 with partial usage"), {
            status: 503,
            replaySafe: true,
            usage: { inputTokens: 10, outputTokens: 5 },
          });
        }
        // ~10 input + 5 output tokens on gpt-4o costs ~$0.000075
        return {
          content: "ok",
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      },
    };

    const controller = createChatHardBudgetController({
      budgetUsd: 0.0002,
      getContext: () => ({ providerId: "gpt-4o", model: "gpt-4o" }),
    });
    const retrying = createRetryingModelProvider(raw, {
      maxRetries: 2,
      baseDelayMs: 5,
      jitter: "none",
    });
    const sharedProvider = controller.wrapProvider(retrying);

    const req = (content: string): ModelRequest => ({
      agent: { id: "a", name: "A", instructions: "", model: "gpt-4o", tools: [] },
      messages: [{ role: "user", content }],
      tools: [],
      modalities: ["text"],
    });
    // 1. Lead call (~$0.000075)
    await sharedProvider.generate(req("lead"));
    expect(controller.isExceeded()).toBe(false);

    // 2. Delegate call hits a transient failure with usage + retry (~$0.000150 more -> cumulative ~$0.000225 >= $0.0002)
    await sharedProvider.generate(req("transient-retry delegate"));
    expect(physicalCalls).toBe(3);
    expect(controller.isExceeded()).toBe(true);

    // 3. Verifier call MUST be blocked before reaching the underlying model and MUST NOT be retried
    await expect(sharedProvider.generate(req("verifier check"))).rejects.toBeInstanceOf(
      ChatHardBudgetExceededError,
    );
    expect(physicalCalls).toBe(3);
  });

  it("prices a delegate on a different model at that model's own price, not the lead's", async () => {
    const lead = { providerId: "gpt-4o-mini", model: "gpt-4o-mini" };
    const controller = createChatHardBudgetController({ budgetUsd: 1, getContext: () => lead });
    const delegate: ModelProvider = {
      id: "gpt-4o",
      supports: ["text"],
      async generate(): Promise<ModelResponse> {
        return {
          content: "ok",
          usage: { inputTokens: 1_000_000, outputTokens: 0, totalTokens: 1_000_000 },
        };
      },
    };
    const req: ModelRequest = {
      agent: { id: "a", name: "A", instructions: "", model: "gpt-4o", tools: [] },
      messages: [{ role: "user", content: "delegate" }],
      tools: [],
      modalities: ["text"],
    };
    await controller.wrapProvider(delegate).generate(req);
    // 1M input tokens on gpt-4o list at $2.50; priced as the lead (gpt-4o-mini) they would be $0.15.
    expect(controller.spentUsd()).toBeCloseTo(2.5, 6);
    expect(controller.isExceeded()).toBe(true);
  });

  it("gives a new error for every refusal, so usage written on one is not carried into the next", () => {
    const controller = createChatHardBudgetController({
      budgetUsd: 0.001,
      getContext: () => ({ providerId: "fixture", model: "gemini-3.5-flash" }),
    });
    controller.recordUsage({ inputTokens: 1_000_000, outputTokens: 0 });
    const refuse = (): Error => {
      try {
        controller.assertCanSpend();
      } catch (error) {
        return error as Error;
      }
      throw new Error("the cap refused nothing");
    };
    const first = refuse();
    Object.assign(first, { usage: { inputTokens: 1_000_000 } });
    const second = refuse();
    expect(second).not.toBe(first);
    expect(second).not.toHaveProperty("usage");
    expect(second.message).toBe(first.message);
  });

  it("refuses a call after a switch to an unpriced model, and stops after a completed call that reports no usage", async () => {
    let context = { providerId: "gpt-4o", model: "gpt-4o" };
    const controller = createChatHardBudgetController({ budgetUsd: 1, getContext: () => context });
    const req: ModelRequest = {
      agent: { id: "a", name: "A", instructions: "", model: "m", tools: [] },
      messages: [{ role: "user", content: "hi" }],
      tools: [],
      modalities: ["text"],
    };

    let unpricedCalls = 0;
    context = { providerId: "acme-unpriced-v1", model: "acme-unpriced-v1" };
    const unpriced: ModelProvider = {
      id: "acme-unpriced-v1",
      supports: ["text"],
      async generate(): Promise<ModelResponse> {
        unpricedCalls += 1;
        return {
          content: "should-not-run",
          usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
        };
      },
    };
    const refusal = await controller
      .wrapProvider(unpriced)
      .generate(req)
      .catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(ChatHardBudgetExceededError);
    expect((refusal as Error).message).toContain("acme-unpriced-v1");
    expect(unpricedCalls).toBe(0);
    expect(controller.isExceeded()).toBe(false);

    let silentCalls = 0;
    context = { providerId: "gpt-4o", model: "gpt-4o" };
    const silent: ModelProvider = {
      id: "gpt-4o",
      supports: ["text"],
      async generate(): Promise<ModelResponse> {
        silentCalls += 1;
        return { content: "no usage reported" };
      },
    };
    const wrapped = controller.wrapProvider(silent);
    await wrapped.generate(req);
    expect(controller.isExceeded()).toBe(true);
    await expect(wrapped.generate(req)).rejects.toBeInstanceOf(ChatHardBudgetExceededError);
    expect(silentCalls).toBe(1);
  });

  it("stops the chat with exit code 3 and says why when a priced model reports no token usage", async () => {
    const dir = makeTempDir();
    let calls = 0;
    const provider: ModelProvider = {
      id: "gpt-4o",
      supports: ["text"],
      async generate(): Promise<ModelResponse> {
        calls += 1;
        return { content: `reply-${calls}` };
      },
    };
    const out = captureOutput();
    const code = await chatCommand(
      [
        "--model",
        "gpt-4o",
        "--max-budget-usd",
        "1",
        "--no-tui",
        "--lean",
        "--json",
        "--workspace",
        dir,
        "--no-learning",
      ],
      {
        stdin: makeStdin("turn one\nturn two\n"),
        stdout: out.stdout,
        provider,
        env: { ...process.env, OMEGA_HOME: dir },
      },
    );
    expect(code).toBe(CHAT_HARD_BUDGET_EXIT_CODE);
    expect(calls).toBe(1);
    expect(out.text()).toContain("OMEGA_CHAT_BUDGET_EXCEEDED");
    expect(out.text()).toContain("reported no token usage");
  }, 15_000);

  /** A real Chat Completions provider whose fetch answers with SSE (usage on the last chunk) or JSON, never the network. */
  function deepseekWithFakeSse(): {
    readonly provider: ModelProvider;
    readonly requests: () => number;
    readonly streamed: () => number;
  } {
    let requests = 0;
    let streamed = 0;
    const usage = { prompt_tokens: 1000, completion_tokens: 10, total_tokens: 1010 };
    const fakeFetch: typeof fetch = async (_input, init) => {
      requests += 1;
      const body =
        typeof init?.body === "string" ? (JSON.parse(init.body) as { stream?: boolean }) : {};
      const base = { id: `c${requests}`, created: 1, model: "deepseek-chat" };
      if (body.stream === true) {
        streamed += 1;
        const chunks = [
          {
            ...base,
            object: "chat.completion.chunk",
            choices: [
              {
                index: 0,
                delta: { role: "assistant", content: `reply-${requests}` },
                finish_reason: null,
              },
            ],
          },
          {
            ...base,
            object: "chat.completion.chunk",
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          },
          { ...base, object: "chat.completion.chunk", choices: [], usage },
        ];
        const sse =
          chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n";
        return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      return new Response(
        JSON.stringify({
          ...base,
          object: "chat.completion",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: `reply-${requests}` },
              finish_reason: "stop",
            },
          ],
          usage,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };
    const provider = createProviderFromModel("deepseek:deepseek-chat", {
      apiKey: "sk-local-test",
      fetch: fakeFetch,
    });
    return { provider, requests: () => requests, streamed: () => streamed };
  }

  it("meters a real streaming provider from the completed event's usage: all turns run under a roomy cap", async () => {
    const dir = makeTempDir();
    const fake = deepseekWithFakeSse();
    const out = captureOutput();
    const code = await chatCommand(
      [
        "--model",
        "deepseek:deepseek-chat",
        "--max-budget-usd",
        "5",
        "--no-tui",
        "--lean",
        "--json",
        "--workspace",
        dir,
        "--no-learning",
      ],
      {
        stdin: makeStdin("turn one\nturn two\nturn three\n"),
        stdout: out.stdout,
        provider: fake.provider,
        env: {
          ...process.env,
          OMEGA_HOME: dir,
          FI_BASE_URL: "http://127.0.0.1:9",
          FI_TRACES_URL: "http://127.0.0.1:9",
        },
      },
    );
    expect(out.text()).not.toContain("reported no token usage");
    expect(out.text()).not.toContain("OMEGA_CHAT_BUDGET_EXCEEDED");
    expect(code).toBe(0);
    expect(fake.streamed()).toBeGreaterThanOrEqual(1);
    expect(fake.requests()).toBeGreaterThanOrEqual(3);
  }, 30_000);

  it("meters a real streaming provider from the completed event's usage: a tiny cap stops after the priced first turn", async () => {
    const dir = makeTempDir();
    const fake = deepseekWithFakeSse();
    const out = captureOutput();
    const code = await chatCommand(
      [
        "--model",
        "deepseek:deepseek-chat",
        "--max-budget-usd",
        "0.0001",
        "--no-tui",
        "--lean",
        "--json",
        "--workspace",
        dir,
        "--no-learning",
      ],
      {
        stdin: makeStdin("turn one\nturn two\nturn three\n"),
        stdout: out.stdout,
        provider: fake.provider,
        env: {
          ...process.env,
          OMEGA_HOME: dir,
          FI_BASE_URL: "http://127.0.0.1:9",
          FI_TRACES_URL: "http://127.0.0.1:9",
        },
      },
    );
    expect(code).toBe(CHAT_HARD_BUDGET_EXIT_CODE);
    expect(fake.requests()).toBe(1);
    expect(fake.streamed()).toBe(1);
    expect(out.text()).toContain("OMEGA_CHAT_BUDGET_EXCEEDED");
    expect(out.text()).toContain("Hard spend cap reached");
    expect(out.text()).not.toContain("reported no token usage");
  }, 30_000);

  it("refuses to start with --max-budget-usd on an unpriced route before making any model call", async () => {
    const dir = makeTempDir();
    let calls = 0;
    const unpricedProvider: ModelProvider = {
      id: "acme-unpriced-v1",
      supports: ["text"],
      async generate(): Promise<ModelResponse> {
        calls += 1;
        return { content: "should-not-run" };
      },
    };

    const out = captureOutput();
    const code = await chatCommand(
      [
        "--model",
        "acme-unpriced-v1",
        "--max-budget-usd",
        "1",
        "--no-tui",
        "--lean",
        "--json",
        "--workspace",
        dir,
        "--no-learning",
      ],
      {
        stdin: makeStdin("hello\n"),
        stdout: out.stdout,
        provider: unpricedProvider,
        env: { ...process.env, OMEGA_HOME: dir },
      },
    );

    expect(code).toBe(2);
    expect(calls).toBe(0);
    expect(out.text()).toContain("OMEGA_CHAT_BUDGET_UNPRICED_ROUTE");
    expect(out.text()).toContain("--token-budget");
  }, 15_000);

  it("keeps help and shell completions aligned on warning budget (--cost-budget-usd) vs hard cap (--max-budget-usd)", () => {
    const help = chatHelpText().replace(/\n\s+/gu, " ");
    expect(help).toMatch(/--cost-budget-usd <n>\s+Advisory USD warning budget/u);
    expect(help).not.toContain("--cost-budget-usd <n> USD cap");
    expect(help).toContain("--max-budget-usd <n>");
    expect(help).toContain("--input-format <fmt>");
    expect(help).toContain("--output-schema <file>");

    const chatSpec = COMPLETION_SPEC.commands.find((c) => c.name === "chat");
    expect(chatSpec).toBeDefined();
    const costFlag = chatSpec!.flags!.find((f) => f.name === "--cost-budget-usd");
    const maxFlag = chatSpec!.flags!.find((f) => f.name === "--max-budget-usd");
    const inputFmtFlag = chatSpec!.flags!.find((f) => f.name === "--input-format");
    const outSchemaFlag = chatSpec!.flags!.find((f) => f.name === "--output-schema");
    expect(costFlag?.summary).toContain("advisory warning");
    expect(costFlag?.summary).not.toContain("cap session spend");
    expect(maxFlag?.summary).toContain("hard USD spend cap");
    expect(inputFmtFlag?.values).toEqual(["text", "jsonl"]);
    expect(outSchemaFlag?.summary).toContain("JSON Schema");
  });

  it("treats each piped line in --input-format jsonl as exactly one message (preserving escaped newlines) and fails closed on bad JSONL", async () => {
    const dir = makeTempDir();
    const seenPrompts: string[] = [];
    const provider: ModelProvider = {
      id: "jsonl-mock",
      supports: ["text"],
      async generate(req: ModelRequest): Promise<ModelResponse> {
        const lastUser = [...req.messages].reverse().find((m) => m.role === "user");
        seenPrompts.push(typeof lastUser?.content === "string" ? lastUser.content : "");
        return { content: `ack-${seenPrompts.length}` };
      },
    };

    const multilinePayload = JSON.stringify({
      role: "user",
      content: '{\n  "alpha": 1,\n  "beta": 2\n}',
    });
    const secondPayload = JSON.stringify({ input: "second message" });
    const out = captureOutput();
    const code = await chatCommand(
      [
        "--model",
        "jsonl-mock",
        "--input-format",
        "jsonl",
        "--no-tui",
        "--lean",
        "--json",
        "--workspace",
        dir,
        "--no-learning",
      ],
      {
        stdin: makeStdin(`${multilinePayload}\n${secondPayload}\n`),
        stdout: out.stdout,
        provider,
        env: { ...process.env, OMEGA_HOME: dir },
      },
    );

    expect(code).toBe(0);
    expect(seenPrompts).toHaveLength(2);
    expect(seenPrompts[0]).toContain('"alpha": 1,\n  "beta": 2');
    expect(seenPrompts[1]).toBe("second message");

    // Malformed JSONL fails closed with exit 2 and 0 model calls.
    seenPrompts.length = 0;
    const badOut = captureOutput();
    const badCode = await chatCommand(
      [
        "--model",
        "jsonl-mock",
        "--input-format",
        "jsonl",
        "--no-tui",
        "--lean",
        "--json",
        "--workspace",
        dir,
        "--no-learning",
      ],
      {
        stdin: makeStdin("{not valid json\n"),
        stdout: badOut.stdout,
        provider,
        env: { ...process.env, OMEGA_HOME: dir },
      },
    );
    expect(badCode).toBe(2);
    expect(seenPrompts).toHaveLength(0);
    expect(badOut.text()).toContain("OMEGA_INPUT_JSONL_INVALID");
  }, 15_000);

  it("validates final answers against --output-schema and fails closed (exit 2) on mismatch", async () => {
    const dir = makeTempDir();
    const schemaPath = path.join(dir, "answer.schema.json");
    writeFileSync(
      schemaPath,
      JSON.stringify({
        type: "object",
        required: ["status", "count"],
        additionalProperties: false,
        properties: {
          status: { type: "string", enum: ["ok", "fail"] },
          count: { type: "integer", minimum: 0 },
        },
      }),
      "utf8",
    );

    const goodProvider: ModelProvider = {
      id: "schema-mock",
      supports: ["text"],
      async generate(): Promise<ModelResponse> {
        return { content: JSON.stringify({ status: "ok", count: 3 }) };
      },
    };
    const goodOut = captureOutput();
    const goodCode = await chatCommand(
      [
        "--model",
        "schema-mock",
        "--output-schema",
        schemaPath,
        "--no-tui",
        "--lean",
        "--json",
        "--workspace",
        dir,
        "--no-learning",
        "return status",
      ],
      {
        stdout: goodOut.stdout,
        provider: goodProvider,
        env: { ...process.env, OMEGA_HOME: dir },
      },
    );
    expect(goodCode).toBe(0);

    const badProvider: ModelProvider = {
      id: "schema-mock",
      supports: ["text"],
      async generate(): Promise<ModelResponse> {
        return { content: JSON.stringify({ status: "ok", count: "not-an-int", extra: true }) };
      },
    };
    const badOut = captureOutput();
    const badCode = await chatCommand(
      [
        "--model",
        "schema-mock",
        "--output-schema",
        schemaPath,
        "--no-tui",
        "--lean",
        "--json",
        "--workspace",
        dir,
        "--no-learning",
        "return status",
      ],
      {
        stdout: badOut.stdout,
        provider: badProvider,
        env: { ...process.env, OMEGA_HOME: dir },
      },
    );
    expect(badCode).toBe(2);
    expect(badOut.text()).toContain("OMEGA_OUTPUT_SCHEMA_MISMATCH");

    // Non-JSON prose fails closed too.
    const proseProvider: ModelProvider = {
      id: "schema-mock",
      supports: ["text"],
      async generate(): Promise<ModelResponse> {
        return { content: "Sure! Here is your answer: ok" };
      },
    };
    const proseOut = captureOutput();
    const proseCode = await chatCommand(
      [
        "--model",
        "schema-mock",
        "--output-schema",
        schemaPath,
        "--no-tui",
        "--lean",
        "--json",
        "--workspace",
        dir,
        "--no-learning",
        "return status",
      ],
      {
        stdout: proseOut.stdout,
        provider: proseProvider,
        env: { ...process.env, OMEGA_HOME: dir },
      },
    );
    expect(proseCode).toBe(2);
    expect(proseOut.text()).toContain("OMEGA_OUTPUT_SCHEMA_MISMATCH");
  }, 15_000);

  it("uses native structured output metadata and repairs one invalid answer", async () => {
    const dir = makeTempDir();
    const schemaPath = path.join(dir, "answer.schema.json");
    const schema = {
      type: "object",
      required: ["status", "count"],
      additionalProperties: false,
      properties: {
        status: { type: "string", enum: ["ok", "fail"] },
        count: { type: "integer", minimum: 0 },
      },
    };
    writeFileSync(schemaPath, JSON.stringify(schema), "utf8");

    let calls = 0;
    const responseFormats: ModelRequest["responseFormat"][] = [];
    const provider: ModelProvider = {
      id: "schema-repair-mock",
      supports: ["text"],
      async generate(request: ModelRequest): Promise<ModelResponse> {
        calls += 1;
        responseFormats.push(request.responseFormat);
        return {
          content: JSON.stringify(calls === 1
            ? { status: "ok", count: "not-an-int" }
            : { status: "ok", count: 7 }),
          usage: calls === 1
            ? { inputTokens: 100, outputTokens: 10, totalTokens: 110 }
            : { inputTokens: 200, outputTokens: 20, totalTokens: 220 },
        };
      },
    };
    const out = captureOutput();
    const code = await chatCommand(
      [
        "--model",
        "schema-repair-mock",
        "--output-schema",
        schemaPath,
        "--no-tui",
        "--lean",
        "--json",
        "--events",
        "--workspace",
        dir,
        "--no-learning",
        "return status",
      ],
      {
        stdout: out.stdout,
        provider,
        env: { ...process.env, OMEGA_HOME: dir },
      },
    );

    expect(code).toBe(0);
    expect(calls).toBe(2);
    expect(responseFormats).toHaveLength(2);
    expect(responseFormats[0]).toMatchObject({
      type: "json_schema",
      schema,
    });
    expect(responseFormats[1]).toMatchObject({
      type: "json_schema",
      schema,
    });
    expect(out.text()).toContain('"structured_output":{"mode":"native","repairs":1}');
    // The repair attempt adds to the first run's spend; it never replaces it.
    expect(out.text()).toContain('"type":"turn.completed"');
    expect(out.text()).toContain('"usage":{"inputTokens":300,"outputTokens":30,"totalTokens":330}');
  }, 15_000);
});
