/**
 * items 6 and 7: `/share` makes a read-only, redacted page of this chat and a link to it that
 * `/share revoke <id>` takes back. Feedback is `/feedback` (it no longer answers to `/share`).
 *
 * Local only, with no public endpoint:
 *  - `/share` writes the conversation as one self-contained HTML file in the workspace's Omega folder
 *    (`.omega/shares/<id>.html`; `.omega/` ignores itself in git): secrets (private keys, tokens, credential assignments) and home-folder user
 *    names are redacted, and the page runs no script.
 *  - It records the share with a random token in `.omega/shares/index.json`, and serves `/s/<token>` from a small
 *    server this chat starts on 127.0.0.1 (loopback only; any other Host header is refused). The server
 *    reads the index on every request, so a revoke, from this chat or any other, ends the link at once.
 *    The link works while this chat is open; the file stays until it is revoked.
 *  - `/share list` lists the shares; `/share revoke <id>` deletes the token and the file.
 */
import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import path from "node:path";
import { knownSecretValuesNow, redactSecretsInJsonText, redactSecretsInText, type Message } from "@omega/core";
import type { ChatSlashCommand } from "../chat-slash-registry.js";
import { redactSensitiveText } from "./local-diagnostics.js";
import { ownField, regExpTest } from "../own-fields.js";
import type { ChatCommandIo } from "./types.js";
import { contentToText, writeOut } from "./utils.js";

export const CHAT_SHARE_PROTOCOL = "omega-chat-share/v1";

export interface ChatShareEntry {
  readonly id: string;
  readonly token: string;
  readonly sessionId: string;
  readonly workspace: string;
  readonly createdAt: string;
  readonly file: string;
  readonly turns: number;
}

export function chatSharesDir(workspaceRoot: string): string {
  return path.join(workspaceRoot, ".omega", "shares");
}

function indexPath(workspaceRoot: string): string {
  return path.join(chatSharesDir(workspaceRoot), "index.json");
}

/** The id shape {@link createChatShare} makes. */
const SHARE_ID_PATTERN = /^sh-[0-9a-f]{6}$/;

export function listChatShares(workspaceRoot: string): ChatShareEntry[] {
  try {
    const parsed = JSON.parse(readFileSync(indexPath(workspaceRoot), "utf8")) as { protocol?: unknown; shares?: unknown };
    if (parsed.protocol !== CHAT_SHARE_PROTOCOL || !Array.isArray(parsed.shares)) return [];
    // The index sits in the workspace, which a cloned repository can fill: an entry counts only when its page is
    // the file this module would have written for its id, so serving or revoking it never reaches another path.
    return parsed.shares.filter(isEntry).filter((entry) => regExpTest(SHARE_ID_PATTERN, entry.id) &&
      path.resolve(entry.file) === path.resolve(chatSharesDir(workspaceRoot), `${entry.id}.html`));
  } catch {
    return [];
  }
}

function writeIndex(entries: readonly ChatShareEntry[], workspaceRoot: string): void {
  const file = indexPath(workspaceRoot);
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify({ protocol: CHAT_SHARE_PROTOCOL, shares: entries }, null, 2)}\n`, { mode: 0o600 });
  renameSync(temp, file);
}

function isEntry(value: unknown): value is ChatShareEntry {
  if (value === null || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  const token = ownField(v, "token");
  return typeof ownField(v, "id") === "string" && typeof token === "string" && token.length >= 16 && typeof ownField(v, "sessionId") === "string" &&
    typeof ownField(v, "workspace") === "string" && typeof ownField(v, "createdAt") === "string" && typeof ownField(v, "file") === "string" &&
    typeof ownField(v, "turns") === "number";
}

/**
 * One text field as it may appear on a shared page: the process's own credential values, secret shapes, JSON held in
 * the text masked by key, and home-folder user names removed.
 */
export function redactForShare(text: string, values: readonly string[] = shareSecretValues()): string {
  return redactSensitiveText(redactSecretsInJsonText(redactSecretsInText(text, { values })));
}

/** The credential values this process knows; an incomplete set still masks what it has. */
function shareSecretValues(): readonly string[] {
  try { return knownSecretValuesNow(); } catch { return []; }
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

/** The self-contained, script-free HTML page of a conversation (every text field redacted, then escaped). */
export function renderChatShareHtml(input: {
  readonly sessionId: string;
  readonly workspace: string;
  readonly createdAt: string;
  readonly messages: readonly Message[];
}): { readonly html: string; readonly turns: number } {
  const rows: string[] = [];
  const values = shareSecretValues();
  let turns = 0;
  for (const message of input.messages) {
    if (message.role !== "user" && message.role !== "assistant") continue;
    const text = contentToText(message.content).trim();
    if (text.length === 0) continue;
    if (message.role === "user") turns += 1;
    rows.push(`<section class="${message.role}"><h2>${message.role === "user" ? "You" : "Omega"}</h2><pre>${escapeHtml(redactForShare(text, values))}</pre></section>`);
  }
  const title = `Omega chat ${escapeHtml(redactForShare(input.sessionId, values))}`;
  const html = [
    "<!doctype html>",
    "<html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">",
    "<meta name=\"referrer\" content=\"no-referrer\">",
    `<title>${title}</title>`,
    "<style>body{font:15px/1.5 system-ui,sans-serif;max-width:860px;margin:0 auto;padding:16px;color:#1d1d1f;background:#fff}",
    "header{border-bottom:1px solid #ddd;margin-bottom:16px}section{margin:12px 0;padding:8px 12px;border-radius:8px}",
    ".user{background:#eef3ff}.assistant{background:#f5f5f5}h2{font-size:12px;margin:0 0 4px;text-transform:uppercase;color:#555}",
    "pre{white-space:pre-wrap;word-wrap:break-word;font:inherit;margin:0}",
    "@media (prefers-color-scheme: dark){body{color:#eee;background:#161616}.user{background:#1e2a44}.assistant{background:#242424}h2{color:#aaa}header{border-color:#333}}</style>",
    "</head><body>",
    `<header><h1>${title}</h1><p>Read-only copy shared from Omega on ${escapeHtml(input.createdAt)} · folder ${escapeHtml(redactForShare(input.workspace, values))} · ${turns} turn${turns === 1 ? "" : "s"} · secrets and home-folder names redacted</p></header>`,
    rows.length > 0 ? rows.join("\n") : "<p>This conversation has no turns yet.</p>",
    "</body></html>",
    ""
  ].join("\n");
  return { html, turns };
}

/** Write the page and record the share. Throws when the Omega home cannot be written. */
export function createChatShare(input: {
  readonly sessionId: string;
  readonly workspace: string;
  readonly messages: readonly Message[];
  readonly now?: () => Date;
}): ChatShareEntry {
  const createdAt = (input.now ?? (() => new Date()))().toISOString();
  const existing = listChatShares(input.workspace);
  let id = `sh-${randomBytes(3).toString("hex")}`;
  while (existing.some((entry) => entry.id === id)) id = `sh-${randomBytes(3).toString("hex")}`;
  const dir = chatSharesDir(input.workspace);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `${id}.html`);
  const page = renderChatShareHtml({ sessionId: input.sessionId, workspace: input.workspace, createdAt, messages: input.messages });
  writeFileSync(file, page.html, { mode: 0o600 });
  const entry: ChatShareEntry = {
    id,
    token: randomBytes(24).toString("base64url"),
    sessionId: input.sessionId,
    workspace: path.resolve(input.workspace),
    createdAt,
    file,
    turns: page.turns
  };
  writeIndex([...existing, entry], input.workspace);
  return entry;
}

/** Take a share back: its token stops working and its page file is deleted. */
export function revokeChatShare(id: string, workspaceRoot: string): ChatShareEntry | undefined {
  const entries = listChatShares(workspaceRoot);
  const entry = entries.find((candidate) => candidate.id === id);
  if (entry === undefined) return undefined;
  writeIndex(entries.filter((candidate) => candidate.id !== id), workspaceRoot);
  try { rmSync(entry.file, { force: true }); } catch { /* already gone */ }
  return entry;
}

export interface ChatShareServer {
  readonly port: number;
  url(token: string): string;
  close(): Promise<void>;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost"]);

/**
 * Serve `GET /s/<token>` on 127.0.0.1 (an ephemeral port). The index is read on every request, so a revoked
 * token answers 404 at once. A Host header that does not name this loopback server is refused (403), which
 * stops a web page from reaching the server through a rebound domain name.
 */
export async function startChatShareServer(workspaceRoot: string): Promise<ChatShareServer> {
  const server: Server = createServer((request, response) => {
    const send = (status: number, body: string, type = "text/plain; charset=utf-8"): void => {
      response.writeHead(status, {
        "content-type": type,
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        "referrer-policy": "no-referrer",
        "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'"
      });
      response.end(body);
    };
    const hostHeader = ownField(request.headers, "host");
    const hostname = (typeof hostHeader === "string" ? hostHeader : "").replace(/:\d+$/, "").toLowerCase();
    if (!LOOPBACK_HOSTS.has(hostname)) {
      send(403, "This share link only opens on the machine that made it.\n");
      return;
    }
    const requestUrl = ownField(request, "url");
    const match = /^\/s\/([A-Za-z0-9_-]{16,})$/.exec((typeof requestUrl === "string" ? requestUrl : "").split("?")[0] ?? "");
    if (request.method !== "GET" || match === null) {
      send(404, "Not found.\n");
      return;
    }
    const entry = listChatShares(workspaceRoot).find((candidate) => candidate.token === match[1]);
    if (entry === undefined) {
      send(404, "This share link was revoked or never existed.\n");
      return;
    }
    let html: string;
    try {
      // A page is a regular file: a link placed where a page belongs is never followed.
      if (!lstatSync(entry.file).isFile()) throw new Error("not a regular file");
      html = readFileSync(entry.file, "utf8");
    } catch {
      send(404, "This share link was revoked or never existed.\n");
      return;
    }
    send(200, html, "text/html; charset=utf-8");
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  server.unref();
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  return {
    port,
    url: (token) => `http://127.0.0.1:${port}/s/${token}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
  };
}

export interface ShareSlashCommandInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly workspaceRoot: string;
  readonly getSessionId: () => string;
  readonly getHistory: () => readonly Message[];
  /** Test seam: the link server (default: started on first `/share`, kept for the life of the chat). */
  readonly startServer?: () => Promise<ChatShareServer>;
}

export function createShareSlashCommand<Ctx>(input: ShareSlashCommandInput): ChatSlashCommand<Ctx> {
  let server: Promise<ChatShareServer | undefined> | undefined;
  const linkServer = (): Promise<ChatShareServer | undefined> => {
    server ??= (input.startServer ?? (() => startChatShareServer(input.workspaceRoot)))().catch(() => undefined);
    return server;
  };
  return {
    name: "/share",
    summary: "share this chat as a read-only, redacted local page and link — /share · /share list · /share revoke <id>",
    acceptsArgs: true,
    source: "builtin",
    run: async (line) => {
      const words = line.trim().split(/\s+/u).slice(1);
      const json = input.json || words.includes("--json");
      const args = words.filter((word) => word !== "--json");
      const out = (payload: Record<string, unknown>, human: string): void => {
        writeOut(input.io, json ? `${JSON.stringify({ share: payload })}\n` : human);
      };
      const verb = args[0]?.toLowerCase();
      if (verb === undefined || verb === "create") {
        if (args.length > 1) {
          out({ ok: false, reason: "unexpected-arguments" }, usage(args.join(" ")));
          return;
        }
        let entry: ChatShareEntry;
        try {
          entry = createChatShare({ sessionId: input.getSessionId(), workspace: input.workspaceRoot, messages: input.getHistory() });
        } catch (error) {
          out({ ok: false, reason: error instanceof Error ? error.message : String(error) }, `\n  Not shared: the page could not be written (${error instanceof Error ? error.message : String(error)}).\n`);
          return;
        }
        const live = await linkServer();
        const url = live?.url(entry.token);
        out(
          { ok: true, id: entry.id, file: entry.file, turns: entry.turns, ...(url !== undefined ? { url } : {}), redacted: true, local: true },
          [
            "",
            `  shared ${entry.id}: a read-only copy of this chat (${entry.turns} turn${entry.turns === 1 ? "" : "s"}), secrets and home-folder names redacted.`,
            url !== undefined ? `    link: ${url}   (this machine only; works while this chat is open)` : "    link: not available (the local link server did not start); open the file instead",
            `    file: ${entry.file}`,
            `    Take it back with /share revoke ${entry.id}. Feedback is /feedback <note>.`,
            ""
          ].join("\n")
        );
        return;
      }
      if (verb === "list" && args.length === 1) {
        const entries = listChatShares(input.workspaceRoot);
        const live = entries.length > 0 ? await linkServer() : undefined;
        if (json) {
          out({ shares: entries.map(({ token, ...rest }) => ({ ...rest, ...(live !== undefined ? { url: live.url(token) } : {}) })) }, "");
          return;
        }
        if (entries.length === 0) {
          out({}, "\n  No shares. /share makes one.\n");
          return;
        }
        out({}, [
          "",
          `  shares (${entries.length}):`,
          ...entries.map((entry) => `    ${entry.id}  ${entry.createdAt}  ${entry.turns} turn${entry.turns === 1 ? "" : "s"}  session ${entry.sessionId}${live !== undefined ? `  ${live.url(entry.token)}` : ""}`),
          "  /share revoke <id> takes one back.",
          ""
        ].join("\n"));
        return;
      }
      if (verb === "revoke" && args.length === 2) {
        const removed = revokeChatShare(args[1]!, input.workspaceRoot);
        out(
          removed !== undefined ? { ok: true, id: removed.id, revoked: true } : { ok: false, id: args[1], reason: "no-such-share" },
          removed !== undefined
            ? `\n  revoked ${removed.id}: its link no longer opens and its page file is deleted.\n`
            : `\n  No share ${args[1]}. /share list shows the shares.\n`
        );
        return;
      }
      out({ ok: false, reason: "unexpected-arguments", args: args.join(" ") }, usage(args.join(" ")));
    }
  };
}

function usage(args: string): string {
  return [
    "",
    `  Command not run: /share does not take "${args}".`,
    "  Valid: /share | /share list | /share revoke <id>   (add --json for a receipt)",
    "  To leave feedback, use /feedback <note>.",
    ""
  ].join("\n");
}
