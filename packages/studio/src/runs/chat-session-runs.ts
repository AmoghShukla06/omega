// omega serve's run list with the project's saved `omega chat` sessions (`GET /studio/v1/runs?include=chat`, the list
// Studio's Runs page reads). `omega chat` keeps its sessions in <project>/.omega/chat-sessions.v2/records/, beside the run
// store `omega runs list` reads, apart from durable runs. Each session becomes one read-only run list item (an adapter:
// chat session -> run entry) with the numbers `omega runs list` prints for it: its id, start and last activity, and its user
// turns. Nothing else of a record is read out: no transcript text, no agent instructions, no input.
//
// The list itself is the run route's own (routes/runs.ts listRuns), asked for the runs the page can hold, then merged with
// the sessions by start time and paged here. Without include=chat the route is the run route as it is. Both omega dev and
// omega serve list saved sessions as read-only run list items (id, times, user turns, reopen command — never transcript text);
// a trace, feedback, project or schedule filter, a thread's run list, or a caller with an authorization scope (the front's
// thread or project scope header) lists no session because a session has none of those.

import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { StudioProtocolError, STUDIO_RUN_LIST_INCLUDE_CHAT, type StudioChatSessionRunListItem, type StudioRunListItem, type StudioRunListPage } from "@omega/studio-protocol";
import { decodePathSegment } from "../http/body.js";
import { currentReplyRedactor, type StudioReply } from "../http/reply.js";
import type { StudioRoute, StudioRouteContext } from "../routes/route.js";
import { studioRunProjectScope, studioThreadScope } from "../threads/thread-stamp.js";

/** The folder `omega chat` keeps its session records in, under the project. */
export const CHAT_SESSION_RECORDS = path.join(".omega", "chat-sessions.v2", "records");
/** The newest session records read for one list: a bound on the files one request opens. */
export const CHAT_SESSION_RUNS_MAX = 1000;
/** A record file larger than this is not read for the list (a session is a few kilobytes to a few megabytes). */
export const CHAT_SESSION_RECORD_MAX_BYTES = 8 * 1024 * 1024;
const MAX_ID_LENGTH = 256;

const field = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null && !Array.isArray(value) && Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined;
const timestamp = (value: unknown): value is string => typeof value === "string" && value.length <= 64 && !Number.isNaN(Date.parse(value));

/**
 * One session record as a run list item, or undefined for a file that is not a saved chat session. The id, the times and
 * the user turns are read as `omega runs list` reads them (cli runs-command.ts readChatSessionRows).
 */
export function chatSessionRun(record: unknown): StudioChatSessionRunListItem | undefined {
  const metadata = field(record, "metadata");
  const id = field(metadata, "chatSessionId"), createdAt = field(record, "createdAt"), updatedAt = field(record, "updatedAt");
  if (typeof id !== "string" || id.length === 0 || id.length > MAX_ID_LENGTH || /[\u0000-\u001f\u007f\s]/u.test(id) || !timestamp(createdAt) || !timestamp(updatedAt)) return undefined;
  const transcript = field(metadata, "transcript");
  const turns = Array.isArray(transcript) ? transcript.filter((entry) => field(entry, "role") === "user").length : 0;
  return {
    id, workflowId: "omega-chat", traceId: "", status: "succeeded", createdAt, updatedAt, lastCheckpointId: null, threadId: null, entryId: null, project: null,
    chatSession: { kind: "chat", source: "cli", turns, command: `omega chat --session ${id}` }
  };
}

/** The project's saved chat sessions as run list items, newest start first; none when the folder holds none. */
export async function readChatSessionRuns(projectRoot: string): Promise<StudioChatSessionRunListItem[]> {
  const records = path.join(projectRoot, CHAT_SESSION_RECORDS);
  let names: string[];
  try { names = (await readdir(records)).filter((name) => name.endsWith(".json")); }
  catch { return []; }
  const dated: Array<{ readonly name: string; readonly modified: number }> = [];
  for (const name of names) {
    try {
      const found = await stat(path.join(records, name));
      if (found.isFile() && found.size <= CHAT_SESSION_RECORD_MAX_BYTES) dated.push({ name, modified: found.mtimeMs });
    } catch { /* Removed while listing: not listed. */ }
  }
  dated.sort((a, b) => b.modified - a.modified || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const runs = new Map<string, StudioChatSessionRunListItem>();
  for (const { name } of dated.slice(0, CHAT_SESSION_RUNS_MAX)) {
    let record: unknown;
    try { record = JSON.parse(await readFile(path.join(records, name), "utf8")); }
    catch { continue; }
    const run = chatSessionRun(record);
    if (run !== undefined && !runs.has(run.id)) runs.set(run.id, run);
  }
  return [...runs.values()].sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : a.id < b.id ? -1 : 1));
}

/** The runs with the sessions put in by start time, newest first; the runs keep the order the run list gave them. */
export function mergeChatSessionRuns(runs: readonly StudioRunListItem[], sessions: readonly StudioRunListItem[]): StudioRunListItem[] {
  const merged: StudioRunListItem[] = [];
  let next = 0;
  for (const run of runs) {
    while (next < sessions.length && Date.parse(sessions[next]!.createdAt) > Date.parse(run.createdAt)) merged.push(sessions[next++]!);
    merged.push(run);
  }
  return [...merged, ...sessions.slice(next)];
}

const FILTERS_NO_SESSION_HAS = ["traceId", "feedbackKey", "feedbackValue", "project", "cron"];

function pagingInteger(params: URLSearchParams, name: string, fallback: number, min: number, max: number): number {
  const text = params.get(name);
  if (text === null) return fallback;
  const value = Number(text);
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new StudioProtocolError("invalid_request", `${name} must be an integer from ${min} to ${max}`, 400, { field: name });
  }
  return value;
}

/** The run route's list for `url`, captured: the page it would have sent, or undefined when it answered something else (sent as it was). */
async function listedPage(route: StudioRoute, context: StudioRouteContext, url: URL): Promise<StudioRunListPage | undefined> {
  let page: StudioRunListPage | undefined;
  const reply: StudioReply = {
    res: context.reply.res, redact: context.reply.redact,
    json: (status, value, headers) => { if (status === 200) page = value as StudioRunListPage; else context.reply.json(status, value, headers); },
    head: (status, headers, started) => context.reply.head(status, headers, started),
    html: (status, payload, headers, transfer) => context.reply.html(status, payload, headers, transfer),
    bytes: (status, body, headers) => context.reply.bytes(status, body, headers),
    error: (error) => context.reply.error(error),
    stream: () => context.reply.stream()
  };
  await route.handle({ ...context, url, reply });
  return page;
}

async function listWithChatSessions(route: StudioRoute, context: StudioRouteContext): Promise<void> {
  const params = context.url.searchParams;
  const includes = params.getAll("include");
  if (includes.length === 0) { await route.handle(context); return; }
  if (includes.length > 1 || includes[0] !== STUDIO_RUN_LIST_INCLUDE_CHAT) {
    throw new StudioProtocolError("invalid_request", `include must be ${STUDIO_RUN_LIST_INCLUDE_CHAT}, once`, 400, { field: "include" });
  }
  const inner = new URL(context.url.href);
  inner.searchParams.delete("include");
  const projectScope = studioRunProjectScope(context);
  const statuses = params.get("status")?.split(",");
  const mode = context.state.identity?.mode;
  const listsSessions = (mode === "serve" || mode === "dev" || mode === undefined) && studioThreadScope(context) === undefined
    && (projectScope === undefined || (projectScope !== "none" && projectScope.scope === undefined))
    && !FILTERS_NO_SESSION_HAS.some((name) => params.has(name)) && (statuses === undefined || statuses.includes("succeeded"));
  if (!listsSessions) { await route.handle({ ...context, url: inner }); return; }
  const limit = pagingInteger(params, "limit", Infinity, 1, 1000);
  const offset = pagingInteger(params, "offset", 0, 0, Number.MAX_SAFE_INTEGER);
  const sessions = await readChatSessionRuns(context.state.project.root);
  if (sessions.length === 0) { await route.handle({ ...context, url: inner }); return; }
  // The merged page [offset, offset + limit) holds at most offset + limit of the runs: only those are read (the run route
  // checks the rest of the query and reads each row's starter), a page of at most 1000 at a time.
  const wanted = offset + limit;
  const runs: StudioRunListItem[] = [];
  let total = 0;
  for (;;) {
    const page = new URL(inner.href);
    page.searchParams.set("offset", String(runs.length));
    page.searchParams.set("limit", String(Math.min(1000, Number.isFinite(wanted) ? Math.max(1, wanted - runs.length) : 1000)));
    const listed = await listedPage(route, context, page);
    if (listed === undefined) return;
    runs.push(...listed.runs);
    total = listed.total;
    if (listed.nextOffset === null || listed.runs.length === 0 || runs.length >= wanted) break;
  }
  const all = mergeChatSessionRuns(runs, sessions);
  const shown = all.slice(offset, offset + limit);
  const count = total + sessions.length;
  const next = offset + shown.length;
  const answer: StudioRunListPage = { runs: shown, total: count, nextOffset: next < count ? next : null };
  context.reply.json(200, answer);
}

/** The run list route that also lists the saved `omega chat` sessions when asked (include=chat); every other route as it is. */
export function withChatSessionRuns(route: StudioRoute): StudioRoute {
  if (route.method !== "GET" || route.operationId !== "listRuns") return route;
  return { ...route, handle: (context) => listWithChatSessions(route, context) };
}

// Value copied from COMPACT_SUMMARY_HEADER in packages/cli/src/chat/auto-compaction.ts
// (checked by isCompactionSummaryMessage in packages/cli/src/chat/transcript-turns.ts).
const CHAT_COMPACT_SUMMARY_HEADER = "[Earlier conversation summary — reference only — the latest user message wins]";
const CHAT_SESSION_TRANSCRIPT_TEXT_MAX = 65_536;
const CHAT_SESSION_TRANSCRIPT_MESSAGES_MAX = 500;

function transcriptText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const part of content) {
    if (field(part, "type") !== "text") continue;
    const text = field(part, "text");
    if (typeof text === "string") parts.push(text);
  }
  return parts.join("\n");
}

function transcriptToolCalls(entry: unknown): readonly string[] | undefined {
  const calls = field(entry, "toolCalls");
  if (!Array.isArray(calls)) return undefined;
  const names: string[] = [];
  for (const call of calls) {
    const name = field(call, "name");
    if (typeof name === "string" && name.length > 0) names.push(name);
  }
  return names.length > 0 ? names : undefined;
}

/**
 * Maps a stored chat transcript to the last 500 user and assistant messages, with bounded text and tool names only. A
 * redactor, when given, masks each text before it is measured and cut, so a cut cannot leave part of a secret.
 */
export function chatSessionTranscriptMessages(transcript: unknown, redact?: (text: string) => string): {
  readonly messages: readonly import("@omega/studio-protocol").StudioChatSessionTranscriptMessage[];
  readonly omitted: number;
} {
  if (!Array.isArray(transcript)) return { messages: [], omitted: 0 };
  const kept: Array<{ readonly role: "user" | "assistant"; readonly entry: unknown }> = [];
  for (const entry of transcript) {
    const role = field(entry, "role");
    if (role === "user" || role === "assistant") kept.push({ role, entry });
  }
  const omitted = Math.max(0, kept.length - CHAT_SESSION_TRANSCRIPT_MESSAGES_MAX);
  const messages: import("@omega/studio-protocol").StudioChatSessionTranscriptMessage[] = [];
  for (const { role, entry } of kept.slice(omitted)) {
    const content = field(entry, "content");
    const plain = transcriptText(content);
    const raw = redact === undefined ? plain : redact(plain);
    // As the CLI's isCompactionSummaryMessage: only a string content is a compaction summary.
    const summary = role === "user" && typeof content === "string" && content.trimStart().startsWith(CHAT_COMPACT_SUMMARY_HEADER);
    const truncated = raw.length > CHAT_SESSION_TRANSCRIPT_TEXT_MAX;
    const text = truncated ? raw.slice(0, CHAT_SESSION_TRANSCRIPT_TEXT_MAX) : raw;
    const toolCalls = role === "assistant" ? transcriptToolCalls(entry) : undefined;
    messages.push({
      role,
      text,
      ...(summary ? { summary: true as const } : {}),
      ...(toolCalls !== undefined ? { toolCalls } : {}),
      ...(truncated ? { truncated: true as const } : {})
    });
  }
  return { messages, omitted };
}

/** Reads one saved `omega chat` session's transcript by matching its stored chat session id. */
export async function readChatSessionTranscript(
  projectRoot: string,
  id: string,
  redact?: (text: string) => string
): Promise<import("@omega/studio-protocol").StudioChatSessionTranscript> {
  if (typeof id !== "string" || id.length === 0 || id.length > MAX_ID_LENGTH || /[\u0000-\u001f\u007f\s]/u.test(id)) {
    throw new StudioProtocolError("invalid_request", "sessionId is not a chat session id", 400, { field: "sessionId" });
  }
  const records = path.join(projectRoot, CHAT_SESSION_RECORDS);
  let names: string[];
  try { names = (await readdir(records)).filter((name) => name.endsWith(".json")); }
  catch { throw new StudioProtocolError("not_found", "chat session not found", 404); }
  const dated: Array<{ readonly name: string; readonly modified: number }> = [];
  for (const name of names) {
    try {
      const found = await stat(path.join(records, name));
      if (found.isFile() && found.size <= CHAT_SESSION_RECORD_MAX_BYTES) dated.push({ name, modified: found.mtimeMs });
    } catch { /* Removed while scanning: skipped. */ }
  }
  dated.sort((a, b) => b.modified - a.modified || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const { name } of dated.slice(0, CHAT_SESSION_RUNS_MAX)) {
    let record: unknown;
    try { record = JSON.parse(await readFile(path.join(records, name), "utf8")); }
    catch { continue; }
    const run = chatSessionRun(record);
    if (run?.id !== id) continue;
    // A session deleted with /delete confirm (cli session-lifecycle-surface.ts) is answered as an unknown id.
    if (typeof field(field(record, "metadata"), "deletedAt") === "string") break;
    const { messages, omitted } = chatSessionTranscriptMessages(field(field(record, "metadata"), "transcript"), redact);
    return {
      id: run.id,
      createdAt: run.createdAt,
      updatedAt: run.updatedAt,
      turns: run.chatSession.turns,
      command: run.chatSession.command,
      messages,
      omitted
    };
  }
  throw new StudioProtocolError("not_found", "chat session not found", 404);
}

async function getChatSessionTranscript(context: StudioRouteContext): Promise<void> {
  const raw = field(context.params, "sessionId");
  let id = "";
  // The shared path decoder's refusal, naming the field as the id checks do.
  try { if (typeof raw === "string") id = decodePathSegment(raw, "sessionId"); }
  catch (error) { throw error instanceof StudioProtocolError ? new StudioProtocolError(error.code, error.message, 400, { field: "sessionId" }) : error; }
  // Answered where the list lists sessions: under omega serve, with no thread scope and the list's project scope rule.
  const projectScope = studioRunProjectScope(context);
  if (context.state.identity?.mode !== "serve" || studioThreadScope(context) !== undefined
    || !(projectScope === undefined || (projectScope !== "none" && projectScope.scope === undefined))) {
    throw new StudioProtocolError("not_found", "chat session not found", 404);
  }
  // Reloaded and masked before each text is cut; the reply masks the whole body again when it is sent.
  context.reply.json(200, await readChatSessionTranscript(context.state.project.root, id, await currentReplyRedactor(context.reply)));
}

/** Read-only transcript route for one saved `omega chat` session under `omega serve`. */
export const chatSessionTranscriptRoute: StudioRoute = {
  method: "GET",
  path: "/studio/v1/chat-sessions/{sessionId}/transcript",
  group: "api",
  operationId: "getChatSessionTranscript",
  handle: getChatSessionTranscript
};
