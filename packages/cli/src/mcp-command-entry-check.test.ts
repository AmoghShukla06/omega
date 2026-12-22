import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseMcpAddArgs } from "./chat/mcp-add.js";
import { mcpCommand, readServers, scopeFile, type McpServerEntry } from "./mcp-command.js";

describe("omega mcp add, connect and add-json check an entry before they save it", () => {
  let home: string;
  let env: NodeJS.ProcessEnv;
  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "omega-mcp-check-"));
    env = { OMEGA_HOME: home, PATH: path.dirname(process.execPath) };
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
  const saved = (): McpServerEntry[] => readServers(scopeFile("user", { env }));

  it.each([
    [
      ["add", "s", "--url", "ftp://mcp.test/x"],
      /^Nothing was added: --url takes an http:\/\/ or https:\/\/ address, .*not ftp:/u,
    ],
    [["add", "s", "--url", "javascript:alert(1)"], /not javascript:/u],
    [["add", "s", "--url", "mcp.test/x"], /start it with https:\/\//u],
    [["add", "s", "--url", "localhost:3000/mcp"], /start it with https:\/\//u],
    [["add", "s", "--url", "https://"], /is not a complete address/u],
    [["connect", "--url", "ftp://mcp.test/x"], /^Nothing was connected: --url takes/u],
    [
      ["add", "s", "node", "x.mjs", "--env", "PLAINVALUE"],
      /^Nothing was added: --env takes KEY=VALUE/u,
    ],
    [["add", "s", "node", "x.mjs", "--env", "=PLAINVALUE"], /--env takes KEY=VALUE/u],
    [["add", "s", "node", "x.mjs", "--env"], /--env takes KEY=VALUE/u],
    [
      ["add", "s", "--url", "https://mcp.test", "--header", "PLAINVALUE"],
      /--header takes KEY=VALUE/u,
    ],
    [
      ["connect", "--url", "https://mcp.test", "--header", "PLAINVALUE"],
      /^Nothing was connected: --header takes KEY=VALUE/u,
    ],
    [["add", "s", "  "], /the command is empty/u],
    [["add-json", "s", '{"command":""}'], /"command" is empty/u],
    [["add-json", "s", '{"command":"node","args":"x.mjs"}'], /"args" must be a list of strings/u],
    [["add-json", "s", '{"command":"node","args":["x",1]}'], /"args" must be a list of strings/u],
    [["add-json", "s", '{"command":"node","env":["PLAINVALUE"]}'], /"env" must be an object/u],
    [["add-json", "s", '{"command":"node","env":{"A":null}}'], /"env\.A" must be a string/u],
    [
      ["add-json", "s", '{"command":"node","env":{"A":{"b":"PLAINVALUE"}}}'],
      /"env\.A" must be a string/u,
    ],
    [["add-json", "s", '{"command":"node","trusted":"yes"}'], /"trusted" must be true or false/u],
    [["add-json", "s", '{"command":7}'], /"command" must be a string/u],
    [
      ["add-json", "s", '{"url":"ftp://mcp.test/x"}'],
      /"url" takes an http:\/\/ or https:\/\/ address/u,
    ],
    [
      ["add-json", "s", '{"url":"https://mcp.test","headers":{"A":["PLAINVALUE"]}}'],
      /"headers\.A" must be a string/u,
    ],
    [
      ["add-json", "s", '{"url":"https://mcp.test","enabledTools":"read"}'],
      /"enabledTools" must be a list of strings/u,
    ],
    [["add-json", '{"mcpServers":{"s":{"command":"node","args":"x"}}}'], /"args" must be a list/u],
  ])("refuses %j and saves nothing", async (args, message) => {
    const result = await mcp(...args);
    expect(result.text).toMatch(message);
    expect(result.text).not.toContain("PLAINVALUE");
    expect(result.code).toBe(2);
    expect(saved()).toEqual([]);
  });

  it("still saves an empty value to fill in later, a value with =, and a local http address", async () => {
    expect((await mcp("add", "a", "node", "--env", "KEY=", "--env", "Q=a=b")).code).toBe(0);
    expect(
      (await mcp("add", "b", "--url", "HTTP://127.0.0.1:3000/mcp", "--header", "X-A=1")).code,
    ).toBe(0);
    expect(
      (
        await mcp(
          "add-json",
          "c",
          '{"command":"node","args":[],"env":{"PORT":8080,"ON":true},"trusted":false}',
        )
      ).code,
    ).toBe(0);
    expect(saved()).toEqual([
      { name: "a", command: "node", env: { KEY: "", Q: "a=b" } },
      { name: "b", url: "HTTP://127.0.0.1:3000/mcp", headers: { "X-A": "1" } },
      { name: "c", command: "node", args: [], env: { PORT: "8080", ON: "true" }, trusted: false },
    ]);
  });

  it("saves the address of a WebSocket server", async () => {
    expect((await mcp("add", "a", "--url", "wss://mcp.test/x")).code).toBe(0);
    const added = await mcp("add-json", "b", '{"url":"ws://127.0.0.1:3000/mcp"}');
    expect(added.code).toBe(0);
    expect(added.text).not.toContain("not found");
    expect(parseMcpAddArgs(["s", "--url", "wss://mcp.test/x"])).toMatchObject({ ok: true });
    expect(saved().map((server) => server.url)).toEqual([
      "wss://mcp.test/x",
      "ws://127.0.0.1:3000/mcp",
    ]);
  });

  it("saves a server whose command is missing, and says so", async () => {
    const added = await mcp("add", "search", "no-such-mcp-server");
    expect(added.code).toBe(0);
    expect(added.text).toMatch(
      /note: command "no-such-mcp-server" was not found on PATH.*omega mcp test search/u,
    );
    expect((await mcp("add-json", "more", '{"command":"no-such-mcp-server"}')).text).toContain(
      "was not found on PATH",
    );
    expect((await mcp("add", "ok", path.basename(process.execPath))).text).not.toContain(
      "not found",
    );
  });

  it("refuses the same addresses in /mcp add", () => {
    expect(parseMcpAddArgs(["s", "--url", "ftp://mcp.test/x"])).toMatchObject({
      ok: false,
      error: expect.stringContaining("http:// or https://"),
    });
    expect(parseMcpAddArgs(["s", "--url", "https://mcp.test/x"])).toMatchObject({ ok: true });
    expect(parseMcpAddArgs(["s", "node", "--env", "PLAINVALUE"])).toMatchObject({
      ok: false,
      error: expect.not.stringContaining("PLAINVALUE"),
    });
  });
});
