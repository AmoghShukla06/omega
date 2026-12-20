import { describe, expect, it } from "vitest";
import { formatBackgroundTasks } from "./background-tasks.js";
import { listChatTaskSources, type ChatTaskSource } from "./task-source.js";

describe("tracker tasks in the task surface", () => {
  it("keeps external tracker work visible in the JSON task receipt", async () => {
    const source: ChatTaskSource = {
      id: "linear",
      name: "Linear",
      list: async () => [
        { id: "ENG-12", sourceId: "linear", title: "Investigate timeout", status: "open" },
      ],
    };
    const listed = await listChatTaskSources([source]);
    const receipt = JSON.parse(
      formatBackgroundTasks([], true, { externalTasks: listed.tasks }),
    ) as Record<string, unknown>;

    expect(receipt).toMatchObject({
      taskSourceProtocol: "omega-chat-task-source/v0",
      externalTasks: [
        { id: "linear:ENG-12", sourceId: "linear", title: "Investigate timeout", status: "open" },
      ],
      counts: { total: 0 },
    });
  });

  it("reports provider failures without hiding local lanes", () => {
    const receipt = formatBackgroundTasks([], false, {
      taskSourceErrors: [{ sourceId: "jira", source: "Jira", message: "connection refused" }],
    });
    expect(receipt).toContain("tracker tasks: 0 available · 1 source error");
    expect(receipt).toContain("jira");
    expect(receipt).toContain("connection refused");
    expect(receipt).not.toContain("No background tasks");
  });
});
