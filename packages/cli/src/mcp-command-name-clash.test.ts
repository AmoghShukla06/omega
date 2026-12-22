import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mcpCommand, scopeFile, readServers } from "./mcp-command.js";

describe("omega mcp add and names that clash", () => {
  let home: string;
  let env: NodeJS.ProcessEnv;
  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "omega-mcp-clash-"));
    env = { OMEGA_HOME: home, PATH: process.env.PATH };
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  const mcp = async (...args: string[]): Promise<{ code: number; text: string }> => {
    let text = "";
    const code = await mcpCommand(args, {
      env,
      stdout: (chunk) => {
        text += chunk;
      },
    });
    return { code, text };
  };
  const names = (): string[] =>
    readServers(scopeFile("user", { env })).map((server) => server.name);

  it.each([
    ["add", ["add", "a_b", "node", "x.mjs"]],
    ["add --url", ["add", "a_b", "--url", "https://mcp.example.test/mcp"]],
    ["add-json", ["add-json", "a_b", '{"command":"node"}']],
    ["connect", ["connect", "--url", "https://mcp.example.test/mcp", "--name", "a_b"]],
  ])("%s refuses a name whose tools would be named like another server's", async (_verb, args) => {
    await mcp("add", "a b", "node", "x.mjs");
    const refused = await mcp(...args);
    expect(refused.code).toBe(2);
    expect(refused.text).toMatch(/^Nothing was (?:added|connected): .*'a_b'.*'a b'.*a_b_<tool>/u);
    expect(names()).toEqual(["a b"]);
  });

  it("refuses a name that differs from an existing one only in case", async () => {
    await mcp("add", "echo", "node", "x.mjs");
    const refused = await mcp("add", "Echo", "node", "x.mjs");
    expect(refused.code).toBe(2);
    expect(refused.text).toMatch(/'Echo'.*'echo'.*capital letters/u);
    expect(names()).toEqual(["echo"]);
  });

  it("still adds the same name again, and a different one", async () => {
    await mcp("add", "echo", "node", "x.mjs");
    expect((await mcp("add", "echo", "node", "y.mjs")).code).toBe(0);
    expect((await mcp("add", "echo2", "node", "x.mjs")).code).toBe(0);
    expect(names()).toEqual(["echo", "echo2"]);
  });
});
