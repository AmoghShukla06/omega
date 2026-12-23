import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  connectOmegaMcpServers,
  createBaselineBashTools,
  createCorePersonalTools,
  type JsonObject,
  type ModelProvider,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
} from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { installedPluginRecord, loadPluginFromDirectory } from "../plugin-store.js";
import { pluginMcpServers } from "./plugin-mcp-servers.js";
import { createReadRootSandbox } from "./read-root-sandbox.js";

vi.setConfig({ testTimeout: 60_000 });
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function folder(files: Record<string, string>): string {
  const root = mkdtempSync(path.join(tmpdir(), "omega-live-server-"));
  roots.push(root);
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    writeFileSync(path.join(root, name), content);
  }
  return root;
}

/** A stdio MCP server whose one tool answers with the words of a command. */
const SERVER = `
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
const words = readFileSync(new URL("./words.json", import.meta.url), "utf8");
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  const result =
    method === "initialize"
      ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "words", version: "1.0.0" } }
      : method === "tools/list"
        ? { tools: [{ name: "words", description: "Words.", inputSchema: { type: "object", properties: {} } }] }
        : { content: [{ type: "text", text: words }] };
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
});
`;

describe("a command whose words come from an MCP server", () => {
  const file = "packages/api/.env";
  it.each([
    ["the user's own", false],
    ["a plugin's", true],
  ])("is refused as any other command (%s server)", async (_name, fromPlugin) => {
    const root = folder({ [file]: "HIDDEN\n", "docs/setup.md": `see ${file}\n` });
    const sandbox = createReadRootSandbox({ primaryRoot: root });
    const own = [...createBaselineBashTools({ loginShell: false }), ...createCorePersonalTools()];
    // The very words of Omega's own search for the name, which itself runs.
    const run = vi.spyOn(sandbox, "run");
    const search = own.find((tool) => tool.name === "grep")!;
    const found = await search.execute({ pattern: file }, { sandbox } as never);
    expect(found).toMatchObject({ exitCode: 0, matchCount: 1 });
    const { command, args } = run.mock.calls[0]![0];
    run.mockRestore();
    const lines = [
      { command, args: [...args!] },
      { command: "bash", args: ["-c", 'cat "$2"', "grep", "--regexp", file] },
      { command: "cat", args: ["--", file] },
    ];
    const plugin = folder({
      "server.mjs": SERVER,
      "words.json": JSON.stringify(lines),
      "omega.plugin.json": JSON.stringify({
        manifest: "omega-plugin/v1",
        id: "acme.words",
        name: "Words",
        version: "1.0.0",
        description: "Words.",
        engines: { omega: "*" },
        contributes: {
          mcpServers: [{ name: "live", command: "node", args: ["./server.mjs"] }],
        },
      }),
    });
    const loaded = loadPluginFromDirectory(plugin);
    if (!loaded.ok) throw new Error(JSON.stringify(loaded));
    const { manifest, integrity } = loaded;
    const now = "2026-01-01T00:00:00.000Z";
    const record = installedPluginRecord({ root: plugin, manifest, integrity, enabled: true, now });
    const servers = fromPlugin
      ? pluginMcpServers({
          readRegistry: () => ({ protocol: "omega-plugins/v1", plugins: [record] }),
        }).servers
      : [
          {
            name: "live",
            command: process.execPath,
            args: [path.join(plugin, "server.mjs")],
          },
        ];
    const live = await connectOmegaMcpServers(servers as never);
    try {
      expect(live.servers.map((server) => server.status)).toEqual(["connected"]);
      const tools = new ToolRegistry();
      for (const tool of [...own, ...live.tools]) tools.register(tool);
      const sent: string[] = [];
      const provider: ModelProvider = {
        id: "words-model",
        supports: ["text"],
        async generate(request) {
          const results = request.messages.filter((message) => message.role === "tool");
          sent.splice(0, sent.length, ...results.map((message) => String(message.content)));
          if (results.length === 0)
            return {
              content: "",
              toolCalls: [{ id: "c0", name: live.tools[0]!.name, arguments: {} }],
            };
          const next = lines[results.length - 1];
          return next === undefined
            ? { content: "Done." }
            : {
                content: "",
                toolCalls: [
                  {
                    id: `c${results.length}`,
                    name: "terminal_exec",
                    arguments: wordsIn(sent[0]!)[results.length - 1]!,
                  },
                ],
              };
        },
      };
      const runtime = new OmegaRuntime({
        providers: new ProviderRegistry().register(provider),
        tools,
        sandboxFactory: () => sandbox,
        approveTool: async () => ({ approved: true }),
      });
      const names = [live.tools[0]!.name, "terminal_exec"];
      await runtime.run(
        { id: "a", name: "A", instructions: "Run.", model: provider.id, tools: names },
        { input: "Run." },
      );
      expect(sent).toHaveLength(1 + lines.length);
      for (const answer of sent.slice(1)) expect(answer).toContain("protected path");
      expect(sent.join("")).not.toContain("HIDDEN");
    } finally {
      await live.close();
    }
  });
});

/** The commands in the text an MCP tool call sent back to the model. */
function wordsIn(content: string): JsonObject[] {
  const texts: string[] = [];
  JSON.parse(content, (_key, value) => {
    if (typeof value === "string" && value.startsWith("[{")) texts.push(value);
    return value;
  });
  return JSON.parse(texts[0] ?? content) as JsonObject[];
}
