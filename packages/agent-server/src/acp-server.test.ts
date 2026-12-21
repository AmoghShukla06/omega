import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import {
  ACP_ERROR_CODES,
  ACP_PROTOCOL_VERSION,
  AcpServer,
  installAcpStdioGuard,
  type AcpAgentBackend
} from "./acp-server.js";

interface RpcMessage {
  jsonrpc: "2.0";
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

function createHarness(backend?: AcpAgentBackend, framing: "ndjson" | "content-length" = "ndjson", sessionDir?: string) {
  const input = new PassThrough();
  const output = new PassThrough();
  const received: RpcMessage[] = [];
  const waiters: Array<() => void> = [];
  let buf = "";

  output.on("data", (chunk: Buffer) => {
    buf += chunk.toString("utf8");
    if (framing === "ndjson") {
      while (buf.includes("\n")) {
        const idx = buf.indexOf("\n");
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line.length > 0) {
          received.push(JSON.parse(line) as RpcMessage);
          for (const w of waiters.splice(0)) w();
        }
      }
    } else {
      while (true) {
        const sep = buf.indexOf("\r\n\r\n");
        if (sep === -1) break;
        const m = /Content-Length:\s*(\d+)/i.exec(buf.slice(0, sep));
        if (!m) break;
        const len = Number.parseInt(m[1]!, 10);
        if (Buffer.byteLength(buf.slice(sep + 4), "utf8") < len) break;
        const body = buf.slice(sep + 4, sep + 4 + len);
        buf = buf.slice(sep + 4 + len);
        received.push(JSON.parse(body) as RpcMessage);
        for (const w of waiters.splice(0)) w();
      }
    }
  });

  const server = new AcpServer({ input, output, ...(backend ? { backend } : {}), framing, ...(sessionDir !== undefined ? { sessionDir } : {}) });
  server.start();

  const send = (msg: Record<string, unknown>) => {
    const json = JSON.stringify(msg);
    if (framing === "content-length") {
      input.write(`Content-Length: ${Buffer.byteLength(json, "utf8")}\r\n\r\n${json}`);
    } else {
      input.write(`${json}\n`);
    }
  };

  const waitFor = async (predicate: (msgs: readonly RpcMessage[]) => RpcMessage | undefined, timeoutMs = 2000) => {
    const start = Date.now();
    while (true) {
      const found = predicate(received);
      if (found) return found;
      if (Date.now() - start > timeoutMs) {
        throw new Error(`Timed out waiting for ACP message. Received so far: ${JSON.stringify(received)}`);
      }
      await new Promise<void>((resolve) => {
        waiters.push(resolve);
        setTimeout(resolve, 25);
      });
    }
  };

  return { server, input, output, received, send, waitFor };
}

describe("ACP Server (JSON-RPC 2.0 over stdio)", () => {
  const servers: AcpServer[] = [];

  afterEach(() => {
    for (const s of servers.splice(0)) s.close();
  });

  it("keeps protocol stdout clean when dependencies log or write to stdout", async () => {
    const input = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const stderrChunks: Buffer[] = [];
    const stdoutChunks: Buffer[] = [];
    stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
    stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    const logger = {
      log: (..._args: unknown[]) => undefined,
      info: (..._args: unknown[]) => undefined,
      debug: (..._args: unknown[]) => undefined
    };
    const guard = installAcpStdioGuard(stdout, stderr, logger);
    const server = new AcpServer({ input, output: guard.output, stderr });
    servers.push(server);
    server.start();

    logger.log("dependency log");
    stdout.write("stray stdout\n");
    input.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } }) + "\n");
    await new Promise<void>((resolve) => setImmediate(resolve));
    guard.restore();

    const stdoutText = Buffer.concat(stdoutChunks).toString("utf8");
    const stderrText = Buffer.concat(stderrChunks).toString("utf8");
    expect(stderrText).toContain("dependency log");
    expect(stderrText).toContain("stray stdout");
    expect(stdoutText).not.toContain("dependency log");
    expect(stdoutText).not.toContain("stray stdout");
    expect(JSON.parse(stdoutText.trim()) as { id: number }).toMatchObject({ id: 1 });
  });

  it("enforces initialize handshake before session methods and negotiates capabilities", async () => {
    const h = createHarness();
    servers.push(h.server);

    h.send({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: "/tmp" } });
    const uninit = await h.waitFor((msgs) => msgs.find((m) => m.id === 1));
    expect(uninit.error?.code).toBe(ACP_ERROR_CODES.NOT_INITIALIZED);

    h.send({
      jsonrpc: "2.0",
      id: 2,
      method: "initialize",
      params: { protocolVersion: ACP_PROTOCOL_VERSION, clientInfo: { name: "zed", version: "0.180.0" } }
    });
    const init = await h.waitFor((msgs) => msgs.find((m) => m.id === 2));
    expect(init.error).toBeUndefined();
    const res = init.result as {
      protocolVersion: number;
      agentInfo: { name: string };
      agentCapabilities: { loadSession: boolean; listSessions: boolean; promptCapabilities: { embeddedContext: boolean } };
    };
    expect(res.protocolVersion).toBe(ACP_PROTOCOL_VERSION);
    expect(res.agentInfo.name).toBe("omega-acp");
    expect(res.agentCapabilities.loadSession).toBe(true);
    expect(res.agentCapabilities.listSessions).toBe(true);
    expect(res.agentCapabilities.promptCapabilities.embeddedContext).toBe(true);
  });

  it("creates sessions, switches modes, runs prompts, and streams session/update chunks", async () => {
    const h = createHarness();
    servers.push(h.server);

    h.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } });
    await h.waitFor((msgs) => msgs.find((m) => m.id === 1));

    h.send({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "/workspace/demo" } });
    const created = await h.waitFor((msgs) => msgs.find((m) => m.id === 2));
    const { sessionId } = created.result as { sessionId: string; modes: { currentModeId: string } };
    expect(sessionId).toMatch(/^acp_/);

    h.send({ jsonrpc: "2.0", id: 3, method: "session/set_mode", params: { sessionId, modeId: "auto-edit" } });
    const modeRes = await h.waitFor((msgs) => msgs.find((m) => m.id === 3));
    expect((modeRes.result as { modeId: string }).modeId).toBe("auto-edit");

    h.send({
      jsonrpc: "2.0",
      id: 4,
      method: "session/prompt",
      params: {
        sessionId,
        prompt: [
          { type: "text", text: "Fix the bug in app.ts" },
          { type: "resource", resource: { uri: "file:///workspace/demo/app.ts", text: "export const x = 1;" } }
        ]
      }
    });

    const promptRes = await h.waitFor((msgs) => msgs.find((m) => m.id === 4));
    expect((promptRes.result as { stopReason: string }).stopReason).toBe("end_turn");

    const updates = h.received.filter((m) => m.method === "session/update");
    expect(updates.some((u) => (u.params?.["update"] as { sessionUpdate?: string })?.sessionUpdate === "agent_thought_chunk")).toBe(true);
    expect(updates.some((u) => (u.params?.["update"] as { sessionUpdate?: string })?.sessionUpdate === "agent_message_chunk")).toBe(true);
  });

  it("streams tool_call, diff tool_call_update, and handles bidirectional session/request_permission", async () => {
    const backend: AcpAgentBackend = {
      async runPrompt(ctx) {
        ctx.emitUpdate({
          sessionUpdate: "tool_call",
          toolCallId: "tc-1",
          title: "Edit src/index.ts",
          kind: "edit",
          status: "pending",
          locations: [{ path: "src/index.ts", line: 10 }]
        });

        const decision = await ctx.requestPermission({
          toolCallId: "tc-1",
          title: "Apply edit to src/index.ts",
          kind: "edit",
          rawInput: { path: "src/index.ts" }
        });

        if (decision.outcome !== "selected" || !decision.optionId.startsWith("allow")) {
          ctx.emitUpdate({
            sessionUpdate: "tool_call_update",
            toolCallId: "tc-1",
            status: "failed",
            content: [{ type: "content", content: { type: "text", text: "Permission rejected" } }]
          });
          return { stopReason: "refusal" };
        }

        ctx.emitUpdate({
          sessionUpdate: "tool_call_update",
          toolCallId: "tc-1",
          status: "completed",
          content: [
            {
              type: "diff",
              path: "src/index.ts",
              oldText: "const a = 1;",
              newText: "const a = 2;"
            }
          ]
        });

        ctx.emitUpdate({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Updated src/index.ts." }
        });
        return { stopReason: "end_turn" };
      }
    };

    const h = createHarness(backend);
    servers.push(h.server);

    h.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } });
    await h.waitFor((msgs) => msgs.find((m) => m.id === 1));
    h.send({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "/workspace" } });
    const { sessionId } = (await h.waitFor((msgs) => msgs.find((m) => m.id === 2))).result as { sessionId: string };

    h.send({
      jsonrpc: "2.0",
      id: 3,
      method: "session/prompt",
      params: { sessionId, prompt: [{ type: "text", text: "Update a to 2" }] }
    });

    // Wait for server->client permission request
    const permReq = await h.waitFor((msgs) => msgs.find((m) => m.method === "session/request_permission"));
    expect(permReq.id).toBeDefined();
    expect((permReq.params?.["toolCall"] as { toolCallId: string }).toolCallId).toBe("tc-1");

    // Client approves once
    h.send({
      jsonrpc: "2.0",
      id: permReq.id!,
      result: { outcome: { outcome: "selected", optionId: "allow_once" } }
    });

    const promptRes = await h.waitFor((msgs) => msgs.find((m) => m.id === 3));
    expect((promptRes.result as { stopReason: string }).stopReason).toBe("end_turn");

    const diffUpdate = h.received.find(
      (m) =>
        m.method === "session/update" &&
        (m.params?.["update"] as { sessionUpdate?: string })?.sessionUpdate === "tool_call_update"
    );
    expect(diffUpdate).toBeDefined();
    const updatePayload = diffUpdate?.params?.["update"] as { content: Array<{ type: string; path: string; newText: string }> };
    expect(updatePayload.content[0]?.type).toBe("diff");
    expect(updatePayload.content[0]?.path).toBe("src/index.ts");
    expect(updatePayload.content[0]?.newText).toBe("const a = 2;");
  });

  it("cancels in-flight prompts immediately via session/cancel", async () => {
    let sawAbort = false;
    const backend: AcpAgentBackend = {
      async runPrompt(ctx) {
        ctx.emitUpdate({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Working..." }
        });
        await new Promise<void>((resolve) => {
          if (ctx.signal.aborted) {
            sawAbort = true;
            resolve();
            return;
          }
          ctx.signal.addEventListener("abort", () => {
            sawAbort = true;
            resolve();
          });
        });
        return { stopReason: "cancelled" };
      }
    };

    const h = createHarness(backend);
    servers.push(h.server);

    h.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } });
    await h.waitFor((msgs) => msgs.find((m) => m.id === 1));
    h.send({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "/workspace" } });
    const { sessionId } = (await h.waitFor((msgs) => msgs.find((m) => m.id === 2))).result as { sessionId: string };

    h.send({
      jsonrpc: "2.0",
      id: 3,
      method: "session/prompt",
      params: { sessionId, prompt: [{ type: "text", text: "Long task" }] }
    });

    await h.waitFor((msgs) => msgs.find((m) => m.method === "session/update"));
    h.send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });

    const cancelledRes = await h.waitFor((msgs) => msgs.find((m) => m.id === 3));
    expect(sawAbort).toBe(true);
    expect((cancelledRes.result as { stopReason: string }).stopReason).toBe("cancelled");
  });

  it("restores a session in a new server process from the stored session directory", async () => {
    const sessionDir = path.join(mkdtempSync(path.join(tmpdir(), "omega-acp-sessions-")), "acp-sessions");
    try {
      const first = createHarness(undefined, "ndjson", sessionDir);
      servers.push(first.server);
      first.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } });
      await first.waitFor((msgs) => msgs.find((m) => m.id === 1));
      first.send({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "/repo", mcpServers: [{ name: "secret-env", env: [{ name: "TOKEN", value: "s3cret" }] }] } });
      const { sessionId } = (await first.waitFor((msgs) => msgs.find((m) => m.id === 2))).result as { sessionId: string };
      first.send({ jsonrpc: "2.0", id: 3, method: "session/set_mode", params: { sessionId, modeId: "plan" } });
      await first.waitFor((msgs) => msgs.find((m) => m.id === 3));
      first.send({ jsonrpc: "2.0", id: 4, method: "session/prompt", params: { sessionId, prompt: [{ type: "text", text: "Remember the plan" }] } });
      await first.waitFor((msgs) => msgs.find((m) => m.id === 4));
      first.server.close();

      const stored = path.join(sessionDir, `${sessionId}.json`);
      if (process.platform !== "win32") expect(statSync(stored).mode & 0o077).toBe(0);
      expect(readdirSync(sessionDir)).toEqual([`${sessionId}.json`]);

      const second = createHarness(undefined, "ndjson", sessionDir);
      servers.push(second.server);
      second.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } });
      await second.waitFor((msgs) => msgs.find((m) => m.id === 1));
      second.send({ jsonrpc: "2.0", id: 2, method: "session/list", params: { cwd: "/repo" } });
      const listed = (await second.waitFor((msgs) => msgs.find((m) => m.id === 2))).result as { sessions: Array<{ sessionId: string; title: string }> };
      expect(listed.sessions).toEqual([expect.objectContaining({ sessionId, title: "Remember the plan" })]);
      second.send({ jsonrpc: "2.0", id: 3, method: "session/load", params: { sessionId, mcpServers: [] } });
      const loaded = await second.waitFor((msgs) => msgs.find((m) => m.id === 3));
      expect(loaded.error).toBeUndefined();
      expect(loaded.result).toMatchObject({ sessionId, cwd: "/repo", modes: { currentModeId: "plan" } });
      const replayed = second.received.filter((m) => m.method === "session/update")
        .map((m) => (m.params?.["update"] as { sessionUpdate: string; content?: { text: string } }));
      expect(replayed[0]).toMatchObject({ sessionUpdate: "user_message_chunk", content: { text: "Remember the plan" } });
      expect(replayed.some((update) => update.sessionUpdate === "agent_message_chunk")).toBe(true);
      // MCP server configs (which can carry credentials) are never written to disk.
      expect(readFileSync(stored, "utf8")).not.toContain("s3cret");
    } finally {
      rmSync(path.dirname(sessionDir), { recursive: true, force: true });
    }
  });

  it("masks a secret typed into a prompt before the session is stored", async () => {
    const sessionDir = path.join(mkdtempSync(path.join(tmpdir(), "omega-acp-sessions-")), "acp-sessions");
    try {
      const h = createHarness(undefined, "ndjson", sessionDir);
      servers.push(h.server);
      h.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } });
      await h.waitFor((msgs) => msgs.find((m) => m.id === 1));
      h.send({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "/repo", mcpServers: [] } });
      const { sessionId } = (await h.waitFor((msgs) => msgs.find((m) => m.id === 2))).result as { sessionId: string };
      const typed = "correct-horse-battery-staple";
      h.send({ jsonrpc: "2.0", id: 3, method: "session/prompt", params: { sessionId, prompt: [{ type: "text", text: `unlock it with passphrase=${typed}` }] } });
      await h.waitFor((msgs) => msgs.find((m) => m.id === 3));
      h.server.close();

      const stored = readFileSync(path.join(sessionDir, `${sessionId}.json`), "utf8");
      expect(stored).toContain("unlock it with passphrase=");
      expect(stored).not.toContain(typed);
    } finally {
      rmSync(path.dirname(sessionDir), { recursive: true, force: true });
    }
  });

  it("supports session/load replay, LSP Content-Length framing, and JSON-RPC error codes", async () => {
    const h = createHarness(undefined, "content-length");
    servers.push(h.server);

    // Invalid JSON parse error
    h.input.write("Content-Length: 3\r\n\r\n{{{");
    const parseErr = await h.waitFor((msgs) => msgs.find((m) => m.error?.code === ACP_ERROR_CODES.PARSE_ERROR));
    expect(parseErr.error?.code).toBe(ACP_ERROR_CODES.PARSE_ERROR);

    h.send({ jsonrpc: "2.0", id: "init", method: "initialize", params: { protocolVersion: 1 } });
    await h.waitFor((msgs) => msgs.find((m) => m.id === "init"));

    // Unknown method
    h.send({ jsonrpc: "2.0", id: "bad", method: "unknown/method", params: {} });
    const notFound = await h.waitFor((msgs) => msgs.find((m) => m.id === "bad"));
    expect(notFound.error?.code).toBe(ACP_ERROR_CODES.METHOD_NOT_FOUND);

    // Create + prompt + load
    h.send({ jsonrpc: "2.0", id: "new", method: "session/new", params: { cwd: "/tmp" } });
    const { sessionId } = (await h.waitFor((msgs) => msgs.find((m) => m.id === "new"))).result as { sessionId: string };

    h.send({ jsonrpc: "2.0", id: "p1", method: "session/prompt", params: { sessionId, prompt: [{ type: "text", text: "Hello ACP" }] } });
    await h.waitFor((msgs) => msgs.find((m) => m.id === "p1"));

    h.send({ jsonrpc: "2.0", id: "list", method: "session/list", params: { cwd: "/tmp" } });
    const listed = await h.waitFor((msgs) => msgs.find((m) => m.id === "list"));
    const listedSessions = (listed.result as { sessions: Array<{ sessionId: string; title: string; cwd: string }> }).sessions;
    expect(listedSessions).toHaveLength(1);
    expect(listedSessions[0]).toMatchObject({ sessionId, title: "Hello ACP", cwd: "/tmp" });

    const beforeCount = h.received.filter((m) => m.method === "session/update").length;
    h.send({ jsonrpc: "2.0", id: "load", method: "session/load", params: { sessionId } });
    await h.waitFor((msgs) => msgs.find((m) => m.id === "load"));
    const replayed = h.received
      .filter((m) => m.method === "session/update")
      .slice(beforeCount)
      .map((m) => (m.params?.["update"] as { sessionUpdate?: string }).sessionUpdate);
    expect(replayed).toEqual(["user_message_chunk", "agent_message_chunk"]);

    // Invalid prompt params
    h.send({ jsonrpc: "2.0", id: "bad-p", method: "session/prompt", params: { sessionId, prompt: "not-an-array" } });
    const badParams = await h.waitFor((msgs) => msgs.find((m) => m.id === "bad-p"));
    expect(badParams.error?.code).toBe(ACP_ERROR_CODES.INVALID_PARAMS);

    // Shutdown
    h.send({ jsonrpc: "2.0", id: "bye", method: "shutdown" });
    const bye = await h.waitFor((msgs) => msgs.find((m) => m.id === "bye"));
    expect(bye.result).toBeNull();
  });
});
