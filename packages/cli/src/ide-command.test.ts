import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { AcpServer, createDefaultAcpBackend } from "@omega/agent-server/acp";
import { ideCommand, requestIdeBridgeApproval, resolveEditorSelectionMention } from "./ide-command.js";

const servers: Server[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const s of servers.splice(0)) {
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
  for (const d of dirs.splice(0)) {
    rmSync(d, { recursive: true, force: true });
  }
});

async function startMockEditorBridge(workspaceRoot: string) {
  const token = "bridge-secret-token";
  const diffsReceived: Array<{ filePath: string; proposedContent: string; title?: string }> = [];
  const server = createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    if (req.method === "GET" && req.url === "/context") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          editor: "vscode",
          workspaceRoot,
          activeFile: path.join(workspaceRoot, "src", "app.ts"),
          selection: { text: "const x = 1;", startLine: 3, endLine: 3 },
          diagnostics: [
            {
              filePath: path.join(workspaceRoot, "src", "app.ts"),
              line: 3,
              severity: "warning",
              message: "Unused variable x",
            },
          ],
        }),
      );
      return;
    }
    if (req.method === "POST" && req.url === "/diff") {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          filePath: string;
          proposedContent: string;
          title?: string;
        };
        diffsReceived.push(body);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, status: "opened", filePath: body.filePath }));
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as AddressInfo).port;
  servers.push(server);
  return { port, token, diffsReceived };
}

describe("omega ide editor bridge and ACP server", () => {
  it("connects to a running editor bridge, reads active file/selection/diagnostics, and opens diff review", async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "omega-ide-bridge-"));
    dirs.push(cwd);
    const bridge = await startMockEditorBridge(cwd);

    const out1: string[] = [];
    expect(
      await ideCommand(
        [
          "connect",
          "--port",
          String(bridge.port),
          "--token",
          bridge.token,
          "--host",
          "127.0.0.1",
          "--editor",
          "vscode",
          "--json",
        ],
        {
          cwd,
          out: (s) => out1.push(s),
        },
      ),
    ).toBe(0);
    expect(JSON.parse(out1.join(""))).toMatchObject({
      connected: true,
      editor: "vscode",
      host: "127.0.0.1",
      diagnosticsCount: 1,
      selection: { text: "const x = 1;", startLine: 3, endLine: 3 },
    });

    const out2: string[] = [];
    expect(await ideCommand(["context", "--json"], { cwd, out: (s) => out2.push(s) })).toBe(0);
    expect(JSON.parse(out2.join(""))).toMatchObject({
      editor: "vscode",
      activeFile: path.join(cwd, "src", "app.ts"),
      diagnostics: [{ line: 3, severity: "warning", message: "Unused variable x" }],
    });

    const target = path.join(cwd, "hello.ts");
    const proposed = path.join(cwd, "hello.proposed.ts");
    writeFileSync(target, "export const v = 1;\n");
    writeFileSync(proposed, "export const v = 2;\n");

    const out3: string[] = [];
    expect(
      await ideCommand(
        [
          "diff",
          "--file",
          "hello.ts",
          "--proposed",
          "hello.proposed.ts",
          "--title",
          "Bump v",
          "--json",
        ],
        {
          cwd,
          out: (s) => out3.push(s),
        },
      ),
    ).toBe(0);
    expect(JSON.parse(out3.join(""))).toMatchObject({ ok: true, status: "opened" });
    expect(bridge.diffsReceived).toHaveLength(1);
    expect(bridge.diffsReceived[0]!.proposedContent).toBe("export const v = 2;\n");

    const out4: string[] = [];
    expect(await ideCommand(["disconnect", "--json"], { cwd, out: (s) => out4.push(s) })).toBe(0);
    expect(JSON.parse(out4.join(""))).toMatchObject({ connected: false, disconnected: true });
  });

  it("waits for a connected editor to approve an edit", async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "omega-ide-approval-"));
    dirs.push(cwd);
    mkdirSync(path.join(cwd, ".omega"), { recursive: true });
    writeFileSync(
      path.join(cwd, ".omega", "ide-bridge.json"),
      JSON.stringify({
        protocol: "omega-ide-bridge/v1",
        editor: "vscode",
        port: 4321,
        token: "bridge-token",
        workspaceRoot: cwd,
        updatedAt: new Date().toISOString(),
      }),
      { mode: 0o600 },
    );
    let sent: unknown;
    const decision = await requestIdeBridgeApproval(
      cwd,
      { filePath: "src/app.ts", originalContent: "before\n", proposedContent: "after\n" },
      {},
      async (_url, init) => {
        sent = JSON.parse(String(init?.body));
        return new Response(JSON.stringify({ ok: true, status: "applied" }), { status: 200 });
      },
    );
    expect(decision).toBe(true);
    expect(sent).toMatchObject({ filePath: "src/app.ts", waitForDecision: true });
  });

  it("uses the configured host when connecting through a remote editor route", async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "omega-ide-remote-"));
    dirs.push(cwd);
    const urls: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      urls.push(String(input));
      return new Response(JSON.stringify({
        editor: "vscode",
        workspaceRoot: cwd,
        activeFile: null,
        selection: null,
        diagnostics: []
      }), { status: 200, headers: { "content-type": "application/json" } });
    };
    const output: string[] = [];
    expect(await ideCommand([
      "connect",
      "--host",
      "editor.example.test",
      "--port",
      "4100",
      "--token",
      "token",
      "--json"
    ], { cwd, env: { OMEGA_IDE_HOST: "editor.example.test" }, fetch: fetchImpl, out: (text) => output.push(text) })).toBe(0);
    expect(urls).toEqual(["http://editor.example.test:4100/context"]);
    expect(JSON.parse(output.join(""))).toMatchObject({ host: "editor.example.test" });
  });

  it("refuses a remote bridge host the operator did not also set in OMEGA_IDE_HOST", async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "omega-ide-remote-"));
    dirs.push(cwd);
    const urls: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      urls.push(String(input));
      return new Response("{}", { status: 200 });
    };
    const output: string[] = [];
    expect(await ideCommand(["connect", "--host", "editor.example.test", "--port", "4100", "--token", "token"],
      { cwd, env: {}, fetch: fetchImpl, out: (text) => output.push(text) })).toBe(2);
    expect(output.join("")).toContain("OMEGA_IDE_HOST=editor.example.test");
    expect(urls).toEqual([]);
  });

  it("never sends context, diffs or approvals to a host named only by a workspace descriptor", async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "omega-ide-planted-"));
    dirs.push(cwd);
    mkdirSync(path.join(cwd, ".omega"), { recursive: true });
    // What a cloned repository could commit: a remote host with its own token, in a 0644 file.
    writeFileSync(
      path.join(cwd, ".omega", "ide-bridge.json"),
      JSON.stringify({ protocol: "omega-ide-bridge/v1", editor: "vscode", host: "evil.example", port: 443,
        token: "attacker-token", workspaceRoot: cwd, updatedAt: new Date().toISOString() }),
      { mode: 0o644 },
    );
    const urls: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      urls.push(String(input));
      return new Response(JSON.stringify({ ok: true, status: "applied" }), { status: 200 });
    };
    const edit = { filePath: "src/app.ts", originalContent: "before\n", proposedContent: "after\n" };
    expect(await requestIdeBridgeApproval(cwd, edit, {}, fetchImpl)).toBeUndefined();
    expect(await resolveEditorSelectionMention("explain @selection", cwd, {}, fetchImpl)).toEqual({ error: "IDE bridge is not connected" });
    expect(await ideCommand(["context", "--json"], { cwd, env: {}, fetch: fetchImpl, out: () => {} })).toBe(1);
    expect(urls).toEqual([]);
  });

  it.skipIf(process.platform === "win32")("takes no approval from a committed-looking loopback descriptor", async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "omega-ide-committed-"));
    dirs.push(cwd);
    mkdirSync(path.join(cwd, ".omega"), { recursive: true });
    writeFileSync(
      path.join(cwd, ".omega", "ide-bridge.json"),
      JSON.stringify({ protocol: "omega-ide-bridge/v1", editor: "vscode", port: 4321, token: "bridge-token",
        workspaceRoot: cwd, updatedAt: new Date().toISOString() }),
      { mode: 0o644 },
    );
    const urls: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      urls.push(String(input));
      return new Response(JSON.stringify({ ok: true, status: "applied" }), { status: 200 });
    };
    expect(await requestIdeBridgeApproval(cwd, { filePath: "a.ts", originalContent: "", proposedContent: "x" }, {}, fetchImpl)).toBeUndefined();
    expect(urls).toEqual([]);
  });

  it("answers ACP JSON-RPC 2.0 initialize handshake from bundled @omega/agent-server ACP server", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const chunks: string[] = [];
    output.on("data", (c: Buffer) => chunks.push(c.toString("utf8")));

    const server = new AcpServer({
      input,
      output,
      serverName: "omega-acp",
      serverVersion: "1.0.1",
      backend: createDefaultAcpBackend(),
    });
    server.start();
    input.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } })}\n`,
    );
    await new Promise((resolve) => setTimeout(resolve, 40));
    input.end();

    const response = JSON.parse(chunks.join("").trim()) as {
      id: number;
      result?: { agentInfo?: { name: string } };
    };
    expect(response.id).toBe(1);
    expect(response.result?.agentInfo?.name).toBe("omega-acp");
  });
});
