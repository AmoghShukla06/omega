// Deterministic scripted-provider evidence (lens #17163 P2-4): a harness session cap that could bind turns the send-back off for the run.
import { readFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OmegaRuntime, type Message, type ModelProvider, type ModelRequest, type OmegaRuntimeRunOptions } from "@omega/core";
import { createOmegaAgent, type CreateOmegaAgentOptions } from "./index.js";
import { EAST, agentId, call, cleanup, workspace } from "./phase3.fixture.js";

const QUESTION = "Shall I run workspace_edit on data/east.csv?";
const dirs: string[] = [];
afterEach(async () => { vi.restoreAllMocks(); await cleanup(dirs); });

const isNote = (message: Message | undefined) => message?.metadata?.runtimeContinuation === "action_follow_through";
const isBudgetHint = (message: Message | undefined) => message?.role === "system" && typeof message.content === "string" && message.content.startsWith("[BUDGET] ");
const lastTurnMessage = (messages: readonly Message[]) => [...messages].reverse().find((message) => !isBudgetHint(message));

/** Run 1 proposes workspace_edit (after a file_read when `readFirst`); run 2 replies "Yes, go ahead." */
async function confirm(options: Partial<CreateOmegaAgentOptions>, readFirst = false) {
  const requests: ModelRequest[] = [];
  const provider: ModelProvider = { id: "aft-session-caps", supports: ["text", "tools"], async generate(request) {
    requests.push(request);
    const last = lastTurnMessage(request.messages);
    if (isNote(last)) return { content: "", toolCalls: [call("edit", "workspace_edit", { path: "data/east.csv", oldText: "east,55", newText: "east,56" })] };
    if (last?.role === "tool" && last.toolCallId === "edit") return { content: "Done." };
    if (last?.role === "user" && last.content === "Yes, go ahead.") return { content: "Sure, it will be done." };
    if (readFirst && last?.role === "user") return { content: "", toolCalls: [call("read", "file_read", { path: "data/east.csv" })] };
    return { content: QUESTION };
  } };
  const root = await workspace(dirs);
  const app = await createOmegaAgent({ provider, workspaceRoot: root, memory: false, approval: () => true, ...options });
  try {
    const asked = await app.run("Please fix the last row of data/east.csv.");
    expect(asked.output).toBe(QUESTION);
    const before = requests.length;
    const confirmed = await app.run("Yes, go ahead.");
    const run2 = requests.slice(before);
    return { requests: run2, notes: run2.filter((r) => isNote(lastTurnMessage(r.messages))).length, confirmed,
      edited: await readFile(path.join(root, "data", "east.csv"), "utf8") !== EAST };
  } finally { await app.close(); }
}

describe("createOmegaAgent actionFollowThrough under harness session caps", () => {
  it("P2_4A_SESSION_MODEL_CAP_THAT_COULD_BIND_SKIPS_THE_SEND_BACK", async () => {
    const { requests, notes, confirmed, edited } = await confirm({ maxSessionModelCalls: 3 });
    expect({ requests: requests.length, notes, edited, status: confirmed.status })
      .toEqual({ requests: 1, notes: 0, edited: false, status: "completed" });
    expect(confirmed.output).toBe("Sure, it will be done.");
  });

  it("P2_4B_SESSION_TOOL_CAP_THAT_COULD_BIND_SKIPS_THE_SEND_BACK", async () => {
    const { requests, notes, confirmed, edited } = await confirm({ maxSessionToolCalls: 1 }, true);
    expect({ requests: requests.length, notes, edited, status: confirmed.status })
      .toEqual({ requests: 1, notes: 0, edited: false, status: "completed" });
    expect(confirmed.output).toBe("Sure, it will be done.");
  });

  it("P2_4_CONTROL_ROOMY_SESSION_CAPS_KEEP_THE_SEND_BACK", async () => {
    const { requests, notes, confirmed, edited } = await confirm({ maxSessionModelCalls: 10_000, maxSessionToolCalls: 100_000 }, true);
    expect({ requests: requests.length, notes, edited, status: confirmed.status })
      .toEqual({ requests: 3, notes: 1, edited: true, status: "completed" });
    expect(confirmed.output).toBe("Done.");
  });

  it("P2_4_BINDING_SESSION_CAP_REACHES_DELEGATED_SPECIALISTS", async () => {
    const seen: { agent: string; options: OmegaRuntimeRunOptions | undefined }[] = [];
    const original = OmegaRuntime.prototype.run;
    vi.spyOn(OmegaRuntime.prototype, "run").mockImplementation(function (this: OmegaRuntime, ...args: Parameters<OmegaRuntime["run"]>) {
      seen.push({ agent: args[0].id, options: args[2] });
      return original.apply(this, args);
    });
    let parentCalls = 0;
    const provider: ModelProvider = { id: "aft-session-caps", supports: ["text", "tools"], async generate(request) {
      if (agentId(request) !== "omega-agents-application") return { content: "Hello." };
      parentCalls += 1;
      return parentCalls === 1 ? { content: "", toolCalls: [call("d", "omega_delegate", { agent: "prober", task: "Say hello." })] } : { content: "Delegated." };
    } };
    const handle = await createOmegaAgent({ provider, workspaceRoot: await workspace(dirs), memory: false, maxSessionModelCalls: 10,
      delegation: { subagents: [{ name: "prober", description: "Says hello", instructions: "Say hello." }] } });
    try {
      expect((await handle.run("Ask the specialist to say hello.")).status).toBe("completed");
    } finally { await handle.close(); }
    expect(seen.map((run) => run.agent).sort()).toEqual(["omega-agents-application", "prober"]);
    for (const run of seen) expect(run.options?.actionFollowThrough).toBe(false);
  });
});
