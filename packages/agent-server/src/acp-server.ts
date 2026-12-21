/**
 * Omega Agent Client Protocol (ACP) Server — JSON-RPC 2.0 over stdio.
 *
 * Implements the Agent Client Protocol lifecycle so Zed, Neovim, JetBrains, Emacs,
 * and VS Code / Cursor can drive Omega sessions natively over stdin/stdout:
 *   - `initialize`
 *   - `session/new` / `session/load` / `session/set_mode`
 *   - `session/fork` / `session/rewind`
 *   - `session/prompt` (with streaming `session/update` text, thoughts, tool calls, and diff notifications)
 *   - bidirectional `session/request_permission` (server -> client request with AbortSignal support)
 *   - `session/cancel` (immediate cooperative cancellation via AbortController)
 *   - `shutdown`
 *
 * Supports both newline-delimited JSON-RPC 2.0 (NDJSON, ACP default) and LSP-style
 * `Content-Length` framing transparently.
 */

import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  ChatCompletionsCompatibleProvider,
  createProviderFromModel,
  type AgentSpec,
  type ContentPart,
  type Message,
  type ModelProvider,
  type ModelRequest
} from "@omega/core";

export const ACP_PROTOCOL_VERSION = 1;
export const ACP_MAX_FRAME_BYTES = 4 * 1024 * 1024; // 4 MiB hard cap
const ACP_MAX_HEADER_BYTES = 8 * 1024;

export const ACP_ERROR_CODES = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
  NOT_INITIALIZED: -32000,
  SESSION_NOT_FOUND: -32001,
  PERMISSION_DENIED: -32002,
  REQUEST_CANCELLED: -32003
} as const;

export type JsonRpcId = string | number;

export interface JsonRpcRequest {
  readonly jsonrpc: "2.0";
  readonly id?: JsonRpcId;
  readonly method: string;
  readonly params?: Record<string, unknown>;
}

export interface JsonRpcErrorObject {
  readonly code: number;
  readonly message: string;
  readonly data?: unknown;
}

export interface JsonRpcResponse {
  readonly jsonrpc: "2.0";
  readonly id: JsonRpcId | null;
  readonly result?: unknown;
  readonly error?: JsonRpcErrorObject;
}

export type AcpSessionMode = "default" | "auto-edit" | "plan" | "read-only";

export type AcpStopReason = "end_turn" | "max_tokens" | "refusal" | "cancelled" | "error";

export type AcpPromptBlock =
  | { readonly type: "text"; readonly text: string }
  | {
      readonly type: "resource";
      readonly resource: { readonly uri: string; readonly text?: string; readonly mimeType?: string };
    }
  | { readonly type: "resource_link"; readonly uri: string; readonly name?: string; readonly mimeType?: string }
  | { readonly type: "image"; readonly data: string; readonly mimeType: string };

export interface AcpDiffContent {
  readonly type: "diff";
  readonly path: string;
  readonly oldText: string | null;
  readonly newText: string;
}

export interface AcpTextContent {
  readonly type: "content";
  readonly content: { readonly type: "text"; readonly text: string };
}

export type AcpToolCallContent = AcpDiffContent | AcpTextContent;

export interface AcpToolLocation {
  readonly path: string;
  readonly line?: number;
}

export type AcpSessionUpdate =
  | {
      readonly sessionUpdate: "agent_message_chunk";
      readonly content: { readonly type: "text"; readonly text: string };
    }
  | {
      readonly sessionUpdate: "agent_thought_chunk";
      readonly content: { readonly type: "text"; readonly text: string };
    }
  | {
      readonly sessionUpdate: "plan";
      readonly entries: ReadonlyArray<{
        readonly content: string;
        readonly priority: "high" | "medium" | "low";
        readonly status: "pending" | "in_progress" | "completed";
      }>;
    }
  | {
      readonly sessionUpdate: "tool_call";
      readonly toolCallId: string;
      readonly title: string;
      readonly kind: "read" | "edit" | "delete" | "execute" | "search" | "think" | "other";
      readonly status: "pending" | "in_progress";
      readonly rawInput?: Record<string, unknown>;
      readonly locations?: readonly AcpToolLocation[];
    }
  | {
      readonly sessionUpdate: "tool_call_update";
      readonly toolCallId: string;
      readonly status: "in_progress" | "completed" | "failed";
      readonly title?: string;
      readonly content?: readonly AcpToolCallContent[];
      readonly rawOutput?: unknown;
      readonly locations?: readonly AcpToolLocation[];
    }
  | {
      readonly sessionUpdate: "current_mode_update";
      readonly currentModeId: AcpSessionMode;
    };

export interface AcpPermissionOption {
  readonly optionId: string;
  readonly name: string;
  readonly kind: "allow_once" | "allow_always" | "reject_once" | "reject_always";
}

export interface AcpPermissionRequest {
  readonly toolCallId: string;
  readonly title: string;
  readonly kind?: "edit" | "delete" | "execute" | "other";
  readonly rawInput?: Record<string, unknown>;
  readonly options?: readonly AcpPermissionOption[];
}

export type AcpPermissionOutcome =
  | { readonly outcome: "selected"; readonly optionId: string }
  | { readonly outcome: "cancelled" };

/** One user or assistant turn kept in an ACP session's history. */
export interface AcpSessionTurn {
  readonly role: "user" | "assistant";
  text: string;
  readonly timestamp: string;
}

export interface AcpSessionRecord {
  readonly sessionId: string;
  readonly cwd: string;
  mode: AcpSessionMode;
  readonly mcpServers: ReadonlyArray<Record<string, unknown>>;
  readonly history: AcpSessionTurn[];
  readonly createdAt: string;
  readonly forkedFrom?: string;
}

export interface AcpPromptContext {
  readonly session: AcpSessionRecord;
  readonly prompt: readonly AcpPromptBlock[];
  readonly signal: AbortSignal;
  emitUpdate(update: AcpSessionUpdate): void;
  requestPermission(request: AcpPermissionRequest): Promise<AcpPermissionOutcome>;
}

export interface AcpPromptResult {
  readonly stopReason: AcpStopReason;
  readonly usage?: {
    readonly inputTokens?: number;
    readonly outputTokens?: number;
  };
}

export interface AcpAgentBackend {
  runPrompt(ctx: AcpPromptContext): Promise<AcpPromptResult>;
}

export interface AcpServerOptions {
  readonly input: Readable;
  readonly output: Writable;
  readonly stderr?: Writable;
  readonly backend?: AcpAgentBackend;
  readonly serverName?: string;
  readonly serverVersion?: string;
  readonly framing?: "ndjson" | "content-length";
  readonly permissionTimeoutMs?: number;
  readonly maxFrameBytes?: number;
}

interface PendingClientRequest {
  readonly resolve: (result: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly timer?: ReturnType<typeof setTimeout>;
}

const DEFAULT_PERMISSION_OPTIONS: readonly AcpPermissionOption[] = [
  { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
  { optionId: "allow_always", name: "Always allow in session", kind: "allow_always" },
  { optionId: "reject_once", name: "Reject", kind: "reject_once" }
];

const VALID_MODES: ReadonlySet<string> = new Set(["default", "auto-edit", "plan", "read-only"]);

export function extractPromptText(blocks: readonly AcpPromptBlock[]): string {
  const parts: string[] = [];
  for (const block of blocks) {
    if (block.type === "text") {
      parts.push(block.text);
    } else if (block.type === "resource") {
      const header = `[context: ${block.resource.uri}]`;
      parts.push(block.resource.text !== undefined ? `${header}\n${block.resource.text}` : header);
    } else if (block.type === "resource_link") {
      parts.push(`[link: ${block.name ?? block.uri} (${block.uri})]`);
    } else if (block.type === "image") {
      parts.push(`[image: ${block.mimeType}]`);
    }
  }
  return parts.join("\n\n").trim();
}

/**
 * Stands in for a turn with no text (a reply cancelled before its first chunk, a text-less reply, or a
 * missing turn between two of the same role): providers such as Anthropic and Gemini reject an empty
 * message, which would fail every later prompt in the session.
 */
const EMPTY_TURN_TEXT: Readonly<Record<AcpSessionTurn["role"], string>> = {
  user: "[no message]",
  assistant: "[no response]"
};

function normalizeAcpHistory(history: readonly AcpSessionTurn[]): AcpSessionTurn[] {
  const normalized: AcpSessionTurn[] = [];
  let expectedRole: AcpSessionTurn["role"] = "user";
  for (const turn of history) {
    if (turn.role !== expectedRole) {
      normalized.push({ role: expectedRole, text: EMPTY_TURN_TEXT[expectedRole], timestamp: turn.timestamp });
    }
    const text = turn.text.trim().length > 0 ? turn.text : EMPTY_TURN_TEXT[turn.role];
    normalized.push({ role: turn.role, text, timestamp: turn.timestamp });
    expectedRole = turn.role === "user" ? "assistant" : "user";
  }
  return normalized;
}

function parseRewindCount(value: unknown): number | undefined {
  if (value === undefined) return 1;
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value > 0 ? value : undefined;
  }
  if (typeof value === "string" && /^\d+$/u.test(value)) {
    const count = Number(value);
    return Number.isSafeInteger(count) && count > 0 ? count : undefined;
  }
  return undefined;
}

function parsePromptCommand(text: string): "fork" | { readonly kind: "rewind"; readonly count: number } | undefined {
  const match = /^(\/fork|\/rewind|\/checkpoint)(?:\s+(.*))?$/u.exec(text);
  if (!match) return undefined;
  const command = match[1];
  const argument = match[2]?.trim();
  if (command === "/fork") return argument === undefined || argument.length === 0 ? "fork" : undefined;
  return { kind: "rewind", count: parseRewindCount(argument) ?? 0 };
}

function createForkedSession(session: AcpSessionRecord): AcpSessionRecord {
  return {
    sessionId: `acp_${randomUUID()}`,
    cwd: session.cwd,
    mode: session.mode,
    mcpServers: session.mcpServers.map((server) => ({ ...server })),
    history: session.history.map((turn) => ({ ...turn })),
    createdAt: new Date().toISOString(),
    forkedFrom: session.sessionId
  };
}

/** What a rewind removed from an ACP session and how many messages remain. */
export interface AcpRewindResult {
  readonly removedTurns: number;
  readonly removedMessages: number;
  readonly remainingMessages: number;
}

function rewindSession(session: AcpSessionRecord, turnsToRemove: number): AcpRewindResult {
  const before = session.history.length;
  let removedTurns = 0;
  while (removedTurns < turnsToRemove) {
    let userIndex = -1;
    for (let index = session.history.length - 1; index >= 0; index -= 1) {
      if (session.history[index]?.role === "user") {
        userIndex = index;
        break;
      }
    }
    if (userIndex < 0) break;
    session.history.splice(userIndex);
    removedTurns += 1;
  }
  return {
    removedTurns,
    removedMessages: before - session.history.length,
    remainingMessages: session.history.length
  };
}

interface ActiveAcpPrompt {
  readonly session: AcpSessionRecord;
  readonly controller: AbortController;
  readonly userTurn: AcpSessionTurn;
  readonly assistantChunks: string[];
  assistantTurn?: AcpSessionTurn;
}

function settlePromptTurn(active: ActiveAcpPrompt): void {
  const text = active.assistantChunks.join("");
  if (active.assistantTurn !== undefined) {
    const assistantIndex = active.session.history.indexOf(active.assistantTurn);
    if (assistantIndex >= 0) active.assistantTurn.text = text;
    return;
  }
  const userIndex = active.session.history.indexOf(active.userTurn);
  if (userIndex < 0) return;
  const assistantTurn: AcpSessionTurn = {
    role: "assistant",
    text,
    timestamp: new Date().toISOString()
  };
  active.session.history.splice(userIndex + 1, 0, assistantTurn);
  active.assistantTurn = assistantTurn;
}

export interface OmegaAcpBackendOptions {
  readonly provider?: ModelProvider;
  readonly model?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly fetch?: typeof fetch;
  readonly systemPrompt?: string;
}

interface StoredConnectCred {
  readonly apiKey?: string;
  readonly accessToken?: string;
  readonly token?: string;
  readonly baseUrl?: string;
}

function readConnectStoreCredentials(env: Readonly<Record<string, string | undefined>>): Record<string, StoredConnectCred> {
  const home = env["OMEGA_HOME"]?.trim() || env["HOME"]?.trim() || os.homedir();
  const candidates = [
    path.join(home, ".omega", "connect.json"),
    path.join(home, "connect.json")
  ];
  for (const filePath of candidates) {
    try {
      if (!existsSync(filePath)) continue;
      const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const creds = (parsed as Record<string, unknown>)["credentials"];
        if (creds && typeof creds === "object" && !Array.isArray(creds)) {
          return creds as Record<string, StoredConnectCred>;
        }
      }
    } catch {
      // ignore unreadable or malformed connect store
    }
  }
  return {};
}

function pickNonEmpty(...values: Array<string | undefined>): string | undefined {
  for (const v of values) {
    if (typeof v === "string" && v.trim().length > 0) return v.trim();
  }
  return undefined;
}

function normalizeBaseUrl(raw: string): string {
  return raw.trim().replace(/\/+$/u, "");
}

/**
 * Resolve a real {@link ModelProvider} from explicit options, environment variables
 * (`OMEGA_MODEL_BASE_URL` + `OMEGA_MODEL_API_KEY`, `OPENAI_BASE_URL` + `OPENAI_API_KEY`,
 * `OMEGA_MODEL`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, `OPENROUTER_API_KEY`,
 * `GROQ_API_KEY`, `OMEGA_API_KEY`), or `~/.omega/connect.json`.
 */
export function resolveOmegaAcpProvider(options: OmegaAcpBackendOptions = {}): ModelProvider {
  if (options.provider) return options.provider;
  const env = options.env ?? process.env;
  const stored = readConnectStoreCredentials(env);
  const storedKey = (vendor: string): string | undefined => {
    const entry = stored[vendor];
    if (!entry || typeof entry !== "object") return undefined;
    return pickNonEmpty(entry.apiKey, entry.accessToken, entry.token);
  };

  const explicitBackendRaw = pickNonEmpty(env["OMEGA_ACP_BACKEND"], env["OMEGA_BACKEND"])?.toLowerCase();
  const explicitBackend = explicitBackendRaw === "google" ? "gemini" : explicitBackendRaw;
  const explicitModel = pickNonEmpty(options.model, env["OMEGA_ACP_MODEL"], env["OMEGA_MODEL"]);

  // 1. Custom OpenAI-compatible gateway / proxy via OMEGA_MODEL_BASE_URL
  const customBaseUrl = pickNonEmpty(env["OMEGA_MODEL_BASE_URL"]);
  const customApiKey = pickNonEmpty(env["OMEGA_MODEL_API_KEY"], env["OPENAI_API_KEY"], storedKey("openai"));
  if (customBaseUrl && customApiKey) {
    const modelName = explicitModel?.includes(":") ? explicitModel.split(":").slice(1).join(":") : (explicitModel ?? "gpt-4o-mini");
    return new ChatCompletionsCompatibleProvider({
      id: `omega-acp:${modelName}`,
      baseUrl: normalizeBaseUrl(customBaseUrl),
      apiKey: customApiKey,
      model: modelName,
      ...(options.fetch ? { fetch: options.fetch } : {})
    });
  }

  // 2. OpenAI with explicit OPENAI_BASE_URL (enterprise proxies, LiteLLM, vLLM, local relays)
  const openAiBaseUrl = pickNonEmpty(env["OPENAI_BASE_URL"]);
  const openAiKey = pickNonEmpty(env["OPENAI_API_KEY"], storedKey("openai"));
  if (
    openAiBaseUrl &&
    openAiKey &&
    (explicitBackend === undefined || explicitBackend === "openai") &&
    (!explicitModel || explicitModel.startsWith("openai:") || !explicitModel.includes(":"))
  ) {
    const modelName = explicitModel?.startsWith("openai:")
      ? explicitModel.slice("openai:".length)
      : (explicitModel ?? "gpt-4o-mini");
    return new ChatCompletionsCompatibleProvider({
      id: `openai:${modelName}`,
      baseUrl: normalizeBaseUrl(openAiBaseUrl),
      apiKey: openAiKey,
      model: modelName,
      ...(options.fetch ? { fetch: options.fetch } : {})
    });
  }

  // 3. Explicit vendor:model or inferred vendor from env / connect.json
  const providerCandidates: Array<{ readonly spec: string; readonly apiKey?: string }> = [];
  const defaultModelForBackend = (backend: string): string => {
    switch (backend) {
      case "anthropic":
      case "claude":
        return "claude-sonnet-4-6";
      case "gemini":
        return "gemini-3.5-flash-lite";
      case "openrouter":
        return "anthropic/claude-sonnet-4";
      case "groq":
        return "llama-3.3-70b-versatile";
      case "openai":
      default:
        return "gpt-4o-mini";
    }
  };
  if (explicitModel || (explicitBackend !== undefined && explicitBackend !== "gateway")) {
    const vendorPrefix = explicitBackend !== undefined && explicitBackend !== "gateway" ? explicitBackend : "openai";
    const spec = explicitModel
      ? (explicitModel.includes(":") ? explicitModel : `${vendorPrefix}:${explicitModel}`)
      : `${vendorPrefix}:${defaultModelForBackend(vendorPrefix)}`;
    const vendor = spec.slice(0, spec.indexOf(":")).toLowerCase();
    const keyFromStore = storedKey(vendor);
    providerCandidates.push({
      spec,
      ...(keyFromStore !== undefined ? { apiKey: keyFromStore } : {})
    });
  } else {
    const anthropicKey = pickNonEmpty(env["ANTHROPIC_API_KEY"], storedKey("anthropic"));
    if (anthropicKey) providerCandidates.push({ spec: "anthropic:claude-sonnet-4-6", apiKey: anthropicKey });
    if (openAiKey) providerCandidates.push({ spec: "openai:gpt-4o-mini", apiKey: openAiKey });
    const geminiKey = pickNonEmpty(env["GEMINI_API_KEY"], env["GOOGLE_API_KEY"], storedKey("gemini"), storedKey("google"));
    if (geminiKey) providerCandidates.push({ spec: "gemini:gemini-3.5-flash-lite", apiKey: geminiKey });
    const openRouterKey = pickNonEmpty(env["OPENROUTER_API_KEY"], storedKey("openrouter"));
    if (openRouterKey) providerCandidates.push({ spec: "openrouter:anthropic/claude-sonnet-4", apiKey: openRouterKey });
    const groqKey = pickNonEmpty(env["GROQ_API_KEY"], storedKey("groq"));
    if (groqKey) providerCandidates.push({ spec: "groq:llama-3.3-70b-versatile", apiKey: groqKey });
    const oneKey = pickNonEmpty(env["OMEGA_API_KEY"], env["OMEGA_GATEWAY_API_KEY"], storedKey("omega"));
    if (oneKey) providerCandidates.push({ spec: "openai:gpt-4o-mini" });
  }

  const mergedEnv: Record<string, string | undefined> = { ...env };
  const candidate = providerCandidates[0];
  if (candidate) {
    return createProviderFromModel(candidate.spec, {
      env: mergedEnv,
      ...(candidate.apiKey !== undefined ? { apiKey: candidate.apiKey } : {}),
      ...(options.fetch ? { fetch: options.fetch } : {})
    });
  }

  throw new Error(
    "No Omega model provider configured for ACP. Run `omega login` or set OPENAI_API_KEY, ANTHROPIC_API_KEY, GEMINI_API_KEY, or OMEGA_MODEL_BASE_URL + OMEGA_MODEL_API_KEY (or pass --echo-test for offline stub testing)."
  );
}

function contentToText(content: string | readonly ContentPart[] | undefined): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (part && typeof part === "object" && "text" in part && typeof part.text === "string" ? part.text : ""))
    .join("");
}

/**
 * Real Omega agent ACP backend backed by a configured {@link ModelProvider}.
 * Streams real assistant text and thought/reasoning deltas back over `session/update`,
 * preserves multi-turn session history, and honors `AbortSignal` cancellation.
 */
export function createOmegaAcpBackend(options: OmegaAcpBackendOptions = {}): AcpAgentBackend {
  let cachedProvider: ModelProvider | undefined = options.provider;
  const getProvider = (): ModelProvider => {
    if (!cachedProvider) {
      cachedProvider = resolveOmegaAcpProvider(options);
    }
    return cachedProvider;
  };

  return {
    async runPrompt(ctx: AcpPromptContext): Promise<AcpPromptResult> {
      if (ctx.signal.aborted) {
        return { stopReason: "cancelled" };
      }

      const provider = getProvider();
      const systemPrompt =
        options.systemPrompt ??
        `You are Omega, an expert AI software engineering assistant operating via ACP in workspace "${ctx.session.cwd}" (mode: ${ctx.session.mode}). Provide concise, accurate, actionable responses.`;

      const messages: Message[] = [{ role: "system", content: systemPrompt }];
      const history = normalizeAcpHistory(ctx.session.history);
      if (history.length === 0) {
        messages.push({ role: "user", content: extractPromptText(ctx.prompt) });
      } else {
        for (const turn of history) {
          messages.push({ role: turn.role, content: turn.text });
        }
      }

      const acpAgentSpec: AgentSpec = {
        id: "omega-acp-agent",
        name: "Omega ACP Agent",
        model: provider.id,
        instructions: systemPrompt,
        tools: [],
        modalities: ["text"]
      };

      const request: ModelRequest = {
        agent: acpAgentSpec,
        messages,
        tools: [],
        modalities: ["text"],
        signal: ctx.signal
      };

      let inputTokens: number | undefined;
      let outputTokens: number | undefined;

      if (typeof provider.stream === "function") {
        let sawAnyText = false;
        for await (const event of provider.stream(request)) {
          if (ctx.signal.aborted) {
            return { stopReason: "cancelled" };
          }
          if (event.kind === "model.stream.delta") {
            const deltaText = contentToText(event.content);
            if (deltaText.length > 0) {
              sawAnyText = true;
              ctx.emitUpdate({
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: deltaText }
              });
            }
          } else if (event.kind === "model.stream.reasoning") {
            const reasonText = contentToText(event.content);
            if (reasonText.length > 0) {
              ctx.emitUpdate({
                sessionUpdate: "agent_thought_chunk",
                content: { type: "text", text: reasonText }
              });
            }
          } else if (event.kind === "model.stream.failed") {
            throw new Error(event.error ?? "ACP model stream failed");
          } else if (event.kind === "model.stream.completed" && event.response) {
            const finalResp = event.response;
            if (!sawAnyText) {
              const fallbackText = contentToText(finalResp.content);
              if (fallbackText.length > 0) {
                ctx.emitUpdate({
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: fallbackText }
                });
              }
            }
            if (finalResp.usage) {
              inputTokens = finalResp.usage.inputTokens;
              outputTokens = finalResp.usage.outputTokens;
            }
          }
        }
      } else {
        const response = await provider.generate(request);
        if (ctx.signal.aborted) {
          return { stopReason: "cancelled" };
        }
        const text = contentToText(response.content);
        if (text.length > 0) {
          ctx.emitUpdate({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text }
          });
        }
        if (response.usage) {
          inputTokens = response.usage.inputTokens;
          outputTokens = response.usage.outputTokens;
        }
      }

      return {
        stopReason: ctx.signal.aborted ? "cancelled" : "end_turn",
        ...(inputTokens !== undefined || outputTokens !== undefined
          ? {
              usage: {
                ...(inputTokens !== undefined ? { inputTokens } : {}),
                ...(outputTokens !== undefined ? { outputTokens } : {})
              }
            }
          : {})
      };
    }
  };
}

/**
 * Default deterministic echo ACP backend used for offline unit tests or when `--echo-test` is requested.
 */
export function createDefaultAcpBackend(): AcpAgentBackend {
  return {
    async runPrompt(ctx: AcpPromptContext): Promise<AcpPromptResult> {
      const promptText = extractPromptText(ctx.prompt);
      if (ctx.signal.aborted) {
        return { stopReason: "cancelled" };
      }

      ctx.emitUpdate({
        sessionUpdate: "agent_thought_chunk",
        content: {
          type: "text",
          text: `Processing request in ${ctx.session.cwd} (mode: ${ctx.session.mode}).`
        }
      });

      if (ctx.signal.aborted) {
        return { stopReason: "cancelled" };
      }

      const reply =
        promptText.length === 0
          ? "Ready. Provide a prompt or attach workspace files to begin."
          : `Omega ACP session (${ctx.session.mode}) received: ${promptText}`;

      ctx.emitUpdate({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: reply }
      });

      return {
        stopReason: ctx.signal.aborted ? "cancelled" : "end_turn",
        usage: {
          inputTokens: Math.max(1, Math.ceil(promptText.length / 4)),
          outputTokens: Math.max(1, Math.ceil(reply.length / 4))
        }
      };
    }
  };
}

/**
 * Full JSON-RPC 2.0 ACP Server over arbitrary Readable/Writable streams (typically stdio).
 */
export class AcpServer {
  private readonly input: Readable;
  private readonly output: Writable;
  private readonly stderr: Writable | undefined;
  private readonly backend: AcpAgentBackend;
  private readonly serverName: string;
  private readonly serverVersion: string;
  private readonly framing: "ndjson" | "content-length";
  private readonly permissionTimeoutMs: number;
  private readonly maxFrameBytes: number;

  private initialized = false;
  private closed = false;
  private readonly sessions = new Map<string, AcpSessionRecord>();
  private readonly activePrompts = new Map<string, ActiveAcpPrompt>();
  private readonly pendingClientRequests = new Map<JsonRpcId, PendingClientRequest>();
  private nextServerRequestId = 1;
  private buffer = Buffer.alloc(0);

  private readonly onDataBound: (chunk: Buffer | string) => void;
  private readonly onEndBound: () => void;
  private readonly onOutputErrorBound: (err: NodeJS.ErrnoException) => void;

  constructor(options: AcpServerOptions) {
    this.input = options.input;
    this.output = options.output;
    this.stderr = options.stderr;
    this.backend = options.backend ?? createDefaultAcpBackend();
    this.serverName = options.serverName ?? "omega-acp";
    this.serverVersion = options.serverVersion ?? "0.1.0";
    this.framing = options.framing ?? "ndjson";
    this.permissionTimeoutMs = options.permissionTimeoutMs ?? 120_000;
    this.maxFrameBytes = Math.max(1024, Math.min(options.maxFrameBytes ?? ACP_MAX_FRAME_BYTES, ACP_MAX_FRAME_BYTES));

    this.onDataBound = (chunk: Buffer | string) => {
      if (this.closed) return;
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      this.buffer = Buffer.concat([this.buffer, buf]);
      this.drainBuffer();
    };
    this.onEndBound = () => {
      this.close();
    };
    this.onOutputErrorBound = (_err: NodeJS.ErrnoException) => {
      this.close();
    };
  }

  /** Begin reading JSON-RPC 2.0 frames from `input`. */
  start(): void {
    this.output.on("error", this.onOutputErrorBound);
    this.output.on("close", this.onEndBound);
    this.input.on("data", this.onDataBound);
    this.input.on("end", this.onEndBound);
    this.input.on("close", this.onEndBound);
  }

  /** Gracefully stop the server, cancelling all active prompts and pending permission calls. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.input.off("data", this.onDataBound);
    this.input.off("end", this.onEndBound);
    this.input.off("close", this.onEndBound);
    this.output.off("close", this.onEndBound);
    this.buffer = Buffer.alloc(0);

    // Pause and unref input so Node exits cleanly after `shutdown` even while stdin stays open.
    try {
      this.input.pause?.();
      (this.input as unknown as { unref?: () => void }).unref?.();
    } catch {
      // ignore streams without pause/unref
    }

    for (const active of this.activePrompts.values()) {
      active.controller.abort(new Error("ACP server closed"));
      settlePromptTurn(active);
    }
    this.activePrompts.clear();

    for (const [id, pending] of this.pendingClientRequests.entries()) {
      if (pending.timer !== undefined) clearTimeout(pending.timer);
      pending.reject(new Error("ACP server closed before client response"));
      this.pendingClientRequests.delete(id);
    }
  }

  /** Returns active session metadata (useful for diagnostics and tests). */
  getSession(sessionId: string): AcpSessionRecord | undefined {
    return this.sessions.get(sessionId);
  }

  private writeMessage(payload: Record<string, unknown>): void {
    if (this.closed || this.output.destroyed || this.output.writableEnded) return;
    const json = JSON.stringify(payload);
    const wire =
      this.framing === "content-length"
        ? `Content-Length: ${Buffer.byteLength(json, "utf8")}\r\n\r\n${json}`
        : `${json}\n`;
    try {
      this.output.write(wire, (err) => {
        if (err) {
          this.close();
        }
      });
    } catch {
      this.close();
    }
  }

  private sendResponse(id: JsonRpcId | null, result: unknown): void {
    this.writeMessage({ jsonrpc: "2.0", id, result });
  }

  private sendError(id: JsonRpcId | null, code: number, message: string, data?: unknown): void {
    this.writeMessage({
      jsonrpc: "2.0",
      id,
      error: data !== undefined ? { code, message, data } : { code, message }
    });
  }

  private sendNotification(method: string, params: Record<string, unknown>): void {
    this.writeMessage({ jsonrpc: "2.0", method, params });
  }

  private sendClientRequest(
    method: string,
    params: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<unknown> {
    if (signal?.aborted) {
      return Promise.reject(new Error("Request aborted"));
    }
    const id = `srv-${this.nextServerRequestId++}`;
    return new Promise<unknown>((resolve, reject) => {
      const onAbort = () => {
        const entry = this.pendingClientRequests.get(id);
        if (entry !== undefined) {
          if (entry.timer !== undefined) clearTimeout(entry.timer);
          this.pendingClientRequests.delete(id);
        }
        reject(new Error("Permission request cancelled"));
      };

      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        this.pendingClientRequests.delete(id);
        reject(new Error(`Client request ${method} timed out after ${this.permissionTimeoutMs}ms`));
      }, this.permissionTimeoutMs);
      timer.unref?.();

      signal?.addEventListener("abort", onAbort, { once: true });

      this.pendingClientRequests.set(id, {
        resolve: (value) => {
          signal?.removeEventListener("abort", onAbort);
          clearTimeout(timer);
          resolve(value);
        },
        reject: (err) => {
          signal?.removeEventListener("abort", onAbort);
          clearTimeout(timer);
          reject(err);
        },
        timer
      });

      this.writeMessage({ jsonrpc: "2.0", id, method, params });
    });
  }

  private drainBuffer(): void {
    while (this.buffer.length > 0) {
      // Skip leading blank lines / whitespace between frames
      let start = 0;
      while (
        start < this.buffer.length &&
        (this.buffer[start] === 0x0a || this.buffer[start] === 0x0d || this.buffer[start] === 0x20 || this.buffer[start] === 0x09)
      ) {
        start += 1;
      }
      if (start > 0) {
        this.buffer = this.buffer.subarray(start);
        if (this.buffer.length === 0) return;
      }

      // Auto-detect LSP Content-Length framing vs NDJSON
      const headPreview = this.buffer.subarray(0, Math.min(32, this.buffer.length)).toString("ascii");
      if (/^Content-Length:/i.test(headPreview)) {
        const headerEnd = this.buffer.indexOf("\r\n\r\n");
        if (headerEnd === -1) {
          if (this.buffer.length > ACP_MAX_HEADER_BYTES) {
            this.sendError(
              null,
              ACP_ERROR_CODES.INVALID_REQUEST,
              `Content-Length header exceeds maximum size of ${ACP_MAX_HEADER_BYTES} bytes`
            );
            this.buffer = Buffer.alloc(0);
            this.close();
          }
          return;
        }
        if (headerEnd > ACP_MAX_HEADER_BYTES) {
          this.sendError(
            null,
            ACP_ERROR_CODES.INVALID_REQUEST,
            `Content-Length header exceeds maximum size of ${ACP_MAX_HEADER_BYTES} bytes`
          );
          this.buffer = Buffer.alloc(0);
          this.close();
          return;
        }
        const headerStr = this.buffer.subarray(0, headerEnd).toString("ascii");
        const match = /Content-Length:\s*(\d+)/i.exec(headerStr);
        if (!match) {
          this.buffer = this.buffer.subarray(headerEnd + 4);
          this.sendError(null, ACP_ERROR_CODES.PARSE_ERROR, "Malformed Content-Length header");
          continue;
        }
        const rawLenStr = match[1]!;
        const contentLength = Number.parseInt(rawLenStr, 10);
        if (
          rawLenStr.length > 12 ||
          !Number.isSafeInteger(contentLength) ||
          contentLength < 0 ||
          contentLength > this.maxFrameBytes
        ) {
          this.sendError(
            null,
            ACP_ERROR_CODES.INVALID_REQUEST,
            `Content-Length ${rawLenStr} exceeds maximum frame size of ${this.maxFrameBytes} bytes`
          );
          this.buffer = Buffer.alloc(0);
          this.close();
          return;
        }
        const bodyStart = headerEnd + 4;
        if (this.buffer.length < bodyStart + contentLength) return;
        const frameText = this.buffer.subarray(bodyStart, bodyStart + contentLength).toString("utf8");
        this.buffer = this.buffer.subarray(bodyStart + contentLength);
        this.handleRawMessage(frameText);
        continue;
      }

      const newlineIdx = this.buffer.indexOf(0x0a);
      if (newlineIdx === -1) {
        if (this.buffer.length > this.maxFrameBytes) {
          this.sendError(
            null,
            ACP_ERROR_CODES.INVALID_REQUEST,
            `Frame exceeds maximum size of ${this.maxFrameBytes} bytes`
          );
          this.buffer = Buffer.alloc(0);
          this.close();
        }
        return;
      }
      if (newlineIdx > this.maxFrameBytes) {
        this.sendError(
          null,
          ACP_ERROR_CODES.INVALID_REQUEST,
          `Frame exceeds maximum size of ${this.maxFrameBytes} bytes`
        );
        this.buffer = Buffer.alloc(0);
        this.close();
        return;
      }
      const line = this.buffer.subarray(0, newlineIdx).toString("utf8").trim();
      this.buffer = this.buffer.subarray(newlineIdx + 1);
      if (line.length > 0) {
        this.handleRawMessage(line);
      }
    }
  }

  private handleRawMessage(raw: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      this.sendError(null, ACP_ERROR_CODES.PARSE_ERROR, "Invalid JSON");
      return;
    }

    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      this.sendError(null, ACP_ERROR_CODES.INVALID_REQUEST, "JSON-RPC message must be an object");
      return;
    }

    const msg = parsed as Record<string, unknown>;
    if (msg["jsonrpc"] !== "2.0") {
      const id = isValidRpcId(msg["id"]) ? msg["id"] : null;
      this.sendError(id, ACP_ERROR_CODES.INVALID_REQUEST, "Missing or invalid jsonrpc version (expected \"2.0\")");
      return;
    }

    // Response from client to one of our server->client requests (e.g. session/request_permission).
    // Only treat as a response when `result` or `error` is present or it matches a pending server request;
    // otherwise fall through so malformed requests like `{"jsonrpc":"2.0","id":42}` receive `-32600`.
    const isClientResponse = "result" in msg || "error" in msg;
    if (
      typeof msg["method"] !== "string" &&
      isValidRpcId(msg["id"]) &&
      (isClientResponse || this.pendingClientRequests.has(msg["id"]))
    ) {
      const pending = this.pendingClientRequests.get(msg["id"]);
      if (pending !== undefined) {
        this.pendingClientRequests.delete(msg["id"]);
        if (msg["error"] && typeof msg["error"] === "object") {
          const errObj = msg["error"] as { message?: unknown };
          pending.reject(new Error(typeof errObj.message === "string" ? errObj.message : "Client returned JSON-RPC error"));
        } else {
          pending.resolve(msg["result"]);
        }
      }
      return;
    }

    if (typeof msg["method"] !== "string" || msg["method"].length === 0) {
      const id = isValidRpcId(msg["id"]) ? msg["id"] : null;
      this.sendError(id, ACP_ERROR_CODES.INVALID_REQUEST, "Missing method");
      return;
    }

    const id = isValidRpcId(msg["id"]) ? msg["id"] : undefined;
    if (msg["params"] !== undefined) {
      if (typeof msg["params"] !== "object" || msg["params"] === null || Array.isArray(msg["params"])) {
        if (id !== undefined) {
          this.sendError(id, ACP_ERROR_CODES.INVALID_PARAMS, "JSON-RPC 'params' must be an object");
        }
        return;
      }
    }
    const params = (msg["params"] as Record<string, unknown> | undefined) ?? {};

    void this.dispatch({ jsonrpc: "2.0", ...(id !== undefined ? { id } : {}), method: msg["method"], params }).catch(
      (err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        this.stderr?.write(`[omega-acp] unhandled dispatch error: ${message}\n`);
        if (id !== undefined) {
          this.sendError(id, ACP_ERROR_CODES.INTERNAL_ERROR, message);
        }
      }
    );
  }

  private async dispatch(req: JsonRpcRequest): Promise<void> {
    const { id, method, params = {} } = req;

    if (method === "initialize") {
      this.initialized = true;
      const requestedVersion = params["protocolVersion"];
      const protocolVersion =
        typeof requestedVersion === "number" || typeof requestedVersion === "string"
          ? requestedVersion
          : ACP_PROTOCOL_VERSION;
      if (id !== undefined) {
        this.sendResponse(id, {
          protocolVersion,
          agentInfo: {
            name: this.serverName,
            title: "Omega Agent",
            version: this.serverVersion
          },
          agentCapabilities: {
            loadSession: true,
            promptCapabilities: {
              image: true,
              audio: false,
              embeddedContext: true
            },
            mcpCapabilities: {
              http: true,
              sse: true
            }
          },
          authMethods: []
        });
      }
      return;
    }

    if (method === "shutdown") {
      if (id !== undefined) {
        this.sendResponse(id, null);
      }
      this.close();
      return;
    }

    if (!this.initialized) {
      if (id !== undefined) {
        this.sendError(id, ACP_ERROR_CODES.NOT_INITIALIZED, "Server must be initialized before calling " + method);
      }
      return;
    }

    if (method === "session/new") {
      const cwd = typeof params["cwd"] === "string" && params["cwd"].trim().length > 0 ? params["cwd"].trim() : process.cwd();
      const mcpServers = Array.isArray(params["mcpServers"])
        ? (params["mcpServers"].filter((s): s is Record<string, unknown> => typeof s === "object" && s !== null))
        : [];
      let requestedMode: AcpSessionMode = "default";
      if (params["mode"] !== undefined) {
        if (typeof params["mode"] !== "string" || !VALID_MODES.has(params["mode"])) {
          if (id !== undefined) {
            this.sendError(id, ACP_ERROR_CODES.INVALID_PARAMS, `Unsupported mode: ${String(params["mode"])}`);
          }
          return;
        }
        requestedMode = params["mode"] as AcpSessionMode;
      }
      const sessionId = `acp_${randomUUID()}`;
      const record: AcpSessionRecord = {
        sessionId,
        cwd,
        mode: requestedMode,
        mcpServers,
        history: [],
        createdAt: new Date().toISOString()
      };
      this.sessions.set(sessionId, record);
      if (id !== undefined) {
        this.sendResponse(id, {
          sessionId,
          modes: {
            currentModeId: record.mode,
            availableModes: [
              { id: "default", name: "Default", description: "Ask before risky edits or shell commands" },
              { id: "auto-edit", name: "Auto Edit", description: "Automatically apply workspace file edits" },
              { id: "plan", name: "Plan", description: "Analyze and plan changes without mutating files" },
              { id: "read-only", name: "Read Only", description: "Inspect code without editing or running commands" }
            ]
          }
        });
      }
      return;
    }

    if (method === "session/fork") {
      const sessionId = Object.hasOwn(params, "sessionId") && typeof params["sessionId"] === "string" ? params["sessionId"] : "";
      const session = this.sessions.get(sessionId);
      if (!session) {
        if (id !== undefined) {
          this.sendError(id, ACP_ERROR_CODES.SESSION_NOT_FOUND, `Unknown sessionId: ${sessionId}`);
        }
        return;
      }
      const fork = createForkedSession(session);
      this.sessions.set(fork.sessionId, fork);
      if (id !== undefined) {
        this.sendResponse(id, {
          sessionId: fork.sessionId,
          forkedFrom: session.sessionId,
          modes: { currentModeId: fork.mode }
        });
      }
      return;
    }

    if (method === "session/rewind" || method === "session/checkpoint") {
      const sessionId = Object.hasOwn(params, "sessionId") && typeof params["sessionId"] === "string" ? params["sessionId"] : "";
      const session = this.sessions.get(sessionId);
      if (!session) {
        if (id !== undefined) {
          this.sendError(id, ACP_ERROR_CODES.SESSION_NOT_FOUND, `Unknown sessionId: ${sessionId}`);
        }
        return;
      }
      const count = parseRewindCount(params["turns"] ?? params["count"]);
      if (count === undefined) {
        if (id !== undefined) {
          this.sendError(id, ACP_ERROR_CODES.INVALID_PARAMS, "session/rewind requires a positive integer 'turns'");
        }
        return;
      }
      const active = this.activePrompts.get(sessionId);
      if (active !== undefined) {
        active.controller.abort(new Error("Rewound by client via session/rewind"));
        settlePromptTurn(active);
        this.activePrompts.delete(sessionId);
      }
      const result = rewindSession(session, count);
      if (id !== undefined) {
        this.sendResponse(id, { sessionId, ...result });
      }
      return;
    }

    if (method === "session/load") {
      const sessionId = typeof params["sessionId"] === "string" ? params["sessionId"] : "";
      const session = this.sessions.get(sessionId);
      if (!session) {
        if (id !== undefined) {
          this.sendError(id, ACP_ERROR_CODES.SESSION_NOT_FOUND, `Unknown sessionId: ${sessionId}`);
        }
        return;
      }
      for (const turn of session.history) {
        if (turn.role === "assistant") {
          this.sendNotification("session/update", {
            sessionId: session.sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: turn.text }
            }
          });
        }
      }
      if (id !== undefined) {
        this.sendResponse(id, {
          sessionId: session.sessionId,
          modes: { currentModeId: session.mode }
        });
      }
      return;
    }

    if (method === "session/set_mode") {
      const sessionId = typeof params["sessionId"] === "string" ? params["sessionId"] : "";
      const modeId = typeof params["modeId"] === "string" ? params["modeId"] : "";
      const session = this.sessions.get(sessionId);
      if (!session) {
        if (id !== undefined) {
          this.sendError(id, ACP_ERROR_CODES.SESSION_NOT_FOUND, `Unknown sessionId: ${sessionId}`);
        }
        return;
      }
      if (!VALID_MODES.has(modeId)) {
        if (id !== undefined) {
          this.sendError(id, ACP_ERROR_CODES.INVALID_PARAMS, `Unsupported modeId: ${modeId}`);
        }
        return;
      }
      session.mode = modeId as AcpSessionMode;
      this.sendNotification("session/update", {
        sessionId: session.sessionId,
        update: { sessionUpdate: "current_mode_update", currentModeId: session.mode }
      });
      if (id !== undefined) {
        this.sendResponse(id, { modeId: session.mode });
      }
      return;
    }

    if (method === "session/cancel") {
      const sessionId = typeof params["sessionId"] === "string" ? params["sessionId"] : "";
      const active = this.activePrompts.get(sessionId);
      if (active !== undefined) {
        active.controller.abort(new Error("Cancelled by client via session/cancel"));
        settlePromptTurn(active);
      }
      if (id !== undefined) {
        this.sendResponse(id, { cancelled: active !== undefined });
      }
      return;
    }

    if (method === "session/prompt") {
      const sessionId = typeof params["sessionId"] === "string" ? params["sessionId"] : "";
      const session = this.sessions.get(sessionId);
      if (!session) {
        if (id !== undefined) {
          this.sendError(id, ACP_ERROR_CODES.SESSION_NOT_FOUND, `Unknown sessionId: ${sessionId}`);
        }
        return;
      }
      const rawPrompt = params["prompt"];
      if (!Array.isArray(rawPrompt)) {
        if (id !== undefined) {
          this.sendError(id, ACP_ERROR_CODES.INVALID_PARAMS, "session/prompt requires a 'prompt' array of content blocks");
        }
        return;
      }
      const prompt = normalizePromptBlocks(rawPrompt);
      if (prompt === undefined) {
        if (id !== undefined) {
          this.sendError(id, ACP_ERROR_CODES.INVALID_PARAMS, "session/prompt contains malformed content blocks");
        }
        return;
      }

      const userText = extractPromptText(prompt);
      if (userText.length === 0) {
        if (id !== undefined) {
          this.sendError(id, ACP_ERROR_CODES.INVALID_PARAMS, "session/prompt must contain text or an attachment");
        }
        return;
      }

      const promptCommand = parsePromptCommand(userText);
      if (promptCommand === "fork") {
        const fork = createForkedSession(session);
        this.sessions.set(fork.sessionId, fork);
        if (id !== undefined) {
          this.sendResponse(id, {
            stopReason: "end_turn",
            sessionId: fork.sessionId,
            forkedFrom: session.sessionId
          });
        }
        return;
      }
      if (promptCommand !== undefined) {
        if (promptCommand.count < 1) {
          if (id !== undefined) {
            this.sendError(id, ACP_ERROR_CODES.INVALID_PARAMS, "session/rewind requires a positive integer turn count");
          }
          return;
        }
        const active = this.activePrompts.get(sessionId);
        if (active !== undefined) {
          active.controller.abort(new Error("Rewound by client via session/rewind"));
          settlePromptTurn(active);
          this.activePrompts.delete(sessionId);
        }
        const result = rewindSession(session, promptCommand.count);
        if (id !== undefined) {
          this.sendResponse(id, { stopReason: "end_turn", sessionId, ...result });
        }
        return;
      }

      // Abort any stale turn for the same session before starting a new turn.
      const previous = this.activePrompts.get(sessionId);
      if (previous !== undefined) {
        previous.controller.abort(new Error("Superseded by newer session/prompt"));
        settlePromptTurn(previous);
        this.activePrompts.delete(sessionId);
      }

      const controller = new AbortController();
      const userTurn: AcpSessionTurn = { role: "user", text: userText, timestamp: new Date().toISOString() };
      session.history.push(userTurn);
      const active: ActiveAcpPrompt = {
        session,
        controller,
        userTurn,
        assistantChunks: []
      };
      this.activePrompts.set(sessionId, active);

      try {
        const result = await this.backend.runPrompt({
          session,
          prompt,
          signal: controller.signal,
          emitUpdate: (update) => {
            if (update.sessionUpdate === "agent_message_chunk") {
              active.assistantChunks.push(update.content.text);
            }
            this.sendNotification("session/update", {
              sessionId,
              update
            });
          },
          requestPermission: async (permReq) => {
            if (controller.signal.aborted) {
              return { outcome: "cancelled" };
            }
            try {
              const rawReply = await this.sendClientRequest(
                "session/request_permission",
                {
                  sessionId,
                  toolCall: {
                    toolCallId: permReq.toolCallId,
                    title: permReq.title,
                    ...(permReq.kind !== undefined ? { kind: permReq.kind } : {}),
                    ...(permReq.rawInput !== undefined ? { rawInput: permReq.rawInput } : {})
                  },
                  options: permReq.options ?? DEFAULT_PERMISSION_OPTIONS
                },
                controller.signal
              );
              return parsePermissionReply(rawReply);
            } catch {
              return { outcome: "cancelled" };
            }
          }
        });

        settlePromptTurn(active);

        if (id !== undefined) {
          this.sendResponse(id, {
            stopReason: controller.signal.aborted ? "cancelled" : result.stopReason,
            ...(result.usage !== undefined ? { usage: result.usage } : {})
          });
        }
      } catch (error: unknown) {
        settlePromptTurn(active);
        if (controller.signal.aborted) {
          if (id !== undefined) {
            this.sendResponse(id, { stopReason: "cancelled" });
          }
        } else if (id !== undefined) {
          this.sendError(
            id,
            ACP_ERROR_CODES.INTERNAL_ERROR,
            error instanceof Error ? error.message : String(error)
          );
        }
      } finally {
        if (this.activePrompts.get(sessionId) === active) {
          this.activePrompts.delete(sessionId);
        }
      }
      return;
    }

    if (id !== undefined) {
      this.sendError(id, ACP_ERROR_CODES.METHOD_NOT_FOUND, `Method not found: ${method}`);
    }
  }
}

function isValidRpcId(value: unknown): value is JsonRpcId {
  return typeof value === "string" || (typeof value === "number" && Number.isFinite(value));
}

function normalizePromptBlocks(raw: readonly unknown[]): AcpPromptBlock[] | undefined {
  const blocks: AcpPromptBlock[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) return undefined;
    const obj = item as Record<string, unknown>;
    if (obj["type"] === "text" && typeof obj["text"] === "string") {
      blocks.push({ type: "text", text: obj["text"] });
    } else if (
      obj["type"] === "resource" &&
      typeof obj["resource"] === "object" &&
      obj["resource"] !== null &&
      typeof (obj["resource"] as Record<string, unknown>)["uri"] === "string"
    ) {
      const res = obj["resource"] as Record<string, unknown>;
      blocks.push({
        type: "resource",
        resource: {
          uri: res["uri"] as string,
          ...(typeof res["text"] === "string" ? { text: res["text"] } : {}),
          ...(typeof res["mimeType"] === "string" ? { mimeType: res["mimeType"] } : {})
        }
      });
    } else if (obj["type"] === "resource_link" && typeof obj["uri"] === "string") {
      blocks.push({
        type: "resource_link",
        uri: obj["uri"],
        ...(typeof obj["name"] === "string" ? { name: obj["name"] } : {}),
        ...(typeof obj["mimeType"] === "string" ? { mimeType: obj["mimeType"] } : {})
      });
    } else if (
      obj["type"] === "image" &&
      typeof obj["data"] === "string" &&
      typeof obj["mimeType"] === "string"
    ) {
      blocks.push({ type: "image", data: obj["data"], mimeType: obj["mimeType"] });
    } else {
      return undefined;
    }
  }
  return blocks;
}

function parsePermissionReply(raw: unknown): AcpPermissionOutcome {
  if (typeof raw !== "object" || raw === null) {
    return { outcome: "cancelled" };
  }
  const obj = raw as Record<string, unknown>;
  const outcomeObj =
    typeof obj["outcome"] === "object" && obj["outcome"] !== null
      ? (obj["outcome"] as Record<string, unknown>)
      : obj;
  if (outcomeObj["outcome"] === "selected" && typeof outcomeObj["optionId"] === "string") {
    return { outcome: "selected", optionId: outcomeObj["optionId"] };
  }
  if (typeof obj["optionId"] === "string") {
    return { outcome: "selected", optionId: obj["optionId"] };
  }
  return { outcome: "cancelled" };
}

/** Convenience launcher for stdio ACP usage (`node dist/acp-server.js`). */
export function startStdioAcpServer(options: Omit<AcpServerOptions, "input" | "output" | "stderr"> = {}): AcpServer {
  const server = new AcpServer({
    input: process.stdin,
    output: process.stdout,
    stderr: process.stderr,
    ...options
  });
  process.stdout.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code === "EPIPE" || err.code === "ERR_STREAM_DESTROYED") {
      server.close();
      process.exitCode = 0;
    }
  });
  server.start();
  return server;
}

function isDirectAcpEntrypoint(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    if (import.meta.url === pathToFileURL(entry).href) return true;
    const selfPath = realpathSync(fileURLToPath(import.meta.url));
    const argvPath = realpathSync(path.resolve(entry));
    return selfPath === argvPath;
  } catch {
    return false;
  }
}

if (isDirectAcpEntrypoint()) {
  const useEchoTest =
    process.argv.includes("--echo-test") || process.env["OMEGA_ACP_ECHO_TEST"] === "1";
  startStdioAcpServer({
    backend: useEchoTest ? createDefaultAcpBackend() : createOmegaAcpBackend()
  });
}
