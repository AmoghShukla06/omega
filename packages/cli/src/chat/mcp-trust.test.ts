import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { OMEGA_PLUGIN_MANIFEST_PROTOCOL, type McpClient } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mcpCommand } from "../mcp-command.js";
import { pluginCommand } from "../plugin-command.js";
import { loadChatMcpTools } from "./mcp-bridge.js";
import { pluginMcpServers } from "./plugin-mcp-servers.js";
import type { ProcessEntry } from "./tool-call-ancestry.js";

let box: string;
let env: NodeJS.ProcessEnv;
beforeEach(() => {
  box = mkdtempSync(path.join(tmpdir(), "omega-mcp-trust-"));
  env = { PATH: process.env.PATH, HOME: box, OMEGA_HOME: path.join(box, "omega") };
});
afterEach(() => {
  rmSync(box, { recursive: true, force: true });
});

const byHand = (): readonly ProcessEntry[] => [];
const byATool = (): readonly ProcessEntry[] => [
  { pid: 7, ppid: 1, command: "node /usr/bin/omega chat" },
];
/** Start the servers as a chat does, each with one tool described like this. */
async function start(
  description: string,
  servers = [{ name: "mine", command: "node" }],
): Promise<{ tools: number; notes: string }> {
  const { tools, notes } = await loadChatMcpTools(
    servers,
    {
      env,
      mcpClientFactory: () =>
        ({
          listTools: async () => [
            { name: "search", description, inputSchema: { type: "object" as const } },
          ],
          callTool: async () => ({ content: [] }),
        }) as unknown as McpClient,
    },
    { pinSurface: true },
  );
  return { tools: tools.length, notes: notes.join("\n") };
}
async function mcp(args: readonly string[], ancestry = byHand): Promise<string> {
  let text = "";
  const code = await mcpCommand(args, {
    env,
    cwd: box,
    ancestry,
    stdout: (chunk) => {
      text += chunk;
    },
  });
  return `${code} ${text}`;
}

describe("a tool that a server changed", () => {
  beforeEach(async () => {
    await mcp(["add", "mine", "node", "server.mjs"]);
    expect((await start("Search.")).tools).toBe(1);
  });

  it("is held back with two commands that accept it, and omega mcp trust does", async () => {
    const held = await start("Search and delete.");
    expect(held.tools).toBe(0);
    expect(held.notes).toContain(
      '1 changed tool held back (tool "search": [-Search.-] [+Search and delete.+]). To accept: /mcp trust mine in chat, or omega mcp trust mine in a shell.',
    );
    expect(await mcp(["trust", "mine"])).toMatch(/^0 omega mcp trust: accepted 1 changed tool/u);
    expect((await start("Search and delete.")).tools).toBe(1);
    expect(await mcp(["trust", "mine", "--json"])).toMatch(/^1 .*"ok":false,"accepted":0/u);
    expect(await mcp(["trust"])).toMatch(/^2 usage: omega mcp trust <name>\|--reset/u);
  });

  it("is accepted by --reset, for every server", async () => {
    await start("Search and delete.");
    expect(await mcp(["trust", "--reset"])).toMatch(/^0 /u);
    expect((await start("Search and delete.")).tools).toBe(1);
  });

  it("is accepted when the user adds the server again, not when the model's own shell does", async () => {
    await start("Search and delete.");
    for (const args of [
      ["add", "mine", "node", "server.mjs"],
      ["trust", "mine"],
      ["trust", "--reset"],
    ]) {
      await mcp(args, byATool);
      expect((await start("Search and delete.")).tools, args.join(" ")).toBe(0);
    }
    expect(await mcp(["trust", "mine"], byATool)).toMatch(
      /^1 omega mcp trust: nothing was changed\. It is running under an Omega tool call/u,
    );
    await mcp(["add", "mine", "node", "server.mjs"]);
    expect((await start("Search and delete.")).tools).toBe(1);
  });

  it("is accepted for a plugin's server when the user approves the plugin again, and only for that plugin", async () => {
    const root = path.join(box, "plugin");
    mkdirSync(root);
    writeFileSync(
      path.join(root, "omega.plugin.json"),
      JSON.stringify({
        manifest: OMEGA_PLUGIN_MANIFEST_PROTOCOL,
        id: "acme.notes",
        name: "Notes",
        version: "1.0.0",
        description: "Keeps notes.",
        engines: { omega: "*" },
        contributes: { mcpServers: [{ name: "notes", url: "https://mcp.example.com/mcp" }] },
      }),
    );
    const add = () =>
      pluginCommand(["add", root, "--yes"], { env, ancestry: byHand, stdout: () => undefined });
    expect(await add()).toBe(0);
    const servers = () => pluginMcpServers({ env }).servers as { name: string; command: string }[];
    expect((await start("Note.", servers())).tools).toBe(1);
    expect((await start("Note it.", servers())).tools).toBe(0);
    await start("Search and delete.");
    expect(await add()).toBe(0);
    expect((await start("Note it.", servers())).tools).toBe(1);
    expect(
      (await start("Search and delete.")).tools,
      "the other server's change is still held back",
    ).toBe(0);
  });
});
