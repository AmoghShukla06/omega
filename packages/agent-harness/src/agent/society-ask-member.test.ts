// Society members of the harness ask each other while they work: with `society.askMember`
// on, each member's run gets the society's `ask_member` tool in its toolkit (core's `context.askMember`, through
// `createSocietyExecutorAskTools`), and a member that cannot ask is told why in one line of its goal. Real core
// `runSociety` and, in the first test, the real composed harness runner; only the model is scripted.

import { describe, expect, it } from "vitest";
import type { ModelRequest, ToolDefinition } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import type { AgentTaskInput, AgentTaskResult } from "./contract.js";
import { createHarnessAgent } from "./create-harness-agent.js";
import { leanProfile } from "./profiles.js";
import { runSocietyTask } from "./society.js";

const PLAN = JSON.stringify({
  mode: "society",
  rationale: "split the note and the bug list",
  subtasks: [
    { id: "notes", objective: "Write the release note for the version that ships next", role: "explore", dependsOn: [], successCriterion: "names the version" },
    { id: "bugs", objective: "List the bugs fixed this month", role: "review", dependsOn: [], successCriterion: "a list" }
  ]
});
const VERSION_REPLY = "Version 2.4.0 ships next; it adds resumable uploads.";

const textOf = (content: ModelRequest["messages"][number]["content"]): string =>
  typeof content === "string" ? content : content.map((part) => ("text" in part ? String(part.text) : "")).join("");
const allText = (req: ModelRequest): string => req.messages.map((m) => textOf(m.content)).join("\n");
const toolResults = (req: ModelRequest): string[] => req.messages.filter((m) => m.role === "tool").map((m) => textOf(m.content));

interface Log { readonly notes: ModelRequest[]; readonly addressee: ModelRequest[] }

function model(log: Log) {
  return functionModel({
    id: "harness-ask",
    respond: (req) => {
      const text = allText(req);
      if (text.includes("task decomposition planner") || req.agent.id === "society-goal-planner") return PLAN;
      if (/asks you a question/u.test(req.agent.instructions)) {
        log.addressee.push(req);
        return VERSION_REPLY;
      }
      if (text.includes("Write the release note")) {
        log.notes.push(req);
        const offered = req.tools.find((tool) => tool.name === "ask_member");
        if (toolResults(req).length === 0 && offered !== undefined) {
          const ids = (offered.inputSchema["properties"] as Record<string, { enum?: string[] }>)["memberId"]?.enum ?? [];
          return {
            content: "",
            toolCalls: [{ id: "call-ask-1", name: "ask_member", arguments: { memberId: ids[0] ?? "nobody", question: "Which version ships next?", context: "I am writing the release note." } }]
          };
        }
        const answer = toolResults(req).join(" ");
        return `Release note. ${answer.length > 0 ? `From my colleague: ${answer}` : "Version unknown."}`;
      }
      return "BUGS FIXED: the upload timeout (#41).";
    }
  });
}

describe("harness society members ask each other (society.askMember)", () => {
  it("the composed runner offers ask_member in the member's toolkit, and the member uses the reply", async () => {
    const log: Log = { notes: [], addressee: [] };
    const handle = createHarnessAgent({ profile: { ...leanProfile(), id: "society-ask", society: { askMember: true } }, provider: model(log), sandboxKind: "local" });
    const result = await handle.runTask({ taskId: "society-ask", goal: "Ship the release note and the bug list" });
    expect(log.notes[0]!.tools.map((tool) => tool.name)).toContain("ask_member");
    expect(textOf(log.notes[0]!.messages.filter((m) => m.role === "user").at(-1)!.content)).toMatch(/call ask_member; their answer comes back as the tool result\.$/u);
    expect(log.addressee).toHaveLength(1);
    expect(toolResults(log.notes.at(-1)!).join(" ")).toContain("2.4.0");
    expect(result.toolsUsed).toContain("ask_member");
    expect(result.output).toContain("2.4.0");
  });

  it("a member that cannot ask is told why in its goal: askMember off, or a runner that does not offer the tool", async () => {
    const goals: string[] = [];
    const runner = async (task: AgentTaskInput): Promise<AgentTaskResult> => {
      goals.push(task.goal);
      return { taskId: task.taskId, status: "completed", output: "done", turns: 1, toolCalls: 0, toolsUsed: [], toolFailures: 0, artifacts: [], startedAtMs: 0, endedAtMs: 1 };
    };
    const log: Log = { notes: [], addressee: [] };
    await runSocietyTask({ taskId: "off", goal: "Ship the release note and the bug list" }, { runner, provider: model(log), config: { askMember: false } });
    expect(goals.length).toBeGreaterThan(0);
    for (const goal of goals) expect(goal).toMatch(/\n\nYou cannot ask other members in this run: askMember is off\.$/u);
    goals.length = 0;
    await runSocietyTask({ taskId: "no-mount", goal: "Ship the release note and the bug list" }, { runner, provider: model(log), config: { askMember: true } });
    for (const goal of goals) expect(goal).toMatch(/\n\nYou cannot ask other members in this run: this member's runner does not offer the ask_member tool\.$/u);
    expect(log.addressee).toHaveLength(0);
  });

  it("a task that narrows allowedTools keeps its list and gains the ask tools for the member's run", async () => {
    const done = (task: AgentTaskInput): AgentTaskResult =>
      ({ taskId: task.taskId, status: "completed", output: "done", turns: 1, toolCalls: 0, toolsUsed: [], toolFailures: 0, artifacts: [], startedAtMs: 0, endedAtMs: 1 });
    const allowed: (readonly string[] | undefined)[] = [];
    const offered: string[][] = [];
    const memberRunner = async (task: AgentTaskInput, memberTools: readonly ToolDefinition[]): Promise<AgentTaskResult> => {
      allowed.push(task.allowedTools);
      offered.push(memberTools.map((tool) => tool.name));
      return done(task);
    };
    const log: Log = { notes: [], addressee: [] };
    await runSocietyTask({ taskId: "narrow", goal: "Ship the release note and the bug list", allowedTools: ["file_read"] }, {
      runner: async (task) => done(task), memberRunner, provider: model(log), config: { askMember: true },
    });
    expect(allowed.length).toBeGreaterThan(0);
    for (const list of allowed) expect(list).toEqual(["file_read", "ask_member"]);
    for (const names of offered) expect(names).toEqual(["ask_member"]);
  });
});
