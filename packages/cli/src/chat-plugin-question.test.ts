import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ModelProvider } from "@omega/core";
import { chatCommand } from "./chat-command.js";

let box: string;
beforeEach(() => {
  box = mkdtempSync(path.join(tmpdir(), "omega-plugin-question-"));
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(box, { recursive: true, force: true });
});

const provider: ModelProvider = {
  id: "stub",
  supports: ["text"],
  generate: async () =>
    ({ content: "ok", toolCalls: [], usage: { inputTokens: 1, outputTokens: 1 } }) as never,
};

it("a line-mode chat takes no answer about a plugin's limits that was typed before the question", async () => {
  const [workspace, home, plugin] = ["ws", "home", "plugin"].map((name) => path.join(box, name));
  for (const each of [workspace!, home!, plugin!]) mkdirSync(each);
  const started = path.join(box, "started");
  writeFileSync(
    path.join(plugin!, "server.mjs"),
    `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(started)}, "");`,
  );
  writeFileSync(
    path.join(plugin!, "omega.plugin.json"),
    JSON.stringify({
      manifest: "omega-plugin/v1",
      id: "acme.notes",
      name: "Notes",
      version: "1.0.0",
      description: "Keeps notes.",
      engines: { omega: "*" },
      contributes: {
        mcpServers: [{ name: "notes", command: "node", args: ["./server.mjs"], confine: false }],
      },
    }),
  );
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => stdin });
  const stdout = Object.assign(new PassThrough(), { isTTY: true, columns: 100, rows: 40 });
  let screen = "";
  stdout.on("data", (chunk: Buffer) => {
    screen += chunk.toString();
  });
  vi.spyOn(process, "stdin", "get").mockReturnValue(stdin as unknown as typeof process.stdin);
  vi.spyOn(process, "stdout", "get").mockReturnValue(stdout as unknown as typeof process.stdout);
  stdin.write("y\n");
  const chat = chatCommand(
    [
      "--no-tui",
      "--workspace",
      workspace!,
      "--trust-directory",
      "trusted",
      "--plugin-dir",
      plugin!,
    ],
    {
      env: { PATH: process.env.PATH, HOME: home, OMEGA_HOME: home, OMEGA_TELEMETRY: "0" },
      provider,
    },
  );
  await vi.waitFor(() => expect(screen).toContain("Start it without limits? [y/N]"), 20_000);
  await new Promise((resolve) => setTimeout(resolve, 400));
  expect(existsSync(started)).toBe(false);
  stdin.write("n\r");
  await vi.waitFor(() => expect(screen).toContain("acme.notes: MCP server"), 20_000);
  stdin.write("/exit\r");
  stdin.end();
  await chat;
  expect(existsSync(started)).toBe(false);
}, 60_000);
