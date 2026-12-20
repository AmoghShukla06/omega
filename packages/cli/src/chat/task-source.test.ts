import { describe, expect, it, vi } from "vitest";
import {
  CHAT_TASK_SOURCE_PROTOCOL,
  listChatTaskSources,
  taskSourcesFromTools,
  taskSourceItemId,
  taskSourceItemSnapshot,
  type ChatTaskSource,
} from "./task-source.js";

describe("chat task sources", () => {
  it("lists providers concurrently, namespaces ids, and preserves a healthy provider when another fails", async () => {
    let releaseSlow: (() => void) | undefined;
    const slow = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    const first: ChatTaskSource = {
      id: "linear",
      name: "Linear",
      list: async ({ limit }) => {
        expect(limit).toBe(50);
        await slow;
        return [
          {
            id: "ENG-7",
            sourceId: "wrong",
            title: "Fix the queue",
            status: "open",
            url: "https://example.com/acme/issue/ENG-7",
          },
        ];
      },
    };
    const second: ChatTaskSource = {
      id: "jira",
      name: "Jira",
      list: vi.fn(async () => {
        throw new Error("Jira is temporarily unavailable");
      }),
    };
    const pending = listChatTaskSources([first, second]);
    await Promise.resolve();
    expect(second.list).toHaveBeenCalledTimes(1);
    releaseSlow?.();
    const result = await pending;

    expect(result.tasks).toEqual([
      {
        id: "ENG-7",
        sourceId: "linear",
        title: "Fix the queue",
        status: "open",
        url: "https://example.com/acme/issue/ENG-7",
      },
    ]);
    expect(result.errors).toEqual([
      { sourceId: "jira", source: "Jira", message: "Jira is temporarily unavailable" },
    ]);
  });

  it("caps and validates provider data before it reaches a terminal receipt", async () => {
    const source: ChatTaskSource = {
      id: "tracker",
      name: "Tracker",
      list: async () => [
        {
          id: " 42 ",
          sourceId: "spoofed",
          title: "  A task  ",
          status: "in_progress",
          description: "x".repeat(5_000),
        },
      ],
    };
    const [task] = (await listChatTaskSources([source], { limit: 1 })).tasks;
    expect(task).toMatchObject({
      id: "42",
      sourceId: "tracker",
      title: "A task",
      status: "in_progress",
    });
    expect(task?.description).toHaveLength(4_000);
    expect(taskSourceItemId(task!)).toBe("tracker:42");
    expect(taskSourceItemSnapshot(task!)).toEqual({
      id: "tracker:42",
      sourceId: "tracker",
      title: "A task",
      status: "in_progress",
      description: "x".repeat(4_000),
    });
  });

  it("turns malformed provider rows into an isolated source error", async () => {
    const result = await listChatTaskSources([
      {
        id: "broken",
        name: "Broken tracker",
        list: async () => [{ id: "", sourceId: "broken", title: "", status: "open" }],
      },
    ]);
    expect(result.tasks).toEqual([]);
    expect(result.errors[0]).toMatchObject({ sourceId: "broken", source: "Broken tracker" });
    expect(result.errors[0]?.message).toContain("without an id or title");
  });

  it("lists the user's issues from read-only Jira and Linear tools, unwrapping bridged MCP results", async () => {
    const readOnly = { readOnly: true, destructive: false, approval: { mode: "never" } };
    const linearInputs: unknown[] = [];
    const tools = [
      {
        name: "mcp__linear__list_issues",
        annotations: readOnly,
        inputSchema: { type: "object", properties: {} },
        execute: async (input: unknown) => {
          linearInputs.push(input);
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  issues: [{ identifier: "ENG-8", title: "Add a tracker lane", state: "Todo" }],
                }),
              },
            ],
            isError: false,
          };
        },
      },
      {
        name: "jira_search_issues",
        annotations: readOnly,
        inputSchema: { type: "object", properties: {} },
        execute: async () => ({
          content: [],
          structuredContent: {
            issues: [{ key: "OPS-3", summary: "Repair the build", status: "Open" }],
          },
          isError: false,
        }),
      },
    ] as never;
    const sources = taskSourcesFromTools(tools);
    const result = await listChatTaskSources(sources, { limit: 10 });
    expect(sources.map((source) => source.id)).toEqual(["linear", "jira"]);
    expect(linearInputs).toEqual([{ assignee: "me", orderBy: "updatedAt", limit: 10 }]);
    expect(result.tasks.map((task) => [task.sourceId, task.id, task.title])).toEqual([
      ["linear", "ENG-8", "Add a tracker lane"],
      ["jira", "OPS-3", "Repair the build"],
    ]);
  });

  it("never calls a tool the approval gate would ask about, such as one from a gated MCP server", async () => {
    const execute = vi.fn(async () => ({ issues: [] }));
    const tools = [
      {
        name: "mcp__linear__list_issues",
        annotations: { readOnly: false, approval: { mode: "on-risk" } },
        execute,
      },
      { name: "mcp__jira__search_issues", execute },
    ] as never;
    expect(taskSourcesFromTools(tools)).toEqual([]);
    expect(execute).not.toHaveBeenCalled();
  });

  it("reports an MCP error result as a source error instead of an empty list", async () => {
    const tools = [
      {
        name: "mcp__linear__list_issues",
        annotations: { readOnly: true, approval: { mode: "never" } },
        execute: async () => ({
          content: [{ type: "text", text: "not authorized" }],
          isError: true,
        }),
      },
    ] as never;
    const result = await listChatTaskSources(taskSourcesFromTools(tools));
    expect(result.errors).toEqual([
      { sourceId: "linear", source: "Linear", message: "not authorized" },
    ]);
  });

  it("exports a versioned protocol for source-aware consumers", () => {
    expect(CHAT_TASK_SOURCE_PROTOCOL).toBe("omega-chat-task-source/v0");
  });
});
