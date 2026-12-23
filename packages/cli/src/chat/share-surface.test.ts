import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import os from "node:os";
import path from "node:path";
import type { Message } from "@omega/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  createChatShare,
  createShareSlashCommand,
  extractChatShareWorkflow,
  listChatShares,
  renderChatShareHtml,
  revokeChatShare,
  startChatShareServer,
  type ChatShareServer
} from "./share-surface.js";
import type { ChatCommandIo } from "./types.js";

const roots: string[] = [];
const servers: ChatShareServer[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function env(): NodeJS.ProcessEnv {
  const root = mkdtempSync(path.join(os.tmpdir(), "omega-share-"));
  roots.push(root);
  return { HOME: root, OMEGA_HOME: path.join(root, "omega") };
}

const history: Message[] = [
  { role: "user", content: "deploy from /Users/alice/work/app <script>alert(1)</script>" },
  { role: "assistant", content: "Sent it with Authorization: Bearer FIXTUREFIXTURE" }
];

function get(url: string, host?: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const req = request({ hostname: target.hostname, port: target.port, path: target.pathname, method: "GET", headers: host !== undefined ? { host } : {} }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => { body += chunk; });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

describe("shared page", () => {
  it("redacts secrets and home-folder names, escapes the text and runs no script", () => {
    const page = renderChatShareHtml({ sessionId: "chat-1", workspace: "/Users/alice/work/app", createdAt: "2026-12-14T00:00:00.000Z", messages: history });
    expect(page.turns).toBe(1);
    expect(page.html).not.toContain("alice");
    expect(page.html).not.toContain("FIXTUREFIXTURE");
    expect(page.html).toContain("[redacted");
    expect(page.html).not.toContain("<script");
    expect(page.html).toContain("&lt;script&gt;");
  });
});

describe("portable shared page", () => {
  it("puts the latest deliverable before a collapsed transcript and embeds inert workflow JSON", () => {
    const workflow = { id: "handoff", name: "handoff", nodes: [] };
    const page = renderChatShareHtml({
      sessionId: "chat-1",
      workspace: "/Users/alice/work/app",
      createdAt: "2026-12-14T00:00:00.000Z",
      messages: history,
      deliverable: "Result from /Users/alice/work/app",
      workflow
    });
    expect(page.html.indexOf("Latest deliverable")).toBeLessThan(page.html.indexOf("<details>"));
    expect(page.html).toContain("<details><summary>Transcript");
    expect(page.html).toContain('type="application/json" data-omega-workflow="omega-chat-share-workflow/v1"');
    expect(extractChatShareWorkflow(page.html)).toEqual(workflow);
    expect(page.html).not.toContain("alice");
  });
});

describe("/share", () => {
  it("writes --file without starting the local link server", async () => {
    const e = env();
    let out = "";
    let started = false;
    const io = { env: e, stdout: { write: (text: string) => { out += text; return true; } } } as unknown as ChatCommandIo;
    const command = createShareSlashCommand<unknown>({
      io,
      json: false,
      workspaceRoot: e.HOME!,
      getSessionId: () => "chat-1",
      getHistory: () => history,
      getDeliverable: () => "The deliverable",
      startServer: async () => { started = true; throw new Error("must not start"); }
    });
    await command.run("/share --file result.html", {} as never);
    const file = path.join(e.HOME!, "result.html");
    expect(started).toBe(false);
    expect(existsSync(file)).toBe(true);
    expect(readFileSync(file, "utf8")).toContain("Latest deliverable");
    expect(listChatShares(e.HOME!)).toEqual([]);
    expect(out).toContain(`Saved a portable share to ${file}`);
  });

  it("creates a link that serves the page, lists it, and revoke ends the link and deletes the file", async () => {
    const e = env();
    let out = "";
    const io = { env: e, stdout: { write: (text: string) => { out += text; return true; } } } as unknown as ChatCommandIo;
    const ws = e.HOME!;
    const command = createShareSlashCommand<unknown>({
      io,
      json: false,
      workspaceRoot: ws,
      getSessionId: () => "chat-1",
      getHistory: () => history,
      startServer: async () => { const server = await startChatShareServer(ws); servers.push(server); return server; }
    });
    await command.run("/share --json", {} as never);
    const created = JSON.parse(out.trim()) as { share: { ok: boolean; id: string; url: string; file: string } };
    expect(created.share).toMatchObject({ ok: true, redacted: true, local: true });
    expect(created.share.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/s\/[A-Za-z0-9_-]{16,}$/);
    expect(readFileSync(created.share.file, "utf8")).not.toContain("FIXTUREFIXTURE");

    const served = await get(created.share.url);
    expect(served.status).toBe(200);
    expect(served.body).toContain("Read-only copy shared from Omega");
    // A page on another site cannot reach it through a rebound host name.
    expect((await get(created.share.url, "evil.example")).status).toBe(403);

    out = "";
    await command.run("/share list", {} as never);
    expect(out).toContain(created.share.id);

    out = "";
    await command.run(`/share revoke ${created.share.id}`, {} as never);
    expect(out).toContain(`revoked ${created.share.id}`);
    expect(existsSync(created.share.file)).toBe(false);
    expect((await get(created.share.url)).status).toBe(404);
    expect(listChatShares(ws)).toEqual([]);
    expect(created.share.file.startsWith(path.join(ws, ".omega", "shares"))).toBe(true);
  });

  it("points feedback at /feedback and refuses other arguments", async () => {
    const e = env();
    let out = "";
    const io = { env: e, stdout: { write: (text: string) => { out += text; return true; } } } as unknown as ChatCommandIo;
    const command = createShareSlashCommand<unknown>({ io, json: false, workspaceRoot: e.HOME!, getSessionId: () => "s", getHistory: () => [], startServer: async () => { throw new Error("not needed"); } });
    await command.run("/share looks good", {} as never);
    expect(out).toContain("Command not run: /share does not take \"looks good\"");
    expect(out).toContain("To leave feedback, use /feedback <note>.");
    expect(listChatShares(e.HOME!)).toEqual([]);
  });

  it("revoking an unknown id changes nothing", () => {
    const e = env();
    const ws = e.HOME!;
    const entry = createChatShare({ sessionId: "s", workspace: ws, messages: history });
    expect(revokeChatShare("sh-nope", ws)).toBeUndefined();
    expect(listChatShares(ws).map((share) => share.id)).toEqual([entry.id]);
  });

  it("an index entry whose page is outside the shares folder is never served or deleted", async () => {
    const e = env();
    const ws = e.HOME!;
    const outside = path.join(ws, "private.txt");
    writeFileSync(outside, "private\n");
    const dir = path.join(ws, ".omega", "shares");
    mkdirSync(dir, { recursive: true });
    // As a cloned repository could ship it: a page path outside the folder, and an id that is not a share id.
    writeFileSync(path.join(dir, "index.json"), JSON.stringify({ protocol: "omega-chat-share/v1", shares: [
      { id: "sh-aaaaaa", token: "planted-token-outside-0001", sessionId: "s", workspace: ws, createdAt: "2026-12-14T00:00:00.000Z", file: outside, turns: 1 },
      { id: "../private", token: "planted-token-badid-00002", sessionId: "s", workspace: ws, createdAt: "2026-12-14T00:00:00.000Z", file: outside, turns: 1 }
    ] }));
    expect(listChatShares(ws)).toEqual([]);
    const server = await startChatShareServer(ws);
    servers.push(server);
    expect((await get(server.url("planted-token-outside-0001"))).status).toBe(404);
    expect((await get(server.url("planted-token-badid-00002"))).status).toBe(404);
    expect(revokeChatShare("sh-aaaaaa", ws)).toBeUndefined();
    expect(readFileSync(outside, "utf8")).toBe("private\n");
  });

  it.skipIf(process.platform === "win32")("a link placed where a page belongs is not followed", async () => {
    const e = env();
    const ws = e.HOME!;
    const outside = path.join(ws, "private.txt");
    writeFileSync(outside, "private\n");
    const dir = path.join(ws, ".omega", "shares");
    mkdirSync(dir, { recursive: true });
    symlinkSync(outside, path.join(dir, "sh-bbbbbb.html"));
    writeFileSync(path.join(dir, "index.json"), JSON.stringify({ protocol: "omega-chat-share/v1", shares: [
      { id: "sh-bbbbbb", token: "planted-token-symlink-0003", sessionId: "s", workspace: ws, createdAt: "2026-12-14T00:00:00.000Z", file: path.join(dir, "sh-bbbbbb.html"), turns: 1 }
    ] }));
    const server = await startChatShareServer(ws);
    servers.push(server);
    const served = await get(server.url("planted-token-symlink-0003"));
    expect(served.status).toBe(404);
    expect(served.body).not.toContain("private");
    expect(revokeChatShare("sh-bbbbbb", ws)?.id).toBe("sh-bbbbbb");
    expect(readFileSync(outside, "utf8")).toBe("private\n");
  });
});
