import { createHash } from "node:crypto";
import { Buffer } from "node:buffer";
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { TextDecoder } from "node:util";
import type { Worker } from "node:worker_threads";
import { startInlineWorker } from "@omega/studio";
import {
  createCoreAgentToolkit,
  createWideResearchTool,
  defineTool,
  hardenIntrinsicsSource, type JsonValue,
  type MemoryPolicy,
  type Message,
  type ModelProvider,
  type OmegaAgent,
  type SandboxDirectoryEntry,
  type ToolDefinition, withBuiltInToolIdentity
} from "@omega/core";
import { ownField } from "../own-fields.js";
import { parseChatUserId } from "./chat-user-id.js";
import { chatCapabilityOperatingInstructions } from "./capability-operating-instructions/index.js";
import {
  renderOmegaTuiSelfAwareness,
  type OmegaTuiSelfAwarenessInput,
} from "./tui-self-awareness.js";
import {
  chatToolSurfaceVisibleTools,
  resolveChatToolSurface,
  type ChatToolSurface,
} from "./tool-surface.js";
import {
  boundedHits,
  optionalNumberArg,
  optionalStringArg,
  requiredStringArg,
  truncateText,
  valueAfter
} from "./utils.js";
import { createTaskTreePlannerTool } from "./task-tree-tool.js";
import { searchWorkspaceInventory } from "./context-files.js";
import {
  createCooperativeDelegateSocietyTool,
  type ChatDelegateSocietyWiring,
} from "./delegate-society-wiring.js";

export const CHAT_AGENT_ID = "omega-chat";
export { chatCapabilityOperatingInstructions };
export {
  resolveChatBackend,
  type ChatBackendResolution,
} from "./backend-resolution.js";
export {
  createDelegateSocietyWiring,
  resolveDelegateSocietyMaxConcurrentSubtasks,
  type ChatDelegateSocietyWiring,
  type DelegateSocietyMemberBinding,
} from "./delegate-society-wiring.js";

export interface ChatToolsOptions {
  /** Exact release mode may explicitly disable the normal terminal/shell command deadline. */
  readonly defaultTimeoutMs?: number;
  /** Recursive file discovery gets a tighter interactive deadline than arbitrary shell work. */
  readonly findFilesTimeoutMs?: number; /** Offer background shell jobs (`shell` with `background`, `shell_output`, `shell_kill`); the chat tool runtime turns it on. */ readonly backgroundJobs?: boolean;
  /**
   * Attach-later cooperative wiring for `delegate_to_society`. The live runtime, current agent,
   * session, and UI sinks are bound after the initial tool list has been constructed.
   */
  readonly delegateSociety?: ChatDelegateSocietyWiring;
}

/** Broad repository discovery should return or fail with narrowing guidance before the TUI looks frozen. */
export const CHAT_FIND_FILES_TIMEOUT_MS = 10_000;

export function chatProviderCanViewImages(provider: ModelProvider): boolean {
  return provider.supports.includes("image") && provider.toolResultMedia?.includes("image") === true;
}

/** Canonical dormant definition used when a live provider rebind upgrades into image-tool support. */
export function createChatViewImageTool(): ToolDefinition {
  const tool = createCoreAgentToolkit({ enableViewImage: true }).find((candidate) => candidate.name === "view_image");
  if (tool === undefined) throw new Error("Core chat toolkit did not construct view_image.");
  return tool;
}

/** Recompute the provider-visible image tool without mutating the shared live-tool array. */
export function chatToolsForProvider(
  provider: ModelProvider,
  tools: readonly ToolDefinition[],
  viewImageTool?: ToolDefinition,
): ToolDefinition[] {
  const existing = tools.find((tool) => tool.name === "view_image");
  if (!chatProviderCanViewImages(provider)) return tools.filter((tool) => tool.name !== "view_image");
  if (existing !== undefined) return [...tools];
  return viewImageTool !== undefined ? [...tools, viewImageTool] : [...tools];
}

export function chatTools(
  provider: ModelProvider,
  options: ChatToolsOptions = {},
): ToolDefinition[] {
  const findFilesTimeoutMs = options.findFilesTimeoutMs
    ?? (options.defaultTimeoutMs === 0
      ? 0
      : Math.min(options.defaultTimeoutMs ?? 60_000, CHAT_FIND_FILES_TIMEOUT_MS));
  const coreTools = createCoreAgentToolkit({
    enableViewImage: chatProviderCanViewImages(provider),
    salienceCompression: true,
    maxOutputChars: 18_000,
    ...(options.defaultTimeoutMs !== undefined ? { defaultTimeoutMs: options.defaultTimeoutMs } : {}),
    findFilesTimeoutMs,
    terminalApproval: { mode: "always", reason: "Destructive/irreversible commands are confirmed before they run (Phase 3C)." },
    fileWriteApproval: { mode: "always", reason: "Interactive edits are diff-reviewed before they land (X5)." },
    fileDeleteApproval: { mode: "always", reason: "Deleting a file is irreversible; confirm before it happens." },
    shellApproval: { mode: "always", reason: "Shell command lines are confirmed before they run." },
    editApproval: { mode: "always", reason: "Surgical edits are diff-reviewed before they land." },
    networkApproval: { mode: "on-risk", reason: "Fetching a URL contacts an external network service." },
    // F7 — a whole command line sent to terminal_exec (`npm test | tail`) runs the way `shell` runs it
    // instead of failing execvp; the chat gate grades such a call as a shell line (approval-gate.ts).
    terminalExecShellLines: "shell", ...(options.backgroundJobs === true ? { backgroundJobs: true } : {})
  });
  return [
    ...coreTools,
    chatSearchTool(),
    workspaceSearchTool(),
    createTaskTreePlannerTool(provider),
    // Wide research: the governed "do X for each of these N things" primitive. Per-item calls run through
    // the SAME chat provider (and thus whatever spend ledger / budget route it carries — exactly the
    // plan_task_tree and delegate_to_society precedent), with bounds single-sourced from the core
    // fan-out contract. Esc reaches the fan-out through the calling run's own signal, which the core
    // runtime now hands every tool on its execution context — no construction-time signal needed.
    createWideResearchTool({ provider }),
    createCooperativeDelegateSocietyTool({
      provider,
      ...(options.delegateSociety !== undefined ? { wiring: options.delegateSociety } : {}),
      termination: {
        maxWallClockMs: 5 * 60_000,
        perSubtaskMs: 3 * 60_000,
      },
    })
  ];
}

export function latestAssistantMessageText(history: readonly Message[]): string {
  return nthLatestAssistantMessageText(history, 1);
}

export function nthLatestAssistantMessageText(history: readonly Message[], ordinal: number): string {
  if (!Number.isInteger(ordinal) || ordinal < 1) {
    return "";
  }
  let seen = 0;
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const message = history[index];
    if (message?.role === "assistant") {
      seen += 1;
      if (seen !== ordinal) {
        continue;
      }
      return typeof message.content === "string" ? message.content : JSON.stringify(message.content);
    }
  }
  return "";
}

const CHAT_SEARCH_MAX_DIRECTORIES = 1_000;
const CHAT_SEARCH_MAX_FILES = 5_000;
const CHAT_SEARCH_MAX_FILE_BYTES = 1024 * 1024;
const CHAT_SEARCH_MAX_TOTAL_READ_BYTES = 32 * 1024 * 1024;
const CHAT_SEARCH_MAX_DURATION_MS = 5_000;
const CHAT_SEARCH_MAX_REGEX_CHARS = 256;
const CHAT_SEARCH_MAX_REGEX_OPERATION_MS = 500;
// The worker's realm has its own built-in prototypes: it freezes them first, before it reads the pattern (P-POLL ruling 57).
const CHAT_SEARCH_REGEX_WORKER_SOURCE = hardenIntrinsicsSource() + String.raw`
  const { parentPort, workerData } = require("node:worker_threads");
  const matcher = new RegExp(workerData.pattern);

  parentPort.on("message", ({ id, content, maxHits }) => {
    const matchingLineIndexes = [];
    const lines = content.split("\n");
    for (let index = 0; index < lines.length && matchingLineIndexes.length < maxHits; index += 1) {
      matcher.lastIndex = 0;
      if (matcher.test(lines[index])) matchingLineIndexes.push(index);
    }
    parentPort.postMessage({ id, matchingLineIndexes });
  });
`;

/** Names whose contents are ordinarily generated, vendored, cached, or runtime-private. */
const CHAT_SEARCH_DEFAULT_EXCLUDED_DIRECTORIES = new Set([
  ".cache",
  ".git",
  ".hg",
  ".next",
  ".nuxt",
  ".omega",
  ".pnpm-store",
  ".svn",
  ".svelte-kit",
  ".turbo",
  ".venv",
  ".yarn",
  "__pycache__",
  "build",
  "coverage",
  "dist",
  "node_modules",
  "out",
  "target",
  "vendor",
  "venv"
]);

type ChatSearchStopReason =
  | "directory_limit"
  | "directory_entry_limit"
  | "file_limit"
  | "hit_limit"
  | "read_byte_limit"
  | "time_limit";

class ChatSearchDeadlineError extends Error {
  constructor() {
    super("file_search operation exceeded its wall-clock deadline");
    this.name = "ChatSearchDeadlineError";
  }
}

interface ChatSearchRegexWorkerResponse {
  readonly id: number;
  readonly matchingLineIndexes: readonly number[];
}

interface PendingChatSearchRegexOperation {
  readonly id: number;
  readonly resolve: (matchingLineIndexes: readonly number[]) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

/**
 * Runs caller-provided regular expressions outside the TUI event loop. JavaScript's RegExp
 * implementation cannot be interrupted in-process, so structural screening alone can never be a
 * complete ReDoS defense. A timed-out operation terminates the worker that is running it.
 */
class ChatSearchRegexWorker {
  readonly #worker: Worker;
  #nextOperationId = 0;
  #pending: PendingChatSearchRegexOperation | undefined;
  #terminated = false;

  constructor(pattern: string) {
    // Preserve the ordinary synchronous syntax error before creating the worker.
    void new RegExp(pattern);
    // Source held in this module, not a file found by name (module-scope.ts).
    this.#worker = startInlineWorker(CHAT_SEARCH_REGEX_WORKER_SOURCE, {
      workerData: { pattern },
    });
    this.#worker.on("message", (response: ChatSearchRegexWorkerResponse) => {
      const pending = this.#pending;
      if (pending === undefined || response.id !== pending.id) return;
      this.#pending = undefined;
      clearTimeout(pending.timer);
      pending.resolve(response.matchingLineIndexes);
    });
    this.#worker.on("error", (error: Error) => this.#fail(error));
    this.#worker.on("exit", (code) => {
      if (!this.#terminated && code !== 0) {
        this.#fail(new Error(`file_search regex worker exited with code ${code}`));
      }
    });
  }

  matchLineIndexes(
    content: string,
    maxHits: number,
    searchDeadlineAtMs: number,
  ): Promise<readonly number[]> {
    if (this.#terminated) {
      return Promise.reject(new ChatSearchDeadlineError());
    }
    if (this.#pending !== undefined) {
      return Promise.reject(new Error("file_search regex worker received overlapping operations"));
    }
    const remainingMs = Math.min(
      CHAT_SEARCH_MAX_REGEX_OPERATION_MS,
      searchDeadlineAtMs - Date.now(),
    );
    if (remainingMs <= 0) {
      this.terminate();
      return Promise.reject(new ChatSearchDeadlineError());
    }

    return new Promise<readonly number[]>((resolve, reject) => {
      const id = ++this.#nextOperationId;
      const timer = setTimeout(() => this.#fail(new ChatSearchDeadlineError()), remainingMs);
      this.#pending = { id, resolve, reject, timer };
      try {
        this.#worker.postMessage({ id, content, maxHits });
      } catch (error) {
        this.#fail(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  terminate(): void {
    if (this.#terminated) return;
    this.#terminated = true;
    const pending = this.#pending;
    this.#pending = undefined;
    if (pending !== undefined) {
      clearTimeout(pending.timer);
      pending.reject(new ChatSearchDeadlineError());
    }
    void this.#worker.terminate().catch(() => undefined);
  }

  #fail(error: Error): void {
    const pending = this.#pending;
    this.#pending = undefined;
    if (pending !== undefined) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    if (!this.#terminated) {
      this.#terminated = true;
      void this.#worker.terminate().catch(() => undefined);
    }
  }
}

async function awaitChatSearchOperation<T>(operation: Promise<T>, deadlineAtMs: number): Promise<T> {
  const remainingMs = deadlineAtMs - Date.now();
  if (remainingMs <= 0) throw new ChatSearchDeadlineError();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new ChatSearchDeadlineError()), remainingMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function assertSafeChatSearchRegex(pattern: string): void {
  if (pattern.length > CHAT_SEARCH_MAX_REGEX_CHARS) {
    throw new Error(`file_search regex exceeds the ${CHAT_SEARCH_MAX_REGEX_CHARS}-character safety limit.`);
  }
  // Reject obvious high-risk expressions without spending a worker. The isolated worker deadline
  // below remains the load-bearing defense because no structural screen recognizes every ReDoS.
  const withoutEscapes = pattern.replace(/\\./gu, "");
  const nestedQuantifier = /\((?:\?[:=!<])?[^)]*[*+{][^)]*\)\s*(?:[*+{])/u.test(withoutEscapes);
  const repeatedAlternation = /\((?:\?[:=!<])?[^)]*\|[^)]*\)\s*(?:[*+{])/u.test(withoutEscapes);
  const backreference = /\\(?:[1-9]|k<)/u.test(pattern);
  const repeatedWildcard = /\.\*[^\n]{0,64}\.\*/u.test(withoutEscapes);
  if (nestedQuantifier || repeatedAlternation || backreference || repeatedWildcard) {
    throw new Error("file_search refused a regular expression with unsafe backtracking structure.");
  }
}

function chatSearchChildPath(parent: string, name: string): string {
  return parent === "." ? name : `${parent.replace(/\/$/u, "")}/${name}`;
}

function chatSearchEntryOrder(left: SandboxDirectoryEntry, right: SandboxDirectoryEntry): number {
  return left.name.localeCompare(right.name);
}

function decodeChatSearchText(bytes: Uint8Array): string | undefined {
  // A NUL is a reliable and cheap signal for the binary formats that commonly sit beside source.
  if (bytes.includes(0)) return undefined;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

export function chatSearchTool(): ToolDefinition {
  return defineTool({
    name: "file_search",
    description:
      "Search workspace files for a substring or regular expression, returning matching files and " +
      "line hits. Read-only; scoped to the active sandbox root and its anti-leak policy.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Substring or regular expression to search for." },
        path: { type: "string", description: "Directory to search under, relative to the sandbox root (default: root)." },
        regex: { type: "boolean", description: "Treat the query as a regular expression (default: false, literal substring)." },
        maxHits: { type: "number", description: "Maximum hits to return, capped by the tool." }
      },
      required: ["query"],
      additionalProperties: false
    },
    annotations: withBuiltInToolIdentity("file_search", {
      title: "Search files",
      readOnly: true,
      destructive: false,
      idempotent: true,
      openWorld: false,
      risk: "low",
      approval: { mode: "never", reason: "Search is read-only and scoped to the sandbox root." },
      provenance: { kind: "local", source: "@omega/cli/chat/agent-runtime" },
      repeatPolicy: "reuse-until-mutation"
    }),
    async execute(input, context) {
      const query = requiredStringArg(input, "query");
      const dir = optionalStringArg(input, "path") ?? ".";
      const useRegex = input.regex === true;
      const maxHits = boundedHits(optionalNumberArg(input, "maxHits"));
      if (useRegex) assertSafeChatSearchRegex(query);
      const regexWorker = useRegex ? new ChatSearchRegexWorker(query) : undefined;

      const hitsByFile: Array<{ readonly path: string; readonly line: number; readonly text: string }> = [];
      const files = new Set<string>();
      const queue: string[] = [dir];
      const visited = new Set<string>();
      const stopReasons = new Set<ChatSearchStopReason>();
      const startedAt = Date.now();
      const deadlineAtMs = startedAt + CHAT_SEARCH_MAX_DURATION_MS;
      let queueIndex = 0;
      let visitedDirectories = 0;
      let listedDirectories = 0;
      let consideredFiles = 0;
      let scannedFiles = 0;
      let readBytes = 0;
      let excludedDirectories = 0;
      let skippedLargeFiles = 0;
      let skippedBinaryFiles = 0;
      let skippedSpecialEntries = 0;
      let unreadableFiles = 0;
      let inaccessibleDirectories = 0;
      let fallbackWholeFileReads = 0;

      const timeLimitReached = (): boolean => {
        if (Date.now() - startedAt < CHAT_SEARCH_MAX_DURATION_MS) return false;
        stopReasons.add("time_limit");
        return true;
      };

      try {
        search:
        while (queueIndex < queue.length) {
        if (timeLimitReached()) break;
        if (visitedDirectories >= CHAT_SEARCH_MAX_DIRECTORIES) {
          stopReasons.add("directory_limit");
          break;
        }
        const current = queue[queueIndex] as string;
        queueIndex += 1;
        if (visited.has(current)) {
          continue;
        }
        visited.add(current);
        visitedDirectories += 1;

        let entries: SandboxDirectoryEntry[];
        const hasDetailedEntries = typeof context.sandbox.listEntriesBounded === "function"
          || typeof context.sandbox.listEntries === "function";
        try {
          if (typeof context.sandbox.listEntriesBounded === "function") {
            const remainingFiles = CHAT_SEARCH_MAX_FILES - consideredFiles;
            const remainingDirectories = CHAT_SEARCH_MAX_DIRECTORIES - visitedDirectories;
            const listing = await awaitChatSearchOperation(
              context.sandbox.listEntriesBounded(current, {
                maxEntries: Math.max(1, remainingFiles + remainingDirectories),
                maxFileMetadataEntries: remainingFiles,
                metadataDeadlineAtMs: deadlineAtMs,
                deadlineAtMs
              }),
              deadlineAtMs
            );
            if (!listing.complete) {
              stopReasons.add("time_limit");
              break;
            }
            if (listing.truncated) stopReasons.add("directory_entry_limit");
            entries = [...listing.entries].sort(chatSearchEntryOrder);
          } else if (typeof context.sandbox.listEntries === "function") {
            entries = [...await awaitChatSearchOperation(context.sandbox.listEntries(current, {
              maxFileMetadataEntries: CHAT_SEARCH_MAX_FILES - consideredFiles,
              metadataDeadlineAtMs: deadlineAtMs
            }), deadlineAtMs)].sort(chatSearchEntryOrder);
          } else {
            entries = (await awaitChatSearchOperation(context.sandbox.listFiles(current), deadlineAtMs))
                .sort((left, right) => left.localeCompare(right))
                .map((name) => ({ name, kind: "other" as const }));
          }
        } catch (error) {
          if (error instanceof ChatSearchDeadlineError) {
            stopReasons.add("time_limit");
            break;
          }
          inaccessibleDirectories += 1;
          continue;
        }
        listedDirectories += 1;

        for (const entry of entries) {
          if (timeLimitReached()) break search;
          const childRel = chatSearchChildPath(current, entry.name);

          if (hasDetailedEntries && entry.kind === "directory") {
            if (CHAT_SEARCH_DEFAULT_EXCLUDED_DIRECTORIES.has(entry.name)) {
              excludedDirectories += 1;
              continue;
            }
            if (queue.length - queueIndex >= CHAT_SEARCH_MAX_DIRECTORIES) {
              stopReasons.add("directory_limit");
              continue;
            }
            queue.push(childRel);
            continue;
          }
          if (hasDetailedEntries && entry.kind !== "file") {
            skippedSpecialEntries += 1;
            continue;
          }
          if (consideredFiles >= CHAT_SEARCH_MAX_FILES) {
            stopReasons.add("file_limit");
            break search;
          }
          consideredFiles += 1;
          if (entry.size !== undefined && entry.size > CHAT_SEARCH_MAX_FILE_BYTES) {
            skippedLargeFiles += 1;
            continue;
          }
          const remainingReadBytes = CHAT_SEARCH_MAX_TOTAL_READ_BYTES - readBytes;
          if (remainingReadBytes <= 0 || (entry.size !== undefined && entry.size > remainingReadBytes)) {
            stopReasons.add("read_byte_limit");
            break search;
          }

          let content: string;
          try {
            if (typeof context.sandbox.readFileBytes === "function") {
              const knownSize = entry.size;
              const maxReadBytes = knownSize !== undefined
                ? Math.max(1, knownSize)
                : Math.min(CHAT_SEARCH_MAX_FILE_BYTES + 1, remainingReadBytes);
              const bytes = await awaitChatSearchOperation(
                context.sandbox.readFileBytes(childRel, maxReadBytes),
                deadlineAtMs,
              );
              readBytes += bytes.byteLength;
              if (knownSize === undefined && bytes.byteLength === maxReadBytes) {
                if (maxReadBytes > CHAT_SEARCH_MAX_FILE_BYTES) {
                  skippedLargeFiles += 1;
                  continue;
                }
                stopReasons.add("read_byte_limit");
                break search;
              }
              const decoded = decodeChatSearchText(bytes);
              if (decoded === undefined) {
                skippedBinaryFiles += 1;
                continue;
              }
              content = decoded;
            } else {
              fallbackWholeFileReads += 1;
              content = await awaitChatSearchOperation(context.sandbox.readFile(childRel), deadlineAtMs);
              const contentBytes = Buffer.byteLength(content, "utf8");
              readBytes += contentBytes;
              if (contentBytes > CHAT_SEARCH_MAX_FILE_BYTES) {
                skippedLargeFiles += 1;
                continue;
              }
              if (readBytes > CHAT_SEARCH_MAX_TOTAL_READ_BYTES) {
                stopReasons.add("read_byte_limit");
                break search;
              }
              if (content.includes("\0")) {
                skippedBinaryFiles += 1;
                continue;
              }
            }
          } catch (error) {
            if (error instanceof ChatSearchDeadlineError) {
              stopReasons.add("time_limit");
              break search;
            }
            // Older Sandbox implementations expose names only. Preserve directory traversal there,
            // but never guess when listEntries already told us this was a regular file.
            if (!hasDetailedEntries) {
              if (CHAT_SEARCH_DEFAULT_EXCLUDED_DIRECTORIES.has(entry.name)) {
                excludedDirectories += 1;
              } else if (queue.length - queueIndex < CHAT_SEARCH_MAX_DIRECTORIES) {
                queue.push(childRel);
              } else {
                stopReasons.add("directory_limit");
              }
            } else {
              unreadableFiles += 1;
            }
            continue;
          }
          scannedFiles += 1;
          const lines = content.split("\n");
          let matchingLineIndexes: readonly number[];
          if (regexWorker !== undefined) {
            try {
              matchingLineIndexes = await regexWorker.matchLineIndexes(
                content,
                maxHits - hitsByFile.length,
                deadlineAtMs,
              );
            } catch (error) {
              if (error instanceof ChatSearchDeadlineError) {
                stopReasons.add("time_limit");
                break search;
              }
              throw error;
            }
          } else {
            const literalMatches: number[] = [];
            for (let index = 0; index < lines.length; index += 1) {
              if (index % 128 === 0 && timeLimitReached()) break search;
              if ((lines[index] as string).includes(query)) literalMatches.push(index);
            }
            matchingLineIndexes = literalMatches;
          }

          for (const index of matchingLineIndexes) {
            const text = lines[index];
            if (text !== undefined) {
              files.add(childRel);
              hitsByFile.push({ path: childRel, line: index + 1, text: truncateText(text, 200) });
              if (hitsByFile.length >= maxHits) {
                stopReasons.add("hit_limit");
                break search;
              }
            }
          }
        }
        }
      } finally {
        regexWorker?.terminate();
      }

      const elapsedMs = Date.now() - startedAt;
      const truncated = stopReasons.size > 0;

      return {
        query,
        path: dir,
        hits: hitsByFile.length,
        files: files.size,
        ...(truncated ? { truncated: true } : {}),
        matches: hitsByFile as unknown as JsonValue,
        telemetry: {
          limits: {
            maxDirectories: CHAT_SEARCH_MAX_DIRECTORIES,
            maxFiles: CHAT_SEARCH_MAX_FILES,
            maxFileBytes: CHAT_SEARCH_MAX_FILE_BYTES,
            maxTotalReadBytes: CHAT_SEARCH_MAX_TOTAL_READ_BYTES,
            maxDurationMs: CHAT_SEARCH_MAX_DURATION_MS,
            maxRegexOperationMs: CHAT_SEARCH_MAX_REGEX_OPERATION_MS
          },
          visitedDirectories,
          listedDirectories,
          consideredFiles,
          scannedFiles,
          readBytes,
          excludedDirectories,
          skippedLargeFiles,
          skippedBinaryFiles,
          skippedSpecialEntries,
          unreadableFiles,
          inaccessibleDirectories,
          boundedByteReads: typeof context.sandbox.readFileBytes === "function",
          directoryEntryMetadata: typeof context.sandbox.listEntries === "function",
          fallbackWholeFileReads,
          elapsedMs,
          stopReasons: [...stopReasons]
        },
        evidence: {
          query,
          fileList: [...files].slice(0, 20)
        }
      };
    }
  });
}

export function workspaceSearchTool(): ToolDefinition {
  return defineTool({
    name: "workspace_search",
    description:
      "Search the persistent workspace path inventory by path substring. Read-only; returns bounded " +
      "file and directory metadata from the active sandbox without rescanning file contents. The inventory " +
      "is reused until /map-refresh or a new session observes a refresh.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Case-insensitive substring to match in indexed paths." },
        path: { type: "string", description: "Optional directory prefix, relative to the workspace root." },
        maxHits: { type: "number", description: "Maximum matching paths to return, capped at 200." }
      },
      required: ["query"],
      additionalProperties: false
    },
    annotations: withBuiltInToolIdentity("workspace_search", {
      title: "Search workspace paths",
      readOnly: true,
      destructive: false,
      idempotent: true,
      openWorld: false,
      risk: "low",
      approval: { mode: "never", reason: "Workspace inventory search is read-only and sandbox-scoped." },
      provenance: { kind: "local", source: "@omega/cli/chat/workspace-inventory" },
      repeatPolicy: "reuse-until-mutation"
    }),
    async execute(input, context) {
      const query = requiredStringArg(input, "query");
      const pathPrefix = optionalStringArg(input, "path");
      const maxHits = optionalNumberArg(input, "maxHits") ?? 50;
      const result = await searchWorkspaceInventory(context.sandbox, query, pathPrefix, maxHits, context.signal);
      return {
        query: result.query,
        path: result.path,
        total: result.total,
        truncated: result.truncated,
        inventory: { ...result.inventory },
        matches: result.matches.map((entry) => ({
          path: entry.path,
          kind: entry.kind,
          ...(entry.size !== undefined ? { size: entry.size } : {}),
          ...(entry.modifiedAt !== undefined ? { modifiedAt: entry.modifiedAt } : {}),
          ...(entry.hash !== undefined ? { hash: entry.hash } : {})
        }))
      };
    }
  });
}

export type ChatMemoryProfile = "off" | "conversational-fixed50" | "conversational-model100";

export interface ChatOperatingEnvironment {
  /** Host-selected recall profile; absent reads OMEGA_CHAT_MEMORY_PROFILE, off disables the profile. */
  readonly memoryProfile?: ChatMemoryProfile;
  /** Host opt-in for evidence-first memory answers; profiles alone never enable it. @default false */
  readonly answerFromRecalledEvidence?: boolean;
  /** A host's explicit policy wins over profile defaults and the answer opt-in; no untrusted prompt chooses these fields. */
  readonly memoryPolicy?: MemoryPolicy;
  /** Configured `memoryPolicy` scopes and kinds, applied on top of the resolved recall profile. */
  readonly memoryOverrides?: Partial<Pick<MemoryPolicy, "scopes" | "kinds">>;
  readonly cwd?: string;
  readonly platform?: string;
  readonly date?: string;
  readonly model?: string;
  readonly permissionMode?: string;
  readonly browserAutonomy?: string;
  readonly connectors?: readonly string[];
  readonly organs?: readonly string[];
  readonly coordination?: readonly string[];
  /**
   * The tool surface the runtime sends (`createChatOmegaRuntime().toolSurface`). Absent, it is
   * resolved from `OMEGA_CHAT_TOOL_SURFACE` over the tools given, with no operator-enabled extras.
   */
  readonly toolSurface?: ChatToolSurface;
  /** the chat's `--user`; with it the memory policy recalls user scope too. Absent: no user. */
  readonly userId?: string;
  /**
   * Live interactive TUI/CLI self-awareness snapshot derived from registered slash commands,
   * mounted/deferred tools, MCP servers, loaded skills/hooks, memory, sandbox, and browser state.
   * Omitted on headless/one-shot (`lean`) runs and society sub-member prompts.
   */
  readonly tuiSelfAwareness?: OmegaTuiSelfAwarenessInput;
  /** Render density for `tuiSelfAwareness` (`compact` by default on core surface; `detailed` on full or capability turns). */
  readonly tuiSelfAwarenessDetail?: "compact" | "detailed";
}

export function renderOperatingEnvironment(environment: ChatOperatingEnvironment): string {
  const lines: string[] = [];
  if (environment.cwd !== undefined && environment.cwd.length > 0) lines.push(`- Working directory: ${environment.cwd}`);
  if (environment.platform !== undefined && environment.platform.length > 0) lines.push(`- Platform: ${environment.platform}`);
  if (environment.date !== undefined && environment.date.length > 0) lines.push(`- Today's date: ${environment.date}`);
  if (environment.model !== undefined && environment.model.length > 0) lines.push(`- Active model: ${environment.model}`);
  if (environment.permissionMode !== undefined && environment.permissionMode.length > 0) {
    lines.push(`- Approval posture: ${environment.permissionMode} (governs which actions run without asking you)`);
  }
  if (environment.browserAutonomy !== undefined && environment.browserAutonomy.length > 0) {
    lines.push(`- Browser autonomy: ${environment.browserAutonomy}`);
  }
  if (environment.connectors !== undefined && environment.connectors.length > 0) {
    lines.push(`- Connected integrations: ${environment.connectors.join(", ")}`);
  }
  if (environment.organs !== undefined && environment.organs.length > 0) {
    lines.push(`- Active cognitive organs: ${environment.organs.join(", ")}`);
  }
  if (environment.coordination !== undefined && environment.coordination.length > 0) {
    lines.push(
      `- Coordination surfaces: ${environment.coordination.join(", ")}; decompose genuinely complex multi-part work through the task tree or society; answer simple turns directly.`
    );
  }
  return lines.length === 0 ? "" : ["# Operating environment", ...lines].join("\n");
}

/**
 * Chat wording for a question memory cannot answer. The core automatic answer contract asks for the bare reply
 * "not in memory" (benchmarks read that contract, so core keeps it); in chat that fragment reads as broken on screen.
 * Chat composes this line into its own instructions, ahead of the memory context, so only chat requests carry it,
 * and the model reads it before the core contract it overrides.
 *
 * One short line with no heading: the lean coding turn sends this prompt with the core tools under a 25000-char cap
 * (live-controller-tool-surface.test.ts), and a longer section with a heading took that request over the cap.
 * agent-runtime-not-in-memory.test.ts quotes this text, so a wording change is a reviewed test change.
 */
export const CHAT_NOT_IN_MEMORY_INSTRUCTIONS =
  "Not in memory? Say what is missing in one sentence.";

function safeCwd(): string {
  try {
    return process.cwd();
  } catch {
    return "";
  }
}

export function chatAgent(
  model: string,
  tools: readonly ToolDefinition[],
  projectInstructions?: string,
  environment?: ChatOperatingEnvironment
): OmegaAgent {
  const resolvedEnvironment: ChatOperatingEnvironment = {
    cwd: environment?.cwd ?? safeCwd(),
    platform: environment?.platform ?? `${process.platform}-${process.arch}`,
    model: environment?.model ?? model,
    ...(environment?.date !== undefined ? { date: environment.date } : {}),
    ...(environment?.permissionMode !== undefined ? { permissionMode: environment.permissionMode } : {}),
    ...(environment?.browserAutonomy !== undefined ? { browserAutonomy: environment.browserAutonomy } : {}),
    ...(environment?.connectors !== undefined ? { connectors: environment.connectors } : {}),
    ...(environment?.organs !== undefined ? { organs: environment.organs } : {}),
    ...(environment?.coordination !== undefined ? { coordination: environment.coordination } : {}),
  };
  // The prompt describes what the model is SHOWN; `spec.tools` below stays the full inventory,
  // because the runtime's callable check reads it and every deferred tool must remain executable.
  const surface = environment?.toolSurface ?? resolveChatToolSurface({ env: process.env, tools });
  const visibleTools = chatToolSurfaceVisibleTools(surface, tools);
  const deferredToolNames = tools.map((tool) => tool.name).filter((name) => surface.deferred.has(name));
  const { coordination: _manifestCoordination, ...environmentWithoutCoordination } = resolvedEnvironment;
  const memory = environment?.memoryPolicy ?? chatMemoryPolicy(
    environment?.memoryProfile ?? resolveChatMemoryProfile(process.env["OMEGA_CHAT_MEMORY_PROFILE"]),
    environment === undefined ? undefined : ownField(environment, "answerFromRecalledEvidence"),
    environment?.userId,
    environment?.memoryOverrides
  );
  // One renderer for the chat prompt and for society members' prompts: capability guidance, the
  // not-in-memory wording when memory is on, the environment (coordination limited to tools the reader is
  // shown), optional interactive TUI self-awareness (root chat only, never delegated members), and
  // project instructions.
  const render = (
    capabilities: string,
    shown: (name: string) => boolean,
    includeTuiSelfAwareness: boolean,
  ): string => {
    const coordination = resolvedEnvironment.coordination?.filter(shown);
    const tuiSelfAwarenessSection = includeTuiSelfAwareness && environment?.tuiSelfAwareness !== undefined
      ? renderOmegaTuiSelfAwareness(
          {
            ...environment.tuiSelfAwareness,
            activeTools: environment.tuiSelfAwareness.activeTools ?? visibleTools.map((tool) => tool.name),
            deferredTools: environment.tuiSelfAwareness.deferredTools ?? deferredToolNames,
            ...(environment.tuiSelfAwareness.model === undefined && resolvedEnvironment.model !== undefined
              ? { model: resolvedEnvironment.model }
              : {}),
            ...(environment.tuiSelfAwareness.workspacePath === undefined && resolvedEnvironment.cwd !== undefined
              ? { workspacePath: resolvedEnvironment.cwd }
              : {}),
            ...(environment.tuiSelfAwareness.permissionMode === undefined && resolvedEnvironment.permissionMode !== undefined
              ? { permissionMode: resolvedEnvironment.permissionMode }
              : {}),
            ...(environment.tuiSelfAwareness.memory === undefined
              ? { memory: { enabled: memory.enabled, learningEnabled: true, scopes: memory.scopes } }
              : {}),
          },
          { detail: environment.tuiSelfAwarenessDetail ?? (surface.mode === "full" ? "detailed" : "compact") },
        )
      : undefined;
    return [
      capabilities,
      memory.enabled ? CHAT_NOT_IN_MEMORY_INSTRUCTIONS : undefined,
      renderOperatingEnvironment({
        ...environmentWithoutCoordination,
        ...(coordination !== undefined && coordination.length > 0 ? { coordination } : {}),
      }),
      tuiSelfAwarenessSection,
      projectInstructions,
    ].filter((part): part is string => part !== undefined && part.length > 0).join("\n\n");
  };
const LEAN_HEADLESS_ENGINEERING_INSTRUCTIONS = [
  "You are Omega, an expert autonomous software and systems engineering agent. Act decisively via tools to optimize correctness, verification, and minimal turns:",
  "- Decompose all requirements upfront (paths, flat/nested CSV/JSON schemas, tolerances, plural exhaustiveness, permissions) and batch independent reads in parallel.",
  "- Keep internal reasoning crisp on routine turns; issue concrete tool calls promptly, filter bulky logs cleanly, and use view_image (or file_read on images/plots) rather than guessing.",
  "- Shell defaults to 60s: pass timeoutMs/background:true for long runs, use non-interactive flags (-y, -interaction=nonstopmode, </dev/null), and launch production/service daemons via setsid (<cmd> </dev/null >/tmp/svc.log 2>&1 &).",
  "- Prefer surgical edits over lossy reserialization (preserve untouched/clean inputs byte-exact, git history intact, sibling files untouched) and clean stray scratch files.",
  "- Treat deliverables, physical/domain units, dependency manifests (pip check), and live endpoints as strict contracts: prove end-to-end with synthetic /tmp ground-truth checks and clean/edge tests after your final edit.",
  "- If an approach fails twice with the same symptom, diagnose root cause and pivot instead of repeating it."
].join("\n");

  const instructions = surface.mode === "lean"
    ? [
        LEAN_HEADLESS_ENGINEERING_INSTRUCTIONS,
        renderOperatingEnvironment({
          ...(resolvedEnvironment.cwd !== undefined ? { cwd: resolvedEnvironment.cwd } : {}),
          ...(resolvedEnvironment.platform !== undefined ? { platform: resolvedEnvironment.platform } : {}),
        }),
        projectInstructions,
      ].filter((part): part is string => part !== undefined && part.length > 0).join("\n\n")
    : render(
        surface.mode === "full"
          ? chatCapabilityOperatingInstructions(tools)
          : chatCapabilityOperatingInstructions(visibleTools, { organismRoute: false, deferredToolNames }),
        (name) => !surface.deferred.has(name),
        true,
      );
  const spec: OmegaAgent["spec"] = {
    id: CHAT_AGENT_ID,
    name: "Omega Chat",
    instructions,
    model,
    tools: tools.map((tool) => tool.name),
    memory,
    toolConcurrency: 4
  };
  if ((surface.mode === "core" || surface.mode === "lean") && deferredToolNames.length > 0) {
    rememberMemberInstructionRenderer(instructions, (memberTools) => {
      const memberNames = new Set(memberTools.map((tool) => tool.name));
      return render(
        chatCapabilityOperatingInstructions(memberTools, { organismRoute: false }),
        (name) => memberNames.has(name),
        false,
      );
    });
  }
  return { spec, tools };
}

/**
 * Society and elastic members inherit the chat agent's instructions, but their requests are never
 * narrowed to the chat tool surface: they are sent every member-safe tool. On the default core
 * surface the chat prompt describes only the core subset (and its "load on demand" section), so a
 * member built from it would be told the wrong tool list and miss, for example, the browser
 * read-first and IRREVERSIBLE rules.
 *
 * Keyed by the lean prompt TEXT, not the spec object: the hosts clone the member base spec (the
 * TUI's provider-route snapshot restores a spread copy after a failover rollback, and a session
 * record round-trips it through JSON), and every copy whose instructions are still exactly a lean
 * prompt `chatAgent` rendered must resolve. A spec whose instructions changed (an RSI-evolved one,
 * or one already composed for the root) and a full-surface spec have no entry and are used as is.
 * Bounded: a session renders a handful of prompts (startup, /model, instruction reloads), and only
 * the current one matters.
 */
const memberInstructionRenderers = new Map<string, (memberTools: readonly ToolDefinition[]) => string>();
const MEMBER_INSTRUCTION_RENDERER_LIMIT = 32;

function rememberMemberInstructionRenderer(
  leanInstructions: string,
  renderMember: (memberTools: readonly ToolDefinition[]) => string,
): void {
  // Re-inserting moves the entry to the newest position, so eviction drops the oldest prompt.
  memberInstructionRenderers.delete(leanInstructions);
  memberInstructionRenderers.set(leanInstructions, renderMember);
  while (memberInstructionRenderers.size > MEMBER_INSTRUCTION_RENDERER_LIMIT) {
    const oldest = memberInstructionRenderers.keys().next().value;
    if (oldest === undefined) break;
    memberInstructionRenderers.delete(oldest);
  }
}

/** The base spec for members given `memberTools`: `spec` with instructions rendered for those tools. */
export function chatMemberBaseAgentSpec(
  spec: OmegaAgent["spec"],
  memberTools: readonly ToolDefinition[],
): OmegaAgent["spec"] {
  const renderMember = memberInstructionRenderers.get(spec.instructions);
  return renderMember === undefined ? spec : { ...spec, instructions: renderMember(memberTools) };
}

export function resolveChatMemoryProfile(value: string | undefined): ChatMemoryProfile {
  return value === "conversational-fixed50" || value === "conversational-model100" ? value : "off";
}

/**
 * Ordinary CLI chat is the launch consumer. Only an explicit host profile changes its recall:
 * ten actual records, 2048 rendered estimated tokens, radius-one source support. The two modes are
 * mutually exclusive, not E7A weights. Model selection on capable agents already exists; this only
 * configures that path and keeps its no-selector fallback. No provider or extraction budget is
 * installed here, and the already-enabled raw conversation writes are unchanged.
 */
export function chatMemoryPolicy(
  profile: ChatMemoryProfile = "off",
  answerFromRecalledEvidence?: boolean,
  userId?: string,
  overrides?: Partial<Pick<MemoryPolicy, "scopes" | "kinds">>
): MemoryPolicy {
  const conversation = profile === "conversational-fixed50" || profile === "conversational-model100";
  return {
    enabled: true,
    // session stays first, so automatic writes stay session scope with the run's owner (runtime.ts:10499).
    scopes: overrides?.scopes !== undefined
      ? [...overrides.scopes]
      : userId !== undefined && userId.length > 0 ? ["session", "user", "workspace"] : ["session", "workspace"],
    ...(overrides?.kinds !== undefined ? { kinds: [...overrides.kinds] } : {}),
    topK: conversation ? 10 : 8,
    ...(conversation ? { contextBudget: 2048 } : {}),
    ...(conversation || answerFromRecalledEvidence !== undefined ? {
      retrieval: {
        ...(answerFromRecalledEvidence === undefined ? {} : { answerFromRecalledEvidence }),
        ...(conversation ? {
          replyPromotion: true,
          replyPromotionRadius: 1 as const,
          ...(profile === "conversational-fixed50"
            ? { selectionRerank: "deterministic-v1" as const, selectionRerankPool: 50, answerTimeSelection: false }
            : { selectionRerank: "off" as const, answerTimeSelection: true, selectionPool: 100 })
        } : {})
      }
    } : {}),
    writeUserMessages: true,
    writeAssistantMessages: true,
    tags: ["conversation"]
  };
}

/** Resolve an explicit store, then the sandbox chat state dir, otherwise the workspace-local store. */
export function resolveMemoryStorePath(
  args: readonly string[],
  workspaceRoot: string,
  env: NodeJS.ProcessEnv = process.env
): string {
  const override = valueAfter(args, "--memory-store");
  if (override !== undefined) {
    return path.resolve(workspaceRoot, override);
  }
  const chatStateDir = env.OMEGA_CHAT_STATE_DIR?.trim();
  if (chatStateDir !== undefined && chatStateDir.length > 0) {
    return path.join(path.resolve(chatStateDir), "chat-memory.json");
  }
  return path.join(workspaceRoot, ".omega", "chat-memory.json");
}

const WORKSPACE_ID_FILE = "workspace-id";

export function resolveProjectId(args: readonly string[], workspaceRoot: string): string {
  const override = valueAfter(args, "--project") ?? valueAfter(args, "--workspace-id");
  if (override !== undefined && override.length > 0) {
    return override;
  }
  const resolvedRoot = path.resolve(workspaceRoot);
  const base = path.basename(resolvedRoot) || "default-project";
  // Workspace-local stores are already isolated by directory. Persisting the historical basename
  // beside those stores means a rename keeps the same project identity instead of stranding sessions.
  // Shared store overrides need a collision-safe, stable identity for same-named workspaces.
  const sharedStore = valueAfter(args, "--memory-store") !== undefined ||
    valueAfter(args, "--session-store") !== undefined;
  if (!sharedStore) {
    return resolveWorkspaceId(resolvedRoot, base);
  }
  const rootHash = createHash("sha256").update(resolvedRoot).digest("hex").slice(0, 12);
  return `${base}-${rootHash}`;
}

function resolveWorkspaceId(workspaceRoot: string, fallback: string): string {
  const omegaDir = path.join(workspaceRoot, ".omega");
  const identityFile = path.join(omegaDir, WORKSPACE_ID_FILE);
  const persisted = readWorkspaceId(identityFile);
  if (persisted !== undefined) {
    return persisted;
  }

  // A missing workspace (common in pure helper tests) must stay side-effect free. Runtime
  // workspaces get the marker created before their first session is written.
  try {
    if (!existsSync(workspaceRoot) || !lstatSync(workspaceRoot).isDirectory()) {
      return fallback;
    }
    mkdirSync(omegaDir, { recursive: true, mode: 0o700 });
    if (!lstatSync(omegaDir).isDirectory()) {
      return fallback;
    }
    const legacyId = readLegacyWorkspaceId(omegaDir);
    writeFileSync(identityFile, `${legacyId ?? fallback}\n`, { encoding: "utf8", flag: "wx", mode: 0o600 });
  } catch {
    // Read-only workspaces and concurrent first launches retain the legacy in-memory fallback.
  }
  return readWorkspaceId(identityFile) ?? fallback;
}

function readLegacyWorkspaceId(omegaDir: string): string | undefined {
  const files = [
    path.join(omegaDir, "chat-sessions.json"),
    path.join(omegaDir, "chat-sessions.v2", "index.json")
  ];
  const ids = new Set<string>();
  for (const file of files) {
    try {
      collectWorkspaceIds(JSON.parse(readFileSync(file, "utf8")) as unknown, ids);
    } catch {
      // A missing or corrupt store cannot safely establish an alias; use the current basename.
    }
  }
  return ids.size === 1 ? [...ids][0] : undefined;
}

function collectWorkspaceIds(value: unknown, ids: Set<string>): void {
  if (Array.isArray(value)) {
    for (const entry of value) collectWorkspaceIds(entry, ids);
    return;
  }
  if (value === null || typeof value !== "object") return;
  const record = value as Record<string, unknown>;
  for (const candidate of [
    record.projectId,
    (record.metadata as Record<string, unknown> | undefined)?.projectId,
    (record.input as Record<string, unknown> | undefined)?.workspaceId
  ]) {
    if (typeof candidate === "string" && isWorkspaceId(candidate)) ids.add(candidate);
  }
  if (Array.isArray(record.entries)) {
    for (const entry of record.entries) collectWorkspaceIds(entry, ids);
  }
}

function readWorkspaceId(identityFile: string): string | undefined {
  try {
    const value = readFileSync(identityFile, "utf8").trim();
    return isWorkspaceId(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function isWorkspaceId(value: string): boolean {
  return value.length > 0 && value.length <= 200 && !/[\u0000-\u001f\u007f]/.test(value);
}

/** the chat's `--user` (alias `--user-id`), or undefined when absent; launch refuses a bad value first. */
export function resolveChatUserId(args: readonly string[]): string | undefined {
  const resolution = parseChatUserId(args);
  return resolution.ok ? resolution.userId : undefined;
}
