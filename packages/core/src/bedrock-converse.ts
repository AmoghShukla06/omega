/**
 * bedrock-converse.ts — maps Omega requests to the Amazon Bedrock Converse request body. Answers are
 * folded back by `bedrock-converse-answer.ts`; the transport (signing, HTTP, event-stream framing)
 * lives in `bedrock-provider.ts`.
 *
 * Converse rules this mapping keeps, each of which Bedrock answers with a 400 when broken:
 *   - roles alternate, so consecutive tool results (and a user turn after them) share ONE `user` message;
 *   - text blocks are never blank, so an assistant turn that only calls tools carries no text block;
 *   - `toolConfig` is present whenever the history holds `toolUse`/`toolResult` blocks. Converse has no
 *     "none" tool choice, so `toolChoice: "none"` keeps the tools and sends no choice (the runtime's
 *     final-answer guard stops new calls), and a request that declares no tools turns the tool
 *     history into text;
 *   - tool names match `[a-zA-Z0-9_-]{1,64}`: other characters become `_`, and calls map back.
 */

import { toolWireNameMaps, withToolWireNotices, type AliasRules, type ToolWireNameMaps } from "./tool-wire-aliases.js";
import { composeProviderText, providerContentText, providerMessageText, providerExcludedText } from "./provider-secret-mask.js"; import type {
  BinaryPart,
  ContentPart,
  JsonObject,
  JsonValue,
  Message,
  ModelRequest
} from "./types.js";
import { namedToolChoiceName } from "./named-tool-choice.js";
import { rejectParallelToolCalls } from "./parallel-tool-calls.js";
import { promptCacheBreakpoints } from "./prompt-cache.js";
import { ownField } from "./own-fields.js";

/** The model family a Bedrock model id belongs to, read from its id. */
export type BedrockModelFamily = "anthropic" | "meta" | "mistral" | "amazon-nova" | "other";

/** What Converse supports for one model, as far as its id tells. */
export interface BedrockModelTraits {
  readonly family: BedrockModelFamily;
  /** Whether ConverseStream accepts tools for the model. Meta Llama and Mistral answer tool turns only through Converse. */
  readonly streamingToolUse: boolean;
  /** Whether the model takes a `system` field. Mistral 7B Instruct and Mixtral 8x7B do not; their system text leads the first user turn. */
  readonly systemPrompt: boolean;
}

/**
 * Reads the family of a model id, a cross-region inference profile id (`us.`, `eu.`, `apac.`,
 * `global.` …) or an ARN whose last segment is one of those. Anything else is `other`.
 */
export function bedrockModelTraits(modelId: string): BedrockModelTraits {
  const id = bareModelId(modelId);
  const family: BedrockModelFamily = id.startsWith("anthropic.") ? "anthropic"
    : id.startsWith("meta.") ? "meta"
      : id.startsWith("mistral.") ? "mistral"
        : id.startsWith("amazon.nova") ? "amazon-nova"
          : "other";
  return {
    family,
    streamingToolUse: family !== "meta" && family !== "mistral",
    systemPrompt: !/^mistral\.(?:mistral-7b-instruct|mixtral-8x7b-instruct)/.test(id)
  };
}

/** The model id without an ARN prefix or a cross-region inference profile prefix, in lower case. */
function bareModelId(modelId: string): string {
  let id = modelId.trim().toLowerCase();
  if (id.startsWith("arn:")) id = id.slice(id.lastIndexOf("/") + 1);
  return id.replace(/^(?:us|eu|apac|us-gov|global|jp|au|ca|ap)\./, "");
}

/**
 * What Bedrock prompt caching takes for a model: `"claude"` (up to four cache points; system, tools and
 * messages), `"nova"` (system and user messages, five-minute entries only), `"unknown"` (an application
 * inference profile ARN, whose model the id does not name) or `"none"` (the model has no cache points).
 */
export type BedrockPromptCacheSupport = "claude" | "nova" | "unknown" | "none";

const CLAUDE_CACHE_PREFIXES = [
  "opus-4", "sonnet-4", "haiku-4", "opus-5", "sonnet-5", "haiku-5", "fable-5", "mythos-5",
  "3-7-sonnet", "3-5-haiku", "3-5-sonnet-20241022"
] as const;
const NOVA_CACHE_PREFIXES = ["amazon.nova-micro", "amazon.nova-lite", "amazon.nova-pro", "amazon.nova-2-lite"] as const;
/** Claude models whose cache points take the five-minute default only: Bedrock refuses a `ttl` on them. */
const CLAUDE_FIVE_MINUTE_PREFIXES = ["3-5-haiku", "3-5-sonnet", "3-7-sonnet", "opus-4-20", "opus-4-1", "sonnet-4-20"] as const;

/** Whether a model takes `ttl: "1h"` on its cache points: the Claude models from Opus, Sonnet and Haiku 4.5 on. */
export function bedrockPromptCacheOneHour(modelId: string): boolean {
  if (bedrockPromptCacheSupport(modelId) !== "claude") return false;
  const rest = bareModelId(modelId).slice("anthropic.claude-".length);
  return !CLAUDE_FIVE_MINUTE_PREFIXES.some((prefix) => rest.startsWith(prefix));
}

/** Reads {@link BedrockPromptCacheSupport} from a model id, an inference profile id or an ARN. */
export function bedrockPromptCacheSupport(modelId: string): BedrockPromptCacheSupport {
  const id = bareModelId(modelId);
  if (id.startsWith("anthropic.claude-")) {
    const rest = id.slice("anthropic.claude-".length);
    return CLAUDE_CACHE_PREFIXES.some((prefix) => rest.startsWith(prefix)) ? "claude" : "none";
  }
  if (NOVA_CACHE_PREFIXES.some((prefix) => id.startsWith(prefix))) return "nova";
  return modelId.trim().toLowerCase().startsWith("arn:") && bedrockModelTraits(modelId).family === "other" ? "unknown" : "none";
}

type CacheBreakpoint = "system" | "tools" | "lastMessage";
const ALL_BREAKPOINTS: readonly CacheBreakpoint[] = ["system", "tools", "lastMessage"];

export const bedrockToolAliasRules: AliasRules = {
  sanitize: sanitizeToolName,
  suffix: (base, index) => {
    const suffix = `_${index}`;
    return base.slice(0, Math.min(60, 64 - suffix.length)) + suffix;
  }
};

/** Collision-safe tool-name maps: Omega name to Converse name and back. */
export function bedrockToolNameMaps(
  tools: ReadonlyArray<{ readonly name: string }> | undefined, providerId = "", commit = false
): ToolWireNameMaps {
  return toolWireNameMaps(`bedrock:${providerId}`, tools, bedrockToolAliasRules, commit);
}

export interface BedrockConverseBodyOptions {
  readonly providerId: string;
  readonly traits: BedrockModelTraits;
  /** The output cap sent when the request sets no smaller one. */
  readonly maxTokens?: number;
  readonly additionalModelRequestFields?: JsonObject;
  /**
   * Prompt caching: `true` marks every request, `false` none, and absent marks a request that holds an assistant
   * turn or offers tools. Explicit `request.promptCache.breakpoints` replace this default.
   */
  readonly promptCaching?: boolean;
  /** The lifetime of every cache point: `"1h"` is sent as `ttl`, `"5m"` (Bedrock's default) and unset send none. */
  readonly promptCacheTtl?: "5m" | "1h";
  /** What the model takes (see {@link bedrockPromptCacheSupport}). Absent is `"none"`: no cache point is sent. */
  readonly promptCacheSupport?: BedrockPromptCacheSupport;
  /** The `guardrailConfig` to send; absent sends none. */
  readonly guardrailConfig?: JsonObject;
}

/**
 * A Converse `cachePoint` block. Bedrock caches the prompt up to it; the five-minute lifetime is the default and is not sent.
 * Only the models that support prompt caching accept one, and the others answer a ValidationException.
 */
function cachePoint(ttl: "5m" | "1h" | undefined): JsonObject {
  return { cachePoint: { type: "default", ...(ttl === "1h" ? { ttl } : {}) } };
}

/** The cache points a request carries: the agent's off switch, then the request's own list, then the provider default. */
function cacheBreakpoints(request: ModelRequest, options: BedrockConverseBodyOptions): readonly CacheBreakpoint[] {
  const support = options.promptCacheSupport ?? "none";
  if (support === "none") return [];
  const requested = promptCacheBreakpoints(request);
  const agent = Object.hasOwn(request, "agent") ? ownField(request, "agent") : undefined;
  if (agent !== undefined && agent !== null && ownField(agent, "promptCaching") === false) return [];
  if (requested !== undefined) return requested;
  if (options.promptCaching === false) return [];
  if (options.promptCaching === true) return ALL_BREAKPOINTS;
  if (support === "unknown") return [];
  return request.messages.some((message) => message.role === "assistant") || (request.tools?.length ?? 0) > 0 ? ALL_BREAKPOINTS : [];
}

/** Appends `point` to the last message, or on Nova to the last user message that holds no tool result. */
function markLastMessage(messages: ConverseMessage[], point: JsonObject, nova: boolean): void {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (nova && (message.role !== "user" || message.content.some((block) => "toolResult" in block))) continue;
    messages[index] = { ...message, content: [...message.content, point] };
    return;
  }
}

/** The Converse request body for `request` (the model id goes in the URL, not the body). */
export function bedrockConverseBody(request: ModelRequest, options: BedrockConverseBodyOptions, names = bedrockToolNameMaps(request.tools, options.providerId)): JsonObject {
  rejectParallelToolCalls(request, options.providerId);
  const declared = request.tools ?? [];
  request = withToolWireNotices(request, names.forward);
  const toolHistory = request.messages.some((message) => message.role === "tool" || (message.toolCalls?.length ?? 0) > 0);
  if (request.toolChoice === "required" && declared.length === 0) {
    throw new Error(`Model provider ${options.providerId} cannot honor toolChoice "required" without a declared tool.`);
  }
  const { system, messages } = converseMessages(request.messages, names.forward, declared.length > 0);
  if (!options.traits.systemPrompt && system.length > 0) {
    const first = messages.find((message) => message.role === "user");
    if (first !== undefined) first.content.unshift({ text: composeProviderText(request, system, "\n\n") });
  }
  const breakpoints = cacheBreakpoints(request, options);
  const nova = options.promptCacheSupport === "nova";
  const point = cachePoint(options.promptCacheTtl);
  if (breakpoints.includes("lastMessage")) markLastMessage(messages, point, nova);
  const inferenceConfig: JsonObject = {};
  const maxTokens = outputCap(request.maxOutputTokens, options.maxTokens, options.providerId);
  if (maxTokens !== undefined) inferenceConfig.maxTokens = maxTokens;
  const additional = options.additionalModelRequestFields;
  const anthropicThinking = options.traits.family === "anthropic" && isObject(additional?.thinking)
    && additional.thinking.type !== "disabled";
  // Anthropic fixes the temperature while thinking is on and refuses one that is sent.
  if (request.temperature !== undefined && !anthropicThinking) inferenceConfig.temperature = request.temperature;
  const sendTools = declared.length > 0 && (request.toolChoice !== "none" || toolHistory);
  // Bedrock Runtime ToolChoice is a union of `auto`, `any` and `tool` (SpecificToolChoice `{ name }`); a named choice
  // uses the same wire name as its toolSpec.
  const namedTool = namedToolChoiceName(request, options.providerId);
  // Anthropic rejects a forced tool (`any` or `tool`) with manual (budget_tokens) extended thinking, on Bedrock as on
  // the Messages API; adaptive thinking allows both. Other families are not checked here.
  const anthropicBudgetThinking = options.traits.family === "anthropic" && isObject(additional?.thinking) && additional.thinking.type === "enabled";
  if (anthropicBudgetThinking && namedTool !== undefined) {
    throw new Error(
      `Model provider ${options.providerId} cannot honor named toolChoice ${JSON.stringify(namedTool)} while Anthropic extended thinking ` +
      `uses budget_tokens: Anthropic rejects a forced tool with manual thinking.`
    );
  }
  if (anthropicBudgetThinking && request.toolChoice === "required") {
    throw new Error(
      `Model provider ${options.providerId} cannot honor toolChoice "required" while Anthropic extended thinking ` +
      `uses budget_tokens: Anthropic rejects a forced tool with manual thinking.`
    );
  }
  const toolChoice = namedTool !== undefined
    ? { tool: { name: names.forward.get(namedTool)! } }
    : request.toolChoice === "auto" ? { auto: {} } : request.toolChoice === "required" ? { any: {} } : undefined;
  if (namedTool === undefined && request.toolChoice !== undefined && (typeof request.toolChoice !== "string" || !["auto", "none", "required"].includes(request.toolChoice))) {
    throw new Error(`Model provider ${options.providerId} does not support toolChoice ${JSON.stringify(request.toolChoice)}.`);
  }
  const toolSpecs: JsonObject[] = declared.map((tool) => ({
    toolSpec: {
      name: names.forward.get(tool.name)!,
      ...(tool.description.length > 0 ? { description: tool.description } : {}),
      inputSchema: { json: tool.inputSchema }
    }
  }));
  if (breakpoints.includes("tools") && !nova) toolSpecs.push(point);
  return {
    messages: messages as unknown as JsonValue[],
    ...(options.traits.systemPrompt && system.length > 0 ? { system: [{ text: composeProviderText(request, system, "\n\n") }, ...(breakpoints.includes("system") ? [point] : [])] } : {}),
    ...(Object.keys(inferenceConfig).length > 0 ? { inferenceConfig } : {}),
    ...(sendTools
      ? {
          toolConfig: {
            tools: toolSpecs,
            ...(toolChoice !== undefined && request.toolChoice !== "none" ? { toolChoice } : {})
          }
        }
      : {}),
    ...(additional !== undefined && Object.keys(additional).length > 0 ? { additionalModelRequestFields: additional } : {}),
    ...(options.guardrailConfig !== undefined ? { guardrailConfig: options.guardrailConfig } : {})
  };
}

interface ConverseMessage {
  readonly role: "user" | "assistant";
  readonly content: JsonObject[];
}

function converseMessages(
  messages: readonly Message[],
  forward: ReadonlyMap<string, string>,
  toolsDeclared: boolean
): { system: ReturnType<typeof providerMessageText>[]; messages: ConverseMessage[] } {
  const system: ReturnType<typeof providerMessageText>[] = [];
  const out: ConverseMessage[] = [];
  const push = (role: "user" | "assistant", blocks: JsonObject[]): void => {
    if (blocks.length === 0) return;
    const last = out[out.length - 1];
    if (last !== undefined && last.role === role) last.content.push(...blocks);
    else out.push({ role, content: blocks });
  };
  let documents = 0;
  const parts = (content: string | ContentPart[]): JsonObject[] =>
    typeof content === "string" ? textBlocks(content) : content.flatMap((part) => contentBlock(part, () => (documents += 1)));
  for (const message of messages) {
    if (message.role === "system" || message.role === "developer") {
      const text = plainText(message.content);
      if (text.text.length > 0 && !placeKeptTurnHint(message, out, text)) system.push(text);
    } else if (message.role === "tool") {
      const id = message.toolCallId ?? message.name ?? "tool";
      push("user", toolsDeclared
        ? [{ toolResult: { toolUseId: id, content: toolResultContent(message.content, parts) } }]
        : textBlocks(composeProviderText(message, ["Result of tool call ", providerExcludedText(id), ": ", plainText(message.content)])));
    } else if (message.role === "assistant") {
      const calls = message.toolCalls ?? [];
      const blocks: JsonObject[] = toolsDeclared ? calls.flatMap((call) => reasoningBlocks(call.providerMetadata)) : [];
      blocks.push(...parts(message.content));
      for (const call of calls) {
        blocks.push(toolsDeclared
          ? { toolUse: { toolUseId: call.id, name: forward.get(call.name) ?? sanitizeToolName(call.name), input: call.arguments ?? {} } }
          : { text: `Called tool ${call.name} (call ${call.id}) with ${JSON.stringify(call.arguments ?? {})}` });
      }
      push("assistant", blocks);
    } else {
      push("user", parts(message.content));
    }
  }
  return { system, messages: out };
}

function toolResultContent(content: string | ContentPart[], parts: (content: ContentPart[]) => JsonObject[]): JsonObject[] {
  const blocks = typeof content === "string" ? textBlocks(content) : parts(content);
  return blocks.length > 0 ? blocks : [{ text: "(empty)" }];
}

function textBlocks(text: string): JsonObject[] {
  return text.trim().length > 0 ? [{ text }] : [];
}

const IMAGE_FORMATS: Readonly<Record<string, string>> = {
  "image/png": "png", "image/jpeg": "jpeg", "image/jpg": "jpeg", "image/gif": "gif", "image/webp": "webp"
};
const DOCUMENT_FORMATS: Readonly<Record<string, string>> = {
  "application/pdf": "pdf",
  "text/csv": "csv",
  "application/msword": "doc",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "application/vnd.ms-excel": "xls",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "text/html": "html",
  "text/plain": "txt",
  "text/markdown": "md"
};

function contentBlock(part: ContentPart, nextDocument: () => number): JsonObject[] {
  if (part.type === "text") return textBlocks(part.text);
  if (part.type === "event") return textBlocks(composeProviderText(part, [providerContentText(part)]));
  refuseProviderFileReference("Bedrock Converse", part);
  if (part.type === "image") {
    const format = IMAGE_FORMATS[part.mimeType?.toLowerCase() ?? ""] ?? sniffImageFormat(part.data);
    if (format === undefined) {
      throw new Error(`Bedrock Converse takes png, jpeg, gif or webp images, not ${part.mimeType ?? "an image with no mimeType"}.`);
    }
    return [{ image: { format, source: binarySource(part, "image") } }];
  }
  if (part.type === "file") {
    const format = DOCUMENT_FORMATS[part.mimeType?.toLowerCase() ?? ""];
    if (format === undefined) {
      throw new Error(
        `Bedrock Converse takes pdf, csv, doc, docx, xls, xlsx, html, txt or md documents, not ${part.mimeType ?? "a file with no mimeType"}.`
      );
    }
    return [{ document: { format, name: documentName(part, nextDocument()), source: binarySource(part, "document") } }];
  }
  return textBlocks(composeProviderText(part, [providerContentText(part)]));
}

function binarySource(part: BinaryPart, kind: string): JsonObject {
  if (part.data !== undefined) return { bytes: part.data };
  if (part.url?.startsWith("s3://")) return { s3Location: { uri: part.url } };
  throw new Error(`Bedrock Converse takes an ${kind} as bytes (data) or an s3:// location, not ${part.url ?? "an empty part"}.`);
}

/** Converse document names allow letters, digits, single spaces, hyphens, parentheses and brackets, and must differ. */
function documentName(part: BinaryPart, index: number): string {
  const named = part.metadata?.name ?? part.metadata?.filename;
  const base = typeof named === "string"
    ? named.replace(/\.[A-Za-z0-9]+$/, "").replace(/[^A-Za-z0-9\s()[\]-]/g, "-").replace(/\s+/g, " ").trim()
    : "";
  return composeProviderText(part, [`${base.length > 0 ? base.slice(0, 180) : "document"} (${index})`]);
}

function sniffImageFormat(data: string | undefined): string | undefined {
  if (data === undefined) return undefined;
  if (data.startsWith("iVBOR")) return "png";
  if (data.startsWith("/9j/")) return "jpeg";
  if (data.startsWith("R0lGOD")) return "gif";
  if (data.startsWith("UklGR")) return "webp";
  return undefined;
}

function reasoningBlocks(metadata: JsonValue | undefined): JsonObject[] {
  const bedrock = isObject(metadata) && isObject(metadata.bedrock) ? metadata.bedrock : undefined;
  const reasoning = bedrock !== undefined && Array.isArray(bedrock.reasoning) ? bedrock.reasoning : [];
  return reasoning.filter(isObject).map((block) => ({ reasoningContent: block }));
}

function plainText(content: string | ContentPart[]): ReturnType<typeof providerMessageText> {
  // Keep schema-key provenance until the final system or tool-history composition.
  // The shared fragment builder retains the historical event and media renderings.
  // No leaf-local mask can certify a later join of these pieces.
  // This temporary role does not establish a masking context; the caller supplies
  // the bound request/message to composeProviderText at the final composition.
  return providerMessageText({ role: "tool", content });
}

function outputCap(requestCap: number | undefined, configured: number | undefined, providerId: string): number | undefined {
  const caps = [requestCap, configured].filter((cap): cap is number => cap !== undefined);
  for (const cap of caps) {
    if (!Number.isSafeInteger(cap) || cap <= 0) {
      throw new RangeError(`Model provider ${providerId} maxOutputTokens must be a positive safe integer.`);
    }
  }
  return caps.length > 0 ? Math.min(...caps) : undefined;
}

function sanitizeToolName(name: string): string {
  const cleaned = name.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);
  return cleaned.length > 0 ? cleaned : "tool";
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { refuseProviderFileReference } from "./provider-file-reference.js";

// Declared last so the lines above keep their numbers (docs cite them).
const SYSTEM_REMINDER_OPEN = "<system-reminder>\n";
const SYSTEM_REMINDER_CLOSE = "\n</system-reminder>";

/**
 * Places a turn hint the runtime kept in the transcript (`metadata.omegaTurnHint`, set on a route that declares
 * `keepsTurnHints`) where it was shown: a `<system-reminder>` text block at the end of the user turn it follows, after
 * that turn's text or tool results. The `system` field and the history then stay the same from one request to the next,
 * so the cached prefix holds. Returns `false`, and the caller adds the text to `system` as before, for any other system
 * message, and for a kept hint that no user turn precedes (a text block may not come before a turn's tool results).
 */
function placeKeptTurnHint(message: Message, out: ConverseMessage[], text: ReturnType<typeof providerMessageText>): boolean {
  const metadata = ownField(message, "metadata");
  if (metadata === undefined || metadata === null || ownField(metadata, "omegaTurnHint") !== true) return false;
  const last = out[out.length - 1];
  if (last === undefined || last.role !== "user") return false;
  last.content.push({ text: composeProviderText(message, [SYSTEM_REMINDER_OPEN, text, SYSTEM_REMINDER_CLOSE]) });
  return true;
}
