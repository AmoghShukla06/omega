import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import {
  ACP_ERROR_CODES,
  ACP_PROTOCOL_VERSION,
  AcpServer,
  createOmegaAcpBackend,
  type AcpAgentBackend,
  type OmegaAcpBackendOptions
} from "./acp-server.js";

interface RpcMessage {
  jsonrpc: "2.0";
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

function createHarness(backend?: AcpAgentBackend, framing: "ndjson" | "content-length" = "ndjson") {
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

  const server = new AcpServer({ input, output, ...(backend ? { backend } : {}), framing });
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
      agentCapabilities: { loadSession: boolean; promptCapabilities: { embeddedContext: boolean } };
    };
    expect(res.protocolVersion).toBe(ACP_PROTOCOL_VERSION);
    expect(res.agentInfo.name).toBe("omega-acp");
    expect(res.agentCapabilities.loadSession).toBe(true);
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

  it("rejects empty prompts and settles cancelled turns before the next prompt", async () => {
    let started = false;
    let release: (() => void) | undefined;
    let calls = 0;
    const backend: AcpAgentBackend = {
      async runPrompt(ctx) {
        calls += 1;
        if (calls === 1) {
          started = true;
          await new Promise<void>((resolve) => {
            release = resolve;
            ctx.signal.addEventListener("abort", resolve, { once: true });
          });
          return { stopReason: "cancelled" };
        }
        expect(ctx.session.history.map((turn) => turn.role)).toEqual(["user", "assistant", "user"]);
        return { stopReason: "end_turn" };
      }
    };

    const h = createHarness(backend);
    servers.push(h.server);

    h.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } });
    await h.waitFor((msgs) => msgs.find((m) => m.id === 1));
    h.send({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "/workspace" } });
    const { sessionId } = (await h.waitFor((msgs) => msgs.find((m) => m.id === 2))).result as { sessionId: string };

    h.send({ jsonrpc: "2.0", id: 3, method: "session/prompt", params: { sessionId, prompt: [] } });
    const empty = await h.waitFor((msgs) => msgs.find((m) => m.id === 3));
    expect(empty.error?.code).toBe(ACP_ERROR_CODES.INVALID_PARAMS);
    expect(h.server.getSession(sessionId)?.history).toHaveLength(0);

    h.send({
      jsonrpc: "2.0",
      id: 4,
      method: "session/prompt",
      params: { sessionId, prompt: [{ type: "text", text: "cancel me" }] }
    });
    await h.waitFor(() => started ? ({ jsonrpc: "2.0" } as RpcMessage) : undefined);
    h.send({ jsonrpc: "2.0", id: 5, method: "session/cancel", params: { sessionId } });
    await h.waitFor((msgs) => msgs.find((m) => m.id === 5));
    release?.();
    const cancelled = await h.waitFor((msgs) => msgs.find((m) => m.id === 4));
    expect((cancelled.result as { stopReason: string }).stopReason).toBe("cancelled");
    expect(h.server.getSession(sessionId)?.history.map((turn) => turn.role)).toEqual(["user", "assistant"]);
    expect(h.server.getSession(sessionId)?.history[1]?.text).toBe("");

    h.send({
      jsonrpc: "2.0",
      id: 6,
      method: "session/prompt",
      params: { sessionId, prompt: [{ type: "text", text: "continue" }] }
    });
    await h.waitFor((msgs) => msgs.find((m) => m.id === 6));
    expect(h.server.getSession(sessionId)?.history.map((turn) => turn.role)).toEqual([
      "user",
      "assistant",
      "user",
      "assistant"
    ]);
  });

  it("never sends the provider an empty turn after a reply cancelled before its first chunk", async () => {
    const sent: Array<ReadonlyArray<{ role: string; content: unknown }>> = [];
    let started = false;
    const provider = {
      id: "fake",
      async generate(request: { messages: Array<{ role: string; content: unknown }>; signal?: AbortSignal }) {
        sent.push(request.messages.map((message) => ({ role: message.role, content: message.content })));
        if (sent.length === 1) {
          started = true;
          await new Promise<void>((resolve) => request.signal?.addEventListener("abort", () => resolve(), { once: true }));
        }
        return { content: "second reply" };
      }
    } as unknown as NonNullable<OmegaAcpBackendOptions["provider"]>;
    const h = createHarness(createOmegaAcpBackend({ provider }));
    servers.push(h.server);

    h.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } });
    await h.waitFor((msgs) => msgs.find((m) => m.id === 1));
    h.send({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "/workspace" } });
    const { sessionId } = (await h.waitFor((msgs) => msgs.find((m) => m.id === 2))).result as { sessionId: string };
    h.send({ jsonrpc: "2.0", id: 3, method: "session/prompt", params: { sessionId, prompt: [{ type: "text", text: "first" }] } });
    await h.waitFor(() => started ? ({ jsonrpc: "2.0" } as RpcMessage) : undefined);
    h.send({ jsonrpc: "2.0", id: 4, method: "session/cancel", params: { sessionId } });
    await h.waitFor((msgs) => msgs.find((m) => m.id === 3));
    h.send({ jsonrpc: "2.0", id: 5, method: "session/prompt", params: { sessionId, prompt: [{ type: "text", text: "second" }] } });
    await h.waitFor((msgs) => msgs.find((m) => m.id === 5));

    const second = sent[1] ?? [];
    expect(second.map((message) => message.role)).toEqual(["system", "user", "assistant", "user"]);
    for (const message of second) {
      expect(typeof message.content === "string" && message.content.trim().length > 0).toBe(true);
    }
  });

  it("forks and rewinds sessions through methods and slash prompts", async () => {
    const h = createHarness();
    servers.push(h.server);

    h.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } });
    await h.waitFor((msgs) => msgs.find((m) => m.id === 1));
    h.send({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "/workspace" } });
    const { sessionId } = (await h.waitFor((msgs) => msgs.find((m) => m.id === 2))).result as { sessionId: string };

    for (const [id, text] of [[3, "first"], [4, "second"]] as const) {
      h.send({ jsonrpc: "2.0", id, method: "session/prompt", params: { sessionId, prompt: [{ type: "text", text }] } });
      await h.waitFor((msgs) => msgs.find((m) => m.id === id));
    }

    h.send({ jsonrpc: "2.0", id: 5, method: "session/fork", params: { sessionId } });
    const forked = (await h.waitFor((msgs) => msgs.find((m) => m.id === 5))).result as {
      sessionId: string;
      forkedFrom: string;
    };
    expect(forked.sessionId).not.toBe(sessionId);
    expect(forked.forkedFrom).toBe(sessionId);
    expect(h.server.getSession(forked.sessionId)?.history).toHaveLength(4);

    h.send({
      jsonrpc: "2.0",
      id: 6,
      method: "session/rewind",
      params: { sessionId: forked.sessionId, turns: 1 }
    });
    const rewind = (await h.waitFor((msgs) => msgs.find((m) => m.id === 6))).result as {
      removedTurns: number;
      removedMessages: number;
    };
    expect(rewind).toMatchObject({ removedTurns: 1, removedMessages: 2 });
    expect(h.server.getSession(forked.sessionId)?.history).toHaveLength(2);
    expect(h.server.getSession(sessionId)?.history).toHaveLength(4);

    h.send({
      jsonrpc: "2.0",
      id: 7,
      method: "session/prompt",
      params: { sessionId: forked.sessionId, prompt: [{ type: "text", text: "/rewind" }] }
    });
    const slashRewind = (await h.waitFor((msgs) => msgs.find((m) => m.id === 7))).result as { removedTurns: number };
    expect(slashRewind.removedTurns).toBe(1);
    expect(h.server.getSession(forked.sessionId)?.history).toHaveLength(0);

    h.send({
      jsonrpc: "2.0",
      id: 8,
      method: "session/prompt",
      params: { sessionId, prompt: [{ type: "text", text: "/fork" }] }
    });
    const slashFork = (await h.waitFor((msgs) => msgs.find((m) => m.id === 8))).result as { sessionId: string };
    expect(slashFork.sessionId).not.toBe(sessionId);
    expect(h.server.getSession(slashFork.sessionId)?.history).toHaveLength(4);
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

    const beforeCount = h.received.filter((m) => m.method === "session/update").length;
    h.send({ jsonrpc: "2.0", id: "load", method: "session/load", params: { sessionId } });
    await h.waitFor((msgs) => msgs.find((m) => m.id === "load"));
    const afterCount = h.received.filter((m) => m.method === "session/update").length;
    expect(afterCount).toBeGreaterThan(beforeCount);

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
