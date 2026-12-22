import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mcpCommand, readServers, scopeFile, setMcpServerEnabled } from "./mcp-command.js";

describe("omega mcp commands when two names differ only in case", () => {
  let home: string;
  let env: NodeJS.ProcessEnv;
  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "omega-mcp-case-"));
    env = { OMEGA_HOME: home, PATH: process.env.PATH };
    mkdirSync(home, { recursive: true });
    writeFileSync(
      path.join(home, "config.json"),
      JSON.stringify({
        mcpServers: [
          { name: "echo", command: "one" },
          { name: "Echo", command: "two" },
        ],
      }),
    );
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  const probed: string[] = [];
  const mcp = async (...args: string[]): Promise<{ code: number; text: string }> => {
    let text = "";
    const code = await mcpCommand(args, {
      env,
      stdout: (chunk) => {
        text += chunk;
      },
      mcpClientFactory: (server) => ({
        async listTools() {
          probed.push(server.command!);
          return [];
        },
        async callTool() {
          return {};
        },
      }),
    });
    return { code, text };
  };
  const enabled = (): (boolean | undefined)[] =>
    readServers(scopeFile("user", { env })).map((server) => server.enabled);

  it("disables and enables the server whose name was typed", async () => {
    expect((await mcp("disable", "Echo")).text).toContain("Disabled 'Echo'");
    expect(enabled()).toEqual([undefined, false]);
    await mcp("enable", "Echo");
    expect(enabled()).toEqual([undefined, undefined]);
  });

  it("tests the server whose name was typed", async () => {
    probed.length = 0;
    await mcp("test", "Echo", "--json");
    expect(probed).toEqual(["two"]);
  });

  it("changes neither when the typed name matches both only without case", async () => {
    const result = await mcp("disable", "ECHO");
    expect(result.code).toBe(1);
    expect(enabled()).toEqual([undefined, undefined]);
    expect(setMcpServerEnabled("ECHO", false, "user", { env })).toEqual({
      found: false,
      changed: false,
      name: "ECHO",
    });
  });
});
