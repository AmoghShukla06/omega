import { readFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { functionModel } from "@omega/core/testing";
import type { ModelResponse } from "@omega/core";
import { createOmegaAgent } from "./create.js";
import { mountMcp, resolveMcpOptions } from "./mcp.js";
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

const SLOW = fileURLToPath(new URL("./fixtures/mcp-slow-server.mjs", import.meta.url));
interface SlowStart { readonly name: string; readonly pid: number; readonly at: number }
const strays: number[] = [];
async function starts(log: string): Promise<SlowStart[]> {
  const text = await readFile(log, "utf8").catch(() => "");
  const found = text.trim().split("\n").filter((line) => line !== "").map((line) => JSON.parse(line) as SlowStart);
  strays.push(...found.map((start) => start.pid));
  return found;
}
function slow(log: string, name: string, tools: readonly string[], extra: { delayMs?: number; ignoreTerm?: boolean; readOnlyTools?: string[] } = {}): OmegaAgentMcpServer {
  return { name, command: process.execPath, args: [SLOW, log], readOnlyTools: extra.readOnlyTools ?? [],
    env: { FIXTURE_NAME: name, FIXTURE_TOOLS: tools.join(","), FIXTURE_DELAY_MS: String(extra.delayMs ?? 0), ...(extra.ignoreTerm ? { FIXTURE_IGNORE_TERM: "1" } : {}) } };
}
const resolved = (servers: OmegaAgentMcpServer[]) => resolveMcpOptions({ servers }, () => undefined)!;

describe("mountMcp starts its servers together", () => {
  afterEach(() => { for (const pid of strays.splice(0)) { try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ } } });

  it("mounts tools in config order with the same classes as one server at a time, though the first server answers last", async () => {
    const root = await workspace(dirs);
    const log = path.join(root, "slow.jsonl");
    const config = resolved([slow(log, "a", ["alpha_one", "alpha_two"], { delayMs: 1_000, readOnlyTools: ["alpha_two"] }),
      slow(log, "b", ["beta_one"]), slow(log, "c", ["gamma_one", "gamma_two"], { delayMs: 60, readOnlyTools: ["gamma_one"] })]);
    const mount = await mountMcp(config, root, new AbortController().signal);
    try {
      expect(mount.tools.map((tool) => [tool.name, tool.annotations?.approval?.mode, tool.annotations?.risk])).toEqual([
        ["mcp_a_alpha_one", "always", "high"], ["mcp_a_alpha_two", "never", "low"], ["mcp_b_beta_one", "always", "high"],
        ["mcp_c_gamma_one", "never", "low"], ["mcp_c_gamma_two", "always", "high"]]);
      expect([...mount.reads].sort()).toEqual(["mcp_a_alpha_two", "mcp_c_gamma_one"]);
      expect([...mount.writes].sort()).toEqual(["mcp_a_alpha_one", "mcp_b_beta_one", "mcp_c_gamma_two"]);
      const byName = new Map((await starts(log)).map((start) => [start.name, start]));
      expect(byName.size).toBe(3);
      expect(mount.pids.slice().sort()).toEqual([...byName.values()].map((start) => start.pid).sort());
      // Every server was started before the first one could finish its handshake and list (1 s per reply, so at least 2 s).
      for (const name of ["b", "c"]) expect(byName.get(name)!.at - byName.get("a")!.at).toBeLessThan(1_500);
    } finally { await mount.close(); }
    for (const pid of mount.pids) expect(await gone(pid)).toBe(true);
  }, 15_000);

  it("an abort mid-mount stops every server it started, even one that ignores SIGTERM", async () => {
    const root = await workspace(dirs);
    const log = path.join(root, "slow.jsonl");
    const config = resolved(["a", "b", "c"].map((name) => slow(log, name, ["held"], { delayMs: 30_000, ignoreTerm: true })));
    const stop = new AbortController();
    const mounting = mountMcp(config, root, stop.signal);
    mounting.catch(() => undefined);
    for (let i = 0; i < 200 && (await starts(log)).length < 3; i++) await new Promise((r) => setTimeout(r, 25));
    const pids = (await starts(log)).map((start) => start.pid);
    expect(pids).toHaveLength(3);
    stop.abort(new Error("stop"));
    await expect(within(mounting, 5_000, "aborted mount")).rejects.toThrow();
    for (const pid of pids) expect(await gone(pid, 1_000)).toBe(true);
    // An already-aborted signal starts nothing.
    const before = (await starts(log)).length;
    await expect(mountMcp(config, root, AbortSignal.abort(new Error("early")))).rejects.toThrow("early");
    expect((await starts(log)).length).toBe(before);
    // An abort while the servers' working directories are still being checked starts none of them afterwards.
    const quick = resolved(["d", "e", "f"].map((name) => slow(log, name, ["fast"])));
    const late = new AbortController();
    const checking = mountMcp(quick, root, late.signal);
    late.abort(new Error("late"));
    await expect(checking).rejects.toThrow("late");
    await new Promise((r) => setTimeout(r, 1_500)); // time for a late spawn to log its start line, even on a slow runner
    expect((await starts(log)).length).toBe(before);
  }, 15_000);

  it("a bad cwd starts no server after it, so its error comes back without waiting for them", async () => {
    const root = await workspace(dirs);
    const log = path.join(root, "slow.jsonl"), file = path.join(root, "not-a-dir.txt");
    await writeFile(file, "x");
    const first = resolved([{ ...slow(log, "a", ["alpha_one"]), cwd: file }, slow(log, "b", ["beta_one"], { delayMs: 1_500 }), { ...slow(log, "c", ["gamma_one"]), cwd: path.join(root, "missing") }]);
    const t0 = Date.now();
    await expect(mountMcp(first, root, new AbortController().signal)).rejects.toThrow('mcp server "a": cwd is not a directory');
    expect(Date.now() - t0).toBeLessThan(1_500);
    // A server before the bad cwd still starts and its own failure wins, as one-at-a-time mounting would report it.
    const later = resolved([slow(log, "d", ["delta_one"], { delayMs: 200, readOnlyTools: ["nope"] }), { ...slow(log, "e", ["eps_one"]), cwd: file }, slow(log, "f", ["phi_one"])]);
    await expect(mountMcp(later, root, new AbortController().signal)).rejects.toThrow('mcp server "d" does not offer the declared read-only tool "nope"');
    await new Promise((r) => setTimeout(r, 1_500)); // time for any wrongly started server to log its start line
    const found = await starts(log);
    expect(found.map((start) => start.name)).toEqual(["d"]);
    for (const { pid } of found) expect(await gone(pid)).toBe(true);
  }, 15_000);

  it("a bad readOnlyTools declaration fails with the first server's error in config order and stops every server", async () => {
    const root = await workspace(dirs);
    const log = path.join(root, "slow.jsonl");
    const config = resolved([slow(log, "a", ["alpha_one"], { delayMs: 200, readOnlyTools: ["nope"] }), slow(log, "b", ["beta_one"], { readOnlyTools: ["missing"] })]);
    await expect(mountMcp(config, root, new AbortController().signal)).rejects.toThrow('mcp server "a" does not offer the declared read-only tool "nope"');
    const pids = (await starts(log)).map((start) => start.pid);
    expect(pids).toHaveLength(2);
    for (const pid of pids) expect(await gone(pid)).toBe(true);
  });
});
