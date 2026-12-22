/**
 * Adapters from a {@link ModelProvider} to the memory extraction ports.
 *
 * `@omega/memory` takes its model as a one-function port, `(prompt) => Promise<string>`, so the memory
 * layer never depends on the provider stack. These adapters close that gap for callers who already
 * have a provider: they send the prompt as one user message with no tools and return the reply text.
 * The reply stays untrusted; the cascade grounds and checks every proposal before it is believed.
 */
import {
  createModelCascadePasses,
  createModelExtractionStage,
  type MemoryExtractionCompletion,
  type MemoryExtractionModelStage,
  type MemoryExtractionPasses
} from "@omega/memory/extract";
import { createConversationFactWriter, type ConversationFactWriter } from "@omega/memory/ingest";
import type { AgentSpec, ContentPart, ModelProvider } from "./types.js";
import { createOneKeyGatewayReplayScope, isOneKeyReplayForbidden } from "./one-key-gateway-evidence.js";

export interface MemoryExtractionProviderOptions {
  /** Identity recorded on everything the stage proposes. Defaults to the provider's `id`. */
  readonly id?: string;
  /** System instructions sent with each prompt. */
  readonly instructions?: string;
  /** Output-token cap for each call. */
  readonly maxOutputTokens?: number;
  /** Advisory entity cap stated in the prompt (single-stage form only). */
  readonly maxEntities?: number;
  /** Optional cancellation for this completion adapter; fact factories bind it per window. */
  readonly signal?: AbortSignal;
}

const DEFAULT_INSTRUCTIONS = "Follow the rules in the prompt. Reply with one JSON object only.";

/** A `(prompt) => Promise<string>` completion that runs one tool-free call on `provider`. */
export function memoryExtractionCompletionFromProvider(
  provider: ModelProvider,
  options: MemoryExtractionProviderOptions = {}
): MemoryExtractionCompletion {
  const agent: AgentSpec = {
    id: "omega-memory-extractor",
    name: "Memory extractor",
    instructions: options.instructions ?? DEFAULT_INSTRUCTIONS,
    model: provider.id
  };
  return async (prompt) => {
    // Each invocation is one extraction call, not the lifetime of this reusable adapter. There is
    // no local retry. Provider continuations share this scope and replacement errors retain its
    // veto. A caller retrying the SAME call must retain its outer replay scope; distinct passes,
    // chunks and documents must not inherit a completed call's attempts through this closure.
    const gatewayReplay = createOneKeyGatewayReplayScope();
    return gatewayReplay.run(async () => {
      if (isOneKeyReplayForbidden(undefined)) {
        throw gatewayReplay.failure(new Error("MEMORY_EXTRACTION_REPLAY_FORBIDDEN"));
      }
      try {
        const response = await generateViaStream(provider, {
          agent,
          messages: [{ role: "user", content: prompt }],
          tools: [],
          modalities: ["text"],
          ...(options.signal !== undefined ? { signal: options.signal } : {}), ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
          ...(options.maxOutputTokens !== undefined ? { maxOutputTokens: options.maxOutputTokens } : {})
        }, { stream: spendBudgetLedgerForProvider(provider) === undefined });
        return replyText(response.content);
      } catch (error) {
        throw gatewayReplay.failure(error);
      }
    });
  };
}

/** The single-call model stage (`modelStage` option of `extractMemoryCascade`) backed by `provider`. */
export function modelStageFromProvider(
  provider: ModelProvider,
  options: MemoryExtractionProviderOptions = {}
): MemoryExtractionModelStage {
  return createModelExtractionStage({
    id: options.id ?? provider.id,
    complete: memoryExtractionCompletionFromProvider(provider, options),
    ...(options.maxEntities !== undefined ? { maxEntities: options.maxEntities } : {})
  });
}

/** The three model passes (`passes` option of `extractMemoryCascade`) backed by `provider`. */
export function modelCascadePassesFromProvider(
  provider: ModelProvider,
  options: MemoryExtractionProviderOptions = {}
): MemoryExtractionPasses {
  return createModelCascadePasses({
    id: options.id ?? provider.id,
    complete: memoryExtractionCompletionFromProvider(provider, options)
  });
}

/**
 * Opt-in fact port using the same tool-free completion adapter. The host supplies a provider whose
 * budget it has already authorized; this factory never chooses a provider or enables paid calls.
 * At most one completion per bounded window, with a concrete cap (default 1024, maximum 2048).
 */
export function conversationFactWriterFromProvider(
  provider: ModelProvider,
  options: Pick<MemoryExtractionProviderOptions, "instructions" | "maxOutputTokens"> = {}
): ConversationFactWriter {
  const maxOutputTokens = options.maxOutputTokens ?? 1024;
  if (!Number.isSafeInteger(maxOutputTokens) || maxOutputTokens < 1 || maxOutputTokens > 2048) {
    throw new RangeError("Fact maxOutputTokens must be an integer from 1 to 2048.");
  }
  return createConversationFactWriter({ complete: async (prompt, signal) => {
    if (signal.aborted) return '{"facts":[]}';
    const complete = memoryExtractionCompletionFromProvider(provider, { ...options, maxOutputTokens, signal });
    return complete(prompt);
  } });
}

function replyText(content: string | ContentPart[]): string {
  if (typeof content === "string") return content;
  return content.map((part) => (part.type === "text" ? part.text : "")).join("");
}

// Imported last (imports are hoisted) so the cited line numbers above are unchanged.
import { spendBudgetLedgerForProvider } from "./spend-budget.js";
import { generateViaStream } from "./streaming.js";

// ---- the opt-in fact-resolve extractor, declared at the end so that no line above moves ----

import { createModelFactResolveExtractor, type FactResolveExtractor } from "@omega/memory/machinery";

export interface MemoryExtractionProviderOptions {
  /** Sampling temperature forwarded to the model request when specified. */
  readonly temperature?: number;
}

/**
 * Opt-in assembly-time fact-resolution extractor backed by an Omega {@link ModelProvider}.
 * Defaults to deterministic temperature `0` and bounded output (`maxOutputTokens` default 512,
 * maximum 2048). Disclosed as a memory-side call via `model: options.model ?? provider.id`.
 */
export function factResolveExtractorFromProvider(
  provider: ModelProvider,
  options: Pick<MemoryExtractionProviderOptions, "instructions" | "maxOutputTokens" | "temperature"> & {
    readonly model?: string;
  } = {}
): FactResolveExtractor {
  const maxOutputTokens = options.maxOutputTokens ?? 512;
  if (!Number.isSafeInteger(maxOutputTokens) || maxOutputTokens < 1 || maxOutputTokens > 2048) {
    throw new RangeError("Fact resolve maxOutputTokens must be an integer from 1 to 2048.");
  }
  const temperature = options.temperature ?? 0;
  return createModelFactResolveExtractor({
    model: options.model ?? provider.id,
    complete: async (prompt, signal) => {
      if (signal?.aborted) return '{"claims":[]}';
      const complete = memoryExtractionCompletionFromProvider(provider, {
        ...options,
        maxOutputTokens,
        temperature,
        ...(signal === undefined ? {} : { signal })
      });
      return complete(prompt);
    }
  });
}
