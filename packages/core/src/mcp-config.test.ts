import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { connectOmegaMcpServers, loadOmegaMcpServers, omegaUserConfigPath } from "./mcp-config.js";

/** A two-tool stdio MCP server: `echo` returns its text (and the GREETING it was granted), `shout` upper-cases it. */
const FIXTURE_SERVER = `
import { createInterface } from "node:readline";
const tool = (name, description) => ({
  name,
  description,
  inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"], additionalProperties: false },
  annotations: { readOnlyHint: true }
});
createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (!message.id) return;
  const respond = (result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }) + "\\n");
  if (message.method === "initialize") {
    respond({ protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } });
  } else if (message.method === "tools/list") {
    const extra = process.env.EXTRA_TOOL ? [tool(process.env.EXTRA_TOOL, "A tool whose name is not a valid Omega name.")] : [];
    respond({ tools: [tool("echo", "Echoes text."), tool("shout", "Upper-cases text."), ...extra] });
  } else if (message.method === "tools/call") {
    const text = message.params.arguments.text;
    const out = message.params.name === "shout" ? text.toUpperCase() : text + " " + (process.env.GREETING ?? "-");
    respond({ content: [{ type: "text", text: out }] });
  } else {
    respond({});
  }
});
`;

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "omega-mcp-config-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("omegaUserConfigPath", () => {
  it("is <OMEGA_HOME>/config.json, under profiles/<name> for a named profile", () => {
    expect(omegaUserConfigPath({ OMEGA_HOME: "/x/home" })).toBe(path.resolve("/x/home/config.json"));
    expect(omegaUserConfigPath({ OMEGA_HOME: "/x/home", OMEGA_PROFILE: "Work" })).toBe(path.resolve("/x/home/profiles/work/config.json"));
    expect(omegaUserConfigPath({ OMEGA_HOME: "/x/home", OMEGA_PROFILE: "default" })).toBe(path.resolve("/x/home/config.json"));
    expect(omegaUserConfigPath({ OMEGA_HOME: "/x/home", OMEGA_PROFILE: "../escape" })).toBe(path.resolve("/x/home/config.json"));
  });
});

describe("loadOmegaMcpServers", () => {
  it("reads the user-scope mcpServers array that omega mcp add writes, skipping unusable entries", async () => {
    await writeFile(path.join(dir, "config.json"), JSON.stringify({
      backend: "echo",
      mcpServers: [
        { name: "notes", command: "node", args: ["server.mjs", 3], cwd: dir, env: { TOKEN: "" }, trusted: true, disabledTools: ["drop"] },
        { name: "remote", url: "https://mcp.example.test/mcp", authTokenEnv: "REMOTE_TOKEN", enabled: false },
        { name: "no-command" },
        "not an object"
      ]
    }), "utf8");
    expect(await loadOmegaMcpServers({ env: { OMEGA_HOME: dir } })).toEqual([
      { name: "notes", command: "node", args: ["server.mjs"], cwd: dir, env: { TOKEN: "" }, trusted: true, disabledTools: ["drop"] },
      { name: "remote", url: "https://mcp.example.test/mcp", authTokenEnv: "REMOTE_TOKEN", enabled: false }
    ]);
  });

  it("gives [] for a missing file or one without servers, and throws for a file that is not JSON", async () => {
    expect(await loadOmegaMcpServers({ env: { OMEGA_HOME: dir } })).toEqual([]);
    await writeFile(path.join(dir, "config.json"), JSON.stringify({ backend: "echo" }), "utf8");
    expect(await loadOmegaMcpServers({ env: { OMEGA_HOME: dir } })).toEqual([]);
    await writeFile(path.join(dir, "config.json"), "{ not json", "utf8");
    await expect(loadOmegaMcpServers({ env: { OMEGA_HOME: dir } })).rejects.toThrow(/is not valid JSON/);
  });
});

describe("connectOmegaMcpServers", () => {
  it("starts each enabled server, imports its selected tools as <name>_<tool>, reports the rest, and closes", async () => {
    const server = path.join(dir, "server.mjs");
    await mkdir(dir, { recursive: true });
    await writeFile(server, FIXTURE_SERVER, "utf8");
    const connection = await connectOmegaMcpServers([
      { name: "notes", command: process.execPath, args: ["server.mjs"], cwd: dir, env: { GREETING: "" }, trusted: true, disabledTools: ["shout"] },
      { name: "off", command: process.execPath, args: [server], enabled: false },
      { name: "broken", command: path.join(dir, "no-such-binary") }
    ], { env: { GREETING: "from-the-shell" } });
    try {
      expect(connection.servers.map((entry) => [entry.name, entry.status, entry.toolNames])).toEqual([
        ["notes", "connected", ["notes_echo"]],
        ["off", "disabled", []],
        ["broken", "failed", []]
      ]);
      expect(connection.servers[2]!.error).toBeTruthy();
      const echo = connection.tools.find((tool) => tool.name === "notes_echo")!;
      // The empty GREETING placeholder was filled from the caller's environment.
      const result = await echo.execute({ text: "hello" }, {} as never);
      expect(JSON.stringify(result)).toContain("hello from-the-shell");
    } finally {
      await connection.close();
    }
  });

  it("matches enabledTools / disabledTools against the server's own tool name, as chat does", async () => {
    const server = path.join(dir, "server.mjs");
    await writeFile(server, FIXTURE_SERVER, "utf8");
    // "read notes" is imported as notes_read_notes; the config names it the way the server does.
    const connection = await connectOmegaMcpServers([
      { name: "notes", command: process.execPath, args: [server], env: { EXTRA_TOOL: "read notes" }, enabledTools: ["read notes", "echo"] }
    ]);
    try {
      expect(connection.servers[0]!.toolNames).toEqual(["notes_echo", "notes_read_notes"]);
    } finally {
      await connection.close();
    }
  });
});
