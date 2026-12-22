import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mcpCommand, scopeFile } from "./mcp-command.js";

describe("omega mcp says when it replaces a server", () => {
  let home: string;
  let env: NodeJS.ProcessEnv;
  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "omega-mcp-replace-"));
    env = { OMEGA_HOME: home, PATH: path.dirname(process.execPath) };
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  const mcp = async (...args: string[]): Promise<string> => {
    let text = "";
    expect(
      await mcpCommand(args, {
        env,
        stdout: (chunk) => {
          text += chunk;
        },
      }),
    ).toBe(0);
    return text;
  };

  it("names the old target, the settings that are gone and that a disabled server is on again", async () => {
    expect(
      await mcp(
        "add",
        "t",
        "node",
        "old.mjs",
        "--env",
        "A=PLAINVALUE",
        "--env",
        "B=1",
        "--trusted",
      ),
    ).not.toContain("Replaced");
    const file = scopeFile("user", { env });
    const config = JSON.parse(readFileSync(file, "utf8"));
    config.mcpServers[0].disabledTools = ["x"];
    writeFileSync(file, JSON.stringify(config));
    await mcp("disable", "t");
    const text = await mcp("add", "t", "--url", "https://mcp.test/new");
    expect(text).toContain(
      "Replaced the earlier 't' (node old.mjs). No longer set: env A, env B, trusted, disabledTools. It was disabled and is enabled now.\n",
    );
    expect(text).not.toContain("PLAINVALUE");
  });

  it("says only that it replaced the entry when nothing else changed", async () => {
    await mcp("add", "t", "node", "x.mjs", "--env", "A=1");
    expect(await mcp("add", "t", "node", "y.mjs", "--env", "A=2")).toContain(
      "Replaced the earlier 't' (node x.mjs).\n",
    );
    expect(await mcp("add-json", "t", '{"command":"node","env":{"A":"3"}}')).toContain(
      "Replaced the earlier 't' (node y.mjs).\n",
    );
  });

  it("says what is kept when the same server is added again", async () => {
    await mcp("add", "t", "node", "x.mjs", "--env", "A=1", "--trusted");
    await mcp("disable", "t");
    const text = await mcp("add", "t", "node", "x.mjs", "--env", "B=2");
    expect(text).toContain(
      "Updated the earlier 't' (node x.mjs) and kept the settings you did not give again. No longer set: trusted. It is still disabled: omega mcp enable t\n",
    );
    const { mcpServers } = JSON.parse(readFileSync(scopeFile("user", { env }), "utf8"));
    expect(mcpServers).toEqual([
      { name: "t", command: "node", args: ["x.mjs"], env: { A: "1", B: "2" }, enabled: false },
    ]);
  });

  it("masks credentials in the old target", async () => {
    await mcp("add", "t", "--url", "https://user:pwFAKE@mcp.test/x?token=pwFAKE");
    const text = await mcp("add", "t", "node", "--", "--api-key", "pwFAKE");
    expect(text).toContain(
      "Replaced the earlier 't' (https://user:[redacted]@mcp.test/x?token=[redacted]).",
    );
    expect(await mcp("add", "t", "node")).toContain("(node --api-key [redacted])");
  });

  it("reports it from connect, also as JSON", async () => {
    const connect = ["connect", "--url", "https://mcp.test/b", "--name", "t"];
    expect(JSON.parse(await mcp(...connect, "--json"))).not.toHaveProperty("replaced");
    await mcp("disable", "t");
    expect(JSON.parse(await mcp(...connect, "--json"))).toMatchObject({
      server: { enabled: false },
      replaced: {
        target: "https://mcp.test/b",
        noLongerSet: [],
        sameServer: true,
        stillDisabled: true,
      },
    });
    const elsewhere = ["connect", "--url", "https://other.test/b", "--name", "t"];
    expect(JSON.parse(await mcp(...elsewhere, "--json"))).toMatchObject({
      replaced: { target: "https://mcp.test/b", sameServer: false, enabledAgain: true },
    });
    expect(await mcp(...connect)).toContain("Replaced the earlier 't' (https://other.test/b).");
  });
});
