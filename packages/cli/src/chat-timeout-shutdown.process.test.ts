import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const cli = resolve(import.meta.dirname, "../dist/index.js");

// A user-scope MCP stdio server that answers the handshake, records its pid and IGNORES the end of its
// stdin, so only the chat's own shutdown (dispose) stops it; an exit that skips it leaves the server running.
const mcpServer = `
require('node:fs').writeFileSync(process.argv[2], String(process.pid));
let buffer = '';
process.stdin.setEncoding('utf8').on('data', chunk => {
  buffer += chunk;
  for (let index = buffer.indexOf('\\n'); index >= 0; index = buffer.indexOf('\\n')) {
    const line = buffer.slice(0, index);
    buffer = buffer.slice(index + 1);
    if (line.trim() === '') continue;
    const message = JSON.parse(line);
    if (message.id === undefined) continue;
    const result = message.method === 'initialize'
      ? { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'held', version: '1.0.0' } }
      : message.method === 'tools/list'
        ? { tools: [{ name: 'noop', description: 'Does nothing.', inputSchema: { type: 'object', properties: {} } }] }
        : {};
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }) + '\\n');
  }
});
process.stdin.on('end', () => {});
setInterval(() => {}, 60_000);
`;

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe.skipIf(process.platform === "win32")("omega chat --timeout", () => {
  it("exits 124 through the bounded shutdown, which stops the MCP servers", async () => {
    const dir = await mkdtemp(join(tmpdir(), "omega-chat-timeout-"));
    // The model stream opens and then holds, so only the timeout ends the chat.
    const server = createServer((req, res) => {
      req.resume();
      if (req.method !== "POST" || req.url !== "/v1/chat/completions") {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write('data: {"choices":[{"index":0,"delta":{"content":"working "}}]}\n\n');
    });
    const pidPath = join(dir, "mcp.pid");
    try {
      await writeFile(join(dir, "mcp-server.cjs"), mcpServer);
      await mkdir(join(dir, "home"), { recursive: true });
      await writeFile(
        join(dir, "home", "config.json"),
        JSON.stringify({
          mcpServers: [
            {
              name: "held",
              command: process.execPath,
              args: [join(dir, "mcp-server.cjs"), pidPath],
            },
          ],
        }),
      );
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const { port } = server.address() as AddressInfo;
      const child = spawn(
        process.execPath,
        [
          cli,
          "chat",
          "--no-tui",
          "--json",
          "--backend",
          "gateway",
          "--mcp",
          "config",
          "--timeout",
          "3s",
          "hello",
        ],
        {
          cwd: dir,
          stdio: "pipe",
          timeout: 45_000,
          killSignal: "SIGKILL",
          env: {
            PATH: process.env.PATH,
            HOME: dir,
            OMEGA_HOME: join(dir, "home"),
            OMEGA_BRAIN_DIR: join(dir, "brain"),
            OMEGA_MODEL: "scripted-model",
            OMEGA_MODEL_BASE_URL: `http://127.0.0.1:${port}/v1`,
            OMEGA_NO_UPDATE_CHECK: "1",
            OMEGA_TELEMETRY: "0",
            DO_NOT_TRACK: "1",
            NO_COLOR: "1",
          },
        },
      );
      let stderr = "";
      child.stderr.setEncoding("utf8").on("data", (chunk) => {
        stderr += chunk;
      });
      child.stdout.resume();
      const [code] = (await once(child, "close")) as [number | null];
      const pid = Number(await readFile(pidPath, "utf8"));
      expect(pid, stderr).toBeGreaterThan(0);
      expect(code, stderr).toBe(124);
      expect(stderr).toContain("timed out after 3s");
      // dispose stops the server within the shutdown deadline; give the kernel a moment to reap it.
      await new Promise((settle) => setTimeout(settle, 500));
      expect(alive(pid)).toBe(false);
    } finally {
      const pid = Number(await readFile(pidPath, "utf8").catch(() => ""));
      if (pid > 0)
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          /* already stopped */
        }
      server.closeAllConnections();
      server.close();
      await rm(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
