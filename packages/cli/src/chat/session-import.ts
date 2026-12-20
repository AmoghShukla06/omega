/**
 * item 1: `omega sessions import --from claude-code|codex`.
 *
 * Reads another coding-agent CLI's LOCAL session history (read-only, through the {@link ScanFs} port the
 * settings import already uses) and lands each conversation as a resumable Omega chat session in this
 * workspace's session store, so `/sessions`, `/resume` and `omega chat --continue` find it.
 *
 * Grounded layouts:
 *  - claude-code: the `projects` folder of `<home>/.claude`, one `<folder-slug>/<session>.jsonl` per session. One JSON record per line;
 *    `type: "user" | "assistant"` records carry `message.content` (a string or content blocks). Tool
 *    results, tool calls, thinking, sidechain and meta records are not conversation turns.
 *  - codex: `<CODEX_HOME or home/.codex>/sessions/YYYY/MM/DD/rollout-*.jsonl`. Current rollouts open with a
 *    `session_meta` record and carry turns as `response_item` records whose payload is a `message`;
 *    older rollouts open with a bare meta object and carry `message` records directly. The environment
 *    and instruction preambles the CLI injects as user messages are not turns.
 *  - antigravity: `<home>/.gemini/antigravity-cli/brain/<conversation>/.system_generated/logs/transcript_full.jsonl`.
 *    `USER_INPUT` records become user turns and `PLANNER_RESPONSE` content becomes assistant turns;
 *    tool results, thinking and system scaffolding are skipped. `brain/history.jsonl` supplies the
 *    workspace filter when it records one.
 *
 * Unknown or broken records are skipped and counted; a file with no user turn is skipped with a reason.
 * Nothing is written to the other CLI's folders. Re-running an import is idempotent: a session already
 * imported is skipped, and one the user has continued in Omega since is never overwritten.
 */
import path from "node:path";
import type { AgentSpec, DurableRunRecord, DurableRunStore, JsonObject, JsonValue } from "@omega/core";
import { nodeScanFs, type ScanFs } from "../import/scan-fs.js";
import { ownField } from "../own-fields.js";
import { resolveCodexHome } from "../import/codex-reader.js";
import { CHAT_AGENT_ID } from "./agent-runtime.js";
import { CHAT_SESSION_USER_METADATA_KEY } from "./chat-user-id.js";
import {
  CHAT_SESSION_METADATA_KEY,
  CHAT_SESSION_PROTOCOL,
  CHAT_TRANSCRIPT_METADATA_KEY
} from "./session-controls.js";

export const SESSION_IMPORT_SOURCES = ["claude-code", "codex", "antigravity"] as const;
export type SessionImportSource = (typeof SESSION_IMPORT_SOURCES)[number];

/** Metadata key on an imported session record: where it came from and how many turns were imported. */
export const SESSION_IMPORTED_FROM_METADATA_KEY = "importedFrom";

/** The most messages one imported session keeps (the newest ones), so one huge log cannot bloat the store. */
export const SESSION_IMPORT_MAX_MESSAGES = 400;
/** The most characters one imported message keeps. */
export const SESSION_IMPORT_MAX_MESSAGE_CHARS = 20_000;

export interface ForeignSessionMessage {
  readonly role: "user" | "assistant";
  readonly content: string;
}

export interface ForeignSession {
  readonly source: SessionImportSource;
  /** The other CLI's own session id (falls back to the file name). */
  readonly foreignId: string;
  /** The file it was read from. */
  readonly file: string;
  /** The folder the session ran in, when the log records it. */
  readonly cwd?: string;
  readonly title?: string;
  readonly startedAt?: string;
  readonly messages: readonly ForeignSessionMessage[];
  /** Records in the file that were not a conversation turn (tool calls, meta, unknown or broken lines). */
  readonly skippedRecords: number;
}

export interface ForeignSessionScan {
  readonly source: SessionImportSource;
  /** The folder that was read. */
  readonly root: string;
  readonly found: boolean;
  readonly sessions: readonly ForeignSession[];
  /** Files that were read but held no conversation, with why. */
  readonly skippedFiles: readonly { readonly file: string; readonly reason: string }[];
}

export function isSessionImportSource(value: string | undefined): value is SessionImportSource {
  return value !== undefined && (SESSION_IMPORT_SOURCES as readonly string[]).includes(value);
}

/** The folder each source keeps its sessions in, under `home` (Codex honors `$CODEX_HOME` unless `home` was given). */
export function foreignSessionRoot(
  source: SessionImportSource,
  options: { readonly home: string; readonly homeExplicit?: boolean; readonly env?: NodeJS.ProcessEnv }
): string {
  if (source === "claude-code") {
    return path.join(options.home, ".claude", "projects");
  }
  if (source === "antigravity") {
    return path.join(options.home, ".gemini", "antigravity-cli", "brain");
  }
  return path.join(
    resolveCodexHome({ home: options.home, homeExplicit: options.homeExplicit ?? true, ...(options.env !== undefined ? { env: options.env } : {}) }),
    "sessions"
  );
}

/** Read every session file the source keeps. Never throws and never writes. */
export function scanForeignSessions(
  source: SessionImportSource,
  options: { readonly home: string; readonly homeExplicit?: boolean; readonly env?: NodeJS.ProcessEnv; readonly fs?: ScanFs }
): ForeignSessionScan {
  const fs = options.fs ?? nodeScanFs();
  const root = foreignSessionRoot(source, options);
  if (!fs.isDirectory(root)) {
    return { source, root, found: false, sessions: [], skippedFiles: [] };
  }
  const files = source === "antigravity"
    ? listAntigravityTranscriptFiles(fs, root)
    : listJsonlFiles(fs, root, source === "claude-code" ? 2 : 5);
  const sessions: ForeignSession[] = [];
  const skippedFiles: { file: string; reason: string }[] = [];
  const seen = new Set<string>();
  const history = source === "antigravity" ? readAntigravityHistory(fs, root) : new Map<string, string>();
  for (const file of files) {
    const text = fs.readFile(file);
    if (text === undefined) {
      skippedFiles.push({ file, reason: "could not be read" });
      continue;
    }
    const parsed = source === "claude-code"
      ? parseClaudeCodeSessionLog(text, file)
      : source === "codex"
        ? parseCodexSessionLog(text, file)
        : parseAntigravitySessionLog(text, file);
    if (parsed.session === undefined) {
      skippedFiles.push({ file, reason: parsed.reason });
      continue;
    }
    if (seen.has(parsed.session.foreignId)) {
      continue;
    }
    seen.add(parsed.session.foreignId);
    const historyWorkspace = history.get(parsed.session.foreignId);
    sessions.push(historyWorkspace === undefined || parsed.session.cwd !== undefined
      ? parsed.session
      : { ...parsed.session, cwd: historyWorkspace });
  }
  return { source, root, found: true, sessions, skippedFiles };
}

type ParseResult = { readonly session: ForeignSession; readonly reason?: undefined } | { readonly session?: undefined; readonly reason: string };

/** Parse one session log of the first source. Exported for tests. */
export function parseClaudeCodeSessionLog(text: string, file: string): ParseResult {
  const messages: ForeignSessionMessage[] = [];
  let skipped = 0;
  let foreignId: string | undefined;
  let cwd: string | undefined;
  let startedAt: string | undefined;
  let title: string | undefined;
  for (const record of jsonLines(text)) {
    if (record === undefined) {
      skipped += 1;
      continue;
    }
    const type = stringField(record, "type");
    if (type === "summary") {
      title ??= nonEmpty(stringField(record, "summary"));
      continue;
    }
    if (type !== "user" && type !== "assistant") {
      skipped += 1;
      continue;
    }
    foreignId ??= nonEmpty(stringField(record, "sessionId"));
    cwd ??= nonEmpty(stringField(record, "cwd"));
    startedAt ??= nonEmpty(stringField(record, "timestamp"));
    if (record.isMeta === true || record.isSidechain === true) {
      skipped += 1;
      continue;
    }
    const message = objectField(record, "message");
    const content = blocksText(message?.content, ["text"]);
    if (content === undefined || isInjectedClaudeCodeText(content)) {
      skipped += 1;
      continue;
    }
    messages.push({ role: type, content });
  }
  return finishParse("claude-code", file, foreignId, { cwd, startedAt, title }, messages, skipped);
}

/** Parse Antigravity's readable full transcript. Tool results and system scaffolding are not chat turns. */
export function parseAntigravitySessionLog(text: string, file: string): ParseResult {
  const messages: ForeignSessionMessage[] = [];
  let skipped = 0;
  let startedAt: string | undefined;
  let title: string | undefined;
  for (const record of jsonLines(text)) {
    if (record === undefined) {
      skipped += 1;
      continue;
    }
    const type = stringField(record, "type");
    startedAt ??= nonEmpty(stringField(record, "created_at"));
    if (type === "USER_INPUT" && stringField(record, "source") === "USER_EXPLICIT") {
      const content = cleanAntigravityUserText(stringField(record, "content"));
      if (content !== undefined) {
        title ??= oneLine(content, 60);
        messages.push({ role: "user", content });
      } else {
        skipped += 1;
      }
      continue;
    }
    if (type === "PLANNER_RESPONSE") {
      const content = nonEmpty(stringField(record, "content")?.trim());
      if (content !== undefined) messages.push({ role: "assistant", content });
      else skipped += 1;
      continue;
    }
    skipped += 1;
  }
  const foreignId = path.basename(path.dirname(path.dirname(path.dirname(file))));
  return finishParse("antigravity", file, foreignId, { startedAt, title }, messages, skipped);
}

/** Parse one session log of the second source (current and older rollout layouts). Exported for tests. */
export function parseCodexSessionLog(text: string, file: string): ParseResult {
  const messages: ForeignSessionMessage[] = [];
  let skipped = 0;
  let foreignId: string | undefined;
  let cwd: string | undefined;
  let startedAt: string | undefined;
  let first = true;
  for (const record of jsonLines(text)) {
    const isFirst = first;
    first = false;
    if (record === undefined) {
      skipped += 1;
      continue;
    }
    const type = stringField(record, "type");
    if (type === "session_meta") {
      const payload = objectField(record, "payload");
      foreignId ??= nonEmpty(stringField(payload, "id"));
      cwd ??= nonEmpty(stringField(payload, "cwd"));
      startedAt ??= nonEmpty(stringField(payload, "timestamp")) ?? nonEmpty(stringField(record, "timestamp"));
      continue;
    }
    // Older rollouts: the first line is a bare meta object ({ id, timestamp, instructions? }).
    if (isFirst && type === undefined && typeof record.id === "string") {
      foreignId ??= nonEmpty(stringField(record, "id"));
      startedAt ??= nonEmpty(stringField(record, "timestamp"));
      continue;
    }
    const item = type === "response_item" ? objectField(record, "payload") : type === "message" ? record : undefined;
    if (item === undefined || stringField(item, "type") !== "message") {
      skipped += 1;
      continue;
    }
    const role = stringField(item, "role");
    if (role !== "user" && role !== "assistant") {
      skipped += 1;
      continue;
    }
    const content = blocksText(item.content, role === "user" ? ["input_text", "text"] : ["output_text", "text"]);
    if (content === undefined || (role === "user" && isInjectedCodexText(content))) {
      skipped += 1;
      continue;
    }
    messages.push({ role, content });
  }
  return finishParse("codex", file, foreignId, { cwd, startedAt }, messages, skipped);
}

function finishParse(
  source: SessionImportSource,
  file: string,
  foreignId: string | undefined,
  meta: { readonly cwd?: string | undefined; readonly startedAt?: string | undefined; readonly title?: string | undefined },
  messages: readonly ForeignSessionMessage[],
  skippedRecords: number
): ParseResult {
  if (!messages.some((message) => message.role === "user")) {
    return { reason: messages.length === 0 ? "no conversation turns" : "no user turn" };
  }
  const kept = messages.slice(-SESSION_IMPORT_MAX_MESSAGES).map((message) => ({
    role: message.role,
    content: message.content.length > SESSION_IMPORT_MAX_MESSAGE_CHARS
      ? `${message.content.slice(0, SESSION_IMPORT_MAX_MESSAGE_CHARS)}\n[truncated on import]`
      : message.content
  }));
  const firstUser = messages.find((message) => message.role === "user")?.content ?? "";
  const title = meta.title ?? oneLine(firstUser, 60);
  return {
    session: {
      source,
      foreignId: foreignId ?? path.basename(file).replace(/\.jsonl$/i, ""),
      file,
      ...(meta.cwd !== undefined ? { cwd: meta.cwd } : {}),
      ...(title.length > 0 ? { title } : {}),
      ...(meta.startedAt !== undefined ? { startedAt: meta.startedAt } : {}),
      messages: kept,
      skippedRecords
    }
  };
}

export interface SessionImportLanding {
  readonly foreignId: string;
  readonly title?: string;
  readonly sessionId: string;
  readonly turns: number;
  readonly outcome: "imported" | "updated" | "already-imported" | "kept-continued" | "failed";
  readonly reason?: string;
}

export interface SessionImportResult {
  readonly source: SessionImportSource;
  readonly root: string;
  readonly found: boolean;
  /** Sessions in the source that matched the folder filter. */
  readonly matched: number;
  /** Sessions in the source that ran in another folder (left out unless `all`). */
  readonly otherFolders: number;
  readonly landed: readonly SessionImportLanding[];
  readonly skippedFiles: readonly { readonly file: string; readonly reason: string }[];
  readonly skippedRecords: number;
  readonly dryRun: boolean;
}

export interface SessionImportOptions {
  readonly source: SessionImportSource;
  readonly scan: ForeignSessionScan;
  readonly store: DurableRunStore;
  readonly projectId: string;
  /** The workspace the sessions are imported into; without `all`, only sessions that ran there are imported. */
  readonly workspaceRoot: string;
  readonly all?: boolean;
  readonly dryRun?: boolean;
  readonly userId?: string;
  readonly now?: () => Date;
}

/** The Omega session id an imported session gets: stable, so a re-run finds the session it made. */
export function importedSessionId(source: SessionImportSource, foreignId: string): string {
  const safe = foreignId.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64);
  return `import-${source}-${safe.length > 0 ? safe : "session"}`;
}

/** Land the scanned sessions in the store. Never throws; a session that fails to land is reported. */
export async function importForeignSessions(options: SessionImportOptions): Promise<SessionImportResult> {
  const here = path.resolve(options.workspaceRoot);
  const matching = options.scan.sessions.filter((session) =>
    options.all === true || (session.cwd !== undefined && path.resolve(session.cwd) === here)
  );
  const skippedRecords = options.scan.sessions.reduce((sum, session) => sum + session.skippedRecords, 0);
  let existing: readonly DurableRunRecord[] = [];
  try {
    existing = await options.store.list();
  } catch {
    existing = [];
  }
  const landed: SessionImportLanding[] = [];
  for (const session of matching) {
    landed.push(await landForeignSession(options, session, existing));
  }
  return {
    source: options.source,
    root: options.scan.root,
    found: options.scan.found,
    matched: matching.length,
    otherFolders: options.scan.sessions.length - matching.length,
    landed,
    skippedFiles: options.scan.skippedFiles,
    skippedRecords,
    dryRun: ownField(options, "dryRun") === true
  };
}

async function landForeignSession(
  options: SessionImportOptions,
  session: ForeignSession,
  existing: readonly DurableRunRecord[]
): Promise<SessionImportLanding> {
  const sessionId = importedSessionId(session.source, session.foreignId);
  const turns = session.messages.filter((message) => message.role === "user").length;
  const base = { foreignId: session.foreignId, ...(session.title !== undefined ? { title: session.title } : {}), sessionId, turns };
  const prior = existing.find((record) =>
    record.metadata?.[CHAT_SESSION_METADATA_KEY] === sessionId && record.metadata?.projectId === options.projectId
  );
  const transcript = session.messages.map((message) => ({ role: message.role, content: message.content }));
  const importedFrom: JsonObject = {
    tool: session.source,
    foreignId: session.foreignId,
    messages: transcript.length,
    importedAt: (options.now ?? (() => new Date()))().toISOString()
  };
  if (prior !== undefined) {
    const priorTranscript = prior.metadata?.[CHAT_TRANSCRIPT_METADATA_KEY];
    const priorCount = Array.isArray(priorTranscript) ? priorTranscript.length : 0;
    const priorImported = asObject(prior.metadata?.[SESSION_IMPORTED_FROM_METADATA_KEY]);
    const importedCount = typeof priorImported?.messages === "number" ? priorImported.messages : priorCount;
    if (priorCount !== importedCount) {
      // The user continued this session in Omega after importing it: never overwrite those turns.
      return { ...base, outcome: "kept-continued" };
    }
    if (priorCount === transcript.length) {
      return { ...base, outcome: "already-imported" };
    }
    if (ownField(options, "dryRun") === true) {
      return { ...base, outcome: "updated" };
    }
    try {
      await options.store.update(prior.id, {
        metadata: {
          [CHAT_TRANSCRIPT_METADATA_KEY]: transcript as unknown as JsonValue,
          [SESSION_IMPORTED_FROM_METADATA_KEY]: importedFrom
        }
      });
      return { ...base, outcome: "updated" };
    } catch (error) {
      return { ...base, outcome: "failed", reason: errorText(error) };
    }
  }
  if (ownField(options, "dryRun") === true) {
    return { ...base, outcome: "imported" };
  }
  const agent: AgentSpec = { id: CHAT_AGENT_ID, name: "Omega chat", model: "imported", instructions: "" };
  try {
    await options.store.create({
      agent,
      input: { input: "", sessionId, workspaceId: options.projectId },
      metadata: {
        [CHAT_SESSION_METADATA_KEY]: sessionId,
        [CHAT_TRANSCRIPT_METADATA_KEY]: transcript as unknown as JsonValue,
        chatSessionProtocol: CHAT_SESSION_PROTOCOL,
        projectId: options.projectId,
        ...(userKey(options) !== undefined ? { [CHAT_SESSION_USER_METADATA_KEY]: userKey(options)! } : {}),
        ...(session.title !== undefined ? { sessionTitle: session.title } : {}),
        [SESSION_IMPORTED_FROM_METADATA_KEY]: importedFrom
      }
    });
    return { ...base, outcome: "imported" };
  } catch (error) {
    return { ...base, outcome: "failed", reason: errorText(error) };
  }
}

/** The human receipt of an import. */
export function formatSessionImportResult(result: SessionImportResult, sourceLabel: string): string {
  if (!result.found) {
    return `No ${sourceLabel} sessions found: ${result.root} does not exist. Nothing was imported.\n`;
  }
  const count = (outcome: SessionImportLanding["outcome"]): number => result.landed.filter((row) => row.outcome === outcome).length;
  const lines: string[] = [];
  const verb = result.dryRun ? "would import" : "imported";
  lines.push(`${sourceLabel} sessions from ${result.root}: ${verb} ${count("imported")}${count("updated") > 0 ? `, ${result.dryRun ? "would update" : "updated"} ${count("updated")}` : ""}${count("already-imported") > 0 ? `, ${count("already-imported")} already imported` : ""}${count("kept-continued") > 0 ? `, ${count("kept-continued")} kept (continued in Omega)` : ""}${count("failed") > 0 ? `, ${count("failed")} failed` : ""}.`);
  for (const row of result.landed.slice(0, 20)) {
    lines.push(`  ${row.outcome.padEnd(16)} ${row.sessionId}  ${row.turns} turn${row.turns === 1 ? "" : "s"}${row.title !== undefined ? `  ${oneLine(row.title, 50)}` : ""}${row.reason !== undefined ? `  (${row.reason})` : ""}`);
  }
  if (result.landed.length > 20) {
    lines.push(`  … ${result.landed.length - 20} more (--json lists every session)`);
  }
  if (result.matched === 0 && result.otherFolders > 0) {
    lines.push(`None of the ${result.otherFolders} session${result.otherFolders === 1 ? "" : "s"} ran in this folder. Add --all to import them here anyway.`);
  } else if (result.otherFolders > 0) {
    lines.push(`${result.otherFolders} session${result.otherFolders === 1 ? "" : "s"} from other folders left out (--all imports them too).`);
  }
  if (result.skippedFiles.length > 0 || result.skippedRecords > 0) {
    lines.push(`Skipped ${result.skippedFiles.length} file${result.skippedFiles.length === 1 ? "" : "s"} with no conversation and ${result.skippedRecords} record${result.skippedRecords === 1 ? "" : "s"} that were not chat turns (tool calls, metadata, unknown or broken lines).`);
  }
  if (!result.dryRun && (count("imported") + count("updated")) > 0) {
    lines.push("Open one with: omega chat --session <id>   (or /sessions, then /resume <n>)");
  }
  return `${lines.join("\n")}\n`;
}

function readAntigravityHistory(fs: ScanFs, root: string): Map<string, string> {
  const out = new Map<string, string>();
  const text = fs.readFile(path.join(root, "history.jsonl"));
  if (text === undefined) return out;
  for (const record of jsonLines(text)) {
    const id = nonEmpty(stringField(record, "conversationId") ?? stringField(record, "conversation_id"));
    const workspace = nonEmpty(stringField(record, "workspace") ?? stringField(record, "cwd"));
    if (id !== undefined && workspace !== undefined && !out.has(id)) out.set(id, workspace);
  }
  return out;
}

function cleanAntigravityUserText(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const wrapped = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/.exec(raw)?.[1];
  const withoutMetadata = (wrapped ?? raw)
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, "")
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, "")
    .trim();
  return nonEmpty(withoutMetadata);
}

function listAntigravityTranscriptFiles(fs: ScanFs, root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, left: number): void => {
    if (left < 0) return;
    for (const name of [...fs.readDir(dir)].sort()) {
      const full = path.join(dir, name);
      if (name === "transcript_full.jsonl" && fs.isFile(full)) {
        out.push(full);
      } else if (name === "transcript.jsonl" && fs.isFile(full) && !fs.isFile(path.join(dir, "transcript_full.jsonl"))) {
        out.push(full);
      } else if (fs.isDirectory(full)) {
        walk(full, left - 1);
      }
    }
  };
  walk(root, 5);
  return out;
}

function listJsonlFiles(fs: ScanFs, root: string, depth: number): string[] {
  const out: string[] = [];
  const walk = (dir: string, left: number): void => {
    for (const name of [...fs.readDir(dir)].sort()) {
      const full = path.join(dir, name);
      if (name.endsWith(".jsonl") && fs.isFile(full)) {
        out.push(full);
      } else if (left > 0 && fs.isDirectory(full)) {
        walk(full, left - 1);
      }
    }
  };
  walk(root, depth);
  return out;
}

function* jsonLines(text: string): Generator<Record<string, unknown> | undefined> {
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.length === 0) continue;
    try {
      const value: unknown = JSON.parse(line);
      yield value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
    } catch {
      yield undefined;
    }
  }
}

/** The text of a message's content: a plain string, or the joined text of the named block types. */
function blocksText(content: unknown, textTypes: readonly string[]): string | undefined {
  if (typeof content === "string") {
    return nonEmpty(content.trim());
  }
  if (!Array.isArray(content)) {
    return undefined;
  }
  const parts: string[] = [];
  for (const block of content) {
    const obj = asObject(block);
    if (obj === undefined) continue;
    const type = typeof obj.type === "string" ? obj.type : undefined;
    if (type !== undefined && textTypes.includes(type) && typeof obj.text === "string" && obj.text.trim().length > 0) {
      parts.push(obj.text.trim());
    }
  }
  return parts.length > 0 ? parts.join("\n\n") : undefined;
}

/** Lines the first source writes as user turns that the person never typed (command wrappers, interrupts). */
function isInjectedClaudeCodeText(text: string): boolean {
  return /^<(command-name|command-message|command-args|local-command-stdout|local-command-stderr|system-reminder)>/.test(text)
    || text.startsWith("[Request interrupted by user");
}

/** The preambles the second source sends as user messages (environment, instructions). */
function isInjectedCodexText(text: string): boolean {
  return /^<(environment_context|user_instructions|user_shell_command|turn_aborted)>/.test(text) || text.startsWith("# AGENTS.md instructions");
}

function stringField(record: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = record?.[key];
  return typeof value === "string" ? value : undefined;
}

function objectField(record: Record<string, unknown> | undefined, key: string): Record<string, unknown> | undefined {
  return asObject(record?.[key]);
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function nonEmpty(value: string | undefined): string | undefined {
  return value !== undefined && value.trim().length > 0 ? value : undefined;
}

function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 160);
}

/** The chat user the imported sessions belong to (an own field of the options), when one is set. */
function userKey(options: SessionImportOptions): string | undefined {
  const user = ownField(options, "userId");
  return typeof user === "string" && user.length > 0 ? user : undefined;
}
