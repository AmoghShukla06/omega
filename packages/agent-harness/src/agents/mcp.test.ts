import { readFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { functionModel } from "@omega/core/testing";
import type { ModelResponse } from "@omega/core";
import { createOmegaAgent } from "./create.js";
import type { OmegaAgentEvent, OmegaAgentMcpServer } from "./types.js";
import { agentId, call, cleanup, SECRET, toolText, within, workspace } from "./phase3.fixture.js";

const FIXTURE = fileURLToPath(new URL("./fixtures/mcp-records-server.mjs", import.meta.url));
const dirs: string[] = [];
afterEach(async () => { delete process.env.OMEGA_P3_HOST_SECRET; await cleanup(dirs); });
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function gone(pid: number, ms = 3_000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (!alive(pid)) return true; await new Promise((r) => setTimeout(r, 25)); }
  return !alive(pid);
}
async function records(root: string) {
  const state = path.join(root, "records-state.json"), log = path.join(root, "records-log.jsonl");
  await writeFile(state, JSON.stringify({ records: { a1: "alpha", b2: "beta" } }));
  const server: OmegaAgentMcpServer = { name: "records", command: process.execPath, args: [FIXTURE, state, log], env: { RECORDS_MODE: "fixture" }, readOnlyTools: ["lookup", "slow_lookup"] };
  const lines = async () => (await readFile(log, "utf8")).trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
  return { server, state: async () => JSON.parse(await readFile(state, "utf8")) as { records: Record<string, string> }, lines };
}

describe("Omega Agents Phase 3 MCP", () => {
  it("mounts a fixture server per run: host-declared reads run, a risky tool asks every call, and nothing is trusted from the server", async () => {
    const root = await workspace(dirs);
    const fx = await records(root);
    process.env.OMEGA_P3_HOST_SECRET = SECRET;
    const provider = functionModel({ respond: (request, { call: n }) => {
      if (n === 1) return { toolCalls: [call("look", "mcp_records_lookup", { id: "a1" }), call("del1", "mcp_records_delete_record", { id: "a1" })] };
      if (n === 2) return { toolCalls: [call("del2", "mcp_records_delete_record", { id: "b2" })] };
      return `lookup=${toolText(request, "look")} first=${toolText(request, "del1").slice(0, 60)} second=${toolText(request, "del2")}`;
    } });
    const asked: string[] = [];
    const handle = await createOmegaAgent({ provider, workspaceRoot: root, mcp: { servers: [fx.server] },
      approval: (request) => { asked.push(`${request.toolName}:${String(request.arguments.id)}`); return request.arguments.id === "b2"; } });
    const events: OmegaAgentEvent[] = [];
    for await (const event of handle.stream("Look up a1 and clean records.")) events.push(event);
    const finish = events.at(-1); if (finish?.type !== "finish") throw new Error("no finish");
    expect(finish.result.status).toBe("completed");
    expect(provider.requests[0]!.tools.map((t) => t.name)).toEqual(expect.arrayContaining(["mcp_records_lookup", "mcp_records_delete_record", "mcp_records_slow_lookup"]));
    // The lookup ran without asking; the delete asked twice (its readOnlyHint is ignored): denied once, approved once.
    expect(asked).toEqual(["mcp_records_delete_record:a1", "mcp_records_delete_record:b2"]);
    expect(await fx.state()).toEqual({ records: { a1: "alpha" } });
    expect(finish.result.output).toContain("lookup=");
    expect(finish.result.output).toContain("alpha");
    expect(finish.result.output).toContain("deleted b2");
    const log = await fx.lines();
    const start = log.find((l) => l.kind === "start")!;
    // Minimal environment plus the explicit grant: no host secret, cwd is the workspace.
    expect(start.envKeys).toContain("RECORDS_MODE"); expect(start.envKeys).not.toContain("OMEGA_P3_HOST_SECRET");
    expect(start.cwd).toBe(root);
    const harnessPkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string };
    const initLog = log.find((l) => l.kind === "initialize");
    expect(initLog?.clientInfo).toEqual({ name: "omega-agents", version: harnessPkg.version });
    expect((initLog?.clientInfo as { version?: string } | undefined)?.version).not.toBe("0.0.1");
    expect((initLog?.clientInfo as { version?: string } | undefined)?.version).not.toBe("0.1.0");
    expect(log.filter((l) => l.kind === "call").map((l) => `${String(l.name)}:${JSON.stringify(l.args)}`)).toEqual(['lookup:{"id":"a1"}', 'delete_record:{"id":"b2"}']);
    // The server stopped when the run settled.
    expect(await gone(start.pid as number)).toBe(true);
    expect(Object.fromEntries(handle.capabilities.map((c) => [c.name, c.status]))).toMatchObject({ "MCP servers": "configured", skills: "unavailable" });
    await handle.close();
  });

  it("canceling a run during a held MCP call stops the call and the server promptly", async () => {
    const root = await workspace(dirs);
    const fx = await records(root);
    let entered!: () => void; const held = new Promise<void>((resolve) => { entered = resolve; });
    const provider = functionModel({ respond: () => { entered(); return { toolCalls: [call("slow", "mcp_records_slow_lookup", { id: "a1" })] }; } });
    const handle = await createOmegaAgent({ provider, workspaceRoot: root, mcp: { servers: [fx.server] }, maxDurationMs: 60_000, toolTimeoutMs: 60_000 });
    const stop = new AbortController();
    const running = handle.run({ task: "Look up slowly.", signal: stop.signal });
    await within(held, 10_000, "first model call");
    // Wait until the server has the call, then cancel.
    for (let i = 0; i < 200 && !(await fx.lines()).some((l) => l.kind === "call"); i++) await new Promise((r) => setTimeout(r, 25));
    const startedAt = Date.now();
    stop.abort(new Error("stop"));
    const result = await within(running, 3_000, "cancel");
    expect(result.status).toBe("canceled");
    expect(Date.now() - startedAt).toBeLessThan(3_000);
    const pid = (await fx.lines()).find((l) => l.kind === "start")!.pid as number;
    expect(await gone(pid)).toBe(true);
    await handle.close();
  });

  it("a specialist gets only the MCP tools it declares; a missing declared tool fails the run before any model call", async () => {
    const root = await workspace(dirs);
    const fx = await records(root);
    const provider = functionModel({ respond: (request) => {
      if (agentId(request) === "omega-agents-application") return request.messages.some((m) => m.role === "tool") ? "ok" : { toolCalls: [call("d", "omega_delegate", { agent: "librarian", task: "Look up a1, then try deleting it." })] };
      return request.messages.some((m) => m.role === "tool") ? `saw ${toolText(request, "l")} / ${toolText(request, "x").slice(0, 300)}`
        : { toolCalls: [call("l", "mcp_records_lookup", { id: "a1" }), call("x", "mcp_records_delete_record", { id: "a1" })] };
    } });
    const handle = await createOmegaAgent({ provider, workspaceRoot: root, approval: () => true, mcp: { servers: [fx.server] },
      delegation: { subagents: [{ name: "librarian", description: "Reads records", instructions: "Read records.", tools: ["mcp_records_lookup"] }] } });
    const result = await handle.run("Delegate.");
    expect(result.delegations?.[0]?.output).toMatch(/saw .*alpha.* \/ .*not permitted for agent 'librarian'/);
    expect(await fx.state()).toEqual({ records: { a1: "alpha", b2: "beta" } });
    await handle.close();
    const unknown = functionModel({ respond: (): ModelResponse => ({ content: "never" }) });
    const bad = await createOmegaAgent({ provider: unknown, workspaceRoot: root, mcp: { servers: [{ ...fx.server, readOnlyTools: ["no_such_tool"] }] } });
    const failed = await bad.run("Try.");
    expect(failed.status).toBe("failed"); expect(failed.error).toMatch(/does not offer the declared read-only tool/);
    expect(unknown.calls).toBe(0);
    const pids = (await fx.lines()).filter((l) => l.kind === "start").map((l) => l.pid as number);
    for (const pid of pids) expect(await gone(pid)).toBe(true);
    await bad.close();
    await expect(createOmegaAgent({ provider: unknown, workspaceRoot: root, mcp: { servers: [{ ...fx.server, command: "node" }] } })).rejects.toThrow(/absolute path/);
  });
});
