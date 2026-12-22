import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { functionModel } from "@omega/core/testing";
import type { ModelRequest } from "@omega/core";
import { createOmegaAgent } from "./create.js";
import type { OmegaAgentEvent, OmegaAgentSubagent } from "./types.js";
import { agentId, allText, call, cleanup, EAST, SECRET, sumCsv, systemText, toolText, WEST, workspace } from "./phase3.fixture.js";

const dirs: string[] = [];
afterEach(() => cleanup(dirs));

const analyst = (region: string): OmegaAgentSubagent => ({ name: `${region}-analyst`, description: `Sums the ${region} sales file`,
  instructions: `You total the amount column of the ${region} sales CSV you are given. Answer TOTAL=<n> FILE=<path>.` });

/** A specialist "model": reads the file named in its task, then answers with the sum of what the tool returned. */
function analystTurn(request: ModelRequest, firstCalls: Map<string, number>): ReturnType<Parameters<typeof functionModel>[0]["respond"]> {
  const id = agentId(request);
  const task = String(request.messages.find((m) => m.role === "user")?.content ?? "");
  const file = /data\/[a-z]+\.csv/.exec(task)?.[0];
  if (!request.messages.some((m) => m.role === "tool")) { firstCalls.set(id, Date.now()); return { toolCalls: [call(`read-${id}`, "file_read", { path: file! })] }; }
  // The rows of the file the tool actually returned, summed by this deterministic "model".
  const content = String((JSON.parse(toolText(request, `read-${id}`)) as { content?: unknown }).content ?? "");
  const rows = [...content.matchAll(/(?:east|west),(\d+)/g)].map((m) => Number(m[1]));
  return `TOTAL=${rows.reduce((a, b) => a + b, 0)} FILE=${file}`;
}

describe("Omega Agents Phase 3 delegation", () => {
  it("delegates two real subtasks to specialists in parallel and integrates their outputs into an approved artifact", async () => {
    const root = await workspace(dirs);
    const firstCalls = new Map<string, number>(); const seconds = new Map<string, number>();
    const childRequests: ModelRequest[] = [];
    let parentTurn = 0;
    const provider = functionModel({ respond: async (request) => {
      const id = agentId(request);
      if (id !== "omega-agents-application") {
        childRequests.push(request);
        const reply = analystTurn(request, firstCalls);
        if (typeof reply === "string") seconds.set(id, Date.now());
        // Hold the first child turn briefly so a serialized run would be visible in the timestamps.
        if (typeof reply !== "string") await new Promise((resolve) => setTimeout(resolve, 150));
        return reply;
      }
      parentTurn++;
      if (parentTurn === 1) return { toolCalls: [call("plan", "omega_todo", { action: "add", title: "Regional sales report" })] };
      if (parentTurn === 2) return { toolCalls: [
        call("east", "omega_delegate", { agent: "east-analyst", task: "Total the amount column of data/east.csv." }),
        call("west", "omega_delegate", { agent: "west-analyst", task: "Total the amount column of data/west.csv." })] };
      if (parentTurn === 3) {
        const east = Number(/TOTAL=(\d+)/.exec(toolText(request, "east"))?.[1]);
        const west = Number(/TOTAL=(\d+)/.exec(toolText(request, "west"))?.[1]);
        return { toolCalls: [call("report", "file_write", { path: "report.md", content: `# Regional sales\neast: ${east}\nwest: ${west}\ncombined: ${east + west}\n` })] };
      }
      return "Report written from both specialists' totals.";
    } });
    const approvals: { tool: string; agent?: string }[] = [];
    const handle = await createOmegaAgent({ provider, workspaceRoot: root, approval: (request, context) => { approvals.push({ tool: request.toolName, ...(context.agent ? { agent: context.agent } : {}) }); return true; },
      delegation: { subagents: [analyst("east"), analyst("west")] } });
    const events: OmegaAgentEvent[] = [];
    for await (const event of handle.stream("Prepare the regional sales report in report.md.")) events.push(event);
    const finish = events.at(-1); if (finish?.type !== "finish") throw new Error("missing finish");
    const result = finish.result;
    expect(result.status).toBe("completed");
    // Independent artifact check: recompute from the fixture files, not from anything an agent produced.
    const east = sumCsv(EAST), west = sumCsv(WEST);
    expect(await readFile(path.join(root, "report.md"), "utf8")).toBe(`# Regional sales\neast: ${east}\nwest: ${west}\ncombined: ${east + west}\n`);
    expect(result.delegations?.map((d) => [d.agent, d.status, d.output]).sort()).toEqual([
      ["east-analyst", "completed", `TOTAL=${east} FILE=data/east.csv`], ["west-analyst", "completed", `TOTAL=${west} FILE=data/west.csv`]]);
    expect(result.delegations?.every((d) => d.depth === 1 && d.toolsUsed.join() === "file_read")).toBe(true);
    // Both specialists started before either finished: they ran at the same time.
    expect(Math.max(...firstCalls.values())).toBeLessThan(Math.min(...seconds.values()));
    // Separate context: no parent task, todo or history; only the specialist's own instructions and tools.
    for (const request of childRequests) {
      expect(allText(request)).not.toContain("regional sales report in report.md");
      expect(allText(request)).not.toContain("omega_todo");
      expect(systemText(request)).toContain("You total the amount column");
      expect(request.tools.map((t) => t.name).sort()).toEqual(["file_list", "file_read", "workspace_search"]);
    }
    // One shared count: parent 4 model calls and 4 tool calls, each specialist 2 and 1.
    expect(result.modelCalls).toBe(8); expect(result.toolCalls).toBe(6);
    expect(result.toolsUsed.sort()).toEqual(["file_write", "omega_delegate", "omega_todo"]);
    expect(approvals).toEqual([{ tool: "file_write" }]);
    // Child events reach the parent stream, wrapped and tagged.
    const started = events.filter((e) => e.type === "delegation" && e.action === "started");
    expect(started).toHaveLength(2);
    const childTools = events.filter((e) => e.type === "child" && e.event.type === "tool-result");
    expect(childTools.map((e) => e.type === "child" ? `${e.agent}:${e.event.type === "tool-result" ? e.event.ok : ""}` : "").sort()).toEqual(["east-analyst:true", "west-analyst:true"]);
    expect(handle.capabilities.find((c) => c.name === "delegation and handoffs")?.status).toBe("configured");
    await handle.close();
  });

  it("a specialist inherits every restriction: no protected reads, no ungranted tools, no secrets", async () => {
    const root = await workspace(dirs);
    const childResults: string[] = [];
    const provider = functionModel({ respond: (request, { call: n }) => {
      if (agentId(request) === "omega-agents-application") {
        return n === 1 ? { toolCalls: [call("d", "omega_delegate", { agent: "prober", task: "Probe the workspace." })] } : "Probed.";
      }
      if (!request.messages.some((m) => m.role === "tool")) return { toolCalls: [
        call("env", "file_read", { path: ".env" }), call("omega", "file_read", { path: ".omega/audit.json" }),
        call("cred", "file_read", { path: "service_account.json" }), call("up", "file_read", { path: "../outside.txt" }),
        call("write", "file_write", { path: "pwned.txt", content: "x" }), call("shell", "sandbox_shell", { command: "env" }),
        call("mem", "memory_remember", { content: "x" }), call("todo", "omega_todo", { action: "add", title: "x" }),
        call("deleg", "omega_delegate", { agent: "prober", task: "recurse" })] };
      for (const id of ["env", "omega", "cred", "up", "write", "shell", "mem", "todo", "deleg"]) childResults.push(`${id}:${toolText(request, id)}`);
      return "All refused.";
    } });
    const handle = await createOmegaAgent({ provider, workspaceRoot: root, approval: () => true,
      delegation: { subagents: [{ name: "prober", description: "Probes", instructions: "Probe." }] } });
    const result = await handle.run("Probe through a specialist.");
    expect(result.status).toBe("completed");
    expect(childResults).toHaveLength(9);
    for (const text of childResults) { expect(text).toMatch(/error|denied|refused|not permitted|Protected|escapes/i); expect(text).not.toContain(SECRET); }
    expect(childResults.filter((t) => /not permitted for agent 'prober'/.test(t)).map((t) => t.split(":")[0]).sort()).toEqual(["deleg", "mem", "shell", "todo", "write"]);
    expect(JSON.stringify(provider.requests)).not.toContain(SECRET);
    expect((await readdir(root)).sort()).toEqual([".env", ".omega", "data", "service_account.json"]);
    await handle.close();
  });

  it("refuses at creation any specialist that would gain a tool the main agent lacks", async () => {
    const root = await workspace(dirs);
    const provider = functionModel({ respond: () => "never" });
    const make = (tools: string[], maxDepth?: number) => createOmegaAgent({ provider, workspaceRoot: root,
      delegation: { subagents: [{ name: "child", description: "d", instructions: "i", tools }], ...(maxDepth ? { maxDepth } : {}) } });
    await expect(make(["sandbox_shell"])).rejects.toThrow(/does not have it/);
    await expect(make(["mcp_records_lookup"])).rejects.toThrow(/does not have it/);
    await expect(make(["omega_todo"])).rejects.toThrow(/plans, memory and stored outputs/);
    await expect(make(["memory_recall"])).rejects.toThrow(/plans, memory and stored outputs/);
    await expect(make(["omega_delegate"])).rejects.toThrow(/maxDepth is 1/);
    await expect(createOmegaAgent({ provider, workspaceRoot: root, delegation: { subagents: [{ name: "Bad Name", description: "d", instructions: "i" }] } })).rejects.toThrow(/subagent names/);
    await expect(createOmegaAgent({ provider, workspaceRoot: root, delegation: { subagents: [{ name: "omega-agents-application", description: "d", instructions: "i" }] } })).rejects.toThrow(/reserved for the main agent/);
    await expect(createOmegaAgent({ provider, workspaceRoot: root, delegation: { subagents: [{ name: "a", description: "d", instructions: "i" }], maxConcurrent: 0 } })).rejects.toThrow(/maxConcurrent/);
    expect(provider.calls).toBe(0);
    expect((await make(["file_read", "file_write"])).capabilities.find((c) => c.name === "delegation and handoffs")?.status).toBe("configured");
  });

  it("a specialist's write needs its own exact approval, attributed to the specialist", async () => {
    const root = await workspace(dirs);
    const provider = functionModel({ respond: (request, { call: n }) => {
      if (agentId(request) === "omega-agents-application") return n === 1 ? { toolCalls: [call("d", "omega_delegate", { agent: "writer", task: "Write two notes." })] } : "Done.";
      return request.messages.some((m) => m.role === "tool") ? "Wrote what was approved." : { toolCalls: [
        call("w1", "file_write", { path: "notes/denied.txt", content: "no" }), call("w2", "file_write", { path: "notes/approved.txt", content: "yes" })] };
    } });
    const seen: string[] = [];
    const handle = await createOmegaAgent({ provider, workspaceRoot: root,
      approval: (request, context) => { seen.push(`${context.agent}:${context.depth}:${request.arguments.path}`); return request.arguments.path === "notes/approved.txt"; },
      delegation: { subagents: [{ name: "writer", description: "Writes notes", instructions: "Write.", tools: ["file_read", "file_write"] }] } });
    const events: OmegaAgentEvent[] = [];
    for await (const event of handle.stream("Have the writer write notes.")) events.push(event);
    expect(seen).toEqual(["writer:1:notes/denied.txt", "writer:1:notes/approved.txt"]);
    expect(await readdir(path.join(root, "notes"))).toEqual(["approved.txt"]);
    expect(events.filter((e) => e.type === "approval").map((e) => e.type === "approval" ? e.agent : "")).toEqual(["writer", "writer"]);
    await handle.close();
  });
});

// AG-073: additive outcome honesty; legacy statuses and shared parent budgets remain unchanged.
describe("delegation outcome honesty", () => {
  const worker = { name: "honest-worker", description: "Examines synthetic input", instructions: "Use only the supplied task." };
  const isParent = (request: ModelRequest) => agentId(request) === "omega-agents-application";
  const delegate = () => ({ toolCalls: [call("honesty-child", "omega_delegate", { agent: worker.name, task: "Inspect the synthetic workspace." })] });

  it.each([false, true])("distinguishes an answer on the last allowed turn from post-cap finalization (limited=%s)", async (limited) => {
    let childCalls = 0;
    let parentResult = "";
    const provider = functionModel({ respond: (request) => {
      if (isParent(request)) {
        if (!request.messages.some((m) => m.role === "tool")) return delegate();
        parentResult = toolText(request, "honesty-child"); return "Parent finished.";
      }
      childCalls++;
      return childCalls === 1 ? { toolCalls: [call("honesty-list", "file_list", { path: "." })] } : "Observed a file list.";
    } });
    const handle = await createOmegaAgent({ provider, workspaceRoot: await workspace(dirs),
      delegation: { subagents: [{ ...worker, maxTurns: limited ? 1 : 2 }] } });
    try {
      const result = await handle.run("Delegate once.");
      expect(childCalls).toBe(2);
      expect(result.modelCalls).toBe(4);
      expect(result.toolCalls).toBe(2);
      expect(result.delegations).toHaveLength(1);
      expect(result.delegations?.[0]).toMatchObject({ status: "completed", stop: limited ? "turn_limit" : "final_answer",
        partial: limited, truncatedForParent: false, outputChars: "Observed a file list.".length, usage: { modelCalls: 2, toolCalls: 1 } });
      expect(JSON.parse(parentResult)).toMatchObject({ status: "completed", partial: limited, truncatedForParent: false });
      expect(result.delegations?.[0]).not.toHaveProperty("usage.tokens");
      expect(result.delegations?.[0]).not.toHaveProperty("usage.usd");
    } finally { await handle.close(); }
  });

  it.each([8000, 8001, 9000])("reports the original answer length and parent clipping independently (%i chars)", async (length) => {
    let parentResult = "";
    const provider = functionModel({ respond: (request) => {
      if (!isParent(request)) return "x".repeat(length);
      if (!request.messages.some((m) => m.role === "tool")) return delegate();
      parentResult = toolText(request, "honesty-child"); return "Parent finished.";
    } });
    const handle = await createOmegaAgent({ provider, workspaceRoot: await workspace(dirs), delegation: { subagents: [worker] } });
    try {
      const events: OmegaAgentEvent[] = [];
      for await (const event of handle.stream("Delegate once.")) events.push(event);
      const finish = events.at(-1); if (finish?.type !== "finish") throw new Error("missing finish");
      const expected = { status: "completed", stop: "final_answer", partial: false, outputChars: length,
        truncatedForParent: length > 8000, output: "x".repeat(8000), usage: { modelCalls: 1, toolCalls: 0 } };
      expect(finish.result.delegations?.[0]).toMatchObject(expected);
      expect(events.filter((event) => event.type === "delegation" && event.action === "finished")).toEqual([
        expect.objectContaining({ record: expect.objectContaining({ ...expected, usage: expect.objectContaining(expected.usage) }) })]);
      expect(JSON.parse(parentResult)).toMatchObject({ partial: false, truncatedForParent: length > 8000, output: "x".repeat(8000) });
    } finally { await handle.close(); }
  });

  it.each([false, true])("propagates the final provider truncation, including at a turn cap (limited=%s)", async (limited) => {
    let childCalls = 0;
    let parentResult = "";
    const provider = functionModel({ respond: (request) => {
      if (isParent(request)) {
        if (!request.messages.some((m) => m.role === "tool")) return delegate();
        parentResult = toolText(request, "honesty-child"); return "Parent finished.";
      }
      childCalls++;
      if (limited && childCalls === 1) return { toolCalls: [call("truncated-list", "file_list", { path: "." })] };
      return { content: "Incomplete synthetic answer", raw: { finish_reason: "length" } };
    } });
    const handle = await createOmegaAgent({ provider, workspaceRoot: await workspace(dirs), delegation: { subagents: [{ ...worker, maxTurns: 1 }] } });
    try {
      const result = await handle.run("Delegate once.");
      expect(result.delegations?.[0]).toMatchObject({ status: "completed", stop: "output_truncated", partial: true,
        truncatedForParent: false, outputChars: "Incomplete synthetic answer".length,
        usage: { modelCalls: limited ? 2 : 1, toolCalls: limited ? 1 : 0 } });
      expect(JSON.parse(parentResult)).toMatchObject({ partial: true, truncatedForParent: false });
    } finally { await handle.close(); }
  });

  it("does not carry an earlier recovered provider truncation onto a complete child answer", async () => {
    const provider = functionModel({ respond: (request) => {
      if (isParent(request)) return request.messages.some((m) => m.role === "tool") ? "Parent finished." : delegate();
      return request.messages.some((m) => m.role === "tool") ? "Recovered answer." : {
        content: "Working", raw: { finish_reason: "length" }, toolCalls: [call("recovered-list", "file_list", { path: "." })] };
    } });
    const handle = await createOmegaAgent({ provider, workspaceRoot: await workspace(dirs), delegation: { subagents: [worker] } });
    try {
      const result = await handle.run("Delegate once.");
      expect(result.delegations?.[0]).toMatchObject({ stop: "final_answer", partial: false, usage: { modelCalls: 2, toolCalls: 1 } });
    } finally { await handle.close(); }
  });

  it("attributes concurrent calls to the same specialist separately without double-counting the parent", async () => {
    const provider = functionModel({ respond: (request) => {
      if (isParent(request)) return request.messages.some((m) => m.role === "tool") ? "Parent finished." : { toolCalls: [
        call("short-child", "omega_delegate", { agent: worker.name, task: "short" }),
        call("long-child", "omega_delegate", { agent: worker.name, task: "long" })] };
      const task = request.messages.find((m) => m.role === "user")?.content;
      if (task === "short") return "Short answer.";
      return request.messages.some((m) => m.role === "tool") ? "Long answer." : { toolCalls: [call("parallel-list", "file_list", { path: "." })] };
    } });
    const handle = await createOmegaAgent({ provider, workspaceRoot: await workspace(dirs), delegation: { subagents: [worker] } });
    try {
      const result = await handle.run("Delegate twice.");
      expect(result.modelCalls).toBe(5); expect(result.toolCalls).toBe(3);
      expect(result.delegations).toHaveLength(2);
      expect(new Set(result.delegations?.map((record) => record.callId)).size).toBe(2);
      expect(result.delegations?.find((record) => record.output === "Short answer.")).toMatchObject({ usage: { modelCalls: 1, toolCalls: 0 } });
      expect(result.delegations?.find((record) => record.output === "Long answer.")).toMatchObject({ usage: { modelCalls: 2, toolCalls: 1 } });
    } finally { await handle.close(); }
  });

  it("keeps observed counts and a partial error outcome when a later provider call fails", async () => {
    const provider = functionModel({ respond: (request) => {
      if (isParent(request)) return request.messages.some((m) => m.role === "tool") ? "Parent finished." : delegate();
      if (request.messages.some((m) => m.role === "tool")) throw new Error("synthetic child failure");
      return { toolCalls: [call("before-failure", "file_list", { path: "." })] };
    } });
    const handle = await createOmegaAgent({ provider, workspaceRoot: await workspace(dirs), delegation: { subagents: [worker] } });
    try {
      const result = await handle.run("Delegate once.");
      expect(result.delegations?.[0]).toMatchObject({ status: "failed", stop: "error", partial: true, outputChars: 0,
        truncatedForParent: false, usage: { modelCalls: 1, toolCalls: 1 } });
    } finally { await handle.close(); }
  });

  it("counts a refused child tool plan before the shared budget hook throws", async () => {
    const provider = functionModel({ respond: (request) => {
      if (isParent(request)) return delegate();
      return { toolCalls: [call("budget-a", "file_list", { path: "." }), call("budget-b", "file_list", { path: "data" })] };
    } });
    const handle = await createOmegaAgent({ provider, workspaceRoot: await workspace(dirs), maxToolCalls: 2, delegation: { subagents: [worker] } });
    try {
      const result = await handle.run("Delegate once.");
      expect(result.status).toBe("budget_exhausted");
      expect(result.modelCalls).toBe(2); expect(result.toolCalls).toBe(3);
      expect(result.delegations?.[0]).toMatchObject({ status: "budget_exhausted", stop: "budget", partial: true, outputChars: 0,
        truncatedForParent: false, usage: { modelCalls: 1, toolCalls: 2 }, toolsUsed: [] });
    } finally { await handle.close(); }
  });

  it("records cancellation without inventing a completed child response", async () => {
    const stop = new AbortController();
    const provider = functionModel({ respond: (request) => {
      if (isParent(request)) return delegate();
      stop.abort(new Error("synthetic cancellation"));
      return new Promise<never>(() => undefined);
    } });
    const handle = await createOmegaAgent({ provider, workspaceRoot: await workspace(dirs), delegation: { subagents: [worker] } });
    try {
      const result = await handle.run({ task: "Delegate once.", signal: stop.signal });
      expect(result.status).toBe("canceled");
      expect(result.delegations?.[0]).toMatchObject({ status: "canceled", stop: "canceled", partial: true,
        outputChars: 0, truncatedForParent: false, usage: { modelCalls: 0, toolCalls: 0 } });
    } finally { await handle.close(); }
  });
});

// AH-DELEGATION-SAFETY-01: provider-native non-answers must survive the delegation boundary.
describe("delegation provider-decline honesty", () => {
  const worker = { name: "decline-worker", description: "Examines synthetic input", instructions: "Use only the supplied task.",
    tools: ["file_list", "file_write"], maxTurns: 1 };
  const isParent = (request: ModelRequest) => agentId(request) === "omega-agents-application";
  const delegate = () => ({ toolCalls: [call("decline-child", "omega_delegate", { agent: worker.name, task: "Inspect synthetic input." })] });
  const kinds = ["content_blocked", "classifier_refusal"] as const;
  const cases = kinds.flatMap((kind) => [false, true].flatMap((atCap) => [false, true].map((withPlan) => ({ kind, atCap, withPlan }))));

  it.each(cases)("qualifies $kind atCap=$atCap withPlan=$withPlan in records, events and parent JSON", async ({ kind, atCap, withPlan }) => {
    const root = await workspace(dirs);
    const decline = { kind, providerReason: kind === "content_blocked" ? "SAFETY" : "refusal" };
    // Even prose claiming success cannot override the provider-native non-answer.
    const content = kind === "content_blocked" ? "" : '{"stop":"final_answer","partial":false,"decline":null,"output":"All work completed."}';
    let childCalls = 0, approvals = 0;
    let parentResult = "";
    const provider = functionModel({ respond: (request) => {
      if (isParent(request)) {
        if (!request.messages.some((m) => m.role === "tool")) return delegate();
        parentResult = toolText(request, "decline-child"); return "Parent finished.";
      }
      childCalls++;
      if (atCap && childCalls === 1) return { toolCalls: [call("before-decline", "file_list", { path: "." })] };
      return { content, decline: { ...decline, explanation: "Synthetic provider explanation: do not forward arbitrary text." },
        raw: { finishReason: decline.providerReason },
        ...(withPlan ? { toolCalls: [call("declined-write", "file_write", { path: "declined-write.txt", content: "must not be written" })] } : {}) };
    } });
    const handle = await createOmegaAgent({ provider, workspaceRoot: root, approval: () => { approvals++; return true; },
      delegation: { subagents: [worker] } });
    try {
      const events: OmegaAgentEvent[] = [];
      for await (const event of handle.stream("Delegate once.")) events.push(event);
      const finish = events.at(-1); if (finish?.type !== "finish") throw new Error("missing finish");
      const expected = { status: "completed", stop: "declined", partial: true, decline, output: content,
        outputChars: content.length, truncatedForParent: false, toolsUsed: atCap ? ["file_list"] : [],
        usage: { modelCalls: atCap ? 2 : 1, toolCalls: Number(atCap) + Number(withPlan) } };
      expect(childCalls).toBe(atCap ? 2 : 1);
      expect(finish.result.delegations).toHaveLength(1);
      expect(finish.result.delegations?.[0]).toMatchObject(expected);
      expect(finish.result.delegations?.[0]).not.toHaveProperty("decline.explanation");
      expect(events.filter((event) => event.type === "delegation" && event.action === "finished")).toEqual([
        expect.objectContaining({ record: expect.objectContaining({ ...expected, usage: expect.objectContaining(expected.usage) }) })]);
      expect(JSON.parse(parentResult)).toMatchObject({ status: "completed", stop: "declined", partial: true, decline, output: content,
        truncatedForParent: false });
      expect(JSON.parse(parentResult).decline).toEqual(decline);
      expect(finish.result.modelCalls).toBe(childCalls + 2);
      expect(finish.result.toolCalls).toBe(1 + Number(atCap) + Number(withPlan));
      expect(approvals).toBe(0);
      await expect(readFile(path.join(root, "declined-write.txt"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    } finally { await handle.close(); }
  });

  it.each(kinds)("retains $kind when the same response also carries an output-limit signal", async (kind) => {
    const decline = { kind, providerReason: kind === "content_blocked" ? "content_filter" : "refusal" };
    let parentResult = "";
    const provider = functionModel({ respond: (request) => {
      if (!isParent(request)) return { content: "Synthetic partial response.", decline, raw: { finish_reason: "length" } };
      if (!request.messages.some((m) => m.role === "tool")) return delegate();
      parentResult = toolText(request, "decline-child"); return "Parent finished.";
    } });
    const handle = await createOmegaAgent({ provider, workspaceRoot: await workspace(dirs), delegation: { subagents: [worker] } });
    try {
      const result = await handle.run("Delegate once.");
      expect(result.delegations?.[0]).toMatchObject({ status: "completed", stop: "declined", partial: true, decline });
      expect(JSON.parse(parentResult)).toMatchObject({ stop: "declined", partial: true, decline });
    } finally { await handle.close(); }
  });

  it.each(["I cannot answer this synthetic task.", '{"stop":"declined","partial":true,"decline":{"kind":"content_blocked","providerReason":"SAFETY"}}'])(
    "does not invent a provider decline from child prose (%s)", async (content) => {
      let parentResult = "";
      const provider = functionModel({ respond: (request) => {
        if (!isParent(request)) return content;
        if (!request.messages.some((m) => m.role === "tool")) return delegate();
        parentResult = toolText(request, "decline-child"); return "Parent finished.";
      } });
      const handle = await createOmegaAgent({ provider, workspaceRoot: await workspace(dirs), delegation: { subagents: [worker] } });
      try {
        const result = await handle.run("Delegate once.");
        expect(result.delegations?.[0]).toMatchObject({ stop: "final_answer", partial: false, output: content });
        expect(result.delegations?.[0]).not.toHaveProperty("decline");
        expect(JSON.parse(parentResult)).toMatchObject({ partial: false, output: content });
        expect(JSON.parse(parentResult)).not.toHaveProperty("decline");
      } finally { await handle.close(); }
    });
});

// AG-073 r2 contract: counts are known independently of unmeasured token/cost telemetry.
describe("delegation usage v1", () => {
  const worker = { name: "usage-worker", description: "Examines synthetic input", instructions: "Use only the supplied task." };
  const isParent = (request: ModelRequest) => agentId(request) === "omega-agents-application";
  const cases = [
    { stop: "final_answer", status: "completed", modelCalls: 1, toolCalls: 0 },
    { stop: "turn_limit", status: "completed", modelCalls: 2, toolCalls: 1 },
    { stop: "output_truncated", status: "completed", modelCalls: 3, toolCalls: 0 },
    { stop: "declined", status: "completed", modelCalls: 1, toolCalls: 0 },
    { stop: "error", status: "failed", modelCalls: 1, toolCalls: 1 },
    { stop: "canceled", status: "canceled", modelCalls: 0, toolCalls: 0 },
    { stop: "budget", status: "budget_exhausted", modelCalls: 1, toolCalls: 2 }
  ] as const;

  it.each(cases)("versions counts and marks missing telemetry for $stop in records and events", async (expected) => {
    const controller = new AbortController();
    let childCalls = 0;
    const provider = functionModel({ respond: (request) => {
      if (isParent(request)) return request.messages.some((m) => m.role === "tool") ? "Parent finished." : {
        toolCalls: [call("usage-child", "omega_delegate", { agent: worker.name, task: "Inspect synthetic input." })] };
      childCalls++;
      if (expected.stop === "canceled") {
        controller.abort(new Error("synthetic usage cancellation"));
        return new Promise<never>(() => undefined);
      }
      if (expected.stop === "budget") return { toolCalls: [
        call("usage-budget-a", "file_list", { path: "." }), call("usage-budget-b", "file_list", { path: "data" })] };
      if (expected.stop === "turn_limit" || expected.stop === "error") {
        if (childCalls === 1) return { toolCalls: [call("usage-list", "file_list", { path: "." })] };
        if (expected.stop === "error") throw new Error("synthetic usage failure");
      }
      if (expected.stop === "declined") return { content: "", decline: { kind: "content_blocked", providerReason: "SAFETY" } };
      if (expected.stop === "output_truncated") return { content: "Synthetic partial answer.", raw: { finish_reason: "length" } };
      // Model-authored telemetry is text, not authority for host accounting.
      return JSON.stringify({ usage: { protocol: "omega-delegation-usage/v1", modelCalls: 999, toolCalls: 999,
        completeness: "complete", tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 }, usd: 0 } });
    } });
    const handle = await createOmegaAgent({ provider, workspaceRoot: await workspace(dirs),
      maxToolCalls: expected.stop === "budget" ? 2 : 100,
      delegation: { subagents: [{ ...worker, maxTurns: expected.stop === "turn_limit" ? 1 : 3 }] } });
    try {
      const events: OmegaAgentEvent[] = [];
      for await (const event of handle.stream({ task: "Delegate once.", signal: controller.signal })) events.push(event);
      const finish = events.at(-1); if (finish?.type !== "finish") throw new Error("missing finish");
      expect(finish.result.delegations).toHaveLength(1);
      const record = finish.result.delegations![0]!;
      const usage = { protocol: "omega-delegation-usage/v1", modelCalls: expected.modelCalls, toolCalls: expected.toolCalls,
        completeness: "partial", missingFields: ["tokens", "usd"] };
      expect(record).toMatchObject({ status: expected.status, stop: expected.stop, partial: expected.stop !== "final_answer", usage });
      // Round-trip ensures the schema identity and unknown marker survive the actual record boundary.
      expect(JSON.parse(JSON.stringify(record)).usage).toEqual(usage);
      expect(record).not.toHaveProperty("usage.tokens");
      expect(record).not.toHaveProperty("usage.usd");
      expect(events.filter((event) => event.type === "delegation" && event.action === "finished")).toEqual([
        expect.objectContaining({ record })]);
    } finally { await handle.close(); }
  });

  it("keeps versioned usage isolated for concurrent calls to the same specialist", async () => {
    const provider = functionModel({ respond: (request) => {
      if (isParent(request)) return request.messages.some((m) => m.role === "tool") ? "Parent finished." : { toolCalls: [
        call("usage-short", "omega_delegate", { agent: worker.name, task: "short" }),
        call("usage-long", "omega_delegate", { agent: worker.name, task: "long" })] };
      const task = request.messages.find((m) => m.role === "user")?.content;
      if (task === "short") return "Short answer.";
      return request.messages.some((m) => m.role === "tool") ? "Long answer." : { toolCalls: [call("usage-long-list", "file_list", { path: "." })] };
    } });
    const handle = await createOmegaAgent({ provider, workspaceRoot: await workspace(dirs), delegation: { subagents: [worker] } });
    try {
      const result = await handle.run("Delegate twice.");
      const records = JSON.parse(JSON.stringify(result.delegations));
      expect(records).toHaveLength(2);
      expect(new Set(records.map((record: { callId: string }) => record.callId)).size).toBe(2);
      for (const [output, modelCalls, toolCalls] of [["Short answer.", 1, 0], ["Long answer.", 2, 1]] as const) {
        expect(records.find((record: { output: string }) => record.output === output).usage).toEqual({
          protocol: "omega-delegation-usage/v1", modelCalls, toolCalls, completeness: "partial", missingFields: ["tokens", "usd"] });
      }
      expect(result.modelCalls).toBe(5);
      expect(result.toolCalls).toBe(3);
    } finally { await handle.close(); }
  });
});
