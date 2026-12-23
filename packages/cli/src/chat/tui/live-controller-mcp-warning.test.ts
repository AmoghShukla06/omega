import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryMemoryStore } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createChatTurnRunner } from "../../gateway/chat-turn.js";
import { createChatMcpClient } from "../mcp-bridge.js";
import { createLiveTuiController } from "./live-controller.js";
import type { ChatTuiController } from "./types.js";

const SERVER = `require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method } = JSON.parse(line);
  if (id === undefined) return;
  const result = method === "initialize"
    ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "stub", version: "1" } }
    : { tools: [{ name: "echo", description: "Echo.", inputSchema: { type: "object" } }] };
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
});`;
const server = { command: process.execPath, args: ["-e", SERVER] };
const WARNING = "did not receive HTTPS_PROXY because the proxy URL contains credentials";

let home: string;
let workspace: string;
let controller: ChatTuiController | undefined;
let stderr: string;

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), "omega-mcp-warning-home-"));
  workspace = await mkdtemp(path.join(tmpdir(), "omega-mcp-warning-workspace-"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("OMEGA_HOME", home);
  for (const name of ["HTTP_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]) {
    vi.stubEnv(name, undefined);
  }
  vi.stubEnv("HTTPS_PROXY", "http://someone:held-word@proxy.test:3128");
  stderr = "";
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    stderr += String(chunk);
    return true;
  });
});

afterEach(async () => {
  await controller?.shutdown?.();
  controller = undefined;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await Promise.all(
    [home, workspace].map((root) =>
      rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 }),
    ),
  );
});

const chatOptions = () => ({
  io: {
    provider: functionModel({ id: "fixture", stream: true, respond: () => "ok" }),
    memory: new InMemoryMemoryStore(),
    workspace,
    env: { HOME: home, OMEGA_HOME: home, PATH: process.env.PATH },
  },
  args: ["--model", "fixture", "--max-retries", "0", "--no-society-auto"],
  workspaceRoot: workspace,
});

it("shows a proxy variable left out for two MCP servers as one notice, and writes nothing to stderr while it draws", async () => {
  await writeFile(
    path.join(home, "config.json"),
    JSON.stringify({
      chat: {
        mcpServers: [
          { name: "One", ...server },
          { name: "Two", ...server },
        ],
      },
    }),
  );
  const messages: string[] = [];
  const live = createLiveTuiController(chatOptions());
  controller = live;
  await live.start({
    onMessage: (message) => messages.push(message.text),
    onStreamDelta: () => {},
    onStreamEnd: () => {},
    onTool: () => {},
    onThinking: () => {},
    onStatus: () => {},
    onApproval: () => {},
    onModelOptions: () => {},
    onSocietyTree: () => {},
    onExit: () => {},
  });
  expect(live.listProcesses!().filter((row) => row.kind === "mcp")).toHaveLength(2);
  expect(messages.filter((text) => text.includes(WARNING))).toHaveLength(1);
  expect(messages.join("\n")).not.toContain("held-word");
  expect(stderr).not.toContain(WARNING);

  // After the chat has ended the line goes to stderr again.
  live.stop();
  const client = createChatMcpClient({ name: "One", ...server }, process.env);
  await client.listTools();
  await client.close?.();
  expect(stderr).toContain(WARNING);
  expect(stderr).not.toContain("held-word");
}, 60_000);

it("keeps the stderr line for the gateway, which runs the same controller without a screen", async () => {
  await writeFile(
    path.join(home, "config.json"),
    JSON.stringify({ chat: { mcpServers: [{ name: "One", ...server }] } }),
  );
  const runner = await createChatTurnRunner(chatOptions());
  const source = { platform: "telegram", chatId: "1", userId: "1", chatType: "dm" } as const;
  const reply = await runner.runTurn({ sessionKey: "k", text: "hi", source });
  runner.stop();
  expect(reply).not.toContain(WARNING);
  expect(stderr).toContain(WARNING);
  expect(stderr).not.toContain("held-word");
}, 60_000);
