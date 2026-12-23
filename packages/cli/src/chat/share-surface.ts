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
import { knownSecretValuesNow, redactSecretsInJsonValue, redactSecretsInTextAndJson, type JsonValue, type Message } from "@omega/core";
import type { ChatSlashCommand } from "../chat-slash-registry.js";
import { credentialSpans, redactSensitiveText } from "./local-diagnostics.js";
import { ownField, regExpTest } from "../own-fields.js";
import type { ChatCommandIo } from "./types.js";
import { contentToText, writeOut } from "./utils.js";
import { loadSavedWorkflowFile, userWorkflowsDir } from "./saved-workflows.js";

export const CHAT_SHARE_PROTOCOL = "omega-chat-share/v1";
export const CHAT_SHARE_WORKFLOW_PROTOCOL = "omega-chat-share-workflow/v1";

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
  return redactSensitiveText(redactSecretsInTextAndJson(text, { values, find: credentialSpans }));
}

/** The credential values this process knows; an incomplete set still masks what it has. */
function shareSecretValues(): readonly string[] {
  try { return knownSecretValuesNow(); } catch { return []; }
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function redactShareJson(value: unknown, values: readonly string[], seen = new WeakSet<object>()): unknown {
  if (typeof value === "string") return redactForShare(value, values);
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return undefined;
  seen.add(value);
  if (Array.isArray(value)) return value.map((item) => redactShareJson(item, values, seen));
  const copy: Record<string, unknown> = {};
  for (const key of Object.keys(value)) copy[key] = redactShareJson((value as Record<string, unknown>)[key], values, seen);
  return copy;
}

function workflowJsonForShare(workflow: unknown, values: readonly string[] = shareSecretValues()): string | undefined {
  if (workflow === undefined) return undefined;
  try {
    const redacted = redactSecretsInJsonValue(redactShareJson(workflow, values) as JsonValue);
    const json = JSON.stringify(redacted, null, 2);
    // A JSON script is inert, but a literal closing tag would still terminate its HTML element.
    return json?.replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/&/g, "\\u0026");
  } catch {
    return undefined;
  }
}

/** Whether an HTML file was produced by `/share`, even when it carries no workflow. */
export function isChatShareHtml(html: string): boolean {
  return new RegExp(`<meta\\s+name=["']omega-share["']\\s+content=["']${CHAT_SHARE_PROTOCOL}["']`, "iu").test(html);
}

/** Extract the optional workflow JSON without executing any page content. */
export function extractChatShareWorkflow(html: string): unknown | undefined {
  const match = /<script\b(?=[^>]*\btype=["']application\/json["'])(?=[^>]*\bdata-omega-workflow(?:=["'][^"']*["'])?)[^>]*>([\s\S]*?)<\/script>/iu.exec(html);
  if (match === null) return undefined;
  try {
    return JSON.parse(match[1]!);
  } catch {
    return undefined;
  }
}

/** The self-contained HTML page of a conversation (every text field redacted, then escaped). */
export function renderChatShareHtml(input: {
  readonly sessionId: string;
  readonly workspace: string;
  readonly createdAt: string;
  readonly messages: readonly Message[];
  readonly deliverable?: string;
  readonly workflow?: unknown;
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
  const deliverable = input.deliverable?.trim();
  const workflowJson = workflowJsonForShare(input.workflow, values);
  const transcript = rows.length > 0 ? rows.join("\n") : "<p>This conversation has no turns yet.</p>";
  const html = [
    "<!doctype html>",
    "<html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">",
    `<meta name=\"omega-share\" content=\"${CHAT_SHARE_PROTOCOL}\">`,
    "<meta name=\"referrer\" content=\"no-referrer\">",
    `<title>${title}</title>`,
    "<style>body{font:15px/1.5 system-ui,sans-serif;max-width:860px;margin:0 auto;padding:16px;color:#1d1d1f;background:#fff}",
    "header{border-bottom:1px solid #ddd;margin-bottom:16px}section{margin:12px 0;padding:8px 12px;border-radius:8px}",
    ".deliverable{background:#eaf7ef;border:1px solid #b7dfc4}.user{background:#eef3ff}.assistant{background:#f5f5f5}h2{font-size:12px;margin:0 0 4px;text-transform:uppercase;color:#555}",
    "summary{cursor:pointer;font-weight:600}details{margin-top:18px}pre{white-space:pre-wrap;word-wrap:break-word;font:inherit;margin:0}",
    "@media (prefers-color-scheme: dark){body{color:#eee;background:#161616}.deliverable{background:#173523;border-color:#285d3a}.user{background:#1e2a44}.assistant{background:#242424}h2{color:#aaa}header{border-color:#333}}</style>",
    "</head><body>",
    `<header><h1>${title}</h1><p>Read-only copy shared from Omega on ${escapeHtml(input.createdAt)} · folder ${escapeHtml(redactForShare(input.workspace, values))} · ${turns} turn${turns === 1 ? "" : "s"} · secrets and home-folder names redacted</p></header>`,
    deliverable !== undefined && deliverable.length > 0
      ? `<section class=\"deliverable\"><h2>Latest deliverable</h2><pre>${escapeHtml(redactForShare(deliverable, values))}</pre></section>`
      : "",
    `<details><summary>Transcript (${turns} turn${turns === 1 ? "" : "s"})</summary>${transcript}</details>`,
    workflowJson !== undefined
      ? `<script type=\"application/json\" data-omega-workflow=\"${CHAT_SHARE_WORKFLOW_PROTOCOL}\">${workflowJson}</script>`
      : "",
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
  readonly deliverable?: string;
  readonly workflow?: unknown;
  readonly now?: () => Date;
}): ChatShareEntry {
  const createdAt = (input.now ?? (() => new Date()))().toISOString();
  const existing = listChatShares(input.workspace);
  let id = `sh-${randomBytes(3).toString("hex")}`;
  while (existing.some((entry) => entry.id === id)) id = `sh-${randomBytes(3).toString("hex")}`;
  const dir = chatSharesDir(input.workspace);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `${id}.html`);
  const page = renderChatShareHtml({
    sessionId: input.sessionId,
    workspace: input.workspace,
    createdAt,
    messages: input.messages,
    ...(input.deliverable !== undefined ? { deliverable: input.deliverable } : {}),
    ...(input.workflow !== undefined ? { workflow: input.workflow } : {})
  });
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

export interface ChatShareFileResult {
  readonly file: string;
  readonly turns: number;
  readonly workflowEmbedded: boolean;
}

/** Write a portable page without creating an index entry or starting the local link server. */
export function writeChatShareFile(input: {
  readonly sessionId: string;
  readonly workspace: string;
  readonly messages: readonly Message[];
  readonly deliverable?: string;
  readonly workflow?: unknown;
  readonly now?: () => Date;
  readonly target: string;
  readonly force?: boolean;
}): ChatShareFileResult {
  const target = path.resolve(input.workspace, input.target);
  let existing: ReturnType<typeof lstatSync> | undefined;
  try { existing = lstatSync(target); } catch { /* new destination */ }
  if (existing?.isSymbolicLink()) throw new Error("the destination is a symlink");
  if (existing !== undefined && !existing.isFile()) throw new Error("the destination is not a regular file");
  if (existing !== undefined && input.force !== true) throw new Error("file already exists; pass --force to replace it");
  const createdAt = (input.now ?? (() => new Date()))().toISOString();
  const page = renderChatShareHtml({
    sessionId: input.sessionId,
    workspace: input.workspace,
    createdAt,
    messages: input.messages,
    ...(input.deliverable !== undefined ? { deliverable: input.deliverable } : {}),
    ...(input.workflow !== undefined ? { workflow: input.workflow } : {})
  });
  mkdirSync(path.dirname(target), { recursive: true });
  const temporary = `${target}.${process.pid}.tmp`;
  try {
    writeFileSync(temporary, page.html, { mode: 0o600, flag: "wx" });
    renameSync(temporary, target);
  } catch (error) {
    try { rmSync(temporary, { force: true }); } catch { /* best effort cleanup */ }
    throw error;
  }
  return { file: target, turns: page.turns, workflowEmbedded: input.workflow !== undefined && workflowJsonForShare(input.workflow) !== undefined };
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
  readonly getDeliverable?: () => string;
  /** Optional current saved workflow to carry into a portable share. */
  readonly getWorkflow?: () => unknown;
  /** Test seam: the link server (default: started on first `/share`, kept for the life of the chat). */
  readonly startServer?: () => Promise<ChatShareServer>;
}

interface ParsedShareArgs {
  readonly remaining: readonly string[];
  readonly file?: string;
  readonly workflow?: string;
  readonly force: boolean;
  readonly json: boolean;
}

function parseShareArgs(words: readonly string[], globalJson: boolean): ParsedShareArgs {
  const remaining: string[] = [];
  let file: string | undefined;
  let workflow: string | undefined;
  let force = false;
  let json = globalJson;
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index]!;
    if (word === "--json") { json = true; continue; }
    if (word === "--force") { force = true; continue; }
    if (word === "--file" || word === "--workflow") {
      const value = words[++index];
      if (value === undefined || value.startsWith("--")) {
        remaining.push(word);
        if (value !== undefined) remaining.push(value);
        continue;
      }
      if (word === "--file") file = value;
      else workflow = value;
      continue;
    }
    remaining.push(word);
  }
  return { remaining, ...(file !== undefined ? { file } : {}), ...(workflow !== undefined ? { workflow } : {}), force, json };
}

function workflowCandidates(specifier: string, workspaceRoot: string, env: NodeJS.ProcessEnv): string[] {
  const direct = path.resolve(workspaceRoot, specifier);
  const candidates = [direct];
  if (!path.isAbsolute(specifier) && !specifier.includes(path.sep)) {
    candidates.push(path.join(workspaceRoot, ".omega", "workflows", `${specifier}.workflow.json`));
    candidates.push(path.join(userWorkflowsDir(env), `${specifier}.workflow.json`));
  }
  return [...new Set(candidates)];
}

function loadShareWorkflow(specifier: string, workspaceRoot: string, env: NodeJS.ProcessEnv): { readonly workflow?: unknown; readonly error?: string } {
  for (const candidate of workflowCandidates(specifier, workspaceRoot, env)) {
    try {
      if (!lstatSync(candidate).isFile()) continue;
    } catch {
      continue;
    }
    const loaded = loadSavedWorkflowFile(candidate);
    return loaded.ok ? { workflow: loaded.workflow } : { error: `${candidate}: ${loaded.detail}` };
  }
  return { error: `workflow not found: ${specifier}` };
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
      const parsed = parseShareArgs(words, input.json);
      const json = parsed.json;
      const args = parsed.remaining;
      const out = (payload: Record<string, unknown>, human: string): void => {
        writeOut(input.io, json ? `${JSON.stringify({ share: payload })}\n` : human);
      };
      const deliverable = input.getDeliverable?.();
      if (parsed.file !== undefined) {
        if (args.length > 0) {
          out({ ok: false, reason: "unexpected-arguments" }, usage(words.join(" ")));
          return;
        }
        let workflow = input.getWorkflow?.();
        if (parsed.workflow !== undefined) {
          const loaded = loadShareWorkflow(parsed.workflow, input.workspaceRoot, input.io.env ?? process.env);
          if (loaded.workflow === undefined) {
            out({ ok: false, reason: "invalid-workflow", error: loaded.error }, `\n  Not shared: ${loaded.error}.\n`);
            return;
          }
          workflow = loaded.workflow;
        }
        try {
          const saved = writeChatShareFile({
            sessionId: input.getSessionId(),
            workspace: input.workspaceRoot,
            messages: input.getHistory(),
            ...(deliverable !== undefined ? { deliverable } : {}),
            ...(workflow !== undefined ? { workflow } : {}),
            target: parsed.file,
            ...(parsed.force ? { force: true } : {})
          });
          out({ ok: true, file: saved.file, turns: saved.turns, redacted: true, portable: true, workflowEmbedded: saved.workflowEmbedded },
            `\n  Saved a portable share to ${saved.file} (${saved.turns} turn${saved.turns === 1 ? "" : "s"}).${saved.workflowEmbedded ? " Workflow included for import." : ""}\n`);
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          out({ ok: false, reason: "write_failed", file: parsed.file, error: detail }, `\n  Not shared: ${detail}.\n`);
        }
        return;
      }
      const verb = args[0]?.toLowerCase();
      if (verb === undefined || verb === "create") {
        if (args.length > 1) {
          out({ ok: false, reason: "unexpected-arguments" }, usage(args.join(" ")));
          return;
        }
        let workflow = input.getWorkflow?.();
        if (parsed.workflow !== undefined) {
          const loaded = loadShareWorkflow(parsed.workflow, input.workspaceRoot, input.io.env ?? process.env);
          if (loaded.workflow === undefined) {
            out({ ok: false, reason: "invalid-workflow", error: loaded.error }, `\n  Not shared: ${loaded.error}.\n`);
            return;
          }
          workflow = loaded.workflow;
        }
        let entry: ChatShareEntry;
        try {
          entry = createChatShare({
            sessionId: input.getSessionId(),
            workspace: input.workspaceRoot,
            messages: input.getHistory(),
            ...(deliverable !== undefined ? { deliverable } : {}),
            ...(workflow !== undefined ? { workflow } : {})
          });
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
    "  Valid: /share [--workflow <file>] | /share --file <path> [--workflow <file>] [--force] | /share list | /share revoke <id>",
    "  To leave feedback, use /feedback <note>.",
    ""
  ].join("\n");
}
