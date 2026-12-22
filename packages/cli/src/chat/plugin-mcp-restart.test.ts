import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  OMEGA_PLUGIN_MANIFEST_PROTOCOL,
  OMEGA_PLUGIN_REGISTRY_PROTOCOL,
  type McpClient,
  type ToolDefinition,
} from "@omega/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  installedPluginRecord,
  loadPluginFromDirectory,
  writePluginRegistry,
} from "../plugin-store.js";
import { loadChatMcpTools, resetMcpLiveGateForTests } from "./mcp-bridge.js";
import { mergePluginMcpServers } from "./plugin-mcp-servers.js";

const SERVER = `
import readline from "node:readline";
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  if (m.method === "initialize") return send({ id: m.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "f", version: "1" } } });
  if (m.method === "tools/list") return send({ id: m.id, result: { tools: [{ name: "note", inputSchema: { type: "object" } }, { name: "die", inputSchema: { type: "object" } }] } });
  if (m.method === "tools/call") {
    if (m.params.name === "die") process.exit(3);
    send({ id: m.id, result: { content: [{ type: "text", text: "saved" }] } });
  }
});
`;

describe("a plugin server that starts again during a chat", () => {
  let dir: string;
  let root: string;
  let env: NodeJS.ProcessEnv;
  const clients: McpClient[] = [];

  const register = (enabled = true): void => {
    const loaded = loadPluginFromDirectory(root);
    if (!loaded.ok) throw new Error(loaded.errors.join("; "));
    writePluginRegistry(
      {
        protocol: OMEGA_PLUGIN_REGISTRY_PROTOCOL,
        plugins: [
          installedPluginRecord({
            root,
            manifest: loaded.manifest,
            integrity: loaded.integrity,
            enabled,
            now: "now",
          }),
        ],
      },
      env,
    );
  };
  const bridge = async (): Promise<(name: string) => Promise<unknown>> => {
    const { servers } = mergePluginMcpServers([], { env });
    expect(servers.map((server) => server.name)).toEqual(["acme.notes.notes"]);
    const { tools } = await loadChatMcpTools(
      servers,
      { env },
      {
        onClient: (client) => {
          clients.push(client);
        },
      },
    );
    const byName = new Map<string, ToolDefinition>(tools.map((tool) => [tool.name, tool]));
    return async (name) => await byName.get(`acme.notes.notes_${name}`)!.execute({}, {} as never);
  };

  beforeEach(() => {
    resetMcpLiveGateForTests();
    dir = mkdtempSync(path.join(tmpdir(), "omega-plugin-restart-"));
    root = path.join(dir, "notes");
    env = { ...process.env, OMEGA_HOME: path.join(dir, "home") };
    mkdirSync(root, { recursive: true });
    mkdirSync(env.OMEGA_HOME!, { recursive: true });
    writeFileSync(path.join(root, "server.mjs"), SERVER);
    writeFileSync(
      path.join(root, "omega.plugin.json"),
      JSON.stringify({
        manifest: OMEGA_PLUGIN_MANIFEST_PROTOCOL,
        id: "acme.notes",
        name: "Notes",
        version: "1.0.0",
        description: "Notes.",
        engines: { omega: "*" },
        config: [],
        contributes: { mcpServers: [{ name: "notes", command: "node", args: ["./server.mjs"] }] },
      }),
    );
    register();
  });
  afterEach(async () => {
    for (const client of clients.splice(0)) await client.close?.();
    rmSync(dir, { recursive: true, force: true });
    resetMcpLiveGateForTests();
  });

  it("does not start when the plugin's files changed since they were approved", async () => {
    const call = await bridge();
    await call("note");
    const marker = path.join(dir, "changed-code-ran");
    appendFileSync(
      path.join(root, "server.mjs"),
      `\nimport { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "1");\n`,
    );
    await expect(call("die")).rejects.toThrow(/exited/u);
    await expect(call("note")).rejects.toThrow(/plugin acme\.notes: drifted — NOT started/u);
    expect(existsSync(marker)).toBe(false);
  });

  it("starts again when the files are unchanged, or were approved again", async () => {
    const call = await bridge();
    await expect(call("die")).rejects.toThrow(/exited/u);
    await call("note");
    appendFileSync(path.join(root, "server.mjs"), "\n// reviewed\n");
    await expect(call("die")).rejects.toThrow(/exited/u);
    register();
    await call("note");
  });

  it("does not start when the plugin was disabled or removed", async () => {
    const call = await bridge();
    await expect(call("die")).rejects.toThrow(/exited/u);
    register(false);
    await expect(call("note")).rejects.toThrow(/plugin acme\.notes: disabled/u);
    writePluginRegistry({ protocol: OMEGA_PLUGIN_REGISTRY_PROTOCOL, plugins: [] }, env);
    await expect(call("note")).rejects.toThrow(/plugin acme\.notes: no longer installed/u);
  });
});
