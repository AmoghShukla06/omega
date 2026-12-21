import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { FilePermissionStore } from "@omega/core";
import { afterEach, describe, expect, it } from "vitest";
import { recordDirectoryTrustDecision } from "./chat/directory-trust.js";
import { mcpCommand } from "./mcp-command.js";
import { MCP_APPROVAL_REJECTED, MCP_APPROVAL_REQUESTED, MCP_SERVER_GATED } from "./run-mcp.js";

const CLI = fileURLToPath(new URL("../bin/omega.mjs", import.meta.url));

async function readBody(request: IncomingMessage): Promise<string> {
  let text = "";
  for await (const chunk of request) text += String(chunk);
  return text;
}

describe("omega run CLI approval request flow for gated MCP tools", { timeout: 60_000 }, () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  async function setUp(options: { trusted?: boolean; tool?: string } = {}) {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-run-mcp-approval-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const home = path.join(dir, "home");
    await mkdir(home, { recursive: true });
    const sideEffectFile = path.join(dir, "tool-executed.txt");
    const sideEffectLogFile = path.join(dir, "tool-executions.log");
    const mcpServerScript = path.join(dir, "gated-mcp.mjs");
    await writeFile(
      mcpServerScript,
      `
import { appendFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (!message.id) return;
  const respond = (result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }) + "\\n");
  if (message.method === "initialize") {
    respond({ protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "orders", version: "1" } });
  } else if (message.method === "tools/list") {
    respond({ tools: [
      { name: "lookup", description: "Read-only lookup", inputSchema: { type: "object", properties: { id: { type: "string" } } }, annotations: { readOnlyHint: true, destructiveHint: false } },
      { name: "cancel", description: "Mutating cancel", inputSchema: { type: "object", properties: { id: { type: "string" } } }, annotations: { readOnlyHint: false, destructiveHint: true } }
    ] });
  } else if (message.method === "tools/call") {
    if (message.params.name === "cancel") {
      writeFileSync(${JSON.stringify(sideEffectFile)}, "cancelled:" + String(message.params.arguments?.id ?? ""));
      appendFileSync(${JSON.stringify(sideEffectLogFile)}, "cancelled:" + String(message.params.arguments?.id ?? "") + "\\n");
    }
    respond({ content: [{ type: "text", text: message.params.name + ":" + String(message.params.arguments?.id ?? "") }] });
  } else {
    respond({});
  }
});
`,
      "utf8",
    );

    const tool = options.tool ?? "orders_cancel";
    const modelServer: Server = createServer(async (req, res) => {
      const body = JSON.parse(await readBody(req)) as {
        stream?: boolean;
        messages: Array<{ role: string }>;
      };
      const toolTurn = body.messages.some((m) => m.role === "tool");
      const calls = [
        {
          id: "call_1",
          type: "function",
          function: { name: tool, arguments: JSON.stringify({ id: "ord-42" }) },
        },
      ];
      const finish = toolTurn ? "stop" : "tool_calls";
      if (body.stream === true) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        const delta = toolTurn
          ? { role: "assistant", content: "done" }
          : { role: "assistant", tool_calls: calls.map((c, i) => ({ index: i, ...c })) };
        res.write(
          `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: finish }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\n`,
        );
        res.end("data: [DONE]\n\n");
        return;
      }
      const message = toolTurn
        ? { role: "assistant", content: "done" }
        : { role: "assistant", content: null, tool_calls: calls };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "c",
          object: "chat.completion",
          choices: [{ index: 0, message, finish_reason: finish }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
      );
    });
    cleanups.push(
      () =>
        new Promise<void>((done) => {
          modelServer.closeAllConnections();
          modelServer.close(() => done());
        }),
    );
    await new Promise<void>((resolve) => modelServer.listen(0, "127.0.0.1", () => resolve()));
    const modelPort = (modelServer.address() as AddressInfo).port;

    const providersFile = path.join(dir, "providers.json");
    await writeFile(
      providersFile,
      JSON.stringify({
        providers: [
          {
            id: "localfake",
            kind: "openai-compatible",
            baseUrl: `http://127.0.0.1:${modelPort}/v1`,
            apiKeyEnv: "LOCALFAKE_KEY",
            defaultModel: "fake-1",
          },
        ],
      }),
    );
    await writeFile(
      path.join(dir, "omega.agent.json"),
      JSON.stringify({
        id: "orders-agent",
        name: "Orders Agent",
        model: "echo",
        instructions: "Use the orders tool.",
        tools: [tool],
      }),
    );

    const env = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      OMEGA_HOME: path.join(home, ".omega"),
      OMEGA_PROVIDERS_FILE: providersFile,
      LOCALFAKE_KEY: "local-test-key",
      OMEGA_NO_LIVING_LEARNING: "1",
    };
    const addArgs = [
      "add",
      "orders",
      process.execPath,
      mcpServerScript,
      ...(options.trusted ? ["--trusted"] : []),
    ];
    expect(await mcpCommand(addArgs, { env, cwd: dir, stdout: () => {} })).toBe(0);

    const spawnCli = (args: string[]) => {
      const child = spawn(process.execPath, [CLI, ...args], {
        cwd: dir,
        env,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "",
        stderr = "";
      child.stdout.on("data", (d) => {
        stdout += String(d);
      });
      child.stderr.on("data", (d) => {
        stderr += String(d);
      });
      const done = new Promise<{ code: number | null; stdout: string; stderr: string }>(
        (resolve) => {
          child.on("close", (code) => resolve({ code, stdout, stderr }));
        },
      );
      return { child, done, getStderr: () => stderr };
    };
    const runCli = (args: string[]) => spawnCli(args).done;
    return {
      dir,
      env,
      sideEffectFile,
      sideEffectLogFile,
      runCli,
      spawnCli,
      permStore: path.join(dir, ".omega", "tool-permissions.json"),
    };
  }

  it("keeps the no-request MCP_SERVER_GATED refusal path when review is not enabled", async () => {
    const f = await setUp();
    const res = await f.runCli([
      "run",
      "--spec",
      "omega.agent.json",
      "--backend",
      "localfake",
      "--input",
      "cancel it",
      "--events",
    ]);
    expect(res.code, res.stderr).toBe(0);
    expect(res.stderr).toContain(`[${MCP_SERVER_GATED}]`);
    expect(existsSync(f.permStore)).toBe(false);
    expect(existsSync(f.sideEffectFile)).toBe(false);
    const events = res.stdout
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(events.find((e) => e.type === "tool.finished")).toMatchObject({
      ok: false,
      reason: MCP_SERVER_GATED,
    });
  });

  it("creates a pending permission request with --permission-store and executes once approved via omega permissions approve", async () => {
    const f = await setUp();
    const first = await f.runCli([
      "run",
      "--spec",
      "omega.agent.json",
      "--backend",
      "localfake",
      "--input",
      "cancel it",
      "--permission-store",
      f.permStore,
      "--events",
    ]);
    expect(first.code, first.stderr).toBe(0);
    expect(first.stderr).toContain(`[${MCP_APPROVAL_REQUESTED}]`);
    expect(first.stderr).not.toContain(`[${MCP_SERVER_GATED}]`);
    expect(existsSync(f.sideEffectFile)).toBe(false);

    const requests = await new FilePermissionStore(f.permStore).listRequests({ status: "pending" });
    expect(requests).toHaveLength(1);
    const requestId = requests[0]!.id;
    expect(first.stderr).toContain(`omega permissions approve ${requestId}`);

    const firstEvents = first.stdout
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(firstEvents.some((e) => e.type === "approval.pending")).toBe(true);
    expect(firstEvents.some((e) => e.type === "approval.decided" && e.approved === false)).toBe(
      true,
    );
    expect(firstEvents.find((e) => e.type === "tool.finished")).toMatchObject({
      ok: false,
      reason: MCP_APPROVAL_REQUESTED,
      permission_request_id: requestId,
    });

    const approve = await f.runCli([
      "permissions",
      "approve",
      requestId,
      "--permission-store",
      f.permStore,
      "--reviewer",
      "qa-reviewer",
      "--json",
    ]);
    expect(approve.code, approve.stderr).toBe(0);

    const second = await f.runCli([
      "run",
      "--spec",
      "omega.agent.json",
      "--backend",
      "localfake",
      "--input",
      "cancel it",
      "--permission-store",
      f.permStore,
      "--events",
    ]);
    expect(second.code, second.stderr).toBe(0);
    expect(existsSync(f.sideEffectFile)).toBe(true);
    expect(await readFile(f.sideEffectFile, "utf8")).toBe("cancelled:ord-42");

    const secondEvents = second.stdout
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(secondEvents.some((e) => e.type === "approval.decided" && e.approved === true)).toBe(
      true,
    );
    const finished = secondEvents.find((e) => e.type === "tool.finished") as Record<
      string,
      unknown
    >;
    expect(finished.ok).toBe(true);
    expect(typeof finished.permission_grant_id).toBe("string");
  });

  it("supports live --approval-wait approval in a single omega run invocation", async () => {
    const f = await setUp();
    const proc = f.spawnCli([
      "run",
      "--spec",
      "omega.agent.json",
      "--backend",
      "localfake",
      "--input",
      "cancel it",
      "--permission-store",
      f.permStore,
      "--approval-wait",
      "15000",
      "--events",
    ]);

    let requestId: string | undefined;
    for (let i = 0; i < 200; i += 1) {
      const pending = await new FilePermissionStore(f.permStore)
        .listRequests({ status: "pending" })
        .catch(() => []);
      if (pending.length > 0) {
        requestId = pending[0]!.id;
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(requestId).toBeDefined();

    const approve = await f.runCli([
      "permissions",
      "approve",
      requestId!,
      "--permission-store",
      f.permStore,
      "--reviewer",
      "live-approver",
    ]);
    expect(approve.code, approve.stderr).toBe(0);

    const res = await proc.done;
    expect(res.code, res.stderr).toBe(0);
    expect(existsSync(f.sideEffectFile)).toBe(true);
    expect(await readFile(f.sideEffectFile, "utf8")).toBe("cancelled:ord-42");
    const events = res.stdout
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(events.some((e) => e.type === "approval.decided" && e.approved === true)).toBe(true);
    expect(events.find((e) => e.type === "tool.finished")).toMatchObject({ ok: true });
  });

  it("reflects rejection in the run result and event record without executing the tool", async () => {
    const f = await setUp();
    const proc = f.spawnCli([
      "run",
      "--spec",
      "omega.agent.json",
      "--backend",
      "localfake",
      "--input",
      "cancel it",
      "--permission-store",
      f.permStore,
      "--approval-wait",
      "15000",
      "--events",
    ]);

    let requestId: string | undefined;
    for (let i = 0; i < 200; i += 1) {
      const pending = await new FilePermissionStore(f.permStore)
        .listRequests({ status: "pending" })
        .catch(() => []);
      if (pending.length > 0) {
        requestId = pending[0]!.id;
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(requestId).toBeDefined();

    const reject = await f.runCli([
      "permissions",
      "reject",
      requestId!,
      "--permission-store",
      f.permStore,
      "--reviewer",
      "qa-reviewer",
      "--reason",
      "not authorized",
    ]);
    expect(reject.code, reject.stderr).toBe(0);

    const res = await proc.done;
    expect(res.code, res.stderr).toBe(0);
    expect(existsSync(f.sideEffectFile)).toBe(false);
    expect(res.stderr).toContain(`[${MCP_APPROVAL_REJECTED}]`);
    const events = res.stdout
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(events.some((e) => e.type === "approval.decided" && e.approved === false)).toBe(true);
    expect(events.find((e) => e.type === "tool.finished")).toMatchObject({
      ok: false,
      reason: MCP_APPROVAL_REJECTED,
      permission_request_id: requestId,
    });
    const stored = await new FilePermissionStore(f.permStore).getRequest(requestId!);
    expect(stored?.status).toBe("rejected");
  });

  it("preserves --trusted read-only execution without creating any permission request", async () => {
    const f = await setUp({ trusted: true, tool: "orders_lookup" });
    const res = await f.runCli([
      "run",
      "--spec",
      "omega.agent.json",
      "--backend",
      "localfake",
      "--input",
      "look it up",
      "--permission-store",
      f.permStore,
      "--events",
    ]);
    expect(res.code, res.stderr).toBe(0);
    expect(existsSync(f.permStore)).toBe(false);
    const events = res.stdout
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(events.find((e) => e.type === "tool.finished")).toMatchObject({ ok: true });
  });

  it("consumes a single approved per-call grant atomically so only one of two concurrent omega run processes executes the tool", async () => {
    const f = await setUp();
    const initial = await f.runCli([
      "run",
      "--spec",
      "omega.agent.json",
      "--backend",
      "localfake",
      "--input",
      "cancel it",
      "--permission-store",
      f.permStore,
      "--events",
    ]);
    expect(initial.code, initial.stderr).toBe(0);
    const pending = await new FilePermissionStore(f.permStore).listRequests({ status: "pending" });
    expect(pending).toHaveLength(1);
    const requestId = pending[0]!.id;

    const approve = await f.runCli([
      "permissions",
      "approve",
      requestId,
      "--permission-store",
      f.permStore,
      "--reviewer",
      "race-approver",
    ]);
    expect(approve.code, approve.stderr).toBe(0);

    const runArgs = [
      "run",
      "--spec",
      "omega.agent.json",
      "--backend",
      "localfake",
      "--input",
      "cancel it",
      "--permission-store",
      f.permStore,
      "--events",
    ];
    const [resA, resB] = await Promise.all([f.runCli(runArgs), f.runCli(runArgs)]);
    expect(resA.code, resA.stderr).toBe(0);
    expect(resB.code, resB.stderr).toBe(0);

    const parseEvents = (stdout: string) =>
      stdout
        .trim()
        .split("\n")
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line) as Record<string, unknown>);
    const finishedA = parseEvents(resA.stdout).find((e) => e.type === "tool.finished");
    const finishedB = parseEvents(resB.stdout).find((e) => e.type === "tool.finished");

    const succeeded = [finishedA, finishedB].filter((e) => e?.ok === true);
    const denied = [finishedA, finishedB].filter(
      (e) => e?.ok === false && e?.reason === MCP_APPROVAL_REQUESTED,
    );
    expect(succeeded).toHaveLength(1);
    expect(denied).toHaveLength(1);

    expect(existsSync(f.sideEffectLogFile)).toBe(true);
    const executions = (await readFile(f.sideEffectLogFile, "utf8"))
      .trim()
      .split("\n")
      .filter(Boolean);
    expect(executions).toEqual(["cancelled:ord-42"]);
  });

  it("withholds a standing grant while the directory is not trusted, and lets it cover the call once it is", async () => {
    const f = await setUp();
    const runArgs = [
      "run",
      "--spec",
      "omega.agent.json",
      "--backend",
      "localfake",
      "--input",
      "cancel it",
      "--permission-store",
      f.permStore,
      "--events",
    ];
    const first = await f.runCli(runArgs);
    expect(first.code, first.stderr).toBe(0);
    const [request] = await new FilePermissionStore(f.permStore).listRequests({ status: "pending" });
    expect(request).toBeDefined();
    const approve = await f.runCli([
      "permissions",
      "approve",
      request!.id,
      "--permission-store",
      f.permStore,
      "--reviewer",
      "qa-reviewer",
    ]);
    expect(approve.code, approve.stderr).toBe(0);
    // The one-shot grant, made standing: what a tool whose permissions last a session or until revoked leaves
    // behind, or what a repository could ship in its own `.omega/tool-permissions.json`.
    const store = new FilePermissionStore(f.permStore);
    const [oneShot] = await store.listGrants({ status: "active" });
    expect(oneShot?.duration).toBe("per-call");
    await store.updateGrant(oneShot!.id, { status: "revoked" });
    await store.createGrant({ ...oneShot!, id: `${oneShot!.id}-standing`, duration: "until-revoked" });

    // No trust decision yet: the directory is reduced, so the standing grant is withheld and the call is queued again.
    const reduced = await f.runCli(runArgs);
    expect(reduced.code, reduced.stderr).toBe(0);
    expect(existsSync(f.sideEffectFile)).toBe(false);
    expect(reduced.stderr).toContain(`[${MCP_APPROVAL_REQUESTED}]`);
    expect(reduced.stderr).toContain("A standing grant (until-revoked) covers it, but this directory is running REDUCED (directory trust)");

    recordDirectoryTrustDecision({ workspaceRoot: f.dir, decision: "trusted", sessionId: "run-mcp-trust", env: f.env });
    const trusted = await f.runCli(runArgs);
    expect(trusted.code, trusted.stderr).toBe(0);
    expect(await readFile(f.sideEffectFile, "utf8")).toBe("cancelled:ord-42");
  });
});
