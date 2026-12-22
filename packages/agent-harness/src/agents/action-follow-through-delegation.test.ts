// Deterministic scripted-provider evidence (lens #17163 P2-5): a parent's delegation input to a session-persistent
// specialist is a runtime continuation, not the user's reply to the specialist's question.
import { readFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Message, ModelProvider, ModelRequest } from "@omega/core";
import { createOmegaAgent } from "./index.js";
import { normalizeTranscript, parseTranscript } from "./session-schema.js";
import { runtimeMessages } from "./session-run.js";
import { EAST, agentId, call, cleanup, workspace } from "./phase3.fixture.js";

const QUESTION = "Shall I run workspace_edit on data/east.csv?";
const dirs: string[] = [];
afterEach(async () => { await cleanup(dirs); });

const isNote = (message: Message | undefined) => message?.metadata?.runtimeContinuation === "action_follow_through";
const isBudgetHint = (message: Message | undefined) => message?.role === "system" && typeof message.content === "string" && message.content.startsWith("[BUDGET] ");
const lastTurnMessage = (messages: readonly Message[]) => [...messages].reverse().find((message) => !isBudgetHint(message));

async function delegateTwice() {
  const child: ModelRequest[] = [];
  let parentCalls = 0;
  const provider: ModelProvider = { id: "aft-delegation", supports: ["text", "tools"], async generate(request) {
    if (agentId(request) === "omega-agents-application") {
      parentCalls += 1;
      if (parentCalls === 1) return { content: "", toolCalls: [call("d1", "omega_delegate", { agent: "analyst", task: "Summarise data/east.csv." })] };
      if (parentCalls === 2) return { content: "", toolCalls: [call("d2", "omega_delegate", { agent: "analyst", task: "Now summarise data/west.csv." })] };
      return { content: "Both summaries are in." };
    }
    child.push(request);
    const last = lastTurnMessage(request.messages);
    if (isNote(last)) return { content: "", toolCalls: [call("edit", "workspace_edit", { path: "data/east.csv", oldText: "east,55", newText: "east,56" })] };
    if (last?.role === "tool" && last.toolCallId === "edit") return { content: "Edited." };
    if (last?.role === "user" && last.content === "Now summarise data/west.csv.") return { content: "West totals 115." };
    return { content: QUESTION };
  } };
  const stored = new Map<string, Message[]>();
  const history = {
    async load(key: { parentSessionId: string; specialist: string }) { return stored.get(`${key.parentSessionId}/${key.specialist}`); },
    async save(key: { parentSessionId: string; specialist: string }, messages: readonly Message[]) { stored.set(`${key.parentSessionId}/${key.specialist}`, structuredClone([...messages])); }
  };
  const root = await workspace(dirs);
  const handle = await createOmegaAgent({ provider, workspaceRoot: root, memory: false, approval: () => true,
    delegation: { history, maxConcurrent: 1, subagents: [{ name: "analyst", description: "Summarises CSV files", instructions: "Summarise the file.",
      tools: ["file_read", "workspace_edit"], persistence: "session" }] } });
  try {
    const result = await handle.run("Summarise both regions.");
    return { result, child, stored: [...stored.values()].flat(), edited: await readFile(path.join(root, "data", "east.csv"), "utf8") !== EAST };
  } finally { await handle.close(); }
}

describe("delegation inputs and actionFollowThrough", () => {
  it("P2_5_DELEGATION_INPUT_IS_NOT_A_USER_REPLY", async () => {
    const { result, child, edited } = await delegateTwice();
    expect(result.status).toBe("completed");
    expect({ childRequests: child.length, notes: child.filter((r) => isNote(lastTurnMessage(r.messages))).length, edited })
      .toEqual({ childRequests: 2, notes: 0, edited: false });
    expect(lastTurnMessage(child[1]!.messages)).toMatchObject({ role: "user", content: "Now summarise data/west.csv.", metadata: { runtimeContinuation: "delegation" } });
  });

  it("P2_5_STORED_SPECIALIST_HISTORY_KEEPS_THE_DELEGATION_MARKER", async () => {
    const { stored } = await delegateTwice();
    const inputs = stored.filter((m) => m.role === "user");
    expect(inputs.map((m) => m.content)).toEqual(["Summarise data/east.csv.", "Now summarise data/west.csv."]);
    for (const input of inputs) expect(input.metadata).toEqual({ runtimeContinuation: "delegation" });
    expect(JSON.stringify(stored)).not.toContain("omegaInputContinuation");
  });

  it("P2_5_SESSION_STORAGE_ROUND_TRIPS_THE_DELEGATION_MARKER", () => {
    const messages: Message[] = [{ role: "user", content: "Now summarise data/west.csv.", metadata: { runtimeContinuation: "delegation" } },
      { role: "assistant", content: "West totals 115." }];
    const stored = parseTranscript(JSON.parse(JSON.stringify(normalizeTranscript(messages, false))), "transcript", 10, false);
    expect(runtimeMessages(stored)).toEqual(messages);
  });
});
