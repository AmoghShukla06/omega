// The models with a context window of their own in MODEL_FAMILY_WINDOWS (model-context-window.ts; lead ruling 164 on
// R1-core-context's MEDIUM-4 and PLAUSIBLE items). A model its family leaves out, or one a vendor page gives a smaller
// window than its family's, gets the window a vendor page read for the table states (2026-10-23 and 2026-10-24; the
// smaller when two of the vendor's pages differ), so a route to it sizes a context manager's window to it and the
// monitor's budget rule asks for compaction before the model's real limit. A left-out model whose page states no
// window keeps the 180,000-token default, and the options page's table says so. Lead ruling 10-24 adds the `gpt-5-chat`
// id (128,000, GPT-5 Chat's whole context window) and Claude Fable 5.1 (1,000,000), and asks that each entry's comment
// name its vendor page. Lead ruling 223 adds the `gpt-5.1-chat`, `gpt-5.2-chat` and `gpt-5.3-chat` ids (128,000: no
// OpenAI page names them, each model's own page gives a 128,000-token context window, and 128,000 is also the window
// of their nearest cited sibling, the `gpt-5-chat` id) and Claude Fable 5 (1,000,000, from its own page).
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_CONTEXT_WINDOW_TOKENS,
  InMemoryTraceSink,
  MODEL_FAMILY_WINDOWS,
  OmegaRuntime,
  ProviderRegistry,
  RuntimeContextManager,
  modelContextWindow,
  type AgentSpec,
  type ContextReviewInput,
  type Message,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse
} from "./index.js";

/** The harness profiles' monitor thresholds (agent-harness profiles.ts): compaction at 70% of the window. */
const THRESHOLDS = { compactAtTokenFraction: 0.7, consolidateAtEpisodicPressure: 1_000_000, stuckRepeatCount: 4, stallTurns: 6, maxFreshStarts: 3 } as const;

/** Each model with an entry of its own, by the id its vendor's page gives, and the window that page states. */
const OWN_WINDOWS: ReadonlyArray<readonly [id: string, tokens: number]> = [
  // OpenAI: the page's context window less its max output tokens.
  ["gpt-5-pro", 128_000],
  ["gpt-5.2-pro", 272_000],
  ["gpt-5.4-pro", 922_000],
  ["gpt-5.5-pro", 922_000],
  ["gpt-5-chat-latest", 111_616],
  ["gpt-5.1-chat-latest", 111_616],
  ["gpt-5.2-chat-latest", 111_616],
  ["gpt-5.3-chat-latest", 111_616],
  // OpenAI: GPT-5 Chat's whole context window, for the `gpt-5-chat` id, which no OpenAI page names (lead ruling 10-24).
  ["gpt-5-chat", 128_000],
  // OpenAI: 128,000 for the `gpt-5.1-chat`, `gpt-5.2-chat` and `gpt-5.3-chat` ids, which no OpenAI page names.
  ["gpt-5.1-chat", 128_000],
  ["gpt-5.2-chat", 128_000],
  ["gpt-5.3-chat", 128_000],
  ["gpt-5.3-codex-spark", 128_000],
  ["gpt-4o-transcribe", 14_000],
  ["gpt-4o-mini-transcribe", 14_000],
  ["gpt-4o-transcribe-diarize", 14_000],
  ["gpt-4o-realtime-preview", 27_904],
  ["gpt-4o-mini-realtime-preview", 11_904],
  // OpenAI: "The maximum number of input tokens is 2000."
  ["gpt-4o-mini-tts", 2_000],
  // Google: the page's input token limit, or on a Vertex AI page its "Context window".
  ["gemini-1.0-pro", 32_000],
  ["gemini-1.0-pro-001", 32_000],
  ["gemini-1.0-pro-002", 32_000],
  ["gemini-pro", 32_000],
  ["gemini-2.5-computer-use-preview-10-2025", 128_000],
  // Vertex AI gives 2.5 Flash Image a 32,768-token window, the Gemini API 65,536: the smaller is taken.
  ["gemini-2.5-flash-image", 32_768],
  ["gemini-2.5-flash-image-preview", 32_768],
  ["gemini-3-pro-image", 65_536],
  ["gemini-3.1-flash-lite-image", 65_536],
  ["gemini-3.1-flash-image", 131_072],
  ["gemini-nano-banana-2.1", 131_072],
  ["gemini-2.5-flash-preview-tts", 8_192],
  ["gemini-2.5-pro-preview-tts", 8_192],
  ["gemini-3.1-flash-tts-preview", 8_192],
  ["gemini-3.8-flash-tts", 8_192],
  ["gemini-3.8-flash-lite-tts", 8_192],
  ["gemini-embedding-001", 2_048],
  ["gemini-embedding-2", 8_192],
  ["gemini-embedding-2-preview", 8_192],
  // Vertex AI: "Context window 128K" (2.5 Flash Live) and "Maximum input tokens 128K" (3.8 Live, 131,072 on the Gemini API).
  ["gemini-live-2.5-flash-native-audio", 128_000],
  ["gemini-3.8-live", 128_000],
  ["gemini-2.5-flash-native-audio-preview-12-2025", 131_072],
  ["gemini-3.1-flash-live-preview", 131_072],
  ["gemini-3.8-live-extended-thinking", 131_072],
  ["gemini-3.5-live-translate-preview", 131_072],
  ["gemini-robotics-er-1.6-preview", 131_072],
  ["gemini-robotics-er-2-preview", 131_072],
  ["gemini-robotics-er-2-streaming-preview", 131_072],
  // Vertex AI: "Maximum input tokens 131,072" for the Omni 1.1 Flash preview.
  ["gemini-omni-1.1-flash-preview", 131_072],
  // DeepSeek: the first DeepSeek Coder models' 16K window, Coder 7B v1.5's 4K, DeepSeek LLM's 4096 and V2-Lite's 32k.
  ["deepseek-coder-1.3b-instruct", 16_000],
  ["deepseek-coder-5.7bmqa-base", 16_000],
  ["deepseek-coder-6.7b-base", 16_000],
  ["deepseek-coder-6.7b-instruct", 16_000],
  ["deepseek-coder-33b-instruct", 16_000],
  ["deepseek-coder-7b-base-v1.5", 4_000],
  ["deepseek-coder-7b-instruct-v1.5", 4_000],
  ["deepseek-llm-7b-base", 4_096],
  ["deepseek-llm-7b-chat", 4_096],
  ["deepseek-llm-67b-base", 4_096],
  ["deepseek-llm-67b-chat", 4_096],
  ["DeepSeek-V2-Lite", 32_000],
  ["DeepSeek-V2-Lite-Chat", 32_000],
  // Anthropic: "Context window 1M tokens" for Claude Fable 5.1, under its Claude API and Amazon Bedrock ids (lead ruling 10-24).
  ["claude-fable-5-1", 1_000_000],
  ["anthropic.claude-fable-5-1", 1_000_000],
  // Anthropic: "Context window 1M tokens" on Claude Fable 5's own page, under its Claude API and Amazon Bedrock ids.
  ["claude-fable-5", 1_000_000],
  ["anthropic.claude-fable-5", 1_000_000],
  // Sarvam: "Context window 128K tokens (`sarvam-105b`) / 32K tokens (`sarvam-105b-conversations`)".
  ["sarvam-105b", 128_000],
  ["sarvam-105b-conversations", 32_000]
];

/** Models a family leaves out whose vendor page states no window: they keep the default. */
const NO_STATED_WINDOW = [
  "gemini-pro-vision",
  "gemini-1.0-pro-vision-001",
  "gemini-3.5-transcribe-live",
  "grok-2-vision-1212",
  "grok-2-image-1212",
  "grok-imagine-image-2.0",
  "deepseek-coder"
];

function provider(id: string): ModelProvider {
  return { id, supports: ["text"], generate: async () => ({ content: "" }) };
}

function review(estTokens: number): ContextReviewInput {
  return {
    turn: 1,
    anchor: { systemPrompt: "You are a helpful assistant.", goal: "Answer.", constraints: [] },
    messages: [{ role: "user", content: "hello" }],
    estTokens,
    recallCoverage: 0,
    rotSignals: [],
    repeatCount: 0,
    turnsSinceCoreProgress: 0,
    sandboxId: "sbx-1"
  };
}

/** The fewest estimated tokens at which the monitor's budget rule fires on a window of `tokens`. */
function firstCompactingTokens(tokens: number): number {
  let n = Math.floor(tokens * THRESHOLDS.compactAtTokenFraction) - 2;
  while (n / tokens < THRESHOLDS.compactAtTokenFraction) n += 1;
  return n;
}

describe("MODEL_FAMILY_WINDOWS: models with a window of their own", () => {
  it("gives each model its vendor's page sizes the window that page states", () => {
    for (const [id, tokens] of OWN_WINDOWS) {
      expect.soft(modelContextWindow(id), id).toEqual({ tokens, source: "family", model: id });
    }
  });

  it("finds the entry under a vendor prefix, a publisher path, a snapshot date and an @ suffix", () => {
    expect(modelContextWindow("openai:gpt-5-pro-2025-10-06").tokens).toBe(128_000);
    expect(modelContextWindow("openai:gpt-4o-mini-transcribe-2025-12-15").tokens).toBe(14_000);
    expect(modelContextWindow("openai:gpt-4o-realtime-preview-2025-06-03").tokens).toBe(27_904);
    expect(modelContextWindow("openrouter:google/gemini-3-pro-image").tokens).toBe(65_536);
    expect(modelContextWindow("vertex:gemini-2.5-flash-image@001").tokens).toBe(32_768);
    expect(modelContextWindow("deepseek-ai/deepseek-coder-33b-instruct").tokens).toBe(16_000);
    expect(modelContextWindow("openai:gpt-4o-mini-tts-2025-12-15").tokens).toBe(2_000);
    expect(modelContextWindow("vertex:gemini-live-2.5-flash-native-audio").tokens).toBe(128_000);
    expect(modelContextWindow("vertex:gemini-omni-1.1-flash-preview").tokens).toBe(131_072);
    expect(modelContextWindow("deepseek-ai/deepseek-coder-7b-instruct-v1.5").tokens).toBe(4_000);
    expect(modelContextWindow("deepseek-ai/deepseek-llm-67b-chat").tokens).toBe(4_096);
    expect(modelContextWindow("deepseek-ai/DeepSeek-V2-Lite-Chat").tokens).toBe(32_000);
  });

  it("finds the DeepSeek entries under an Ollama tag given with its ollama: prefix", () => {
    for (const [spec, tokens] of [
      ["ollama:deepseek-coder:1.3b", 16_000],
      ["ollama:deepseek-coder:6.7b", 16_000],
      ["ollama:deepseek-coder:33b", 16_000],
      ["ollama:deepseek-coder:6.7b-instruct-q4_0", 16_000],
      ["ollama:deepseek-llm:7b", 4_096],
      ["ollama:deepseek-llm:67b-chat", 4_096]
    ] as const) {
      expect.soft(modelContextWindow(spec), spec).toEqual({ tokens, source: "family", model: spec });
    }
    // Without the prefix, the part before the first colon reads as a vendor prefix, as the options page says.
    expect(modelContextWindow("deepseek-coder:6.7b")).toEqual({ tokens: 180_000, source: "default", model: "deepseek-coder:6.7b" });
  });

  it("keeps the family's number for a model whose pages give it a window no smaller than the family's", () => {
    // The Gemini API page gives the stable Omni 1.1 Flash 1,048,576; only the Vertex AI page of its preview gives 131,072.
    expect(modelContextWindow("gemini-omni-1.1-flash")).toEqual({ tokens: 1_048_576, source: "family", model: "gemini-omni-1.1-flash" });
    expect(modelContextWindow("gemini-3.8-flash-cyber")).toEqual({ tokens: 1_048_576, source: "family", model: "gemini-3.8-flash-cyber" });
    expect(modelContextWindow("deepseek-ai/DeepSeek-V2-Chat")).toEqual({ tokens: 65_536, source: "family", model: "deepseek-ai/DeepSeek-V2-Chat" });
  });

  it("sizes the window of a context manager given a route to the model", () => {
    for (const [id, tokens] of OWN_WINDOWS) {
      const manager = new RuntimeContextManager({ thresholds: THRESHOLDS, model: provider(id) });
      expect.soft(manager.window, id).toEqual({ tokens, source: "family", model: id });
    }
  });

  it("asks for compaction at 70% of the model's own window, before its real limit", async () => {
    for (const [id, tokens] of OWN_WINDOWS) {
      const manager = new RuntimeContextManager({ thresholds: THRESHOLDS, model: provider(id) });
      const first = firstCompactingTokens(tokens);
      expect(first, id).toBeLessThan(tokens);
      expect.soft((await manager.reviewTurn(review(first - 1))).decision.action, `${id} at ${first - 1}`).toBe("continue");
      expect.soft((await manager.reviewTurn(review(first))).decision.action, `${id} at ${first}`).toBe("compact");
    }
  });

  it("keeps a request to Gemini 1.0 Pro under its 32,000-token window", async () => {
    const seen: Message[][] = [];
    const gemini10: ModelProvider = {
      id: "gemini-1.0-pro",
      supports: ["text"],
      generate: async (request: ModelRequest): Promise<ModelResponse> => {
        seen.push(request.messages as Message[]);
        return { content: "noted" };
      }
    };
    const contextManager = new RuntimeContextManager({ thresholds: THRESHOLDS, engageMinTokens: 8_000, model: gemini10 });
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(gemini10), trace: new InMemoryTraceSink(), contextManager });
    const agent: AgentSpec = { id: "chat", name: "Chat", instructions: "You are a helpful assistant.", model: gemini10.id, sandbox: { mode: "none" } };
    // 30 turns of about 4,000 estimated tokens each (4 characters a token): about 120,000 tokens of history.
    const history: Message[] = [];
    for (let i = 0; i < 15; i++) {
      history.push({ role: "user", content: `Turn ${i} question. ` + "u".repeat(16_000) });
      history.push({ role: "assistant", content: `Turn ${i} answer. ` + "a".repeat(16_000) });
    }
    await runtime.run(agent, { input: "Summarise our conversation.", history });
    const sentTokens = seen[0]!.reduce((sum, m) => sum + Math.ceil(JSON.stringify(m.content).length / 4), 0);
    expect(sentTokens).toBeLessThan(32_000);
    expect(contextManager.window.tokens).toBe(32_000);
  });

  it("sizes a manager for a route to the gpt-5-chat id or to Claude Fable 5.1 to the cited window, and compacts before it", async () => {
    // Lead ruling 10-24: the `gpt-5-chat` id takes the 128,000-token context window of OpenAI's GPT-5 Chat page, and
    // Claude Fable 5.1 the "Context window 1M tokens" of Anthropic's models overview (both read 2026-10-23), under each
    // form of the id the lookup reads: a vendor prefix, a publisher path, upper case, a Bedrock prefix, a route's model id.
    const routed = (providerId: string, endpointId: string, modelId: string): ModelProvider => ({
      ...provider(endpointId),
      route: { providerId, endpointId, modelId }
    });
    const routes: ReadonlyArray<readonly [model: ModelProvider | string, tokens: number]> = [
      ["openrouter:openai/gpt-5-chat", 128_000],
      ["openai/gpt-5-chat", 128_000],
      ["azure:gpt-5-chat", 128_000],
      ["OpenRouter:OpenAI/GPT-5-Chat", 128_000],
      [routed("openai", "openrouter", "openai/gpt-5-chat"), 128_000],
      ["anthropic:claude-fable-5-1", 1_000_000],
      ["bedrock:anthropic.claude-fable-5-1", 1_000_000],
      ["bedrock:us.anthropic.claude-fable-5-1", 1_000_000],
      ["vertex-anthropic:claude-fable-5-1", 1_000_000],
      [routed("anthropic", "anthropic", "claude-fable-5-1"), 1_000_000]
    ];
    for (const [model, tokens] of routes) {
      const label = typeof model === "string" ? model : `${model.id} -> ${model.route!.modelId}`;
      const manager = new RuntimeContextManager({ thresholds: THRESHOLDS, model });
      expect.soft(manager.window, label).toEqual({ tokens, source: "family", model: typeof model === "string" ? model : model.route!.modelId });
      const first = firstCompactingTokens(tokens);
      expect(first, label).toBeLessThan(tokens);
      expect.soft((await manager.reviewTurn(review(first - 1))).decision.action, `${label} at ${first - 1}`).toBe("continue");
      expect.soft((await manager.reviewTurn(review(first))).decision.action, `${label} at ${first}`).toBe("compact");
    }
    // The Fable 5.1 entry does not take Claude Fable 5, which has an entry of its own (lead ruling 223, the next case).
    expect(MODEL_FAMILY_WINDOWS.find((entry) => entry.match.test("claude-fable-5"))?.family).not.toBe("claude fable 5.1");
  });

  it("sizes a manager for a route to the gpt-5.1, 5.2 or 5.3 chat id or to Claude Fable 5 to its window, and compacts before it", async () => {
    // Lead ruling 223. No OpenAI page names the `gpt-5.1-chat`, `gpt-5.2-chat` or `gpt-5.3-chat` id (each id's own URL
    // is "Page not found", read 2026-10-24), so each takes 128,000: the "128,000 context window" of its model's page
    // (`gpt-5.1-chat-latest` and so on) and the window of its nearest cited sibling, the `gpt-5-chat` id. Claude Fable 5
    // takes the "Context window 1M tokens" of its own page (platform.claude.com/docs/en/models/fable-5/overview, read
    // 2026-10-24). At e0177305a every one of these took the 180,000-token default.
    const routed = (providerId: string, endpointId: string, modelId: string): ModelProvider => ({
      ...provider(endpointId),
      route: { providerId, endpointId, modelId }
    });
    const routes: Array<readonly [model: ModelProvider | string, tokens: number]> = [];
    for (const id of ["gpt-5.1-chat", "gpt-5.2-chat", "gpt-5.3-chat"]) {
      routes.push(
        [`openrouter:openai/${id}`, 128_000],
        [`openai/${id}`, 128_000],
        [`openai:${id}`, 128_000],
        [`azure:${id}`, 128_000],
        [`OpenRouter:OpenAI/${id.toUpperCase()}`, 128_000],
        [routed("openai", "openrouter", `openai/${id}`), 128_000]
      );
    }
    routes.push(
      ["anthropic:claude-fable-5", 1_000_000],
      ["CLAUDE-FABLE-5", 1_000_000],
      ["openrouter:anthropic/claude-fable-5", 1_000_000],
      ["bedrock:anthropic.claude-fable-5", 1_000_000],
      ["bedrock:us.anthropic.claude-fable-5", 1_000_000],
      ["vertex-anthropic:claude-fable-5", 1_000_000],
      ["vertex-anthropic:claude-fable-5@20260609", 1_000_000],
      [routed("anthropic", "anthropic", "claude-fable-5"), 1_000_000]
    );
    for (const [model, tokens] of routes) {
      const label = typeof model === "string" ? model : `${model.id} -> ${model.route!.modelId}`;
      const manager = new RuntimeContextManager({ thresholds: THRESHOLDS, model });
      expect.soft(manager.window, label).toEqual({ tokens, source: "family", model: typeof model === "string" ? model : model.route!.modelId });
      const first = firstCompactingTokens(tokens);
      expect(first, label).toBeLessThan(tokens);
      expect.soft((await manager.reviewTurn(review(first - 1))).decision.action, `${label} at ${first - 1}`).toBe("continue");
      expect.soft((await manager.reviewTurn(review(first))).decision.action, `${label} at ${first}`).toBe("compact");
    }
    // The new entries are anchored: an id that only contains one of these keeps the default.
    for (const id of ["gpt-5.4-chat", "gpt-5.1-chat-mini", "my-gpt-5.1-chat", "claude-fable-50", "xclaude-fable-5", "claude-fable-5-2"]) {
      expect.soft(modelContextWindow(id), id).toEqual({ tokens: 180_000, source: "default", model: id });
    }
  });

  it.each(["claude-fable-5-1", "claude-fable-5"])("sends a 240,000-token conversation to %s whole", async (fableId) => {
    const seen: Message[][] = [];
    const fable: ModelProvider = {
      id: fableId,
      supports: ["text"],
      generate: async (request: ModelRequest): Promise<ModelResponse> => {
        seen.push(request.messages as Message[]);
        return { content: "noted" };
      }
    };
    const contextManager = new RuntimeContextManager({ thresholds: THRESHOLDS, engageMinTokens: 8_000, model: fable });
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(fable), trace: new InMemoryTraceSink(), contextManager });
    const agent: AgentSpec = { id: "chat", name: "Chat", instructions: "You are a helpful assistant.", model: fable.id, sandbox: { mode: "none" } };
    // 60 messages of about 4,000 estimated tokens each (4 characters a token): about 240,000 tokens of history.
    const history: Message[] = [];
    for (let i = 0; i < 30; i++) {
      history.push({ role: "user", content: `Turn ${i} question. ` + "u".repeat(16_000) });
      history.push({ role: "assistant", content: `Turn ${i} answer. ` + "a".repeat(16_000) });
    }
    await runtime.run(agent, { input: "Summarise our conversation.", history });
    expect.soft(seen[0]!.filter((m) => /^Turn \d+ /.test(String(m.content))), "the turns sent").toHaveLength(60);
    expect.soft(contextManager.window).toEqual({ tokens: 1_000_000, source: "family", model: fableId });
  });

  it("names the vendor page behind each number in the comment above its entry", () => {
    // MODEL_FAMILY_WINDOWS's TSDoc says "Each number comes from a vendor page its comment names". A comment that
    // begins "The same <vendor> pages:" names the pages an earlier comment names for that vendor.
    const source = readFileSync(new URL("./model-context-window.ts", import.meta.url), "utf8");
    const start = source.indexOf("export const MODEL_FAMILY_WINDOWS");
    const blocks: Array<{ comment: string; entries: string[] }> = [];
    for (const line of source.slice(start, source.indexOf("\n]);", start)).split("\n").slice(1).map((text) => text.trim())) {
      if (line.startsWith("//")) {
        if (blocks.length === 0 || blocks.at(-1)!.entries.length > 0) blocks.push({ comment: "", entries: [] });
        blocks.at(-1)!.comment += `${line.slice(2).trim()} `;
      } else if (line.startsWith("{ family:")) {
        expect(blocks.length, `a comment above ${line}`).toBeGreaterThan(0);
        blocks.at(-1)!.entries.push(/family: "([^"]+)"/.exec(line)![1]!);
      }
    }
    expect(blocks.flatMap((block) => block.entries)).toHaveLength(MODEL_FAMILY_WINDOWS.length);
    const page = /\b(?:[a-z0-9-]+\.)+(?:com|dev|ai|co)\b/;
    blocks.forEach((block, index) => {
      const same = /^The same (\w+) pages:/.exec(block.comment);
      const named = same === null
        ? page.test(block.comment)
        : blocks.slice(0, index).some((earlier) => earlier.comment.includes(same[1]!) && page.test(earlier.comment));
      expect.soft(named, `${block.entries.join(", ")}: "${block.comment.slice(0, 60)}"`).toBe(true);
    });
    // The Vertex AI pages give the input limit under three labels, and the comment names each.
    const vertex = blocks.find((block) => block.comment.includes("Vertex AI model pages"))!.comment;
    for (const label of ["Maximum input tokens", "Context window", "Input token limit"]) expect.soft(vertex, label).toContain(`"${label}"`);
  });

  it("keeps the 180,000-token default for a left-out model whose vendor page states no window", () => {
    expect(DEFAULT_CONTEXT_WINDOW_TOKENS).toBe(180_000);
    for (const id of NO_STATED_WINDOW) {
      expect(modelContextWindow(id), id).toEqual({ tokens: 180_000, source: "default", model: id });
      expect(new RuntimeContextManager({ thresholds: THRESHOLDS, model: provider(id) }).window, id).toEqual({ tokens: 180_000, source: "default", model: id });
    }
  });

  it("matches the options page's table: each row's window is the lookup's, and a row without one says it takes the default", () => {
    const page = readFileSync(new URL("../../../docs/public-docs/components/context-engineering-options.md", import.meta.url), "utf8");
    const section = page.slice(page.indexOf("### Models with a window of their own"));
    const rows = section.slice(0, section.indexOf("\n\n", section.indexOf("| Model |"))).split("\n").filter((line) => /^\| `/.test(line));
    const named = new Set<string>();
    for (const row of rows) {
      const [models = "", window = ""] = row.split("|").slice(1).map((cell) => cell.trim());
      const tokens = Number(/[\d,]+/.exec(window)?.[0]?.replaceAll(",", ""));
      const source = /the default/.test(window) ? "default" : "family";
      for (const [, id] of models.matchAll(/`([^`]+)`/g)) {
        named.add(id!);
        expect.soft(modelContextWindow(id!), row).toEqual({ tokens, source, model: id });
      }
    }
    for (const [id] of OWN_WINDOWS) expect.soft(named.has(id), `${id} has a row`).toBe(true);
    for (const id of NO_STATED_WINDOW) expect.soft(named.has(id), `${id} has a row`).toBe(true);
  });
});
