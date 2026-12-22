import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { McpStdioClient } from "./mcp.js";

// Records each start of the process in a file; `die` makes it exit without answering.
const SERVER = `
require("node:fs").appendFileSync(process.argv[2], process.pid + "\\n");
const rl = require("node:readline").createInterface({ input: process.stdin });
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
rl.on("line", (line) => {
  const m = JSON.parse(line);
  if (m.method === "initialize") return send({ id: m.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "f", version: "1" } } });
  if (m.method === "tools/list") return send({ id: m.id, result: { tools: [] } });
  if (m.method === "tools/call") {
    if (m.params.name === "die") process.exit(3);
    send({ id: m.id, result: { content: [{ type: "text", text: "pid " + process.pid }] } });
  }
});`;

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "omega-mcp-before-start-"));
  await writeFile(path.join(dir, "server.cjs"), SERVER, "utf8");
});
afterAll(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});

const starts = async (log: string): Promise<number> =>
  (await readFile(log, "utf8").catch(() => "")).split("\n").filter(Boolean).length;

function clientWith(log: string, beforeStart: () => void | Promise<void>): McpStdioClient {
  return new McpStdioClient({
    command: process.execPath,
    args: [path.join(dir, "server.cjs"), log],
    beforeStart,
  });
}

describe("McpStdioClient beforeStart", () => {
  it("runs before every start of the process, not only the first", async () => {
    const log = path.join(dir, "every.log");
    const startsSeen: number[] = [];
    const client = clientWith(log, async () => {
      startsSeen.push(await starts(log));
    });
    try {
      await client.listTools();
      await client.callTool("echo", {});
      expect(startsSeen).toEqual([0]);
      await expect(client.callTool("die", {})).rejects.toThrow(/exited with code 3/u);
      await client.callTool("echo", {});
      expect(startsSeen).toEqual([0, 1]);
      expect(await starts(log)).toBe(2);
    } finally {
      await client.close();
    }
  });

  it("starts nothing when it throws, and asks again on the next request", async () => {
    const log = path.join(dir, "refused.log");
    let refuse = false;
    const client = clientWith(log, () => {
      if (refuse) throw new Error("refused by the owner");
    });
    try {
      await client.listTools();
      await expect(client.callTool("die", {})).rejects.toThrow(/exited/u);
      refuse = true;
      await expect(client.callTool("echo", {})).rejects.toThrow("refused by the owner");
      await expect(client.listTools()).rejects.toThrow("refused by the owner");
      expect(await starts(log)).toBe(1);
      refuse = false;
      await expect(client.callTool("echo", {})).resolves.toMatchObject({
        content: [{ type: "text" }],
      });
      expect(await starts(log)).toBe(2);
    } finally {
      await client.close();
    }
  });

  it("starts nothing when the client is closed while it is still deciding", async () => {
    const log = path.join(dir, "closed.log");
    let allow: () => void = () => undefined;
    const client = clientWith(
      log,
      () =>
        new Promise<void>((resolve) => {
          allow = resolve;
        }),
    );
    const listing = client.listTools();
    await client.close();
    allow();
    await expect(listing).rejects.toThrow("MCP stdio client closed.");
    expect(await starts(log)).toBe(0);
  });
});
