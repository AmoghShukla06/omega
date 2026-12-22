/**
 * Members may nest when the run's depth allows it: a host passes the tools that start a society (as it built them),
 * and a member gets them only while the run has a level left below it. Without them, or at depth 1, a member keeps
 * exactly its member-safe tools, as before. A tool named like a delegation tool in the live tools is never one.
 */
import { describe, expect, it } from "vitest";
import type { AgentSpec, RunInput, RunOutput, ToolDefinition } from "@omega/core";
import {
  createToolCapableElasticMemberRunner,
  createToolCapableSocietyMemberRunner,
  memberNestingTools,
  type ToolCapableMemberRuntime,
} from "./tool-member-runner.js";

const baseAgent: AgentSpec = {
  id: "omega-chat",
  name: "Omega Chat",
  instructions: "base",
  model: "fixture",
  tools: ["read_file"],
};
const CODE = { kind: "local", source: "member-nesting-tools.test" } as const;
const tool = (name: string, readOnly: boolean): ToolDefinition => ({
  name,
  description: `${name} tool`,
  inputSchema: { type: "object" },
  annotations: { readOnly, risk: readOnly ? "low" : "high", provenance: CODE },
  execute: () => null,
});
const readFile = tool("read_file", true);
const delegate = tool("delegate_to_society", false);

function recordingRuntime() {
  const offered: Array<readonly string[] | undefined> = [];
  const runtime: ToolCapableMemberRuntime = {
    async run(agent: AgentSpec, input: RunInput): Promise<RunOutput> {
      offered.push(agent.tools);
      return {
        id: "r",
        agentId: agent.id,
        sessionId: input.sessionId ?? "s",
        content: "done",
        messages: [],
        toolResults: [],
        learningItems: [],
        memoriesWritten: [],
        traceId: "t",
      };
    },
  };
  return { runtime, offered };
}

describe("members that may start a society of their own", () => {
  it("get the host's nesting tools only while the run's depth is above 1", () => {
    expect(memberNestingTools(undefined)).toEqual([]);
    expect(memberNestingTools({ tools: [delegate], depth: 1 })).toEqual([]);
    expect(memberNestingTools({ tools: [delegate], depth: 2 })).toEqual([delegate]);
    expect(memberNestingTools({ tools: [delegate], depth: Number.POSITIVE_INFINITY })).toEqual([
      delegate,
    ]);
  });

  it("an elastic member is offered delegate_to_society at depth 2 and not at depth 1 or without nesting", async () => {
    for (const [nesting, expected] of [
      [undefined, ["read_file"]],
      [{ tools: [delegate], depth: 1 }, ["read_file"]],
      [{ tools: [delegate], depth: 2 }, ["read_file", "delegate_to_society"]],
    ] as const) {
      const { runtime, offered } = recordingRuntime();
      // The live tools also hold a delegation tool: by name alone it never reaches a member.
      const runner = createToolCapableElasticMemberRunner({
        runtime,
        baseAgent,
        tools: [readFile, delegate],
        sessionId: "s",
        workspaceId: "w",
        ...(nesting !== undefined ? { nesting } : {}),
      });
      await runner({ question: "q", unit: { id: "u0", subtask: "check" } });
      expect(offered[0]).toEqual(expected);
    }
  });

  it("a fixed society member is offered it the same way", async () => {
    for (const [nesting, expected] of [
      [undefined, ["read_file"]],
      [{ tools: [delegate], depth: 3 }, ["read_file", "delegate_to_society"]],
    ] as const) {
      const { runtime, offered } = recordingRuntime();
      const runner = createToolCapableSocietyMemberRunner({
        runtime,
        baseAgent,
        tools: [readFile, delegate],
        sessionId: "s",
        workspaceId: "w",
        ...(nesting !== undefined ? { nesting } : {}),
      });
      await runner({
        subtaskId: "part-1",
        objective: "check",
        assignee: "researcher",
        societyId: "society",
        meshInbox: "",
        context: {
          subtask: {
            id: "part-1",
            objective: "check",
            role: "research",
            dependsOn: [],
            successCriterion: "done",
          },
          dependencyContext: "",
          recalledMemory: "",
          adoptedCapabilities: "",
        },
      } as unknown as Parameters<typeof runner>[0]);
      expect(offered[0]).toEqual(expected);
    }
  });
});
