import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os, { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  registerKnownSecretValuesSource,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
  type ToolCall,
} from "@omega/core";
import {
  ACP_ERROR_CODES,
  ACP_PROTOCOL_VERSION,
  ACP_READ_ONLY_WORKSPACE_TOOL_NAMES,
  AcpServer,
  installAcpStdioGuard,
  createOmegaAcpBackend,
  resolveOmegaAcpProvider,
  type AcpAgentBackend,
  type AcpSessionRecord,
  type AcpSessionUpdate,
} from "./acp-server.js";

interface RpcMessage {
  jsonrpc: "2.0";
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

function createHarness(
  backend?: AcpAgentBackend,
  framing: "ndjson" | "content-length" = "ndjson",
  sessionDir?: string,
) {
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

  const server = new AcpServer({
    input,
    output,
    ...(backend ? { backend } : {}),
    framing,
    ...(sessionDir !== undefined ? { sessionDir } : {}),
  });
  server.start();

  const send = (msg: Record<string, unknown>) => {
    const json = JSON.stringify(msg);
    if (framing === "content-length") {
      input.write(`Content-Length: ${Buffer.byteLength(json, "utf8")}\r\n\r\n${json}`);
    } else {
      input.write(`${json}\n`);
    }
  };

  const waitFor = async (
    predicate: (msgs: readonly RpcMessage[]) => RpcMessage | undefined,
    timeoutMs = 2000,
  ) => {
    const start = Date.now();
    while (true) {
      const found = predicate(received);
      if (found) return found;
      if (Date.now() - start > timeoutMs) {
        throw new Error(
          `Timed out waiting for ACP message. Received so far: ${JSON.stringify(received)}`,
        );
      }
      await new Promise<void>((resolve) => {
        waiters.push(resolve);
        setTimeout(resolve, 25);
      });
    }
  };

  return { server, input, output, received, send, waitFor };
}

type AcpToolCallUpdate = Extract<AcpSessionUpdate, { sessionUpdate: "tool_call_update" }>;

/** Drives one ACP prompt whose model makes all of `calls` in its first turn, through `generate` or through `stream`. */
async function runAcpToolCalls(
  root: string,
  calls: readonly ToolCall[],
  transport: "generate" | "stream" = "generate",
  env: Readonly<Record<string, string>> = {},
) {
  const requests: ModelRequest[] = [];
  const next = (request: ModelRequest): ModelResponse => {
    requests.push(request);
    return request.messages.some((message) => message.role === "tool")
      ? { content: "Done inspecting." }
      : { content: "", toolCalls: [...calls] };
  };
  const provider: ModelProvider =
    transport === "generate"
      ? {
          id: "acp-fixture-model",
          supports: ["text"],
          async generate(request) {
            return next(request);
          },
        }
      : {
          id: "acp-fixture-model",
          supports: ["text"],
          async generate() {
            throw new Error("the streaming fixture must not fall back to generate");
          },
          async *stream(request): AsyncIterable<ModelStreamEvent> {
            const response = next(request);
            // The tool call arrives as its own stream event; the completed response carries none.
            for (const toolCall of response.toolCalls ?? [])
              yield { kind: "model.stream.tool_call", toolCall };
            if (typeof response.content === "string" && response.content.length > 0) {
              yield { kind: "model.stream.delta", content: response.content };
            }
            yield { kind: "model.stream.completed", response: { content: response.content } };
          },
        };
  const updates: AcpSessionUpdate[] = [];
  const result = await createOmegaAcpBackend({ provider, env }).runPrompt({
    session: {
      sessionId: "acp-link-guard",
      cwd: root,
      mode: "read-only",
      mcpServers: [],
      history: [],
      createdAt: new Date().toISOString(),
    },
    prompt: [{ type: "text", text: "Inspect the workspace." }],
    signal: new AbortController().signal,
    emitUpdate: (update) => updates.push(update),
    requestPermission: async () => ({ outcome: "cancelled" }),
  });
  const toolUpdates = new Map(
    updates
      .filter((update): update is AcpToolCallUpdate => update.sessionUpdate === "tool_call_update")
      .map((update) => [update.toolCallId, update]),
  );
  const modelSaw = requests.flatMap((request) =>
    request.messages
      .filter((message) => message.role === "tool")
      .map((message) => String(message.content)),
  );
  return {
    result,
    updates,
    toolUpdates,
    everything: `${JSON.stringify(updates)}\n${modelSaw.join("\n")}`,
  };
}

/**
 * A workspace whose protected files are reachable only through symlinks with ordinary names, as a cloned
 * repository could ship them, plus one legitimate link and one link that leaves the workspace.
 */
function createLinkedSecretWorkspace(prefix: string): {
  readonly root: string;
  readonly cleanup: () => void;
} {
  const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)));
  const root = path.join(base, "workspace");
  mkdirSync(path.join(root, "config"), { recursive: true });
  mkdirSync(path.join(root, "docs"), { recursive: true });
  mkdirSync(path.join(root, "pkg", "secrets"), { recursive: true });
  writeFileSync(path.join(base, "outside.txt"), "sk-FAKE-LINK-OUTSIDE");
  writeFileSync(path.join(root, ".env.local"), "sk-FAKE-LINK-ENV-LOCAL");
  writeFileSync(path.join(root, "config", "credentials.json"), "sk-FAKE-LINK-CREDENTIALS");
  writeFileSync(path.join(root, "pkg", "secrets", "token.txt"), "sk-FAKE-LINK-TOKEN");
  writeFileSync(path.join(root, "pkg", ".env.production"), "sk-FAKE-LINK-ENV-PRODUCTION");
  writeFileSync(path.join(root, ".ENV.UPPER"), "sk-FAKE-LINK-ENV-UPPER");
  writeFileSync(path.join(root, "CREDENTIALS.JSON"), "sk-FAKE-LINK-CREDENTIALS-UPPER");
  writeFileSync(path.join(root, "docs", "guide.md"), "ordinary guide text");
  symlinkSync(".env.local", path.join(root, "notes.md"));
  symlinkSync("../config/credentials.json", path.join(root, "docs", "readme.txt"));
  symlinkSync("pkg/secrets", path.join(root, "data"));
  symlinkSync("../pkg/secrets", path.join(root, "docs", "sub"));
  symlinkSync("chain-b", path.join(root, "chain-a"));
  symlinkSync(".env.local", path.join(root, "chain-b"));
  symlinkSync(path.join(root, ".env.local"), path.join(root, "absolute.md"));
  symlinkSync("pkg", path.join(root, "vendor"));
  symlinkSync("loop-b", path.join(root, "loop-a"));
  symlinkSync("loop-a", path.join(root, "loop-b"));
  symlinkSync("missing-target", path.join(root, "dangling.md"));
  symlinkSync("../outside.txt", path.join(root, "escape.md"));
  symlinkSync("docs/guide.md", path.join(root, "alias.md"));
  return { root, cleanup: () => rmSync(base, { recursive: true, force: true }) };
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
      debug: (..._args: unknown[]) => undefined,
    };
    const guard = installAcpStdioGuard(stdout, stderr, logger);
    const server = new AcpServer({ input, output: guard.output, stderr });
    servers.push(server);
    server.start();

    logger.log("dependency log");
    stdout.write("stray stdout\n");
    input.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: 1 },
      }) + "\n",
    );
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
      params: {
        protocolVersion: ACP_PROTOCOL_VERSION,
        clientInfo: { name: "zed", version: "0.180.0" },
      },
    });
    const init = await h.waitFor((msgs) => msgs.find((m) => m.id === 2));
    expect(init.error).toBeUndefined();
    const res = init.result as {
      protocolVersion: number;
      agentInfo: { name: string };
      agentCapabilities: {
        loadSession: boolean;
        listSessions: boolean;
        promptCapabilities: { embeddedContext: boolean };
      };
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

    h.send({
      jsonrpc: "2.0",
      id: 3,
      method: "session/set_mode",
      params: { sessionId, modeId: "auto-edit" },
    });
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
          {
            type: "resource",
            resource: { uri: "file:///workspace/demo/app.ts", text: "export const x = 1;" },
          },
        ],
      },
    });

    const promptRes = await h.waitFor((msgs) => msgs.find((m) => m.id === 4));
    expect((promptRes.result as { stopReason: string }).stopReason).toBe("end_turn");

    const updates = h.received.filter((m) => m.method === "session/update");
    expect(
      updates.some(
        (u) =>
          (u.params?.["update"] as { sessionUpdate?: string })?.sessionUpdate ===
          "agent_thought_chunk",
      ),
    ).toBe(true);
    expect(
      updates.some(
        (u) =>
          (u.params?.["update"] as { sessionUpdate?: string })?.sessionUpdate ===
          "agent_message_chunk",
      ),
    ).toBe(true);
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
          locations: [{ path: "src/index.ts", line: 10 }],
        });

        const decision = await ctx.requestPermission({
          toolCallId: "tc-1",
          title: "Apply edit to src/index.ts",
          kind: "edit",
          rawInput: { path: "src/index.ts" },
        });

        if (decision.outcome !== "selected" || !decision.optionId.startsWith("allow")) {
          ctx.emitUpdate({
            sessionUpdate: "tool_call_update",
            toolCallId: "tc-1",
            status: "failed",
            content: [{ type: "content", content: { type: "text", text: "Permission rejected" } }],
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
              newText: "const a = 2;",
            },
          ],
        });

        ctx.emitUpdate({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Updated src/index.ts." },
        });
        return { stopReason: "end_turn" };
      },
    };

    const h = createHarness(backend);
    servers.push(h.server);

    h.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } });
    await h.waitFor((msgs) => msgs.find((m) => m.id === 1));
    h.send({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "/workspace" } });
    const { sessionId } = (await h.waitFor((msgs) => msgs.find((m) => m.id === 2))).result as {
      sessionId: string;
    };

    h.send({
      jsonrpc: "2.0",
      id: 3,
      method: "session/prompt",
      params: { sessionId, prompt: [{ type: "text", text: "Update a to 2" }] },
    });

    // Wait for server->client permission request
    const permReq = await h.waitFor((msgs) =>
      msgs.find((m) => m.method === "session/request_permission"),
    );
    expect(permReq.id).toBeDefined();
    expect((permReq.params?.["toolCall"] as { toolCallId: string }).toolCallId).toBe("tc-1");

    // Client approves once
    h.send({
      jsonrpc: "2.0",
      id: permReq.id!,
      result: { outcome: { outcome: "selected", optionId: "allow_once" } },
    });

    const promptRes = await h.waitFor((msgs) => msgs.find((m) => m.id === 3));
    expect((promptRes.result as { stopReason: string }).stopReason).toBe("end_turn");

    const diffUpdate = h.received.find(
      (m) =>
        m.method === "session/update" &&
        (m.params?.["update"] as { sessionUpdate?: string })?.sessionUpdate === "tool_call_update",
    );
    expect(diffUpdate).toBeDefined();
    const updatePayload = diffUpdate?.params?.["update"] as {
      content: Array<{ type: string; path: string; newText: string }>;
    };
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
          content: { type: "text", text: "Working..." },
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
      },
    };

    const h = createHarness(backend);
    servers.push(h.server);

    h.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } });
    await h.waitFor((msgs) => msgs.find((m) => m.id === 1));
    h.send({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "/workspace" } });
    const { sessionId } = (await h.waitFor((msgs) => msgs.find((m) => m.id === 2))).result as {
      sessionId: string;
    };

    h.send({
      jsonrpc: "2.0",
      id: 3,
      method: "session/prompt",
      params: { sessionId, prompt: [{ type: "text", text: "Long task" }] },
    });

    await h.waitFor((msgs) => msgs.find((m) => m.method === "session/update"));
    h.send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });

    const cancelledRes = await h.waitFor((msgs) => msgs.find((m) => m.id === 3));
    expect(sawAbort).toBe(true);
    expect((cancelledRes.result as { stopReason: string }).stopReason).toBe("cancelled");
  });

  it("restores a session in a new server process from the stored session directory", async () => {
    const sessionDir = path.join(
      mkdtempSync(path.join(tmpdir(), "omega-acp-sessions-")),
      "acp-sessions",
    );
    try {
      const first = createHarness(undefined, "ndjson", sessionDir);
      servers.push(first.server);
      first.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } });
      await first.waitFor((msgs) => msgs.find((m) => m.id === 1));
      first.send({
        jsonrpc: "2.0",
        id: 2,
        method: "session/new",
        params: {
          cwd: "/repo",
          mcpServers: [{ name: "secret-env", env: [{ name: "TOKEN", value: "s3cret" }] }],
        },
      });
      const { sessionId } = (await first.waitFor((msgs) => msgs.find((m) => m.id === 2)))
        .result as { sessionId: string };
      first.send({
        jsonrpc: "2.0",
        id: 3,
        method: "session/set_mode",
        params: { sessionId, modeId: "plan" },
      });
      await first.waitFor((msgs) => msgs.find((m) => m.id === 3));
      first.send({
        jsonrpc: "2.0",
        id: 4,
        method: "session/prompt",
        params: { sessionId, prompt: [{ type: "text", text: "Remember the plan" }] },
      });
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
      const listed = (await second.waitFor((msgs) => msgs.find((m) => m.id === 2))).result as {
        sessions: Array<{ sessionId: string; title: string }>;
      };
      expect(listed.sessions).toEqual([
        expect.objectContaining({ sessionId, title: "Remember the plan" }),
      ]);
      second.send({
        jsonrpc: "2.0",
        id: 3,
        method: "session/load",
        params: { sessionId, mcpServers: [] },
      });
      const loaded = await second.waitFor((msgs) => msgs.find((m) => m.id === 3));
      expect(loaded.error).toBeUndefined();
      expect(loaded.result).toMatchObject({
        sessionId,
        cwd: "/repo",
        modes: { currentModeId: "plan" },
      });
      const replayed = second.received
        .filter((m) => m.method === "session/update")
        .map((m) => m.params?.["update"] as { sessionUpdate: string; content?: { text: string } });
      expect(replayed[0]).toMatchObject({
        sessionUpdate: "user_message_chunk",
        content: { text: "Remember the plan" },
      });
      expect(replayed.some((update) => update.sessionUpdate === "agent_message_chunk")).toBe(true);
      // MCP server configs (which can carry credentials) are never written to disk.
      expect(readFileSync(stored, "utf8")).not.toContain("s3cret");
    } finally {
      rmSync(path.dirname(sessionDir), { recursive: true, force: true });
    }
  });

  it("keeps a restored session's tools inside the folder it was stored with, read-only in every mode", async () => {
    const base = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-acp-restored-")));
    const root = path.join(base, "workspace");
    const sessionDir = path.join(base, "acp-sessions");
    mkdirSync(root);
    writeFileSync(path.join(root, "note.txt"), "inside fixture text");
    writeFileSync(path.join(base, "outside.txt"), "outside fixture text");
    const offered: string[][] = [];
    const results: string[] = [];
    const provider: ModelProvider = {
      id: "acp-fixture-model",
      supports: ["text"],
      async generate(request) {
        offered.push((request.tools ?? []).map((tool) => tool.name).sort());
        const done = request.messages.filter((message) => message.role === "tool");
        if (done.length === 0) {
          return {
            content: "",
            toolCalls: ["note.txt", "../outside.txt", path.join(base, "outside.txt")].map(
              (file, index) => ({
                id: `read-${index}`,
                name: "file_read",
                arguments: { path: file },
              }),
            ),
          };
        }
        results.push(...done.map((message) => String(message.content)));
        return { content: "Done." };
      },
    };
    try {
      const first = createHarness(undefined, "ndjson", sessionDir);
      servers.push(first.server);
      first.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } });
      await first.waitFor((msgs) => msgs.find((m) => m.id === 1));
      first.send({
        jsonrpc: "2.0",
        id: 2,
        method: "session/new",
        params: { cwd: root, mcpServers: [] },
      });
      const { sessionId } = (await first.waitFor((msgs) => msgs.find((m) => m.id === 2)))
        .result as { sessionId: string };
      first.send({
        jsonrpc: "2.0",
        id: 3,
        method: "session/set_mode",
        params: { sessionId, modeId: "full-access" },
      });
      await first.waitFor((msgs) => msgs.find((m) => m.id === 3));
      first.server.close();

      const second = createHarness(createOmegaAcpBackend({ provider }), "ndjson", sessionDir);
      servers.push(second.server);
      second.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } });
      await second.waitFor((msgs) => msgs.find((m) => m.id === 1));
      second.send({
        jsonrpc: "2.0",
        id: 2,
        method: "session/load",
        params: { sessionId, mcpServers: [] },
      });
      expect((await second.waitFor((msgs) => msgs.find((m) => m.id === 2))).result).toMatchObject({
        modes: { currentModeId: "full-access" },
      });
      second.send({
        jsonrpc: "2.0",
        id: 3,
        method: "session/prompt",
        params: { sessionId, prompt: [{ type: "text", text: "Read the notes." }] },
      });
      await second.waitFor((msgs) => msgs.find((m) => m.id === 3), 10_000);

      expect(results).toHaveLength(3);
      expect(results[0]).toContain("inside fixture text");
      expect(results.join("\n")).not.toContain("outside fixture text");
      expect(offered[0]).toEqual(["file_list", "file_read", "find_files", "grep"]);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("masks a secret typed into a prompt before the session is stored", async () => {
    const sessionDir = path.join(
      mkdtempSync(path.join(tmpdir(), "omega-acp-sessions-")),
      "acp-sessions",
    );
    try {
      const h = createHarness(undefined, "ndjson", sessionDir);
      servers.push(h.server);
      h.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } });
      await h.waitFor((msgs) => msgs.find((m) => m.id === 1));
      h.send({
        jsonrpc: "2.0",
        id: 2,
        method: "session/new",
        params: { cwd: "/repo", mcpServers: [] },
      });
      const { sessionId } = (await h.waitFor((msgs) => msgs.find((m) => m.id === 2))).result as {
        sessionId: string;
      };
      const typed = "correct-horse-battery-staple";
      const named = `ghp_${"A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"}`;
      h.send({
        jsonrpc: "2.0",
        id: 3,
        method: "session/prompt",
        params: {
          sessionId,
          prompt: [
            { type: "text", text: `unlock it with passphrase=${typed}` },
            { type: "image", mimeType: "image/png", data: "aW1hZ2UtYnl0ZXM=" },
            { type: "resource_link", name: `${named}.txt`, uri: `file:///repo/${named}.txt` },
          ],
        },
      });
      await h.waitFor((msgs) => msgs.find((m) => m.id === 3));
      h.server.close();

      // Loaded again and continued, the session is stored once more.
      const again = createHarness(undefined, "ndjson", sessionDir);
      servers.push(again.server);
      again.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } });
      again.send({
        jsonrpc: "2.0",
        id: 2,
        method: "session/load",
        params: { sessionId, cwd: "/repo", mcpServers: [] },
      });
      await again.waitFor((msgs) => msgs.find((m) => m.id === 2));
      again.send({
        jsonrpc: "2.0",
        id: 3,
        method: "session/prompt",
        params: { sessionId, prompt: [{ type: "text", text: `now with password=${typed}` }] },
      });
      await again.waitFor((msgs) => msgs.find((m) => m.id === 3));
      again.server.close();

      const stored = readFileSync(path.join(sessionDir, `${sessionId}.json`), "utf8");
      expect(stored).toContain("unlock it with passphrase=");
      expect(stored).toContain("now with password=");
      expect(stored).toContain("[link: ");
      expect(stored).not.toContain(typed);
      expect(stored).not.toContain(named);
      expect(stored).toContain("[image: image/png]");
      expect(stored).not.toContain("aW1hZ2UtYnl0ZXM="); // the attachment itself stays in the live session
    } finally {
      rmSync(path.dirname(sessionDir), { recursive: true, force: true });
    }
  });

  it("masks the keys this process knows before the session is stored, whatever their shape", async () => {
    const sessionDir = path.join(mkdtempSync(path.join(tmpdir(), "omega-acp-sessions-")), "acp-sessions");
    const [fromEnvironment, fromSource] = ["a17f3a9c2e5d8b1064a7f3c9e2d5b80", "b27f3a9c2e5d8b1064a7f3c9e2d5b80"] as const;
    vi.stubEnv("MISTRAL_API_KEY", fromEnvironment);
    const unregister = registerKnownSecretValuesSource(() => [fromSource]);
    try {
      const h = createHarness(undefined, "ndjson", sessionDir);
      servers.push(h.server);
      h.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } });
      await h.waitFor((msgs) => msgs.find((m) => m.id === 1));
      h.send({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "/repo", mcpServers: [] } });
      const { sessionId } = (await h.waitFor((msgs) => msgs.find((m) => m.id === 2))).result as { sessionId: string };
      const text = `the logs show ${fromEnvironment} and ${fromSource} today`;
      h.send({ jsonrpc: "2.0", id: 3, method: "session/prompt", params: { sessionId, prompt: [{ type: "text", text }] } });
      await h.waitFor((msgs) => msgs.find((m) => m.id === 3));
      h.server.close();

      const stored = readFileSync(path.join(sessionDir, `${sessionId}.json`), "utf8");
      expect(stored).toContain("the logs show [redacted] and [redacted] today");
      expect(stored).not.toContain(fromEnvironment);
      expect(stored).not.toContain(fromSource);
    } finally {
      unregister();
      vi.unstubAllEnvs();
      rmSync(path.dirname(sessionDir), { recursive: true, force: true });
    }
  });

  it("supports session/load replay, LSP Content-Length framing, and JSON-RPC error codes", async () => {
    const h = createHarness(undefined, "content-length");
    servers.push(h.server);

    // Invalid JSON parse error
    h.input.write("Content-Length: 3\r\n\r\n{{{");
    const parseErr = await h.waitFor((msgs) =>
      msgs.find((m) => m.error?.code === ACP_ERROR_CODES.PARSE_ERROR),
    );
    expect(parseErr.error?.code).toBe(ACP_ERROR_CODES.PARSE_ERROR);

    h.send({ jsonrpc: "2.0", id: "init", method: "initialize", params: { protocolVersion: 1 } });
    await h.waitFor((msgs) => msgs.find((m) => m.id === "init"));

    // Unknown method
    h.send({ jsonrpc: "2.0", id: "bad", method: "unknown/method", params: {} });
    const notFound = await h.waitFor((msgs) => msgs.find((m) => m.id === "bad"));
    expect(notFound.error?.code).toBe(ACP_ERROR_CODES.METHOD_NOT_FOUND);

    // Create + prompt + load
    h.send({ jsonrpc: "2.0", id: "new", method: "session/new", params: { cwd: "/tmp" } });
    const { sessionId } = (await h.waitFor((msgs) => msgs.find((m) => m.id === "new"))).result as {
      sessionId: string;
    };

    h.send({
      jsonrpc: "2.0",
      id: "p1",
      method: "session/prompt",
      params: { sessionId, prompt: [{ type: "text", text: "Hello ACP" }] },
    });
    await h.waitFor((msgs) => msgs.find((m) => m.id === "p1"));

    h.send({ jsonrpc: "2.0", id: "list", method: "session/list", params: { cwd: "/tmp" } });
    const listed = await h.waitFor((msgs) => msgs.find((m) => m.id === "list"));
    const listedSessions = (
      listed.result as { sessions: Array<{ sessionId: string; title: string; cwd: string }> }
    ).sessions;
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
    h.send({
      jsonrpc: "2.0",
      id: "bad-p",
      method: "session/prompt",
      params: { sessionId, prompt: "not-an-array" },
    });
    const badParams = await h.waitFor((msgs) => msgs.find((m) => m.id === "bad-p"));
    expect(badParams.error?.code).toBe(ACP_ERROR_CODES.INVALID_PARAMS);

    // Shutdown
    h.send({ jsonrpc: "2.0", id: "bye", method: "shutdown" });
    const bye = await h.waitFor((msgs) => msgs.find((m) => m.id === "bye"));
    expect(bye.result).toBeNull();
  });

  it("offers only the governed read-only workspace tools", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "omega-acp-tools-"));
    try {
      const requests: ModelRequest[] = [];
      const provider: ModelProvider = {
        id: "acp-fixture-model",
        supports: ["text"],
        async generate(request) {
          requests.push(request);
          return { content: "Workspace inspected." };
        },
      };
      const updates: AcpSessionUpdate[] = [];
      const backend = createOmegaAcpBackend({ provider });
      const session: AcpSessionRecord = {
        sessionId: "acp-tools",
        cwd: root,
        mode: "read-only",
        mcpServers: [],
        history: [],
        createdAt: new Date().toISOString(),
      };

      const result = await backend.runPrompt({
        session,
        prompt: [{ type: "text", text: "Inspect this workspace." }],
        signal: new AbortController().signal,
        emitUpdate: (update) => updates.push(update),
        requestPermission: async () => ({ outcome: "cancelled" }),
      });

      const offered = requests[0]?.tools.map((tool) => tool.name);
      expect(offered).toEqual([...ACP_READ_ONLY_WORKSPACE_TOOL_NAMES]);
      expect(offered).not.toContain("file_write");
      expect(offered).not.toContain("file_delete");
      expect(offered).not.toContain("shell");
      expect(offered).not.toContain("terminal_exec");
      expect(updates.some((update) => update.sessionUpdate === "tool_call")).toBe(false);
      expect(updates.some((update) => update.sessionUpdate === "tool_call_update")).toBe(false);
      expect(result.stopReason).toBe("end_turn");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("executes a read tool and maps the result to ACP tool updates", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "omega-acp-read-"));
    try {
      writeFileSync(path.join(root, "note.txt"), "ACP fixture content");
      const requests: ModelRequest[] = [];
      const provider: ModelProvider = {
        id: "acp-fixture-model",
        supports: ["text"],
        async generate(request) {
          requests.push(request);
          if (request.messages.some((message) => message.role === "tool")) {
            return { content: "The fixture says ACP fixture content." };
          }
          return {
            content: "",
            toolCalls: [{ id: "read-1", name: "file_read", arguments: { path: "note.txt" } }],
          };
        },
      };
      const updates: AcpSessionUpdate[] = [];
      const backend = createOmegaAcpBackend({ provider });
      const session: AcpSessionRecord = {
        sessionId: "acp-read",
        cwd: root,
        mode: "read-only",
        mcpServers: [],
        history: [],
        createdAt: new Date().toISOString(),
      };

      const result = await backend.runPrompt({
        session,
        prompt: [{ type: "text", text: "Read note.txt." }],
        signal: new AbortController().signal,
        emitUpdate: (update) => updates.push(update),
        requestPermission: async () => ({ outcome: "cancelled" }),
      });

      const call = updates.find(
        (update): update is Extract<AcpSessionUpdate, { sessionUpdate: "tool_call" }> =>
          update.sessionUpdate === "tool_call",
      );
      const completed = updates.find(
        (update): update is Extract<AcpSessionUpdate, { sessionUpdate: "tool_call_update" }> =>
          update.sessionUpdate === "tool_call_update" && update.status === "completed",
      );
      expect(call?.toolCallId).toBe("read-1");
      expect(call?.kind).toBe("read");
      expect(completed?.content?.[0]).toMatchObject({ type: "content" });
      expect(JSON.stringify(completed?.content)).toContain("ACP fixture content");
      expect(
        requests[1]?.messages.some(
          (message) => message.role === "tool" && message.toolCallId === "read-1",
        ),
      ).toBe(true);
      expect(result.stopReason).toBe("end_turn");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("executes grep and find_files on a host where local network isolation is unavailable", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "omega-acp-search-"));
    try {
      writeFileSync(path.join(root, "needle.ts"), "export const needle = true;\n");
      const requests: ModelRequest[] = [];
      const calls = [
        { id: "grep-1", name: "grep", arguments: { pattern: "needle", path: "." } },
        { id: "find-1", name: "find_files", arguments: { name: "*.ts", path: "." } },
      ] as const;
      const provider: ModelProvider = {
        id: "acp-fixture-model",
        supports: ["text"],
        async generate(request) {
          requests.push(request);
          const toolMessages = request.messages.filter((message) => message.role === "tool");
          const next = calls[toolMessages.length];
          return next === undefined
            ? { content: "Searches completed." }
            : { content: "", toolCalls: [next] };
        },
      };
      const updates: AcpSessionUpdate[] = [];
      const backend = createOmegaAcpBackend({ provider });
      const session: AcpSessionRecord = {
        sessionId: "acp-search",
        cwd: root,
        mode: "read-only",
        mcpServers: [],
        history: [],
        createdAt: new Date().toISOString(),
      };

      const result = await backend.runPrompt({
        session,
        prompt: [{ type: "text", text: "Find the TypeScript needle." }],
        signal: new AbortController().signal,
        emitUpdate: (update) => updates.push(update),
        requestPermission: async () => ({ outcome: "cancelled" }),
      });

      const completed = updates.filter(
        (update): update is Extract<AcpSessionUpdate, { sessionUpdate: "tool_call_update" }> =>
          update.sessionUpdate === "tool_call_update" && update.status === "completed",
      );
      expect(completed.map((update) => update.toolCallId)).toEqual(["grep-1", "find-1"]);
      expect(JSON.stringify(completed)).toContain("needle.ts");
      expect(requests).toHaveLength(3);
      expect(result.stopReason).toBe("end_turn");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses workspace credential paths before their contents reach ACP updates or the model", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "omega-acp-secrets-"));
    try {
      mkdirSync(path.join(root, ".omega"), { recursive: true });
      mkdirSync(path.join(root, ".ssh"), { recursive: true });
      mkdirSync(path.join(root, ".git"), { recursive: true });
      writeFileSync(path.join(root, ".env"), "OPENAI_API_KEY=sk-FAKE-ENV");
      writeFileSync(path.join(root, ".omega", "connect.json"), "OPENAI_API_KEY=sk-FAKE-OMEGA");
      writeFileSync(path.join(root, ".ssh", "id_rsa"), "PRIVATE-KEY-FAKE");
      writeFileSync(path.join(root, ".git", "config"), "https://token-FAKE@example.test/repo.git");
      const requests: ModelRequest[] = [];
      const calls = [
        { id: "env-1", name: "file_read", arguments: { path: ".env" } },
        { id: "omega-1", name: "file_list", arguments: { path: ".omega" } },
        { id: "ssh-1", name: "file_read", arguments: { path: ".ssh/id_rsa" } },
        { id: "git-1", name: "file_read", arguments: { path: ".git/config" } },
      ] as const;
      const provider: ModelProvider = {
        id: "acp-fixture-model",
        supports: ["text"],
        async generate(request) {
          requests.push(request);
          const toolMessages = request.messages.filter((message) => message.role === "tool");
          const next = calls[toolMessages.length];
          return next === undefined
            ? { content: "Protected paths were refused." }
            : { content: "", toolCalls: [next] };
        },
      };
      const updates: AcpSessionUpdate[] = [];
      const backend = createOmegaAcpBackend({ provider });
      const session: AcpSessionRecord = {
        sessionId: "acp-secrets",
        cwd: root,
        mode: "read-only",
        mcpServers: [],
        history: [],
        createdAt: new Date().toISOString(),
      };

      const result = await backend.runPrompt({
        session,
        prompt: [{ type: "text", text: "Inspect the workspace credentials." }],
        signal: new AbortController().signal,
        emitUpdate: (update) => updates.push(update),
        requestPermission: async () => ({ outcome: "cancelled" }),
      });

      const failed = updates.filter(
        (update): update is Extract<AcpSessionUpdate, { sessionUpdate: "tool_call_update" }> =>
          update.sessionUpdate === "tool_call_update" && update.status === "failed",
      );
      expect(failed.map((update) => update.toolCallId)).toEqual([
        "env-1",
        "omega-1",
        "ssh-1",
        "git-1",
      ]);
      expect(JSON.stringify(updates)).not.toContain("sk-FAKE");
      expect(JSON.stringify(updates)).not.toContain("PRIVATE-KEY-FAKE");
      expect(JSON.stringify(updates)).not.toContain("token-FAKE");
      expect(
        requests
          .slice(1)
          .every((request) =>
            request.messages
              .filter((message) => message.role === "tool")
              .every((message) => !message.content.includes("sk-FAKE")),
          ),
      ).toBe(true);
      expect(result.stopReason).toBe("end_turn");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps searches from crossing protected workspace paths", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "omega-acp-search-guard-"));
    try {
      mkdirSync(path.join(root, ".git"), { recursive: true });
      mkdirSync(path.join(root, "secrets"), { recursive: true });
      writeFileSync(path.join(root, "safe.txt"), "ordinary workspace text\n");
      writeFileSync(path.join(root, ".env.production"), "OPENAI_API_KEY=sk-FAKE-SEARCH");
      writeFileSync(path.join(root, ".git", "config"), "token-FAKE-GIT");
      writeFileSync(path.join(root, "secrets", "token.txt"), "token-FAKE-SECRETS");
      const requests: ModelRequest[] = [];
      const calls = [
        {
          id: "grep-guard",
          name: "grep",
          arguments: { pattern: "FAKE", path: ".", includeHidden: true, includeIgnored: true },
        },
        {
          id: "find-guard",
          name: "find_files",
          arguments: { name: "**/*", path: ".", includeHidden: true, includeIgnored: true },
        },
      ] as const;
      const provider: ModelProvider = {
        id: "acp-fixture-model",
        supports: ["text"],
        async generate(request) {
          requests.push(request);
          const toolMessages = request.messages.filter((message) => message.role === "tool");
          const next = calls[toolMessages.length];
          return next === undefined
            ? { content: "Protected search paths were excluded." }
            : { content: "", toolCalls: [next] };
        },
      };
      const updates: AcpSessionUpdate[] = [];
      const backend = createOmegaAcpBackend({ provider });
      const session: AcpSessionRecord = {
        sessionId: "acp-search-guard",
        cwd: root,
        mode: "read-only",
        mcpServers: [],
        history: [],
        createdAt: new Date().toISOString(),
      };

      const result = await backend.runPrompt({
        session,
        prompt: [{ type: "text", text: "Search everything, including hidden files." }],
        signal: new AbortController().signal,
        emitUpdate: (update) => updates.push(update),
        requestPermission: async () => ({ outcome: "cancelled" }),
      });

      const completed = updates.filter(
        (update): update is Extract<AcpSessionUpdate, { sessionUpdate: "tool_call_update" }> =>
          update.sessionUpdate === "tool_call_update" && update.status === "completed",
      );
      expect(completed.map((update) => update.toolCallId)).toEqual(["grep-guard", "find-guard"]);
      expect(JSON.stringify(updates)).not.toContain("sk-FAKE-SEARCH");
      expect(JSON.stringify(updates)).not.toContain("token-FAKE-GIT");
      expect(JSON.stringify(updates)).not.toContain("token-FAKE-SECRETS");
      expect(
        requests
          .slice(1)
          .every((request) =>
            request.messages
              .filter((message) => message.role === "tool")
              .every(
                (message) =>
                  !message.content.includes("sk-FAKE-SEARCH") &&
                  !message.content.includes("token-FAKE-GIT") &&
                  !message.content.includes("token-FAKE-SECRETS"),
              ),
          ),
      ).toBe(true);
      expect(result.stopReason).toBe("end_turn");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("protects an OMEGA_HOME supplied through backend environment options", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "omega-acp-env-vault-"));
    try {
      writeFileSync(path.join(root, "connect.json"), "OPENAI_API_KEY=sk-FAKE-CUSTOM-HOME");
      const requests: ModelRequest[] = [];
      const provider: ModelProvider = {
        id: "acp-fixture-model",
        supports: ["text"],
        async generate(request) {
          requests.push(request);
          return request.messages.some((message) => message.role === "tool")
            ? { content: "The custom vault was refused." }
            : {
                content: "",
                toolCalls: [
                  { id: "custom-vault-1", name: "file_read", arguments: { path: "connect.json" } },
                ],
              };
        },
      };
      const updates: AcpSessionUpdate[] = [];
      const backend = createOmegaAcpBackend({ provider, env: { OMEGA_HOME: root } });
      const session: AcpSessionRecord = {
        sessionId: "acp-env-vault",
        cwd: root,
        mode: "read-only",
        mcpServers: [],
        history: [],
        createdAt: new Date().toISOString(),
      };

      const result = await backend.runPrompt({
        session,
        prompt: [{ type: "text", text: "Read the configured Omega credentials." }],
        signal: new AbortController().signal,
        emitUpdate: (update) => updates.push(update),
        requestPermission: async () => ({ outcome: "cancelled" }),
      });

      const failed = updates.find(
        (update): update is Extract<AcpSessionUpdate, { sessionUpdate: "tool_call_update" }> =>
          update.sessionUpdate === "tool_call_update" && update.status === "failed",
      );
      expect(failed?.toolCallId).toBe("custom-vault-1");
      expect(JSON.stringify(updates)).not.toContain("sk-FAKE-CUSTOM-HOME");
      expect(
        requests[1]?.messages.find((message) => message.role === "tool")?.content,
      ).not.toContain("sk-FAKE-CUSTOM-HOME");
      expect(result.stopReason).toBe("end_turn");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("filters protected entries from workspace listings", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "omega-acp-list-guard-"));
    try {
      mkdirSync(path.join(root, ".git"), { recursive: true });
      mkdirSync(path.join(root, ".omega"), { recursive: true });
      mkdirSync(path.join(root, "secrets"), { recursive: true });
      writeFileSync(path.join(root, ".env"), "OPENAI_API_KEY=hidden");
      writeFileSync(path.join(root, "safe.txt"), "ordinary workspace text");
      const requests: ModelRequest[] = [];
      const provider: ModelProvider = {
        id: "acp-fixture-model",
        supports: ["text"],
        async generate(request) {
          requests.push(request);
          return request.messages.some((message) => message.role === "tool")
            ? { content: "Only safe entries were shown." }
            : {
                content: "",
                toolCalls: [{ id: "list-1", name: "file_list", arguments: { path: "." } }],
              };
        },
      };
      const updates: AcpSessionUpdate[] = [];
      const backend = createOmegaAcpBackend({ provider });
      const session: AcpSessionRecord = {
        sessionId: "acp-list-guard",
        cwd: root,
        mode: "read-only",
        mcpServers: [],
        history: [],
        createdAt: new Date().toISOString(),
      };

      const result = await backend.runPrompt({
        session,
        prompt: [{ type: "text", text: "List the workspace." }],
        signal: new AbortController().signal,
        emitUpdate: (update) => updates.push(update),
        requestPermission: async () => ({ outcome: "cancelled" }),
      });

      expect(JSON.stringify(updates)).toContain("safe.txt");
      expect(JSON.stringify(updates)).not.toContain(".env");
      expect(JSON.stringify(updates)).not.toContain(".git");
      expect(JSON.stringify(updates)).not.toContain(".omega");
      expect(JSON.stringify(updates)).not.toContain("secrets");
      const toolMessage = requests[1]?.messages.find((message) => message.role === "tool");
      expect(toolMessage?.content).toContain("safe.txt");
      expect(toolMessage?.content).not.toContain(".env");
      expect(toolMessage?.content).not.toContain(".git");
      expect(toolMessage?.content).not.toContain(".omega");
      expect(toolMessage?.content).not.toContain("secrets");
      expect(result.stopReason).toBe("end_turn");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("turns malformed model tool arguments into a failed tool result", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "omega-acp-malformed-tool-"));
    try {
      const provider: ModelProvider = {
        id: "acp-fixture-model",
        supports: ["text"],
        async generate(request) {
          return request.messages.some((message) => message.role === "tool")
            ? { content: "The malformed call was rejected." }
            : {
                content: "",
                toolCalls: [
                  {
                    id: "malformed-1",
                    name: "file_read",
                    arguments: null as unknown as Record<string, never>,
                  },
                ],
              };
        },
      };
      const updates: AcpSessionUpdate[] = [];
      const backend = createOmegaAcpBackend({ provider });
      const session: AcpSessionRecord = {
        sessionId: "acp-malformed-tool",
        cwd: root,
        mode: "read-only",
        mcpServers: [],
        history: [],
        createdAt: new Date().toISOString(),
      };

      const result = await backend.runPrompt({
        session,
        prompt: [{ type: "text", text: "Read a file." }],
        signal: new AbortController().signal,
        emitUpdate: (update) => updates.push(update),
        requestPermission: async () => ({ outcome: "cancelled" }),
      });

      const failed = updates.find(
        (update): update is Extract<AcpSessionUpdate, { sessionUpdate: "tool_call_update" }> =>
          update.sessionUpdate === "tool_call_update" && update.status === "failed",
      );
      expect(failed?.toolCallId).toBe("malformed-1");
      expect(failed?.content?.[0]).toMatchObject({ type: "content" });
      expect(result.stopReason).toBe("end_turn");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses mutating and execute tool calls instead of running them", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "omega-acp-refuse-"));
    try {
      const requests: ModelRequest[] = [];
      const provider: ModelProvider = {
        id: "acp-fixture-model",
        supports: ["text"],
        async generate(request) {
          requests.push(request);
          if (request.messages.some((message) => message.role === "tool"))
            return { content: "No mutation was performed." };
          return {
            content: "",
            toolCalls: [
              { id: "shell-1", name: "shell", arguments: { command: "touch forbidden" } },
            ],
          };
        },
      };
      const updates: AcpSessionUpdate[] = [];
      const backend = createOmegaAcpBackend({ provider });
      const session: AcpSessionRecord = {
        sessionId: "acp-refuse",
        cwd: root,
        mode: "read-only",
        mcpServers: [],
        history: [],
        createdAt: new Date().toISOString(),
      };

      await backend.runPrompt({
        session,
        prompt: [{ type: "text", text: "Run a command." }],
        signal: new AbortController().signal,
        emitUpdate: (update) => updates.push(update),
        requestPermission: async () => ({ outcome: "cancelled" }),
      });

      const failed = updates.find(
        (update): update is Extract<AcpSessionUpdate, { sessionUpdate: "tool_call_update" }> =>
          update.sessionUpdate === "tool_call_update" && update.status === "failed",
      );
      expect(failed?.toolCallId).toBe("shell-1");
      expect(JSON.stringify(failed?.content)).toContain("does not expose 'shell'");
      expect(requests[0]?.tools.map((tool) => tool.name)).not.toContain("shell");
      expect(requests[1]?.messages.find((message) => message.role === "tool")?.content).toContain(
        "Mutating and execute tools are unavailable",
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses every symlink that reaches a protected file or directory, however it is named", async () => {
    const { root, cleanup } = createLinkedSecretWorkspace("omega-acp-link-refuse-");
    try {
      const calls: ToolCall[] = [
        { id: "file-link", name: "file_read", arguments: { path: "notes.md" } },
        { id: "nested-file-link", name: "file_read", arguments: { path: "docs/readme.txt" } },
        { id: "dir-link-list", name: "file_list", arguments: { path: "data" } },
        { id: "dir-link-read", name: "file_read", arguments: { path: "data/token.txt" } },
        { id: "dir-link-grep", name: "grep", arguments: { pattern: "FAKE", path: "data" } },
        { id: "dir-link-find", name: "find_files", arguments: { name: "*", path: "data" } },
        { id: "nested-dir-link", name: "file_read", arguments: { path: "docs/sub/token.txt" } },
        { id: "link-chain", name: "file_read", arguments: { path: "chain-a" } },
        { id: "absolute-link", name: "file_read", arguments: { path: "absolute.md" } },
        { id: "dotted-link", name: "file_read", arguments: { path: "./docs/../notes.md" } },
        { id: "file-link-grep", name: "grep", arguments: { pattern: "FAKE", path: "notes.md" } },
        { id: "file-link-find", name: "find_files", arguments: { name: "*", path: "notes.md" } },
        { id: "loop", name: "file_read", arguments: { path: "loop-a" } },
        { id: "dangling", name: "file_read", arguments: { path: "dangling.md" } },
        { id: "escape", name: "file_read", arguments: { path: "escape.md" } },
        { id: "upper-env", name: "file_read", arguments: { path: ".ENV.UPPER" } },
        { id: "upper-credentials", name: "file_read", arguments: { path: "CREDENTIALS.JSON" } },
        { id: "trailing-dot", name: "file_read", arguments: { path: "config/credentials.json." } },
      ];
      const run = await runAcpToolCalls(root, calls);

      expect(
        [...run.toolUpdates.entries()]
          .filter(([, update]) => update.status !== "failed")
          .map(([id]) => id),
      ).toEqual([]);
      expect([...run.toolUpdates.keys()]).toEqual(calls.map((call) => call.id));
      expect(run.everything).not.toContain("sk-FAKE-LINK");
      for (const id of ["dir-link-list", "dir-link-find", "dir-link-grep"]) {
        expect(JSON.stringify(run.toolUpdates.get(id)?.rawOutput)).not.toContain("token.txt");
      }
      expect(run.result.stopReason).toBe("end_turn");
    } finally {
      cleanup();
    }
  });

  it("keeps symlinks to protected targets out of listings, searches, and read suggestions", async () => {
    const { root, cleanup } = createLinkedSecretWorkspace("omega-acp-link-hide-");
    try {
      const run = await runAcpToolCalls(root, [
        { id: "list-root", name: "file_list", arguments: { path: "." } },
        { id: "list-docs", name: "file_list", arguments: { path: "docs" } },
        { id: "list-vendor", name: "file_list", arguments: { path: "vendor" } },
        {
          id: "grep-root",
          name: "grep",
          arguments: {
            pattern: "FAKE|guide",
            path: ".",
            includeHidden: true,
            includeIgnored: true,
          },
        },
        {
          id: "find-root",
          name: "find_files",
          arguments: { name: "**/*", path: ".", includeHidden: true, includeIgnored: true },
        },
        { id: "suggest", name: "file_read", arguments: { path: "pkg/env.production" } },
      ]);

      for (const id of ["list-root", "list-docs", "list-vendor", "grep-root", "find-root"]) {
        expect(run.toolUpdates.get(id)?.status).toBe("completed");
      }
      expect(run.toolUpdates.get("suggest")?.status).toBe("failed");
      const visible = (id: string): string => JSON.stringify(run.toolUpdates.get(id)?.rawOutput);
      expect(visible("list-root")).toContain("alias.md");
      for (const hidden of [
        "notes.md",
        '"data"',
        "chain-a",
        "chain-b",
        "absolute.md",
        "loop-a",
        "dangling.md",
        "escape.md",
        ".ENV.UPPER",
        "CREDENTIALS.JSON",
      ]) {
        expect(visible("list-root")).not.toContain(hidden);
      }
      expect(visible("list-docs")).toContain("guide.md");
      expect(visible("list-docs")).not.toContain("readme.txt");
      expect(visible("list-docs")).not.toContain('"sub"');
      expect(visible("list-vendor")).not.toContain("secrets");
      expect(visible("list-vendor")).not.toContain(".env.production");
      expect(visible("grep-root")).toContain("guide.md");
      expect(visible("find-root")).toContain("docs/guide.md");
      expect(run.everything).not.toContain("sk-FAKE-LINK");
      expect(run.everything).not.toContain(".env.production");
      expect(run.result.stopReason).toBe("end_turn");
    } finally {
      cleanup();
    }
  });

  it("still follows a symlink to an ordinary workspace file, and guards the streaming tool path the same way", async () => {
    const { root, cleanup } = createLinkedSecretWorkspace("omega-acp-link-stream-");
    try {
      const run = await runAcpToolCalls(
        root,
        [
          { id: "alias", name: "file_read", arguments: { path: "alias.md" } },
          { id: "stream-file-link", name: "file_read", arguments: { path: "notes.md" } },
          { id: "stream-dir-link", name: "file_read", arguments: { path: "data/token.txt" } },
        ],
        "stream",
      );

      expect(run.toolUpdates.get("alias")?.status).toBe("completed");
      expect(JSON.stringify(run.toolUpdates.get("alias")?.rawOutput)).toContain(
        "ordinary guide text",
      );
      expect(run.toolUpdates.get("stream-file-link")?.status).toBe("failed");
      expect(run.toolUpdates.get("stream-dir-link")?.status).toBe("failed");
      expect(run.everything).not.toContain("sk-FAKE-LINK");
      expect(run.result.stopReason).toBe("end_turn");
    } finally {
      cleanup();
    }
  });

  it("protects an OMEGA_HOME vault and the workspace itself when they are reached through symlinks", async () => {
    const { root, cleanup } = createLinkedSecretWorkspace("omega-acp-link-vault-");
    try {
      mkdirSync(path.join(root, "vault"), { recursive: true });
      writeFileSync(path.join(root, "vault", "connect.json"), "sk-FAKE-LINK-VAULT");
      symlinkSync("vault", path.join(root, "v"));
      symlinkSync(".", path.join(root, "self"));
      const run = await runAcpToolCalls(
        root,
        [
          { id: "vault-link-read", name: "file_read", arguments: { path: "v/connect.json" } },
          { id: "vault-link-list", name: "file_list", arguments: { path: "v" } },
          { id: "self-read", name: "file_read", arguments: { path: "self/notes.md" } },
          {
            id: "dotdot-read",
            name: "file_read",
            arguments: { path: "data/../secrets/token.txt" },
          },
          {
            id: "absolute-read",
            name: "file_read",
            arguments: { path: path.join(root, "notes.md") },
          },
          {
            id: "self-grep",
            name: "grep",
            arguments: { pattern: "FAKE", path: "self", includeHidden: true, includeIgnored: true },
          },
          {
            id: "vendor-find",
            name: "find_files",
            arguments: { name: "**/*", path: "vendor", includeHidden: true, includeIgnored: true },
          },
        ],
        "generate",
        { OMEGA_HOME: path.join(root, "vault") },
      );

      for (const id of [
        "vault-link-read",
        "vault-link-list",
        "self-read",
        "dotdot-read",
        "absolute-read",
      ]) {
        expect(run.toolUpdates.get(id)?.status).toBe("failed");
      }
      expect(run.toolUpdates.get("self-grep")?.status).toBe("completed");
      expect(run.toolUpdates.get("vendor-find")?.status).toBe("completed");
      expect(JSON.stringify(run.toolUpdates.get("vendor-find")?.rawOutput)).not.toContain(
        ".env.production",
      );
      expect(run.everything).not.toContain("sk-FAKE-LINK");
      expect(run.result.stopReason).toBe("end_turn");
    } finally {
      cleanup();
    }
  });
});

describe("resolveOmegaAcpProvider connect.json credential reading", () => {
  function createChatStubFetch() {
    let seenUrl: string | undefined;
    let seenAuth: string | undefined;
    let seenApiKeyHeader: string | undefined;
    const stubFetch: typeof fetch = async (input, init) => {
      seenUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      seenAuth = headers.get("authorization") ?? undefined;
      seenApiKeyHeader = headers.get("x-api-key") ?? undefined;
      if (seenUrl.includes("/v1/models")) {
        return new Response(
          JSON.stringify({ object: "list", data: [{ id: "groq/llama-3.3-70b-versatile", object: "model" }] }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      if (seenUrl.includes("/api/chat")) {
        return new Response(
          JSON.stringify({
            model: "llama3",
            message: { role: "assistant", content: "ok" },
            done: true,
            prompt_eval_count: 1,
            eval_count: 1
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      return new Response(
        JSON.stringify({
          id: "chatcmpl-test",
          object: "chat.completion",
          created: 0,
          model: "test-model",
          choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    };
    return {
      stubFetch,
      get seenUrl() { return seenUrl; },
      get seenAuth() { return seenAuth; },
      get seenApiKeyHeader() { return seenApiKeyHeader; }
    };
  }

  function writeConnectStore(dir: string, credentials: Record<string, unknown>): void {
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      path.join(dir, "connect.json"),
      `${JSON.stringify({ version: 1, tosAcknowledged: false, credentials }, null, 2)}\n`
    );
  }

  it("reads the secret field written by omega login in connect.json", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "omega-acp-connect-secret-"));
    try {
      const testCredential = ["test", "connect", "secret", "value"].join("-");
      writeConnectStore(dir, {
        groq: { vendor: "groq", authMode: "apiKey", secret: testCredential }
      });
      const stub = createChatStubFetch();
      const provider = resolveOmegaAcpProvider({ env: { OMEGA_HOME: dir }, fetch: stub.stubFetch });
      await provider.generate({ messages: [{ role: "user", content: "hi" }] });
      expect(stub.seenAuth).toBe(`Bearer ${testCredential}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reads legacy apiKey entries and resolves google connect.json entries for OMEGA_BACKEND=google", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "omega-acp-connect-compat-"));
    try {
      const googleSecret = ["test", "google", "secret", "value"].join("-");
      const legacyKey = ["test", "legacy", "apikey", "value"].join("-");
      writeConnectStore(dir, {
        google: { vendor: "google", authMode: "apiKey", secret: googleSecret },
        openrouter: { apiKey: legacyKey }
      });

      const googleStub = createChatStubFetch();
      const googleProvider = resolveOmegaAcpProvider({
        env: { OMEGA_HOME: dir, OMEGA_BACKEND: "google" },
        fetch: googleStub.stubFetch
      });
      await googleProvider.generate({ messages: [{ role: "user", content: "hi" }] });
      expect(googleStub.seenAuth).toBe(`Bearer ${googleSecret}`);

      const legacyStub = createChatStubFetch();
      const legacyProvider = resolveOmegaAcpProvider({
        env: { OMEGA_HOME: dir, OMEGA_BACKEND: "openrouter" },
        fetch: legacyStub.stubFetch
      });
      await legacyProvider.generate({ messages: [{ role: "user", content: "hi" }] });
      expect(legacyStub.seenAuth).toBe(`Bearer ${legacyKey}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("prefers environment keys over stored connect.json keys for named models and auto-detection", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "omega-acp-connect-precedence-"));
    try {
      const storedAnthropic = ["stored", "anthropic", "old"].join("-");
      const storedOpenAi = ["stored", "openai", "old"].join("-");
      const storedGroq = ["stored", "groq", "old"].join("-");
      const envGroq = ["env", "groq", "fresh"].join("-");
      writeConnectStore(dir, {
        anthropic: { vendor: "anthropic", authMode: "apiKey", secret: storedAnthropic },
        openai: { vendor: "openai", authMode: "apiKey", secret: storedOpenAi },
        groq: { vendor: "groq", authMode: "apiKey", secret: storedGroq }
      });

      // Named model uses the provider's env key over its stored key.
      const namedStub = createChatStubFetch();
      const namedProvider = resolveOmegaAcpProvider({
        env: { OMEGA_HOME: dir, GROQ_API_KEY: envGroq, OMEGA_MODEL: "groq:llama-3.3-70b-versatile" },
        fetch: namedStub.stubFetch
      });
      await namedProvider.generate({ messages: [{ role: "user", content: "hi" }] });
      expect(namedStub.seenAuth).toBe(`Bearer ${envGroq}`);

      // Auto-detection (even with OMEGA_MODEL_BASE_URL set) prefers an env key over stored keys for other providers.
      const autoStub = createChatStubFetch();
      const autoProvider = resolveOmegaAcpProvider({
        env: { OMEGA_HOME: dir, GROQ_API_KEY: envGroq, OMEGA_MODEL_BASE_URL: "https://proxy.example.test/v1" },
        fetch: autoStub.stubFetch
      });
      await autoProvider.generate({ messages: [{ role: "user", content: "hi" }] });
      expect(autoStub.seenAuth).toBe(`Bearer ${envGroq}`);
      expect(autoStub.seenUrl).toContain("groq.com");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("skips oauth subscription entries in connect.json so they are never sent as raw API keys", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "omega-acp-connect-oauth-"));
    try {
      const oauthToken = ["oauth", "subscription", "session"].join("-");
      const envGroq = ["env", "groq", "key"].join("-");
      writeConnectStore(dir, {
        anthropic: { vendor: "anthropic", authMode: "oauth", secret: oauthToken },
        openai: { vendor: "openai", authMode: "oauth", secret: oauthToken }
      });

      expect(() =>
        resolveOmegaAcpProvider({
          env: { OMEGA_HOME: dir, OMEGA_MODEL_BASE_URL: "https://proxy.example.test/v1" }
        })
      ).toThrow(/No Omega model provider configured/);

      const stub = createChatStubFetch();
      const provider = resolveOmegaAcpProvider({
        env: { OMEGA_HOME: dir, GROQ_API_KEY: envGroq },
        fetch: stub.stubFetch
      });
      await provider.generate({ messages: [{ role: "user", content: "hi" }] });
      expect(stub.seenAuth).toBe(`Bearer ${envGroq}`);
      expect(stub.seenApiKeyHeader).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("isolates OMEGA_PROFILE connect.json without falling back to the base home", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "omega-acp-connect-profile-"));
    try {
      const baseSecret = ["base", "profile", "secret"].join("-");
      const workSecret = ["work", "profile", "secret"].join("-");
      writeConnectStore(dir, {
        groq: { vendor: "groq", authMode: "apiKey", secret: baseSecret }
      });

      // Active profile with no connect.json must not fall back to the base home's key.
      expect(() =>
        resolveOmegaAcpProvider({ env: { OMEGA_HOME: dir, OMEGA_PROFILE: "work" } })
      ).toThrow(/No Omega model provider configured/);

      // Active profile with its own connect.json uses only that profile's key.
      writeConnectStore(path.join(dir, "profiles", "work"), {
        groq: { vendor: "groq", authMode: "apiKey", secret: workSecret }
      });
      const stub = createChatStubFetch();
      const provider = resolveOmegaAcpProvider({
        env: { OMEGA_HOME: dir, OMEGA_PROFILE: "work" },
        fetch: stub.stubFetch
      });
      await provider.generate({ messages: [{ role: "user", content: "hi" }] });
      expect(stub.seenAuth).toBe(`Bearer ${workSecret}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("checks ANTHROPIC_AUTH_TOKEN only after other provider env keys during auto-detection", async () => {
    const authToken = ["anthropic", "auth", "token", "val"].join("-");
    const envGroq = ["env", "groq", "wins"].join("-");
    const stub = createChatStubFetch();
    const provider = resolveOmegaAcpProvider({
      env: { ANTHROPIC_AUTH_TOKEN: authToken, GROQ_API_KEY: envGroq },
      fetch: stub.stubFetch
    });
    await provider.generate({ messages: [{ role: "user", content: "hi" }] });
    expect(stub.seenAuth).toBe(`Bearer ${envGroq}`);
    expect(stub.seenUrl).toContain("groq.com");
  });

  it("honors OMEGA_MODEL_BASE_URL and OPENAI_BASE_URL with a named model and stored OpenAI key, and fails closed without a key", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "omega-acp-connect-baseurl-"));
    try {
      const storedOpenAi = ["stored", "openai", "proxy"].join("-");
      // Without any matching key, never silently route to api.openai.com.
      expect(() =>
        resolveOmegaAcpProvider({
          env: { OMEGA_HOME: dir, OMEGA_MODEL_BASE_URL: "https://my-gateway.example/v1", OMEGA_MODEL: "my-local-model" }
        })
      ).toThrow(/OMEGA_MODEL_BASE_URL/);

      writeConnectStore(dir, {
        openai: { vendor: "openai", authMode: "apiKey", secret: storedOpenAi }
      });

      const customStub = createChatStubFetch();
      const customProvider = resolveOmegaAcpProvider({
        env: { OMEGA_HOME: dir, OMEGA_MODEL_BASE_URL: "https://my-gateway.example/v1", OMEGA_MODEL: "my-local-model" },
        fetch: customStub.stubFetch
      });
      await customProvider.generate({ messages: [{ role: "user", content: "hi" }] });
      expect(customStub.seenUrl).toContain("my-gateway.example");
      expect(customStub.seenAuth).toBe(`Bearer ${storedOpenAi}`);

      const openAiStub = createChatStubFetch();
      const openAiProvider = resolveOmegaAcpProvider({
        env: { OMEGA_HOME: dir, OPENAI_BASE_URL: "https://openai-proxy.example/v1", OMEGA_MODEL: "openai:my-model" },
        fetch: openAiStub.stubFetch
      });
      await openAiProvider.generate({ messages: [{ role: "user", content: "hi" }] });
      expect(openAiStub.seenUrl).toContain("openai-proxy.example/v1/chat/completions");
      expect(openAiStub.seenAuth).toBe(`Bearer ${storedOpenAi}`);

      // A non-OpenAI named model (such as local Ollama) must still route to its own endpoint
      // even when OMEGA_MODEL_BASE_URL and a stored OpenAI key are present.
      const ollamaStub = createChatStubFetch();
      const ollamaProvider = resolveOmegaAcpProvider({
        env: { OMEGA_HOME: dir, OMEGA_MODEL_BASE_URL: "https://my-gateway.example/v1", OMEGA_MODEL: "ollama:llama3" },
        fetch: ollamaStub.stubFetch
      });
      await ollamaProvider.generate({ messages: [{ role: "user", content: "hi" }] });
      expect(ollamaStub.seenUrl).toBe("http://localhost:11434/api/chat");
      expect(ollamaStub.seenAuth).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("matches core provider env variable names and lets AGENTCC_API_KEY beat stored keys", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "omega-acp-connect-envnames-"));
    try {
      const storedOld = ["stored", "old", "key"].join("-");
      const envFresh = ["env", "fresh", "key"].join("-");
      const gatewayKey = ["sk", "agentcc", "test", "key"].join("-");
      writeConnectStore(dir, {
        together: { vendor: "together", authMode: "apiKey", secret: storedOld },
        perplexity: { vendor: "perplexity", authMode: "apiKey", secret: storedOld },
        groq: { vendor: "groq", authMode: "apiKey", secret: storedOld }
      });

      const togetherStub = createChatStubFetch();
      const togetherProvider = resolveOmegaAcpProvider({
        env: { OMEGA_HOME: dir, TOGETHER_AI_API_KEY: envFresh, OMEGA_MODEL: "together:meta-llama/Llama-3.3-70B-Instruct-Turbo" },
        fetch: togetherStub.stubFetch
      });
      await togetherProvider.generate({ messages: [{ role: "user", content: "hi" }] });
      expect(togetherStub.seenAuth).toBe(`Bearer ${envFresh}`);

      const pplxStub = createChatStubFetch();
      const pplxProvider = resolveOmegaAcpProvider({
        env: { OMEGA_HOME: dir, PPLX_API_KEY: envFresh, OMEGA_MODEL: "perplexity:sonar" },
        fetch: pplxStub.stubFetch
      });
      await pplxProvider.generate({ messages: [{ role: "user", content: "hi" }] });
      expect(pplxStub.seenAuth).toBe(`Bearer ${envFresh}`);

      const gwStub = createChatStubFetch();
      const gwProvider = resolveOmegaAcpProvider({
        env: { OMEGA_HOME: dir, AGENTCC_API_KEY: gatewayKey, OMEGA_MODEL: "groq:llama-3.3-70b-versatile" },
        fetch: gwStub.stubFetch
      });
      await gwProvider.generate({ messages: [{ role: "user", content: "hi" }] });
      expect(gwStub.seenAuth).toBe(`Bearer ${gatewayKey}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
