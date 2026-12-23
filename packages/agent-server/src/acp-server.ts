/**
 * Omega Agent Client Protocol (ACP) Server — JSON-RPC 2.0 over stdio.
 *
 * Implements the Agent Client Protocol lifecycle so Zed, Neovim, JetBrains, Emacs,
 * and VS Code / Cursor can drive Omega sessions natively over stdin/stdout:
 *   - `initialize`
 *   - `session/new` / `session/list` / `session/load` / `session/set_mode`
 *   - `session/prompt` (with streaming `session/update` text, thoughts, tool calls, and diff notifications)
 *   - bidirectional `session/request_permission` (server -> client request with AbortSignal support)
 *   - `session/cancel` (immediate cooperative cancellation via AbortController)
 *   - `shutdown`
 *
 * Supports both newline-delimited JSON-RPC 2.0 (NDJSON, ACP default) and LSP-style
 * `Content-Length` framing transparently.
 */

import { randomUUID } from "node:crypto";
import { Console } from "node:console";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  ChatCompletionsCompatibleProvider,
  createBaselineBashTools,
  createCorePersonalTools,
  LocalSandbox,
  createProviderFromModel,
  knownSecretValuesNow,
  redactSecretsInText,
  resolveOmegaVaultSecretPaths,
  SANDBOX_DEFAULT_HOME_SECRET_PATHS,
  ToolRegistry,
  type AgentSpec,
  type ContentPart,
  type JsonObject,
  matchGlob,
  normalizeSearchGlob,
  type JsonValue,
  type Message,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type Sandbox,
  type SandboxBoundedDirectoryListing,
  type SandboxDirectoryEntry,
  type ToolCall,
  type ToolDefinition,
  type ToolExecutionContext,
  type ToolResult,
} from "@omega/core"; import { createAcpImageGuard } from "./acp-image-guard.js";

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
  REQUEST_CANCELLED: -32003,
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

export type AcpSessionMode = "default" | "auto-edit" | "plan" | "read-only" | "full-access";

export type AcpStopReason = "end_turn" | "max_tokens" | "refusal" | "cancelled" | "error";

export type AcpPromptBlock =
  | { readonly type: "text"; readonly text: string }
  | {
      readonly type: "resource";
      readonly resource: {
        readonly uri: string;
        readonly text?: string;
        readonly mimeType?: string;
      };
    }
  | {
      readonly type: "resource_link";
      readonly uri: string;
      readonly name?: string;
      readonly mimeType?: string;
    }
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
      readonly sessionUpdate: "user_message_chunk";
      readonly content: { readonly type: "text"; readonly text: string };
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
  { readonly outcome: "selected"; readonly optionId: string } | { readonly outcome: "cancelled" };

export interface AcpSessionRecord {
  readonly sessionId: string;
  readonly cwd: string;
  mode: AcpSessionMode;
  readonly mcpServers: ReadonlyArray<Record<string, unknown>>;
  readonly history: Array<{
    readonly role: "user" | "assistant";
    readonly text: string;
    /** Structured user content is retained so ACP attachments can be re-sent on follow-up turns. */
    readonly content?: string | ContentPart[];
    readonly timestamp: string;
  }>;
  readonly createdAt: string;
  updatedAt: string;
}

/** One row of `session/list`: a session of this process or one stored by an earlier one. */
export interface AcpSessionSummary {
  readonly sessionId: string;
  readonly cwd: string;
  readonly title: string;
  readonly createdAt: string;
  readonly updatedAt: string;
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
  /**
   * Where sessions are kept (owner-only files) so a later server process, such as the one an editor
   * starts after a reload, can `session/load` and `session/list` them. Absent: sessions live only in
   * this process.
   */
  readonly sessionDir?: string;
}

/** The per-user directory `omega acp` keeps its sessions in: `$OMEGA_HOME/acp-sessions` or `~/.omega/acp-sessions`. */
export function defaultAcpSessionDirectory(env: NodeJS.ProcessEnv = process.env): string {
  const home = env["OMEGA_HOME"]?.trim();
  return path.join(
    home !== undefined && home.length > 0
      ? path.resolve(home)
      : path.join(env["HOME"]?.trim() || os.homedir(), ".omega"),
    "acp-sessions",
  );
}

/** `acp_` and a UUID: the only names a stored session file may have (checked without a RegExp method). */
function isAcpSessionId(value: string): boolean {
  return (
    value.length === 40 &&
    value.startsWith("acp_") &&
    Array.from(value.slice(4)).every((character) => "0123456789abcdef-".includes(character))
  );
}

/** A stored session, validated field by field; anything malformed is treated as absent. */
function storedAcpSession(file: string, sessionId: string): AcpSessionRecord | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    // A null-prototype copy: a field the file leaves out is absent, never inherited.
    const raw = Object.assign(Object.create(null) as Record<string, unknown>, parsed);
    const history = raw["history"];
    if (
      raw["sessionId"] !== sessionId ||
      typeof raw["cwd"] !== "string" ||
      typeof raw["mode"] !== "string" ||
      !VALID_MODES.has(raw["mode"]) ||
      typeof raw["createdAt"] !== "string" ||
      typeof raw["updatedAt"] !== "string" ||
      !Array.isArray(history)
    ) {
      return undefined;
    }
    const turns: AcpSessionRecord["history"] = [];
    for (const turn of history as unknown[]) {
      if (turn === null || typeof turn !== "object") return undefined;
      const { role, text, timestamp } = Object.assign(
        Object.create(null) as Record<string, unknown>,
        turn,
      );
      if (
        (role !== "user" && role !== "assistant") ||
        typeof text !== "string" ||
        typeof timestamp !== "string"
      )
        return undefined;
      turns.push({ role, text, timestamp });
    }
    return {
      sessionId,
      cwd: raw["cwd"],
      mode: raw["mode"] as AcpSessionMode,
      mcpServers: [],
      history: turns,
      createdAt: raw["createdAt"],
      updatedAt: raw["updatedAt"],
    };
  } catch {
    return undefined;
  }
}

interface PendingClientRequest {
  readonly resolve: (result: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly timer?: ReturnType<typeof setTimeout>;
}

const DEFAULT_PERMISSION_OPTIONS: readonly AcpPermissionOption[] = [
  { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
  { optionId: "allow_always", name: "Always allow in session", kind: "allow_always" },
  { optionId: "reject_once", name: "Reject", kind: "reject_once" },
];

const VALID_MODES: ReadonlySet<string> = new Set([
  "default",
  "auto-edit",
  "plan",
  "read-only",
  "full-access",
]);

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

/** Convert ACP prompt blocks to the multimodal content shape understood by model providers. */
export function promptBlocksToContent(blocks: readonly AcpPromptBlock[]): string | ContentPart[] {
  const textParts: string[] = [];
  const images: ContentPart[] = [];
  for (const block of blocks) {
    if (block.type === "text") {
      textParts.push(block.text);
    } else if (block.type === "resource") {
      const header = `[context: ${block.resource.uri}]`;
      textParts.push(
        block.resource.text !== undefined ? `${header}\n${block.resource.text}` : header,
      );
    } else if (block.type === "resource_link") {
      textParts.push(`[link: ${block.name ?? block.uri} (${block.uri})]`);
    } else {
      images.push({ type: "image", data: block.data, mimeType: block.mimeType });
    }
  }

  const text = textParts.join("\n\n").trim();
  if (images.length === 0) return text;
  return [...(text.length > 0 ? [{ type: "text", text } satisfies ContentPart] : []), ...images];
}

function contentHasImage(content: string | ContentPart[]): boolean {
  return Array.isArray(content) && content.some((part) => part.type === "image");
}

function withoutImages(content: string | ContentPart[]): string | ContentPart[] {
  if (typeof content === "string") return content;
  const remaining = content.filter((part) => part.type !== "image");
  return remaining.length > 0 ? remaining : "[image not sent to the model]"; // Providers refuse an empty message.
}

export interface OmegaAcpBackendOptions {
  readonly provider?: ModelProvider;
  readonly model?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly fetch?: typeof fetch;
  readonly systemPrompt?: string;
}

/**
 * The first ACP workspace slice is deliberately read-only. Keep this list closed so a newly-added core tool is
 * never exposed to editors until its ACP governance and event mapping are reviewed.
 */
export const ACP_READ_ONLY_WORKSPACE_TOOL_NAMES = [
  "file_list",
  "file_read",
  "grep",
  "find_files",
] as const;

const ACP_MAX_TOOL_TURNS = 8;
const ownField = (value: unknown, key: PropertyKey): unknown =>
  value !== null && typeof value === "object" && Object.hasOwn(value, key)
    ? Reflect.get(value, key)
    : undefined;

interface AcpWorkspaceToolkit {
  readonly sandbox: LocalSandbox;
  /** The sandbox the tools see: every path is canonicalised and checked before {@link sandbox} is touched. */
  readonly guardedSandbox: Sandbox;
  readonly registry: ToolRegistry;
  readonly schemas: ReturnType<ToolRegistry["schemas"]>;
}

const ACP_SEARCH_MAX_FILES = 4_096;
const ACP_SEARCH_MAX_FILE_BYTES = 2 * 1024 * 1024;
const ACP_IGNORED_DIRECTORY_NAMES = new Set([
  "node_modules",
  ".venv",
  "__pycache__",
  "target",
  "dist",
  "build",
]);
const ACP_SENSITIVE_FILE_NAMES = new Set([
  ".netrc",
  ".npmrc",
  ".pypirc",
  ".git-credentials",
  ".pgpass",
  "credentials.json",
  "auth.json",
]);

function acpPathInside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return (
    relative === "" ||
    (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
}

function acpRelativePath(root: string, input: string): string {
  const resolved = path.resolve(root, input);
  if (!acpPathInside(root, resolved)) throw new Error(`Sandbox path escapes root: ${input}`);
  return path.relative(root, resolved) || ".";
}

/**
 * The name a filesystem may actually open for `segment`, for comparison only: case- and width-folded (macOS and
 * Windows ignore case by default), without the trailing dots and spaces Windows drops, and without an NTFS stream
 * suffix (`credentials.json::$DATA` opens `credentials.json`). Folding only ever widens what counts as protected.
 */
function acpComparableSegment(segment: string): string {
  return segment
    .normalize("NFKC")
    .toLowerCase()
    .split(":")[0]!
    .replace(/[. ]+$/u, "");
}

function acpSensitiveRelativePath(relative: string): boolean {
  const segments = relative.replace(/\\/gu, "/").split("/").filter(Boolean);
  return segments.some((raw) => {
    const segment = acpComparableSegment(raw);
    return (
      segment === ".git" ||
      segment === ".ssh" ||
      segment === ".omega" ||
      segment === "secrets" ||
      segment.startsWith(".env") ||
      ACP_SENSITIVE_FILE_NAMES.has(segment)
    );
  });
}

const ACP_CASE_INSENSITIVE_PATHS = process.platform === "darwin" || process.platform === "win32";

function acpComparablePath(value: string): string {
  return ACP_CASE_INSENSITIVE_PATHS ? value.normalize("NFKC").toLowerCase() : value;
}

/** `entry` with every existing component resolved through symlinks; best effort, for the protected-root list. */
function acpCanonicalProtectedRoot(entry: string): string {
  const missing: string[] = [];
  let current = entry;
  for (;;) {
    try {
      return path.join(realpathSync.native(current), ...missing.reverse());
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return entry;
      missing.push(path.basename(current));
      current = parent;
    }
  }
}

function acpProtectedRoots(root: string, forbiddenPaths: readonly string[]): readonly string[] {
  // Both spellings of each protected root: as configured, and through symlinks, because the paths checked
  // against this list are canonical ones.
  return forbiddenPaths
    .map((entry) => path.resolve(root, entry))
    .flatMap((entry) => [entry, acpCanonicalProtectedRoot(entry)])
    .filter(
      (entry, index, entries) => acpPathInside(root, entry) && entries.indexOf(entry) === index,
    );
}

function acpIsProtectedRelative(
  root: string,
  relative: string,
  protectedRoots: readonly string[],
): boolean {
  if (acpSensitiveRelativePath(relative)) return true;
  const resolved = acpComparablePath(path.resolve(root, relative));
  return protectedRoots.some((entry) => {
    const protectedRoot = acpComparablePath(entry);
    return resolved === protectedRoot || resolved.startsWith(`${protectedRoot}${path.sep}`);
  });
}

/** Lexical check only: cheap early refusal and listing filter. {@link acpResolveWorkspacePath} is the real guard. */
function acpIsProtectedPath(
  root: string,
  input: string,
  protectedRoots: readonly string[],
): boolean {
  return acpIsProtectedRelative(root, acpRelativePath(root, input), protectedRoots);
}

function acpPathError(input: string): Error {
  return new Error(`ACP read-only workspace tool refuses protected path: ${input}`);
}

function acpErrorCode(error: unknown): unknown {
  return error !== null && typeof error === "object"
    ? Object.getOwnPropertyDescriptor(error, "code")?.value
    : undefined;
}

const acpMissingPathCode = (code: unknown): boolean => code === "ENOENT" || code === "ENOTDIR";

/**
 * `absolute` with every symlink resolved. A path that does not exist yet resolves through its nearest existing
 * ancestor plus the missing names, which cannot be links. Fails closed: a component that exists but cannot be
 * resolved (a dangling link, a loop, a permission error) throws instead of being guessed at.
 */
async function acpCanonicalPath(absolute: string): Promise<string> {
  const missing: string[] = [];
  let current = absolute;
  for (;;) {
    try {
      return path.join(await realpath(current), ...missing.reverse());
    } catch (error) {
      if (!acpMissingPathCode(acpErrorCode(error))) throw error;
    }
    let present = true;
    try {
      await lstat(current);
    } catch (error) {
      if (!acpMissingPathCode(acpErrorCode(error))) throw error;
      present = false;
    }
    if (present) throw new Error("ACP workspace path is a link whose target cannot be resolved.");
    const parent = path.dirname(current);
    if (parent === current) throw new Error("ACP workspace path has no existing ancestor.");
    missing.push(path.basename(current));
    current = parent;
  }
}

/**
 * The one path guard for ACP workspace access. Every name-based protection runs on the path as asked AND on its
 * canonical form (all symlinks resolved, on every component), so a link with an ordinary name cannot reach a
 * protected file or directory. Returns the canonical root-relative path, which is what the sandbox then opens.
 * Any error while resolving refuses the path.
 */
async function acpResolveWorkspacePath(
  root: string,
  input: string,
  protectedRoots: readonly string[],
): Promise<string> {
  const lexical = acpRelativePath(root, input);
  if (acpIsProtectedRelative(root, lexical, protectedRoots)) throw acpPathError(input);
  let canonical: string;
  try {
    canonical = await acpCanonicalPath(path.resolve(root, lexical));
  } catch {
    throw acpPathError(input);
  }
  if (!acpPathInside(root, canonical))
    throw new Error(`Sandbox path escapes root through symlink: ${input}`);
  const relative = path.relative(root, canonical) || ".";
  if (acpIsProtectedRelative(root, relative, protectedRoots)) throw acpPathError(input);
  return relative;
}

type AcpPathGuard = (input: string) => Promise<string>;

async function acpVisibleEntries<T>(
  guard: AcpPathGuard,
  directory: string,
  entries: readonly T[],
  nameOf: (entry: T) => string,
): Promise<T[]> {
  const visible: T[] = [];
  for (const entry of entries) {
    try {
      await guard(directory === "." ? nameOf(entry) : path.join(directory, nameOf(entry)));
      visible.push(entry);
    } catch {
      // A protected or unresolvable entry is left out entirely, name included.
    }
  }
  return visible;
}

/**
 * The sandbox ACP tools run against. Each read, listing and suggestion first goes through {@link AcpPathGuard} and
 * then reaches the inner sandbox under the canonical path it checked; entries and suggestions that the guard
 * refuses are dropped. Writes, deletes and commands are not available at all.
 */
function createAcpGuardedSandbox(inner: LocalSandbox, guard: AcpPathGuard): Sandbox {
  const refuse = async (): Promise<never> => {
    throw new Error("ACP read-only workspace sandbox does not write, delete, or run commands.");
  };
  return {
    mode: inner.mode,
    run: refuse,
    writeFile: refuse,
    async readFile(filePath) {
      return inner.readFile(await guard(filePath));
    },
    async readFileBytes(filePath, maxBytes) {
      return inner.readFileBytes(await guard(filePath), maxBytes);
    },
    async listFiles(dirPath) {
      const directory = await guard(dirPath);
      return acpVisibleEntries(guard, directory, await inner.listFiles(directory), (name) => name);
    },
    async listEntries(dirPath, options) {
      const directory = await guard(dirPath);
      return acpVisibleEntries(
        guard,
        directory,
        await inner.listEntries(directory, options),
        (entry) => entry.name,
      );
    },
    async listEntriesBounded(dirPath, options): Promise<SandboxBoundedDirectoryListing> {
      const directory = await guard(dirPath);
      const listing = await inner.listEntriesBounded(directory, options);
      const entries: SandboxDirectoryEntry[] = await acpVisibleEntries(
        guard,
        directory,
        listing.entries,
        (entry) => entry.name,
      );
      const hidden = listing.entries.length - entries.length;
      return {
        ...listing,
        entries,
        enumeratedEntries: Math.max(0, listing.enumeratedEntries - hidden),
        ...(listing.totalEntries !== undefined
          ? { totalEntries: Math.max(0, listing.totalEntries - hidden) }
          : {}),
      };
    },
    async suggestReadPaths(filePath) {
      const suggestions = await inner.suggestReadPaths(await guard(filePath));
      return acpVisibleEntries(guard, ".", suggestions, (suggestion) => suggestion);
    },
    async realPath(filePath) {
      return inner.realPath(await guard(filePath));
    },
    async dispose() {
      await inner.dispose();
    },
  };
}

async function acpSearchFiles(
  context: ToolExecutionContext,
  root: string,
  protectedRoots: readonly string[],
  inputPath: string,
  includeHidden: boolean,
  includeIgnored: boolean,
): Promise<readonly string[]> {
  const searchPath = acpRelativePath(root, inputPath);
  if (acpIsProtectedPath(root, searchPath, protectedRoots)) throw acpPathError(inputPath);
  const listEntries = context.sandbox.listEntries;
  if (typeof listEntries !== "function")
    throw new Error("ACP workspace search requires a directory-listing sandbox.");
  const files: string[] = [];
  const visit = async (relative: string): Promise<void> => {
    if (files.length >= ACP_SEARCH_MAX_FILES || context.signal?.aborted) return;
    const entries = await listEntries.call(context.sandbox, relative, {
      maxFileMetadataEntries: 0,
    });
    for (const entry of entries) {
      if (files.length >= ACP_SEARCH_MAX_FILES || context.signal?.aborted) return;
      const child = relative === "." ? entry.name : path.join(relative, entry.name);
      if (acpIsProtectedPath(root, child, protectedRoots)) continue;
      if (entry.kind === "directory") {
        if (!includeHidden && entry.name.startsWith(".")) continue;
        if (!includeIgnored && ACP_IGNORED_DIRECTORY_NAMES.has(entry.name)) continue;
        await visit(child);
      } else if (entry.kind === "file") {
        if (!includeHidden && entry.name.startsWith(".")) continue;
        files.push(child.replace(/\\/gu, "/"));
      }
    }
  };
  await visit(searchPath);
  if (context.signal?.aborted) throw new Error("ACP workspace search cancelled.");
  return files;
}

function acpInputNumber(input: JsonObject, key: string, fallback: number): number {
  const value = input[key];
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function acpInputBoolean(input: JsonObject, key: string): boolean {
  return input[key] === true;
}

function acpInputString(input: JsonObject, key: string, fallback = ""): string {
  return typeof input[key] === "string" ? (input[key] as string) : fallback;
}

function acpGlobMatches(pattern: string | undefined, relativeToSearch: string): boolean {
  return (
    pattern === undefined ||
    pattern.length === 0 ||
    matchGlob(normalizeSearchGlob(pattern), [relativeToSearch]).length > 0
  );
}

function acpReadText(bytes: Uint8Array): string | undefined {
  if (bytes.byteLength > ACP_SEARCH_MAX_FILE_BYTES) return undefined;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

function acpTrimLine(line: string, maxColumns: number): string {
  return line.length <= maxColumns ? line : `${line.slice(0, maxColumns)}…`;
}

async function executeAcpFindFiles(
  input: JsonObject,
  context: ToolExecutionContext,
  root: string,
  protectedRoots: readonly string[],
): Promise<JsonValue> {
  const searchPath = acpInputString(input, "path", ".");
  const name = acpInputString(input, "name");
  const includeHidden = acpInputBoolean(input, "includeHidden");
  const includeIgnored = acpInputBoolean(input, "includeIgnored");
  const maxResults = Math.max(
    1,
    Math.min(500, Math.floor(acpInputNumber(input, "maxResults", 500))),
  );
  const files = await acpSearchFiles(
    context,
    root,
    protectedRoots,
    searchPath,
    includeHidden,
    includeIgnored,
  );
  const searchRoot = acpRelativePath(root, searchPath);
  const paths = files.filter((file) => {
    const relativeToSearch =
      path.posix.relative(searchRoot === "." ? "" : searchRoot, file) || path.posix.basename(file);
    return acpGlobMatches(name, relativeToSearch);
  });
  return {
    count: Math.min(paths.length, maxResults),
    paths: paths.slice(0, maxResults),
    engine: "workspace-safe",
    truncated: paths.length > maxResults || files.length >= ACP_SEARCH_MAX_FILES,
    evidence: { name, path: searchPath, engine: "workspace-safe" },
  } as JsonValue;
}

async function executeAcpGrep(
  input: JsonObject,
  context: ToolExecutionContext,
  root: string,
  protectedRoots: readonly string[],
): Promise<JsonValue> {
  const searchPath = acpInputString(input, "path", ".");
  const pattern = acpInputString(input, "pattern");
  const includeHidden = acpInputBoolean(input, "includeHidden");
  const includeIgnored = acpInputBoolean(input, "includeIgnored");
  const mode = acpInputString(input, "mode", "content");
  const literal = acpInputBoolean(input, "literal");
  const ignoreCase = acpInputBoolean(input, "ignoreCase");
  const maxMatches = Math.max(
    1,
    Math.min(500, Math.floor(acpInputNumber(input, "maxMatches", 500))),
  );
  const maxColumns = Math.max(
    40,
    Math.min(4_000, Math.floor(acpInputNumber(input, "maxColumns", 400))),
  );
  const contextLines = Math.max(0, Math.min(20, Math.floor(acpInputNumber(input, "context", 0))));
  const expression = literal ? pattern.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&") : pattern;
  const matcher = new RegExp(expression, ignoreCase ? "iu" : "u");
  const files = await acpSearchFiles(
    context,
    root,
    protectedRoots,
    searchPath,
    includeHidden,
    includeIgnored,
  );
  const searchRoot = acpRelativePath(root, searchPath);
  const output: string[] = [];
  let matchCount = 0;
  let examined = 0;
  const readFileBytes = context.sandbox.readFileBytes;
  if (typeof readFileBytes !== "function")
    throw new Error("ACP workspace search requires bounded byte reads.");
  for (const file of files) {
    if (output.length >= maxMatches || context.signal?.aborted) break;
    const relativeToSearch =
      path.posix.relative(searchRoot === "." ? "" : searchRoot, file) || path.posix.basename(file);
    if (
      !acpGlobMatches(
        typeof input["glob"] === "string" ? (input["glob"] as string) : undefined,
        relativeToSearch,
      )
    )
      continue;
    examined += 1;
    const bytes = await readFileBytes.call(context.sandbox, file, ACP_SEARCH_MAX_FILE_BYTES + 1);
    const text = acpReadText(bytes);
    if (text === undefined) continue;
    const lines = text.split(/\r?\n/u);
    const matchingLines: number[] = [];
    for (let index = 0; index < lines.length; index += 1) {
      matcher.lastIndex = 0;
      if (matcher.test(lines[index] ?? "")) matchingLines.push(index);
    }
    if (matchingLines.length === 0) continue;
    matchCount += matchingLines.length;
    if (mode === "files") {
      output.push(file);
      continue;
    }
    if (mode === "count") {
      output.push(`${file}:${matchingLines.length}`);
      continue;
    }
    const selected = new Set<number>();
    for (const line of matchingLines) {
      for (
        let offset = Math.max(0, line - contextLines);
        offset <= Math.min(lines.length - 1, line + contextLines);
        offset += 1
      ) {
        selected.add(offset);
      }
    }
    for (const line of [...selected].sort((left, right) => left - right)) {
      if (output.length >= maxMatches) break;
      output.push(`${file}:${line + 1}:${acpTrimLine(lines[line] ?? "", maxColumns)}`);
    }
  }
  const truncated =
    output.length >= maxMatches ||
    (examined >= ACP_SEARCH_MAX_FILES && files.length >= ACP_SEARCH_MAX_FILES);
  return {
    exitCode: matchCount === 0 ? 1 : 0,
    engine: "workspace-safe",
    matches: output.join("\n"),
    matchCount,
    truncated,
    evidence: {
      pattern,
      path: searchPath,
      engine: "workspace-safe",
      ...(typeof input["glob"] === "string" ? { glob: input["glob"] } : {}),
    },
  } as JsonValue;
}

function wrapAcpWorkspaceTool(
  tool: ToolDefinition,
  root: string,
  protectedRoots: readonly string[],
): ToolDefinition {
  const execute = tool.execute.bind(tool);
  return {
    ...tool,
    async execute(input, context): Promise<JsonValue> {
      const requestedPath = input["path"];
      if (typeof requestedPath === "string")
        await acpResolveWorkspacePath(root, requestedPath, protectedRoots);
      if (tool.name === "grep") return executeAcpGrep(input, context, root, protectedRoots);
      if (tool.name === "find_files")
        return executeAcpFindFiles(input, context, root, protectedRoots);
      const result = await execute(input, context);
      return tool.name === "file_list"
        ? filterAcpFileListContent(result as JsonValue, input, root, protectedRoots)
        : (result as JsonValue);
    },
  };
}

function createAcpWorkspaceToolkit(
  cwd: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): AcpWorkspaceToolkit {
  // The native realpath, so the root is spelled exactly like the canonical paths the guard compares with it.
  const root = realpathSync.native(cwd);
  const configuredHome = env["HOME"]?.trim();
  const homeDirectories = new Set([os.homedir()]);
  if (configuredHome !== undefined && path.isAbsolute(configuredHome))
    homeDirectories.add(path.resolve(configuredHome));
  const homeSecretPaths = [...homeDirectories].flatMap((home) =>
    SANDBOX_DEFAULT_HOME_SECRET_PATHS.map((entry) => path.join(home, entry)),
  );
  const vaultSecretPaths = [
    ...resolveOmegaVaultSecretPaths({ env }),
    ...(configuredHome !== undefined && path.isAbsolute(configuredHome)
      ? resolveOmegaVaultSecretPaths({ env, homeDirectory: configuredHome })
      : []),
  ];
  const forbiddenPaths = [
    ".git",
    ".env",
    ".ssh",
    "secrets",
    ".omega",
    ...homeSecretPaths,
    ...vaultSecretPaths,
  ];
  const sandbox = new LocalSandbox({
    mode: "local",
    root,
    network: "none",
    antiLeak: { forbiddenPaths },
  });
  const personalTools = createCorePersonalTools();
  const searchTools = createBaselineBashTools({ cwd: ".", allowNetwork: false });
  const available = new Map([...personalTools, ...searchTools].map((tool) => [tool.name, tool]));
  const protectedRoots = acpProtectedRoots(root, forbiddenPaths);
  const selected = ACP_READ_ONLY_WORKSPACE_TOOL_NAMES.map((name) => {
    const tool = available.get(name);
    if (
      tool === undefined ||
      ownField(ownField(tool, "annotations"), "readOnly") !== true ||
      tool.mutating === true
    ) {
      throw new Error(`ACP read-only workspace tool is not governed as read-only: ${name}`);
    }
    return wrapAcpWorkspaceTool(tool, root, protectedRoots);
  });
  const registry = new ToolRegistry({ validateInput: true });
  for (const tool of selected) registry.register(tool);
  const guardedSandbox = createAcpGuardedSandbox(sandbox, (input) =>
    acpResolveWorkspacePath(root, input, protectedRoots),
  );
  return {
    sandbox,
    guardedSandbox,
    registry,
    schemas: registry.schemas([...ACP_READ_ONLY_WORKSPACE_TOOL_NAMES]),
  };
}

function acpToolKind(
  name: string,
): "read" | "edit" | "delete" | "execute" | "search" | "think" | "other" {
  if (name === "file_read") return "read";
  if (name === "file_list" || name === "grep" || name === "find_files") return "search";
  return "other";
}

function acpToolLocations(input: JsonObject): readonly AcpToolLocation[] | undefined {
  const rawPath = input["path"];
  return typeof rawPath === "string" && rawPath.length > 0 ? [{ path: rawPath }] : undefined;
}

function serializeAcpToolResult(result: ToolResult): string {
  const value = result.ok ? result.content : { error: result.error ?? "Tool call failed." };
  return typeof value === "string" ? value : JSON.stringify(value);
}

function acpToolUpdateContent(result: ToolResult): readonly AcpToolCallContent[] {
  return [{ type: "content", content: { type: "text", text: serializeAcpToolResult(result) } }];
}

function safeToolResult(call: ToolCall, error: string): ToolResult {
  return { id: call.id, name: call.name, ok: false, content: null, error };
}

function acpToolInput(call: ToolCall): JsonObject {
  const args = call.arguments;
  return args !== null && typeof args === "object" && !Array.isArray(args)
    ? (args as JsonObject)
    : {};
}

function filterAcpFileListContent(
  content: JsonValue,
  input: JsonObject,
  root: string,
  protectedRoots: readonly string[],
): JsonValue {
  if (content === null || typeof content !== "object" || Array.isArray(content)) return content;
  const entries = content["entries"];
  if (!Array.isArray(entries)) return content;
  const listPath =
    typeof input["path"] === "string" && input["path"].trim().length > 0
      ? (input["path"] as string)
      : ".";
  const isVisible = (name: unknown): name is string =>
    typeof name === "string" &&
    !acpIsProtectedPath(root, path.join(listPath, name), protectedRoots);
  const visibleEntries = entries.filter(isVisible);
  const details = content["details"];
  const visibleDetails = Array.isArray(details)
    ? details.filter((detail) => {
        if (detail === null || typeof detail !== "object" || Array.isArray(detail)) return false;
        return isVisible(detail["name"]);
      })
    : undefined;
  return {
    ...content,
    entries: visibleEntries,
    ...(visibleDetails !== undefined ? { details: visibleDetails } : {}),
  } as JsonValue;
}

interface StoredConnectCred {
  readonly authMode?: string;
  readonly secret?: string;
  readonly apiKey?: string;
  readonly accessToken?: string;
  readonly token?: string;
  readonly baseUrl?: string;
}

const VENDOR_ENV_KEYS: Readonly<Record<string, readonly string[]>> = {
  anthropic: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"],
  claude: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"],
  openai: ["OPENAI_API_KEY"],
  google: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
  gemini: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
  groq: ["GROQ_API_KEY"],
  openrouter: ["OPENROUTER_API_KEY"],
  xai: ["XAI_API_KEY"],
  grok: ["XAI_API_KEY"],
  deepseek: ["DEEPSEEK_API_KEY"],
  mistral: ["MISTRAL_API_KEY"],
  together: ["TOGETHER_API_KEY", "TOGETHER_AI_API_KEY"],
  fireworks: ["FIREWORKS_API_KEY"],
  cerebras: ["CEREBRAS_API_KEY"],
  perplexity: ["PERPLEXITY_API_KEY", "PPLX_API_KEY"],
  huggingface: ["HF_TOKEN", "HUGGINGFACEHUB_API_TOKEN"],
  nvidia: ["NVIDIA_API_KEY"],
  qwen: ["DASHSCOPE_API_KEY"],
  moonshot: ["MOONSHOT_API_KEY"],
  zai: ["ZHIPU_API_KEY", "ZAI_API_KEY"],
  cohere: ["COHERE_API_KEY"],
  deepinfra: ["DEEPINFRA_API_KEY"],
  sambanova: ["SAMBANOVA_API_KEY"],
  nebius: ["NEBIUS_API_KEY"],
  baseten: ["BASETEN_API_KEY"],
  upstage: ["UPSTAGE_API_KEY"],
  ai21: ["AI21_API_KEY"],
  siliconflow: ["SILICONFLOW_API_KEY"],
  sarvam: ["SARVAM_API_KEY"],
  aimlapi: ["AIMLAPI_API_KEY"],
  poe: ["POE_API_KEY"],
  telnyx: ["TELNYX_API_KEY"],
  featherless: ["FEATHERLESS_API_KEY"],
  apertis: ["APERTIS_API_KEY"],
  doubleword: ["DOUBLEWORD_API_KEY"],
  clova: ["CLOVASTUDIO_API_KEY"],
  digitalocean: ["DIGITALOCEAN_ACCESS_TOKEN"],
  azure: ["AZURE_OPENAI_API_KEY", "AZURE_API_KEY"],
  bedrock: ["AWS_ACCESS_KEY_ID", "AWS_BEARER_TOKEN_BEDROCK"]
};

function hasVendorEnvKey(vendor: string, env: Readonly<Record<string, string | undefined>>): boolean {
  if (pickNonEmpty(env["AGENTCC_API_KEY"]) !== undefined) return true;
  const names = Object.hasOwn(VENDOR_ENV_KEYS, vendor)
    ? VENDOR_ENV_KEYS[vendor]!
    : [`${vendor.toUpperCase().replace(/[^A-Z0-9]+/gu, "_")}_API_KEY`];
  return names.some((name) => pickNonEmpty(env[name]) !== undefined);
}

function readConnectStoreCredentials(env: Readonly<Record<string, string | undefined>>): Record<string, StoredConnectCred> {
  const omegaHome = env["OMEGA_HOME"]?.trim();
  const rawProfile = env["OMEGA_PROFILE"]?.trim();
  const profile = rawProfile ? rawProfile.toLowerCase() : undefined;
  const baseDirs = omegaHome
    ? [path.resolve(omegaHome), path.join(path.resolve(omegaHome), ".omega")]
    : [path.join(env["HOME"]?.trim() || os.homedir(), ".omega")];
  let candidates: string[];
  if (profile && profile !== "default") {
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(profile)) return {};
    candidates = baseDirs.map((dir) => path.join(dir, "profiles", profile, "connect.json"));
  } else {
    candidates = baseDirs.map((dir) => path.join(dir, "connect.json"));
  }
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
    if (typeof entry.authMode === "string" && entry.authMode.trim().toLowerCase() === "oauth") return undefined;
    return pickNonEmpty(entry.secret, entry.apiKey, entry.accessToken, entry.token);
  };

  const explicitBackendRaw = pickNonEmpty(
    env["OMEGA_ACP_BACKEND"],
    env["OMEGA_BACKEND"],
  )?.toLowerCase();
  const explicitBackend = explicitBackendRaw === "google" ? "gemini" : explicitBackendRaw;
  const explicitModel = pickNonEmpty(options.model, env["OMEGA_ACP_MODEL"], env["OMEGA_MODEL"]);

  const buildCustomBaseProvider = (apiKey: string, baseUrl: string): ModelProvider => {
    const modelName = explicitModel?.includes(":") ? explicitModel.split(":").slice(1).join(":") : (explicitModel ?? "gpt-4o-mini");
    return new ChatCompletionsCompatibleProvider({
      id: `omega-acp:${modelName}`,
      baseUrl: normalizeBaseUrl(baseUrl),
      apiKey,
      model: modelName,
      ...(options.fetch ? { fetch: options.fetch } : {}),
    });
  };
  const buildOpenAiBaseProvider = (apiKey: string, baseUrl: string): ModelProvider => {
    const modelName = explicitModel?.startsWith("openai:")
      ? explicitModel.slice("openai:".length)
      : (explicitModel ?? "gpt-4o-mini");
    return new ChatCompletionsCompatibleProvider({
      id: `openai:${modelName}`,
      baseUrl: normalizeBaseUrl(baseUrl),
      apiKey,
      model: modelName,
      ...(options.fetch ? { fetch: options.fetch } : {}),
    });
  };

  // 1. Custom OpenAI-compatible gateway / proxy via OMEGA_MODEL_BASE_URL (environment keys first)
  const customBaseUrl = pickNonEmpty(env["OMEGA_MODEL_BASE_URL"]);
  const customEnvApiKey = pickNonEmpty(env["OMEGA_MODEL_API_KEY"], env["OPENAI_API_KEY"]);
  if (customBaseUrl && customEnvApiKey) {
    return buildCustomBaseProvider(customEnvApiKey, customBaseUrl);
  }

  // 2. OpenAI with explicit OPENAI_BASE_URL (environment key first)
  const openAiBaseUrl = pickNonEmpty(env["OPENAI_BASE_URL"]);
  const openAiEnvKey = pickNonEmpty(env["OPENAI_API_KEY"]);
  const openAiBaseMatches =
    (explicitBackend === undefined || explicitBackend === "openai") &&
    (!explicitModel || explicitModel.startsWith("openai:") || !explicitModel.includes(":"));
  if (openAiBaseUrl && openAiEnvKey && openAiBaseMatches) {
    return buildOpenAiBaseProvider(openAiEnvKey, openAiBaseUrl);
  }

  // 3. Explicit vendor:model or inferred vendor from env first, then connect.json
  const providerCandidates: Array<{ readonly spec: string; readonly apiKey?: string }> = [];
  const defaultModelForBackend = (backend: string): string => {
    switch (backend) {
      case "anthropic":
      case "claude":
        return "claude-sonnet-4-6";
      case "gemini":
        return "gemini-3.5-flash-lite";
      case "openrouter":
        return "anthropic/claude-sonnet-4.6";
      case "groq":
        return "openai/gpt-oss-120b";
      case "openai":
      default:
        return "gpt-4o-mini";
    }
  };
  if (explicitModel || (explicitBackend !== undefined && explicitBackend !== "gateway")) {
    const vendorPrefix =
      explicitBackend !== undefined && explicitBackend !== "gateway" ? explicitBackend : "openai";
    const spec = explicitModel
      ? explicitModel.includes(":")
        ? explicitModel
        : `${vendorPrefix}:${explicitModel}`
      : `${vendorPrefix}:${defaultModelForBackend(vendorPrefix)}`;
    const vendor = spec.slice(0, spec.indexOf(":")).toLowerCase();
    const envHasKey = hasVendorEnvKey(vendor, env);
    if (!envHasKey && customBaseUrl && vendor === "openai") {
      const storedOpenAiKey = storedKey("openai");
      if (storedOpenAiKey) return buildCustomBaseProvider(storedOpenAiKey, customBaseUrl);
      throw new Error(
        "OMEGA_MODEL_BASE_URL is set, but no OMEGA_MODEL_API_KEY, OPENAI_API_KEY, or stored OpenAI API key is configured."
      );
    }
    if (!envHasKey && openAiBaseUrl && openAiBaseMatches) {
      const storedOpenAiKey = storedKey("openai");
      if (storedOpenAiKey) return buildOpenAiBaseProvider(storedOpenAiKey, openAiBaseUrl);
      throw new Error(
        "OPENAI_BASE_URL is set, but no OPENAI_API_KEY or stored OpenAI API key is configured."
      );
    }
    const keyFromStore = envHasKey
      ? undefined
      : vendor === "gemini" || vendor === "google"
        ? pickNonEmpty(storedKey("gemini"), storedKey("google"))
        : vendor === "claude"
          ? pickNonEmpty(storedKey("anthropic"), storedKey("claude"))
          : storedKey(vendor);
    providerCandidates.push({
      spec,
      ...(keyFromStore !== undefined ? { apiKey: keyFromStore } : {}),
    });
  } else {
    // Environment variables always take precedence over stored connect.json keys.
    const anthropicEnvKey = pickNonEmpty(env["ANTHROPIC_API_KEY"]);
    if (anthropicEnvKey) providerCandidates.push({ spec: "anthropic:claude-sonnet-4-6", apiKey: anthropicEnvKey });
    if (openAiEnvKey) providerCandidates.push({ spec: "openai:gpt-4o-mini", apiKey: openAiEnvKey });
    const geminiEnvKey = pickNonEmpty(env["GEMINI_API_KEY"], env["GOOGLE_API_KEY"]);
    if (geminiEnvKey) providerCandidates.push({ spec: "gemini:gemini-3.5-flash-lite", apiKey: geminiEnvKey });
    const openRouterEnvKey = pickNonEmpty(env["OPENROUTER_API_KEY"]);
    if (openRouterEnvKey) providerCandidates.push({ spec: "openrouter:anthropic/claude-sonnet-4.6", apiKey: openRouterEnvKey });
    const groqEnvKey = pickNonEmpty(env["GROQ_API_KEY"]);
    if (groqEnvKey) providerCandidates.push({ spec: "groq:openai/gpt-oss-120b", apiKey: groqEnvKey });
    const oneEnvKey = pickNonEmpty(env["OMEGA_API_KEY"], env["OMEGA_GATEWAY_API_KEY"]);
    if (oneEnvKey) providerCandidates.push({ spec: "openai:gpt-4o-mini" });
    if (providerCandidates.length === 0) {
      const anthropicAuthToken = pickNonEmpty(env["ANTHROPIC_AUTH_TOKEN"]);
      if (anthropicAuthToken) providerCandidates.push({ spec: "anthropic:claude-sonnet-4-6", apiKey: anthropicAuthToken });
    }

    // Only consult stored connect.json credentials when no environment key was configured.
    if (providerCandidates.length === 0) {
      const storedOpenAiKey = storedKey("openai");
      if (customBaseUrl && storedOpenAiKey) {
        return buildCustomBaseProvider(storedOpenAiKey, customBaseUrl);
      }
      if (openAiBaseUrl && storedOpenAiKey && openAiBaseMatches) {
        return buildOpenAiBaseProvider(storedOpenAiKey, openAiBaseUrl);
      }
      const storedAnthropicKey = storedKey("anthropic");
      if (storedAnthropicKey) providerCandidates.push({ spec: "anthropic:claude-sonnet-4-6", apiKey: storedAnthropicKey });
      if (storedOpenAiKey) providerCandidates.push({ spec: "openai:gpt-4o-mini", apiKey: storedOpenAiKey });
      const storedGeminiKey = pickNonEmpty(storedKey("gemini"), storedKey("google"));
      if (storedGeminiKey) providerCandidates.push({ spec: "gemini:gemini-3.5-flash-lite", apiKey: storedGeminiKey });
      const storedOpenRouterKey = storedKey("openrouter");
      if (storedOpenRouterKey) providerCandidates.push({ spec: "openrouter:anthropic/claude-sonnet-4.6", apiKey: storedOpenRouterKey });
      const storedGroqKey = storedKey("groq");
      if (storedGroqKey) providerCandidates.push({ spec: "groq:openai/gpt-oss-120b", apiKey: storedGroqKey });
      const storedOneKey = storedKey("omega");
      if (storedOneKey) providerCandidates.push({ spec: "openai:gpt-4o-mini" });
    }
  }

  const mergedEnv: Record<string, string | undefined> = { ...env };
  const candidate = providerCandidates[0];
  if (candidate) {
    return createProviderFromModel(candidate.spec, {
      env: mergedEnv,
      ...(candidate.apiKey !== undefined ? { apiKey: candidate.apiKey } : {}),
      ...(options.fetch ? { fetch: options.fetch } : {}),
    });
  }

  throw new Error(
    "No Omega model provider configured for ACP. Run `omega login` or set OPENAI_API_KEY, ANTHROPIC_API_KEY, GEMINI_API_KEY, or OMEGA_MODEL_BASE_URL + OMEGA_MODEL_API_KEY (or pass --echo-test for offline stub testing).",
  );
}

function contentToText(content: string | readonly ContentPart[] | undefined): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) =>
      part && typeof part === "object" && "text" in part && typeof part.text === "string"
        ? part.text
        : "",
    )
    .join("");
}

/**
 * Real Omega agent ACP backend backed by a configured {@link ModelProvider}.
 * Streams real assistant text and thought/reasoning deltas back over `session/update`,
 * preserves multi-turn session history, and honors `AbortSignal` cancellation.
 */
async function runAcpModelTurn(
  provider: ModelProvider,
  request: ModelRequest,
  ctx: AcpPromptContext,
): Promise<ModelResponse | undefined> {
  if (typeof provider.stream !== "function") {
    const response = await provider.generate(request);
    if (ctx.signal.aborted) return undefined;
    const text = contentToText(response.content);
    if (text.length > 0) {
      ctx.emitUpdate({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text },
      });
    }
    return response;
  }

  let response: ModelResponse | undefined;
  let sawAnyText = false;
  const streamedToolCalls: ToolCall[] = [];
  for await (const event of provider.stream(request)) {
    if (ctx.signal.aborted) return undefined;
    if (event.kind === "model.stream.delta") {
      const deltaText = contentToText(event.content);
      if (deltaText.length > 0) {
        sawAnyText = true;
        ctx.emitUpdate({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: deltaText },
        });
      }
    } else if (event.kind === "model.stream.reasoning") {
      const reasonText = contentToText(event.content);
      if (reasonText.length > 0) {
        ctx.emitUpdate({
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: reasonText },
        });
      }
    } else if (event.kind === "model.stream.tool_call" && event.toolCall) {
      streamedToolCalls.push(event.toolCall);
    } else if (event.kind === "model.stream.failed") {
      throw new Error(event.error ?? "ACP model stream failed");
    } else if (event.kind === "model.stream.completed" && event.response) {
      response = event.response;
    }
  }

  if (response === undefined) throw new Error("ACP model stream completed without a response");
  if (!sawAnyText) {
    const fallbackText = contentToText(response.content);
    if (fallbackText.length > 0) {
      ctx.emitUpdate({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: fallbackText },
      });
    }
  }
  return response.toolCalls === undefined && streamedToolCalls.length > 0
    ? { ...response, toolCalls: streamedToolCalls }
    : response;
}

type AcpUsageAccumulator = { inputTokens?: number; outputTokens?: number };

function addUsage(current: AcpUsageAccumulator, usage: ModelResponse["usage"]): void {
  if (usage?.inputTokens !== undefined)
    current.inputTokens = (current.inputTokens ?? 0) + usage.inputTokens;
  if (usage?.outputTokens !== undefined)
    current.outputTokens = (current.outputTokens ?? 0) + usage.outputTokens;
}

function acpResult(stopReason: AcpStopReason, usage: AcpUsageAccumulator): AcpPromptResult {
  const normalizedUsage = {
    ...(usage.inputTokens !== undefined ? { inputTokens: usage.inputTokens } : {}),
    ...(usage.outputTokens !== undefined ? { outputTokens: usage.outputTokens } : {}),
  };
  return Object.keys(normalizedUsage).length === 0
    ? { stopReason }
    : { stopReason, usage: normalizedUsage };
}

/**
 * Real Omega agent ACP backend backed by a configured {@link ModelProvider}.
 *
 * ACP gets a deliberately closed, read-only workspace surface here. The model may inspect the workspace and search
 * its contents, but the backend never registers a write, delete, edit, shell, network, plan, or execution tool.
 */
export function createOmegaAcpBackend(options: OmegaAcpBackendOptions = {}): AcpAgentBackend {
  let cachedProvider: ModelProvider | undefined = options.provider; const images = createAcpImageGuard(withoutImages);
  const getProvider = (): ModelProvider => {
    if (!cachedProvider) cachedProvider = resolveOmegaAcpProvider(options);
    return cachedProvider;
  };

  return {
    async runPrompt(ctx: AcpPromptContext): Promise<AcpPromptResult> {
      if (ctx.signal.aborted) return { stopReason: "cancelled" };

      const provider = getProvider();
      const systemPrompt =
        options.systemPrompt ??
        `You are Omega, an expert AI software engineering assistant operating via ACP in workspace "${ctx.session.cwd}" (mode: ${ctx.session.mode}). ` +
          "This ACP slice is read-only: inspect and search workspace files, but never claim to edit, delete, or execute anything.";
      const messages: Message[] = [{ role: "system", content: systemPrompt }];
      for (const turn of ctx.session.history)
        messages.push({ role: turn.role, content: turn.content ?? turn.text });
      if (messages.length === 1)
        messages.push({ role: "user", content: promptBlocksToContent(ctx.prompt) });

      const hasImage = messages.some((message) => contentHasImage(message.content));
      const supportsImages = provider.supports.includes("image");
      if (hasImage && !supportsImages) {
        ctx.emitUpdate({
          sessionUpdate: "agent_message_chunk",
          content: {
            type: "text",
            text: "The current model does not support image attachments; continuing without the image data.",
          },
        });
        for (let index = 0; index < messages.length; index += 1) {
          const message = messages[index]!;
          messages[index] = { ...message, content: withoutImages(message.content) };
        } images.remove(ctx.session); // The model of a session does not change: later prompts need neither the image nor this notice again.
      }
      const modalities: Array<"text" | "image"> =
        hasImage && supportsImages ? ["text", "image"] : ["text"];

      let workspace: AcpWorkspaceToolkit | undefined;
      const usage: AcpUsageAccumulator = {};
      try {
        workspace = createAcpWorkspaceToolkit(ctx.session.cwd, options.env ?? process.env);
        const toolNames = [...ACP_READ_ONLY_WORKSPACE_TOOL_NAMES] as string[];
        const allowedTools = new Set<string>(toolNames);
        const acpAgentSpec: AgentSpec = {
          id: "omega-acp-agent",
          name: "Omega ACP Agent",
          model: provider.id,
          instructions: systemPrompt,
          tools: toolNames,
          modalities,
        };
        const toolContext: ToolExecutionContext = {
          runId: `acp:${ctx.session.sessionId}`,
          traceId: `acp:${ctx.session.sessionId}`,
          agent: acpAgentSpec,
          sessionId: ctx.session.sessionId,
          sandbox: workspace.guardedSandbox,
          signal: ctx.signal,
          remember: async () => {
            throw new Error("ACP read-only workspace tools cannot write memory.");
          },
          learn: async () => undefined,
        };

        for (let turn = 0; turn < ACP_MAX_TOOL_TURNS; turn += 1) {
          if (ctx.signal.aborted) return acpResult("cancelled", usage);
          const request: ModelRequest = {
            agent: acpAgentSpec,
            messages,
            tools: workspace.schemas,
            modalities,
            signal: ctx.signal,
          };
          const turnResponse = runAcpModelTurn(provider, request, ctx); const response = await (turn === 0 && hasImage && supportsImages ? images.guard(ctx, turnResponse) : turnResponse);
          if (response === undefined || ctx.signal.aborted) {
            return acpResult("cancelled", usage);
          }
          addUsage(usage, response.usage);
          if (response.decline) {
            return acpResult("refusal", usage);
          }
          if (response.truncation) {
            return acpResult("max_tokens", usage);
          }

          const toolCalls = response.toolCalls ?? [];
          if (toolCalls.length === 0) {
            return acpResult("end_turn", usage);
          }

          messages.push({ role: "assistant", content: response.content, toolCalls });
          for (const call of toolCalls) {
            const rawInput = acpToolInput(call);
            const locations = acpToolLocations(rawInput);
            ctx.emitUpdate({
              sessionUpdate: "tool_call",
              toolCallId: call.id,
              title: `Inspect workspace with ${call.name}`,
              kind: acpToolKind(call.name),
              status: "in_progress",
              rawInput,
              ...(locations !== undefined ? { locations } : {}),
            });

            const result = allowedTools.has(call.name)
              ? await workspace.registry.execute(call.name, rawInput, {
                  ...toolContext,
                  toolCallId: call.id,
                })
              : safeToolResult(
                  call,
                  `ACP read-only workspace agent does not expose '${call.name}'. Mutating and execute tools are unavailable.`,
                );
            ctx.emitUpdate({
              sessionUpdate: "tool_call_update",
              toolCallId: call.id,
              status: result.ok ? "completed" : "failed",
              content: acpToolUpdateContent(result),
              rawOutput: result.ok
                ? result.content
                : { error: result.error ?? "Tool call failed." },
              ...(locations !== undefined ? { locations } : {}),
            });
            messages.push({
              role: "tool",
              name: call.name,
              toolCallId: call.id,
              content: serializeAcpToolResult(result),
            });
          }
        }

        return acpResult("max_tokens", usage);
      } finally {
        await workspace?.sandbox.dispose();
      }
    },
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
          text: `Processing request in ${ctx.session.cwd} (mode: ${ctx.session.mode}).`,
        },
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
        content: { type: "text", text: reply },
      });

      return {
        stopReason: ctx.signal.aborted ? "cancelled" : "end_turn",
        usage: {
          inputTokens: Math.max(1, Math.ceil(promptText.length / 4)),
          outputTokens: Math.max(1, Math.ceil(reply.length / 4)),
        },
      };
    },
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
  private readonly sessionDir: string | undefined;

  private initialized = false;
  private closed = false;
  private readonly sessions = new Map<string, AcpSessionRecord>();
  private readonly activeControllers = new Map<string, AbortController>();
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
    this.maxFrameBytes = Math.max(
      1024,
      Math.min(options.maxFrameBytes ?? ACP_MAX_FRAME_BYTES, ACP_MAX_FRAME_BYTES),
    );
    this.sessionDir = options.sessionDir;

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

    for (const controller of this.activeControllers.values()) {
      controller.abort(new Error("ACP server closed"));
    }
    this.activeControllers.clear();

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

  /** A session of this process, or one an earlier server process stored. */
  private findSession(
    sessionId: string,
    mcpServers?: ReadonlyArray<Record<string, unknown>>,
  ): AcpSessionRecord | undefined {
    const live = this.sessions.get(sessionId);
    if (live !== undefined || this.sessionDir === undefined || !isAcpSessionId(sessionId))
      return live;
    const stored = storedAcpSession(path.join(this.sessionDir, `${sessionId}.json`), sessionId);
    if (stored === undefined) return undefined;
    // MCP server configs can carry credentials, so they are never stored; a load passes them again.
    const restored = mcpServers !== undefined ? { ...stored, mcpServers } : stored;
    this.sessions.set(sessionId, restored);
    return restored;
  }

  /** Every stored session this process has not loaded. */
  private storedSessions(): AcpSessionRecord[] {
    if (this.sessionDir === undefined) return [];
    let names: string[];
    try {
      names = readdirSync(this.sessionDir);
    } catch {
      return [];
    }
    const found: AcpSessionRecord[] = [];
    for (const name of names) {
      const sessionId = name.endsWith(".json") ? name.slice(0, -".json".length) : "";
      if (!isAcpSessionId(sessionId) || this.sessions.has(sessionId)) continue;
      const stored = storedAcpSession(path.join(this.sessionDir, name), sessionId);
      if (stored !== undefined) found.push(stored);
    }
    return found;
  }

  /** Store a session owner-only, atomically. Best effort: a failed write never breaks the live session. */
  private persistSession(session: AcpSessionRecord): void {
    if (this.sessionDir === undefined) return;
    try {
      mkdirSync(this.sessionDir, { recursive: true, mode: 0o700 });
      const file = path.join(this.sessionDir, `${session.sessionId}.json`);
      const temporary = `${file}.${process.pid}.tmp`;
      const { sessionId, cwd, mode, createdAt, updatedAt } = session;
      // A key typed into a prompt or echoed in a reply must not outlive the turn in a plaintext file.
      const values = knownSecretValuesNow();
      // Only the redacted text is stored: `content` repeats the prompt as sent, attachments included.
      const history = session.history.map(({ role, text, timestamp }) => ({
        role,
        text: redactSecretsInText(text, { values }),
        timestamp,
      }));
      writeFileSync(
        temporary,
        JSON.stringify({ sessionId, cwd, mode, history, createdAt, updatedAt }),
        { mode: 0o600 },
      );
      renameSync(temporary, file);
    } catch {
      // The session keeps working in this process; only a later reload cannot restore it.
    }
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
      error: data !== undefined ? { code, message, data } : { code, message },
    });
  }

  private sendNotification(method: string, params: Record<string, unknown>): void {
    this.writeMessage({ jsonrpc: "2.0", method, params });
  }

  private sendClientRequest(
    method: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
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
        timer,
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
        (this.buffer[start] === 0x0a ||
          this.buffer[start] === 0x0d ||
          this.buffer[start] === 0x20 ||
          this.buffer[start] === 0x09)
      ) {
        start += 1;
      }
      if (start > 0) {
        this.buffer = this.buffer.subarray(start);
        if (this.buffer.length === 0) return;
      }

      // Auto-detect LSP Content-Length framing vs NDJSON
      const headPreview = this.buffer
        .subarray(0, Math.min(32, this.buffer.length))
        .toString("ascii");
      if (/^Content-Length:/i.test(headPreview)) {
        const headerEnd = this.buffer.indexOf("\r\n\r\n");
        if (headerEnd === -1) {
          if (this.buffer.length > ACP_MAX_HEADER_BYTES) {
            this.sendError(
              null,
              ACP_ERROR_CODES.INVALID_REQUEST,
              `Content-Length header exceeds maximum size of ${ACP_MAX_HEADER_BYTES} bytes`,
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
            `Content-Length header exceeds maximum size of ${ACP_MAX_HEADER_BYTES} bytes`,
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
            `Content-Length ${rawLenStr} exceeds maximum frame size of ${this.maxFrameBytes} bytes`,
          );
          this.buffer = Buffer.alloc(0);
          this.close();
          return;
        }
        const bodyStart = headerEnd + 4;
        if (this.buffer.length < bodyStart + contentLength) return;
        const frameText = this.buffer
          .subarray(bodyStart, bodyStart + contentLength)
          .toString("utf8");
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
            `Frame exceeds maximum size of ${this.maxFrameBytes} bytes`,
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
          `Frame exceeds maximum size of ${this.maxFrameBytes} bytes`,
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
      this.sendError(
        id,
        ACP_ERROR_CODES.INVALID_REQUEST,
        'Missing or invalid jsonrpc version (expected "2.0")',
      );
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
          pending.reject(
            new Error(
              typeof errObj.message === "string"
                ? errObj.message
                : "Client returned JSON-RPC error",
            ),
          );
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
      if (
        typeof msg["params"] !== "object" ||
        msg["params"] === null ||
        Array.isArray(msg["params"])
      ) {
        if (id !== undefined) {
          this.sendError(id, ACP_ERROR_CODES.INVALID_PARAMS, "JSON-RPC 'params' must be an object");
        }
        return;
      }
    }
    const params = (msg["params"] as Record<string, unknown> | undefined) ?? {};

    void this.dispatch({
      jsonrpc: "2.0",
      ...(id !== undefined ? { id } : {}),
      method: msg["method"],
      params,
    }).catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      this.stderr?.write(`[omega-acp] unhandled dispatch error: ${message}\n`);
      if (id !== undefined) {
        this.sendError(id, ACP_ERROR_CODES.INTERNAL_ERROR, message);
      }
    });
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
            version: this.serverVersion,
          },
          agentCapabilities: {
            loadSession: true,
            listSessions: true,
            promptCapabilities: {
              image: true,
              audio: false,
              embeddedContext: true,
            },
            mcpCapabilities: {
              http: true,
              sse: true,
            },
          },
          authMethods: [],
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
        this.sendError(
          id,
          ACP_ERROR_CODES.NOT_INITIALIZED,
          "Server must be initialized before calling " + method,
        );
      }
      return;
    }

    if (method === "session/new") {
      const cwd =
        typeof params["cwd"] === "string" && params["cwd"].trim().length > 0
          ? params["cwd"].trim()
          : process.cwd();
      const mcpServers = Array.isArray(params["mcpServers"])
        ? params["mcpServers"].filter(
            (s): s is Record<string, unknown> => typeof s === "object" && s !== null,
          )
        : [];
      let requestedMode: AcpSessionMode = "default";
      if (params["mode"] !== undefined) {
        if (typeof params["mode"] !== "string" || !VALID_MODES.has(params["mode"])) {
          if (id !== undefined) {
            this.sendError(
              id,
              ACP_ERROR_CODES.INVALID_PARAMS,
              `Unsupported mode: ${String(params["mode"])}`,
            );
          }
          return;
        }
        requestedMode = params["mode"] as AcpSessionMode;
      }
      const sessionId = `acp_${randomUUID()}`;
      const createdAt = new Date().toISOString();
      const record: AcpSessionRecord = {
        sessionId,
        cwd,
        mode: requestedMode,
        mcpServers,
        history: [],
        createdAt,
        updatedAt: createdAt,
      };
      this.sessions.set(sessionId, record);
      this.persistSession(record);
      if (id !== undefined) {
        this.sendResponse(id, {
          sessionId,
          modes: {
            currentModeId: record.mode,
            availableModes: [
              {
                id: "default",
                name: "Default",
                description: "Ask before risky edits or shell commands",
              },
              {
                id: "auto-edit",
                name: "Auto Edit",
                description: "Automatically apply workspace file edits",
              },
              {
                id: "plan",
                name: "Plan",
                description: "Analyze and plan changes without mutating files",
              },
              {
                id: "read-only",
                name: "Read Only",
                description: "Inspect code without editing or running commands",
              },
              {
                id: "full-access",
                name: "Full Access",
                description: "Automatically approve all actions",
              },
            ],
          },
        });
      }
      return;
    }

    if (method === "session/list") {
      const requestedCwd = params["cwd"];
      if (requestedCwd !== undefined && typeof requestedCwd !== "string") {
        if (id !== undefined) {
          this.sendError(id, ACP_ERROR_CODES.INVALID_PARAMS, "session/list 'cwd' must be a string");
        }
        return;
      }
      const sessions = [...this.sessions.values(), ...this.storedSessions()]
        .filter((session) => requestedCwd === undefined || session.cwd === requestedCwd)
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .map(toAcpSessionSummary);
      if (id !== undefined) {
        this.sendResponse(id, { sessions });
      }
      return;
    }

    if (method === "session/load") {
      const sessionId = typeof params["sessionId"] === "string" ? params["sessionId"] : "";
      const mcpServers = Array.isArray(params["mcpServers"])
        ? params["mcpServers"].filter(
            (s): s is Record<string, unknown> => typeof s === "object" && s !== null,
          )
        : undefined;
      const session = this.findSession(sessionId, mcpServers);
      if (!session) {
        if (id !== undefined) {
          this.sendError(id, ACP_ERROR_CODES.SESSION_NOT_FOUND, `Unknown sessionId: ${sessionId}`);
        }
        return;
      }
      for (const turn of session.history) {
        this.sendNotification("session/update", {
          sessionId: session.sessionId,
          update: {
            sessionUpdate: turn.role === "user" ? "user_message_chunk" : "agent_message_chunk",
            content: { type: "text", text: turn.text },
          },
        });
      }
      if (id !== undefined) {
        this.sendResponse(id, {
          sessionId: session.sessionId,
          cwd: session.cwd,
          title: toAcpSessionSummary(session).title,
          modes: { currentModeId: session.mode },
        });
      }
      return;
    }

    if (method === "session/set_mode") {
      const sessionId = typeof params["sessionId"] === "string" ? params["sessionId"] : "";
      const modeId = typeof params["modeId"] === "string" ? params["modeId"] : "";
      const session = this.findSession(sessionId);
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
      this.persistSession(session);
      this.sendNotification("session/update", {
        sessionId: session.sessionId,
        update: { sessionUpdate: "current_mode_update", currentModeId: session.mode },
      });
      if (id !== undefined) {
        this.sendResponse(id, { modeId: session.mode });
      }
      return;
    }

    if (method === "session/cancel") {
      const sessionId = typeof params["sessionId"] === "string" ? params["sessionId"] : "";
      const active = this.activeControllers.get(sessionId);
      if (active !== undefined) {
        active.abort(new Error("Cancelled by client via session/cancel"));
      }
      if (id !== undefined) {
        this.sendResponse(id, { cancelled: active !== undefined });
      }
      return;
    }

    if (method === "session/prompt") {
      const sessionId = typeof params["sessionId"] === "string" ? params["sessionId"] : "";
      const session = this.findSession(sessionId);
      if (!session) {
        if (id !== undefined) {
          this.sendError(id, ACP_ERROR_CODES.SESSION_NOT_FOUND, `Unknown sessionId: ${sessionId}`);
        }
        return;
      }
      const rawPrompt = params["prompt"];
      if (!Array.isArray(rawPrompt)) {
        if (id !== undefined) {
          this.sendError(
            id,
            ACP_ERROR_CODES.INVALID_PARAMS,
            "session/prompt requires a 'prompt' array of content blocks",
          );
        }
        return;
      }
      const prompt = normalizePromptBlocks(rawPrompt);
      if (prompt === undefined) {
        if (id !== undefined) {
          this.sendError(
            id,
            ACP_ERROR_CODES.INVALID_PARAMS,
            "session/prompt contains malformed content blocks",
          );
        }
        return;
      }

      // Abort any stale turn for the same session before starting a new turn.
      const prevController = this.activeControllers.get(sessionId);
      if (prevController !== undefined) {
        prevController.abort(new Error("Superseded by newer session/prompt"));
      }

      const controller = new AbortController();
      this.activeControllers.set(sessionId, controller);

      const userText = extractPromptText(prompt);
      const userTimestamp = new Date().toISOString();
      session.history.push({
        role: "user",
        text: userText,
        content: promptBlocksToContent(prompt),
        timestamp: userTimestamp,
      });
      session.updatedAt = userTimestamp;
      const assistantChunks: string[] = [];

      try {
        const result = await this.backend.runPrompt({
          session,
          prompt,
          signal: controller.signal,
          emitUpdate: (update) => {
            if (update.sessionUpdate === "agent_message_chunk") {
              assistantChunks.push(update.content.text);
            }
            this.sendNotification("session/update", {
              sessionId,
              update,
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
                    ...(permReq.rawInput !== undefined ? { rawInput: permReq.rawInput } : {}),
                  },
                  options: permReq.options ?? DEFAULT_PERMISSION_OPTIONS,
                },
                controller.signal,
              );
              return parsePermissionReply(rawReply);
            } catch {
              return { outcome: "cancelled" };
            }
          },
        });

        const joined = assistantChunks.join("");
        if (joined.length > 0) {
          const assistantTimestamp = new Date().toISOString();
          session.history.push({ role: "assistant", text: joined, timestamp: assistantTimestamp });
          session.updatedAt = assistantTimestamp;
        }

        if (id !== undefined) {
          this.sendResponse(id, {
            stopReason: controller.signal.aborted ? "cancelled" : result.stopReason,
            ...(result.usage !== undefined ? { usage: result.usage } : {}),
          });
        }
      } catch (error: unknown) {
        if (controller.signal.aborted) {
          if (id !== undefined) {
            this.sendResponse(id, { stopReason: "cancelled" });
          }
        } else if (id !== undefined) {
          this.sendError(
            id,
            ACP_ERROR_CODES.INTERNAL_ERROR,
            error instanceof Error ? error.message : String(error),
          );
        }
      } finally {
        if (this.activeControllers.get(sessionId) === controller) {
          this.activeControllers.delete(sessionId);
        }
        this.persistSession(session);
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

function toAcpSessionSummary(session: AcpSessionRecord): AcpSessionSummary {
  const firstPrompt = session.history.find((turn) => turn.role === "user")?.text.trim();
  const title =
    firstPrompt && firstPrompt.length > 0
      ? firstPrompt.replace(/\s+/g, " ").slice(0, 80)
      : "New session";
  return {
    sessionId: session.sessionId,
    cwd: session.cwd,
    title,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
  };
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
          ...(typeof res["mimeType"] === "string" ? { mimeType: res["mimeType"] } : {}),
        },
      });
    } else if (obj["type"] === "resource_link" && typeof obj["uri"] === "string") {
      blocks.push({
        type: "resource_link",
        uri: obj["uri"],
        ...(typeof obj["name"] === "string" ? { name: obj["name"] } : {}),
        ...(typeof obj["mimeType"] === "string" ? { mimeType: obj["mimeType"] } : {}),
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

/** The protocol stream {@link installAcpStdioGuard} keeps for frames, and how to undo the guard. */
export interface AcpStdioGuard {
  readonly output: Writable;
  restore(): void;
}

type AcpConsole = Pick<Console, "log" | "info" | "debug">;

/** Keep protocol frames on stdout while routing accidental application output to stderr. */
export function installAcpStdioGuard(
  stdout: Writable = process.stdout,
  stderr: Writable = process.stderr,
  logger: AcpConsole = console,
): AcpStdioGuard {
  const protocolWrite = stdout.write.bind(stdout);
  const originalStdoutWrite = stdout.write;
  const originalConsole = {
    log: logger.log,
    info: logger.info,
    debug: logger.debug,
  };
  const stderrConsole = new Console({ stdout: stderr, stderr });
  const protocolOutput = new Writable({
    write(chunk, encoding, callback) {
      protocolWrite(chunk, encoding, callback);
    },
  });

  const redirectWrite = (
    chunk: string | Uint8Array,
    encodingOrCallback?: BufferEncoding | ((error?: Error | null) => void),
    callback?: (error?: Error | null) => void,
  ): boolean => {
    if (encodingOrCallback === undefined) {
      return stderr.write(chunk);
    }
    if (typeof encodingOrCallback === "function") {
      return stderr.write(chunk, encodingOrCallback);
    }
    return stderr.write(chunk, encodingOrCallback, callback);
  };
  stdout.write = redirectWrite;
  logger.log = stderrConsole.log.bind(stderrConsole);
  logger.info = stderrConsole.info.bind(stderrConsole);
  logger.debug = stderrConsole.debug.bind(stderrConsole);

  return {
    output: protocolOutput,
    restore() {
      stdout.write = originalStdoutWrite;
      logger.log = originalConsole.log;
      logger.info = originalConsole.info;
      logger.debug = originalConsole.debug;
    },
  };
}

/** Convenience launcher for stdio ACP usage (`node dist/acp-server.js`). */
export function startStdioAcpServer(
  options: Omit<AcpServerOptions, "input" | "output" | "stderr"> = {},
  stdioGuard: AcpStdioGuard = installAcpStdioGuard(),
): AcpServer {
  const server = new AcpServer({
    input: process.stdin,
    output: stdioGuard.output,
    stderr: process.stderr,
    ...options,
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
  const stdioGuard = installAcpStdioGuard();
  const useEchoTest =
    process.argv.includes("--echo-test") || process.env["OMEGA_ACP_ECHO_TEST"] === "1";
  startStdioAcpServer(
    {
      backend: useEchoTest ? createDefaultAcpBackend() : createOmegaAcpBackend(),
      sessionDir: defaultAcpSessionDirectory(),
    },
    stdioGuard,
  );
}
