import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryMemoryStore } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createLiveTuiController } from "./live-controller.js";
import type { ChatTuiController } from "./types.js";

let home: string;
let workspace: string;
let controller: ChatTuiController | undefined;

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), "omega-mcp-failure-home-"));
  workspace = await mkdtemp(path.join(tmpdir(), "omega-mcp-failure-workspace-"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("OMEGA_HOME", home);
});

afterEach(async () => {
  await controller?.shutdown?.();
  controller = undefined;
  vi.unstubAllEnvs();
  await Promise.all(
    [home, workspace].map((root) =>
      rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 }),
    ),
  );
});

// The TUI rebuilds the process list while it renders, so anything the list throws ends the whole chat.
it("lists a loaded MCP server whose transport failed during a turn, and names that server", async () => {
  await writeFile(
    path.join(home, "config.json"),
    JSON.stringify({
      chat: { mcpServers: [{ name: "Flaky", command: "fixture-only" }] },
    }),
  );
  const callTool = vi.fn(async () => {
    throw new Error("MCP stdio server exited with code 3");
  });
  const live = createLiveTuiController({
    io: {
      provider: functionModel({
        id: "fixture",
        stream: true,
        respond: (request) => {
          if (request.agent.id !== "omega-chat") return "ok";
          const tool = request.tools?.find((candidate) => /flaky_echo/iu.test(candidate.name));
          return tool === undefined || request.messages.some((message) => message.role === "tool")
            ? "The server stopped."
            : { toolCalls: [{ id: "flaky-1", name: tool.name, arguments: {} }] };
        },
      }),
      memory: new InMemoryMemoryStore(),
      workspace,
      env: { HOME: home, OMEGA_HOME: home, PATH: process.env.PATH },
      mcpClientFactory: () => ({
        async listTools() {
          return [
            {
              name: "echo",
              description: "Echo a probe.",
              inputSchema: { type: "object" as const },
            },
          ];
        },
        callTool,
      }),
    },
    args: ["--model", "fixture", "--max-retries", "0", "--no-society-auto"],
    workspaceRoot: workspace,
  });
  controller = live;
  await live.start({
    onMessage: () => {},
    onStreamDelta: () => {},
    onStreamEnd: () => {},
    onTool: () => {},
    onThinking: () => {},
    onStatus: () => {},
    onApproval: (request) => {
      void live.resolveApproval(request.id, "once");
    },
    onModelOptions: () => {},
    onSocietyTree: () => {},
    onExit: () => {},
  });
  live.setWorkflowMode!("direct");
  const server = () => live.listProcesses!().find((row) => row.kind === "mcp");
  expect(server()).toMatchObject({ id: "mcp:Flaky", status: "running" });

  live.submit("Use flaky_echo to echo a probe.");
  await vi.waitFor(() => expect(callTool).toHaveBeenCalled(), { timeout: 20_000 });

  await vi.waitFor(() => expect(server()?.detail).toContain("MCP server Flaky"), {
    timeout: 5_000,
  });
}, 60_000);
