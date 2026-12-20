import type { JsonObject, JsonValue, ToolDefinition, ToolExecutionContext } from "@omega/core";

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

/** Convert the compact result of the built-in Jira or Linear search tools to task rows. */
export function issueTrackerItems(
  output: JsonValue,
  sourceId: string,
): readonly ChatTaskSourceItem[] {
  if (typeof output !== "object" || output === null || Array.isArray(output)) return [];
  const rows = (output as JsonObject)["issues"];
  if (!Array.isArray(rows)) return [];
  return rows.flatMap((row): ChatTaskSourceItem[] => {
    if (typeof row !== "object" || row === null || Array.isArray(row)) return [];
    const value = row as JsonObject;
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
 * Discover the built-in issue tools already registered for this chat. This is the zero-config bridge
 * for a configured Jira/Linear MCP server or native connector: `/tasks` does not need a second task copy.
 */
export function taskSourcesFromTools(tools: readonly ToolDefinition[]): readonly ChatTaskSource[] {
  const sources: ChatTaskSource[] = [];
  for (const tool of tools) {
    const match = /(?:^|__)(jira|linear)(?:__|_)(?:search|list)_issues$/u.exec(
      tool.name.toLowerCase(),
    );
    if (match === null) continue;
    const id = match[1]!;
    if (sources.some((source) => source.id === id)) continue;
    const source =
      id === "jira"
        ? createToolTaskSource({
            id,
            name: "Jira",
            tool,
            buildInput: ({ limit }) => ({ jql: "ORDER BY updated DESC", maxResults: limit }),
            readItems: (output) => issueTrackerItems(output, id),
          })
        : createToolTaskSource({
            id,
            name: "Linear",
            tool,
            buildInput: ({ limit }) => ({ query: "updated", first: limit }),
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
  return {
    id: taskSourceItemId(task),
    sourceId: task.sourceId,
    title: task.title,
    status: task.status,
    ...(task.url !== undefined ? { url: task.url } : {}),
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
