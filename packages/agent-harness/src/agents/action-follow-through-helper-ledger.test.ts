// Deterministic scripted-provider evidence (lens #17367 C-F1): the run's model-call ledger, which also counts compaction
// summary calls, reports its room to core, so a send-back that could not reach its answer is skipped with a reason.
import { readFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Message, ModelProvider, ModelRequest } from "@omega/core";
import { createOmegaAgent } from "./index.js";
import { EAST, call, cleanup, workspace } from "./phase3.fixture.js";

const QUESTION = "Would you like me to run workspace_edit on data/east.csv?";
const dirs: string[] = [];
afterEach(async () => { await cleanup(dirs); });

const isNote = (message: Message | undefined) => message?.metadata?.runtimeContinuation === "action_follow_through";
const isBudgetHint = (message: Message | undefined) => message?.role === "system" && typeof message.content === "string" && message.content.startsWith("[BUDGET] ");
const lastTurnMessage = (messages: readonly Message[]) => [...messages].reverse().find((message) => !isBudgetHint(message));
const isSummary = (request: ModelRequest) => request.metadata?.purpose === "omega-agents-compaction";

/** Two warm-up runs, run 1 proposes workspace_edit, run 2 replies "Okay, do it.". */
async function confirm(maxModelCalls: number) {
  const requests: ModelRequest[] = [];
  const provider: ModelProvider = { id: "aft-helper-ledger", supports: ["text", "tools"], async generate(request) {
    requests.push(request);
    if (isSummary(request)) return { content: "The user asked about data/east.csv." };
    const last = lastTurnMessage(request.messages);
    if (isNote(last)) return { content: "", toolCalls: [call("edit", "workspace_edit", { path: "data/east.csv", oldText: "east,55", newText: "east,56" })] };
    if (last?.role === "tool" && last.toolCallId === "edit") return { content: "Done." };
    if (last?.role === "user" && last.content === "Okay, do it.") return { content: "Sure, it will be done." };
    if (last?.role === "user" && last.content === "Please fix the last row of data/east.csv.") return { content: QUESTION };
    return { content: `Hello. ${"The east and west files hold regional sales totals. ".repeat(4)}` };
  } };
  const root = await workspace(dirs);
  const app = await createOmegaAgent({ provider, workspaceRoot: root, memory: false, approval: () => true, maxModelCalls, maxTurns: 8,
    context: { compaction: { atMessages: 6, keepRecentMessages: 2 } } });
  try {
    await app.run("Hi.");
    await app.run("Hi again.");
    expect((await app.run("Please fix the last row of data/east.csv.")).output).toBe(QUESTION);
    const before = requests.length;
    const confirmed = await app.run("Okay, do it.");
    const run2 = requests.slice(before);
    return { summaries: run2.filter(isSummary).length, requests: run2.filter((r) => !isSummary(r)).length,
      notes: run2.filter((r) => isNote(lastTurnMessage(r.messages))).length, confirmed,
      skipped: confirmed.traceEvents.filter((event) => event.kind === "model.action_follow_through.skipped").map((event) => event.data),
      edited: await readFile(path.join(root, "data", "east.csv"), "utf8") !== EAST };
  } finally { await app.close(); }
}

describe("createOmegaAgent actionFollowThrough under the run's helper-counting model-call ledger", () => {
  it("C_F1_COMPACTION_SUMMARY_LEAVES_NO_ROOM_SO_THE_SEND_BACK_IS_SKIPPED", async () => {
    const { summaries, requests, notes, confirmed, skipped, edited } = await confirm(3);
    expect({ summaries, requests, notes, edited, status: confirmed.status, skipped })
      .toEqual({ summaries: 1, requests: 1, notes: 0, edited: false, status: "completed", skipped: [{ turn: 0, reason: "model_call_room" }] });
    expect(confirmed.output).toBe("Sure, it will be done.");
  });

  it("C_F1_CONTROL_A_LARGE_MAX_MODEL_CALLS_STILL_SENDS_BACK_ONCE", async () => {
    const { requests, notes, confirmed, skipped, edited } = await confirm(50);
    expect({ requests, notes, edited, status: confirmed.status, skipped })
      .toEqual({ requests: 3, notes: 1, edited: true, status: "completed", skipped: [] });
    expect(confirmed.output).toBe("Done.");
  });
});
