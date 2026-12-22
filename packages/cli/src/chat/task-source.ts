import type { JsonObject, JsonValue, ToolDefinition, ToolExecutionContext } from "@omega/core";
import { ownField } from "../own-fields.js";

/** Stable protocol for task providers exposed through the chat task surfaces. */
export const CHAT_TASK_SOURCE_PROTOCOL = "omega-chat-task-source/v0" as const;

export type ChatTaskSourceStatus = "open" | "in_progress" | "blocked" | "done" | "cancelled";

/** A task returned by an external tracker. Provider data is deliberately kept compact for the TUI. */
export interface ChatTaskSourceItem {
  readonly id: string;
  readonly title: string;
  readonly status: ChatTaskSourceStatus | string;
  readonly sourceId: string;
  readonly url?: string;
  readonly description?: string;
  readonly updatedAt?: string;
}

export interface ChatTaskSourceListInput {
  readonly limit: number;
  readonly cursor?: string;
  readonly signal?: AbortSignal;
}

export interface ChatTaskSource {
  /** Stable id used in receipts and to disambiguate two configured trackers. */
  readonly id: string;
  readonly name: string;
  readonly list: (input: ChatTaskSourceListInput) => Promise<readonly ChatTaskSourceItem[]>;
  /** Optional lifecycle operations used by a background-lane integration. */
  readonly claim?: (task: ChatTaskSourceItem, signal?: AbortSignal) => Promise<void>;
  readonly updateStatus?: (
    task: ChatTaskSourceItem,
    status: ChatTaskSourceStatus,
    signal?: AbortSignal,
  ) => Promise<void>;
  readonly comment?: (
    task: ChatTaskSourceItem,
    body: string,
    signal?: AbortSignal,
  ) => Promise<void>;
  readonly linkResult?: (
    task: ChatTaskSourceItem,
    result: string,
    signal?: AbortSignal,
  ) => Promise<void>;
}

export interface ChatTaskSourceError {
  readonly sourceId: string;
  readonly source: string;
  readonly message: string;
}

/**
 * Adapt an issue-listing tool (native Jira/Linear, MCP, or OpenAPI) to the task-source contract.
 * The adapter only reads; claim and lifecycle writes stay explicit on the source supplied by the host.
 */
export function createToolTaskSource(options: {
  readonly id: string;
  readonly name: string;
  readonly tool: Pick<ToolDefinition, "execute"> & { readonly name?: string };
  readonly buildInput: (input: ChatTaskSourceListInput) => JsonObject;
  readonly readItems: (output: JsonValue) => readonly ChatTaskSourceItem[];
}): ChatTaskSource {
  return {
    id: options.id,
    name: options.name,
    list: async (input) => {
      const output = await options.tool.execute(options.buildInput(input), {
        ...(input.signal !== undefined ? { signal: input.signal } : {}),
      } as ToolExecutionContext);
      return options.readItems(output as JsonValue);
    },
  };
}

/**
 * Unwrap a bridged MCP tool result (`{ content, structuredContent?, isError }`) to the payload the
 * server returned: its structured content, else the JSON in its text content. Any other output
 * (a native connector's object) is returned as it is. An MCP error result throws.
 */
export function mcpToolPayload(output: JsonValue): JsonValue {
  if (typeof output !== "object" || output === null || Array.isArray(output)) return output;
  const result = output as JsonObject;
  if (!Array.isArray(result["content"]) || typeof result["isError"] !== "boolean") return output;
  const text = result["content"]
    .flatMap((part) =>
      typeof part === "object" &&
      part !== null &&
      !Array.isArray(part) &&
      typeof part["text"] === "string"
        ? [part["text"]]
        : [],
    )
    .join("");
  if (result["isError"]) throw new Error(text.slice(0, 240) || "the task tool returned an error");
  if (result["structuredContent"] !== undefined) return result["structuredContent"];
  try {
    return JSON.parse(text) as JsonValue;
  } catch {
    return null;
  }
}

/** Convert the result of a Jira or Linear issue-listing tool (native or bridged MCP) to task rows. */
export function issueTrackerItems(
  output: JsonValue,
  sourceId: string,
): readonly ChatTaskSourceItem[] {
  const payload = mcpToolPayload(output);
  const rows = Array.isArray(payload)
    ? payload
    : typeof payload === "object" && payload !== null
      ? (payload as JsonObject)["issues"]
      : undefined;
  if (!Array.isArray(rows)) return [];
  return rows.flatMap((row): ChatTaskSourceItem[] => {
    if (typeof row !== "object" || row === null || Array.isArray(row)) return [];
    const value = Object.assign(Object.create(null), row) as JsonObject; // a tracker's row: own fields only
    const id =
      typeof value["identifier"] === "string"
        ? value["identifier"]
        : typeof value["key"] === "string"
          ? value["key"]
          : typeof value["id"] === "string"
            ? value["id"]
            : undefined;
    const title =
      typeof value["title"] === "string"
        ? value["title"]
        : typeof value["summary"] === "string"
          ? value["summary"]
          : undefined;
    if (id === undefined || title === undefined) return [];
    const rawStatus =
      typeof value["state"] === "string"
        ? value["state"]
        : typeof value["status"] === "string"
          ? value["status"]
          : "open";
    return [
      {
        id,
        sourceId,
        title,
        status: rawStatus,
        ...(typeof value["url"] === "string" ? { url: value["url"] } : {}),
        ...(typeof value["updatedAt"] === "string"
          ? { updatedAt: value["updatedAt"] }
          : typeof value["updated"] === "string"
            ? { updatedAt: value["updated"] }
            : {}),
      },
    ];
  });
}

/**
 * `/tasks` calls a tool directly, outside the runtime approval gate, so it may only use tools that
 * gate would pass without asking: read-only with approval "never" (a native connector, or an MCP
 * tool whose trusted server marks it read-only). A tool from a gated server is never called here.
 */
function runsWithoutApproval(tool: ToolDefinition): boolean {
  const annotations = ownField(tool, "annotations");
  const approval = annotations === undefined ? undefined : ownField(annotations, "approval");
  return (
    annotations !== undefined &&
    ownField(annotations, "readOnly") === true &&
    ownField(annotations, "destructive") !== true &&
    approval !== undefined &&
    ownField(approval, "mode") === "never"
  );
}

/**
 * Discover the issue tools already registered for this chat. This is the zero-config bridge for a
 * configured Jira/Linear MCP server or native connector: `/tasks` does not need a second task copy.
 */
export function taskSourcesFromTools(tools: readonly ToolDefinition[]): readonly ChatTaskSource[] {
  const sources: ChatTaskSource[] = [];
  for (const tool of tools) {
    const match = /(?:^|__)(?:(jira)(?:__|_)search|(linear)(?:__|_)list)_issues$/u.exec(
      tool.name.toLowerCase(),
    );
    if (match === null || !runsWithoutApproval(tool)) continue;
    const id = match[1] ?? match[2]!;
    if (sources.some((source) => source.id === id)) continue;
    const source =
      id === "jira"
        ? createToolTaskSource({
            id,
            name: "Jira",
            tool,
            buildInput: ({ limit }) => ({
              jql: "assignee = currentUser() ORDER BY updated DESC",
              maxResults: limit,
            }),
            readItems: (output) => issueTrackerItems(output, id),
          })
        : createToolTaskSource({
            id,
            name: "Linear",
            tool,
            // The user's own issues, most recently updated first (not a text search for a word).
            buildInput: ({ limit }) => ({ assignee: "me", orderBy: "updatedAt", limit }),
            readItems: (output) => issueTrackerItems(output, id),
          });
    sources.push(source);
  }
  return sources;
}

export interface ChatTaskSourceListResult {
  readonly tasks: readonly ChatTaskSourceItem[];
  readonly errors: readonly ChatTaskSourceError[];
}

/**
 * Read all configured providers without making one unavailable tracker hide local tasks or other providers.
 * Error text is bounded because it can be displayed directly in a terminal receipt.
 */
export async function listChatTaskSources(
  sources: readonly ChatTaskSource[],
  options: Omit<ChatTaskSourceListInput, "limit"> & { readonly limit?: number } = {},
): Promise<ChatTaskSourceListResult> {
  const limit =
    Number.isInteger(options.limit) && options.limit !== undefined
      ? Math.max(1, Math.min(100, options.limit))
      : 50;
  const results = await Promise.all(
    sources.map(
      async (
        source,
      ): Promise<
        | { readonly source: ChatTaskSource; readonly tasks: readonly ChatTaskSourceItem[] }
        | { readonly source: ChatTaskSource; readonly error: ChatTaskSourceError }
      > => {
        try {
          const tasks = await source.list({
            limit,
            ...(options.cursor !== undefined ? { cursor: options.cursor } : {}),
            ...(options.signal !== undefined ? { signal: options.signal } : {}),
          });
          return {
            source,
            tasks: tasks.map((task) => normalizeTask(source, task)).slice(0, limit),
          };
        } catch (error) {
          return {
            source,
            error: {
              sourceId: source.id,
              source: source.name,
              message: error instanceof Error ? error.message.slice(0, 240) : "task source failed",
            },
          };
        }
      },
    ),
  );
  return {
    tasks: results.flatMap((result) => ("tasks" in result ? result.tasks : [])),
    errors: results.flatMap((result) => ("error" in result ? [result.error] : [])),
  };
}

/** Prefix ids at the display boundary so `/task` and future claim routes cannot collide across providers. */
export function taskSourceItemId(task: Pick<ChatTaskSourceItem, "sourceId" | "id">): string {
  return `${task.sourceId}:${task.id}`;
}

export function taskSourceItemSnapshot(task: ChatTaskSourceItem): JsonObject {
  const url = ownField(task, "url");
  return {
    id: taskSourceItemId(task),
    sourceId: task.sourceId,
    title: task.title,
    status: task.status,
    ...(url !== undefined ? { url } : {}),
    ...(task.description !== undefined ? { description: task.description } : {}),
    ...(task.updatedAt !== undefined ? { updatedAt: task.updatedAt } : {}),
  };
}

function normalizeTask(source: ChatTaskSource, task: ChatTaskSourceItem): ChatTaskSourceItem {
  const id = task.id.trim();
  const title = task.title.trim();
  if (id.length === 0 || title.length === 0) {
    throw new TypeError(`task source ${source.id} returned a task without an id or title`);
  }
  return {
    ...task,
    id,
    title,
    sourceId: source.id,
    ...(task.description !== undefined ? { description: task.description.slice(0, 4_000) } : {}),
  };
}
