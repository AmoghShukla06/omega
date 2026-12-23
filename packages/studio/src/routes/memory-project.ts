// the project memory routes over the store the operator named at startup (`omega serve --memory-store <path>`,
// the file `omega chat --memory-store <path>` writes): GET /studio/v1/memory/records, GET /studio/v1/memory/blocks and
// POST /studio/v1/memory/erase (a set erase that answers one deletion receipt per record). A request selects records by
// owner, workspace or session; it cannot name a store or a path. Without a store each route answers 404
// memory_store_not_configured. Under omega serve all three are the deployment operator's (agent-server's action table).
// Records are answered as stored: a value the store masked stays masked.

import {
  memoryDeletionReceiptToJson, memorySupersessionMarks, verifiablyDeleteMemories, type JsonObject, type MemoryBlock, type MemoryRecord, type MemoryStore,
  type MemorySupersessionMark
} from "@omega/core";
import {
  StudioProtocolError, type StudioProjectMemoryBlock, type StudioProjectMemoryErased, type StudioProjectMemoryKind, type StudioProjectMemoryRecord
} from "@omega/studio-protocol";
import { parseJsonBody, readBody } from "../http/body.js";
import { studioReceiptActor } from "../receipts/receipt-actor.js";
import { recordMemoryKind } from "../runs/memory-list.js";
import type { StudioRoute, StudioRouteContext } from "./route.js";

const SCOPES: readonly StudioProjectMemoryRecord["scope"][] = ["global", "org", "workspace", "agent", "user", "session"];
const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 500;
const MAX_ID = 256;
const MAX_SESSION_IDS = 500;

const invalid = (message: string) => new StudioProtocolError("invalid_request", message, 400);
const unavailable = () => new StudioProtocolError("storage_unavailable", "The project memory store could not complete this request.", 503);

/** The store the operator named at startup, or the 404 every project memory route answers without one. */
function projectStore(context: StudioRouteContext): MemoryStore {
  const store = Object.hasOwn(context.state, "projectMemory") ? context.state.projectMemory : undefined;
  if (store === undefined) {
    throw new StudioProtocolError("memory_store_not_configured",
      "This server has no project memory store: start omega serve with --memory-store <path> to serve one.", 404);
  }
  return store;
}

/** A store failure answers one stock 503: a store's own error text may name a host path or a record's content. */
async function guarded<T>(work: () => Promise<T>): Promise<T> {
  try { return await work(); } catch (error: unknown) {
    if (error instanceof StudioProtocolError) throw error;
    throw unavailable();
  }
}

function own(value: unknown, key: string): unknown {
  if (value === null || typeof value !== "object") return undefined;
  const descriptor = Reflect.getOwnPropertyDescriptor(value, key);
  return descriptor !== undefined && "value" in descriptor ? descriptor.value : undefined;
}

const text = (value: unknown): string | undefined => typeof value === "string" && value !== "" ? value : undefined;

/** One query parameter: absent, or exactly once with 1–256 characters. */
function queryValue(params: URLSearchParams, name: string): string | undefined {
  const values = params.getAll(name);
  if (values.length === 0) return undefined;
  if (values.length > 1 || values[0]!.length < 1 || values[0]!.length > MAX_ID) throw invalid(`Give ${name} once, as 1–${MAX_ID} characters.`);
  return values[0];
}

function refuseUnknownQuery(params: URLSearchParams, known: readonly string[]): void {
  for (const name of params.keys()) if (!known.includes(name)) throw invalid(`Unknown query parameter ${JSON.stringify(name)}.`);
}

/** The session a record belongs to: its own, else the one its metadata names (a non-session write keeps it there). */
function sessionOf(record: MemoryRecord): string | undefined {
  return text(own(record, "sessionId")) ?? text(own(own(record, "metadata"), "sessionId"));
}

/**
 * What wrote a record, from the tags and metadata the runtime and `omega chat` write: a remembered or extracted fact
 * (`user-fact` tag, or `metadata.fact`), the runtime's automatic turn writes (`metadata.turnRole` user or assistant), else other.
 */
export function projectMemoryKind(record: MemoryRecord): StudioProjectMemoryKind {
  const metadata = own(record, "metadata");
  const tags = own(record, "tags");
  if ((Array.isArray(tags) && tags.includes("user-fact")) || own(metadata, "fact") !== undefined) return "fact";
  const role = own(metadata, "turnRole");
  if (role === "user") return "user_turn";
  if (role === "assistant") return "assistant_reply";
  return "other";
}

const contentText = (content: unknown): string => typeof content === "string" ? content : JSON.stringify(content) ?? "";

/** A record on the wire; `mark` (memorySupersessionMarks) adds `supersededBy` and `supersedes` when a correction links it. */
function wireRecord(record: MemoryRecord, mark: MemorySupersessionMark | undefined): StudioProjectMemoryRecord {
  const sessionId = sessionOf(record), workspaceId = text(own(record, "workspaceId")), ownerId = text(own(record, "ownerId"));
  return {
    id: record.id, scope: record.scope,
    ...(sessionId === undefined ? {} : { sessionId }), ...(workspaceId === undefined ? {} : { workspaceId }), ...(ownerId === undefined ? {} : { ownerId }),
    kind: projectMemoryKind(record), content: contentText(record.content), createdAt: record.createdAt,
    ...(mark?.supersededBy === undefined ? {} : { supersededBy: mark.supersededBy }), ...(mark?.supersedes === undefined ? {} : { supersedes: mark.supersedes })
  };
}

function wireBlock(block: MemoryBlock): StudioProjectMemoryBlock {
  const limit = own(block, "limit");
  return {
    id: block.id, label: block.label, scope: block.scope, ...(typeof limit === "number" ? { limit } : {}),
    length: block.content.length, version: block.version, content: block.content
  };
}

const timeOf = (value: string): number => { const parsed = Date.parse(value); return Number.isFinite(parsed) ? parsed : 0; };

/** The erase body: at least one selector, and nothing else (a body cannot name a store or a path). */
function eraseSelectors(body: unknown): { readonly ownerId?: string; readonly workspaceId?: string; readonly sessionIds?: ReadonlySet<string> } {
  const message = `Give at least one of ownerId, workspaceId (1–${MAX_ID} characters) or sessionIds (1–${MAX_SESSION_IDS} ids), and nothing else.`;
  if (body === null || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some((key) => !["ownerId", "workspaceId", "sessionIds"].includes(key))) throw invalid(message);
  const id = (value: unknown): string | undefined => {
    if (value === undefined) return undefined;
    if (typeof value !== "string" || value.length < 1 || value.length > MAX_ID) throw invalid(message);
    return value;
  };
  const ownerId = id(own(body, "ownerId")), workspaceId = id(own(body, "workspaceId"));
  const sessions = own(body, "sessionIds");
  if (sessions !== undefined && (!Array.isArray(sessions) || sessions.length < 1 || sessions.length > MAX_SESSION_IDS)) throw invalid(message);
  const sessionIds = sessions === undefined ? undefined : new Set((sessions as unknown[]).map((value) => id(value)!));
  if (ownerId === undefined && workspaceId === undefined && sessionIds === undefined) throw invalid(message);
  return { ...(ownerId === undefined ? {} : { ownerId }), ...(workspaceId === undefined ? {} : { workspaceId }), ...(sessionIds === undefined ? {} : { sessionIds }) };
}

export const projectMemoryRoutes: readonly StudioRoute[] = [{
  method: "GET", path: "/studio/v1/memory/records", group: "api", operationId: "listProjectMemoryRecords",
  handle: async (context) => {
    const params = context.url.searchParams;
    refuseUnknownQuery(params, ["workspaceId", "ownerId", "sessionId", "scope", "limit"]);
    const workspaceId = queryValue(params, "workspaceId"), ownerId = queryValue(params, "ownerId"), sessionId = queryValue(params, "sessionId");
    const scope = queryValue(params, "scope");
    if (scope !== undefined && !SCOPES.includes(scope as StudioProjectMemoryRecord["scope"])) throw invalid(`scope must be one of ${SCOPES.join(", ")}.`);
    const limitText = queryValue(params, "limit");
    if (limitText !== undefined && !/^[1-9][0-9]{0,2}$/.test(limitText)) throw invalid(`limit must be a whole number from 1 to ${MAX_LIMIT}.`);
    const limit = limitText === undefined ? DEFAULT_LIMIT : Number(limitText);
    if (limit > MAX_LIMIT) throw invalid(`limit must be a whole number from 1 to ${MAX_LIMIT}.`);
    const store = projectStore(context);
    const listed = await guarded(() => store.list());
    // a correction marks both records, counted over the whole store but only between records of one tenant (same
    // scope, owner, organization, workspace and agent), so a mark names only a record of the same tenant.
    const marks = memorySupersessionMarks(listed);
    const records = listed.map((record) => ({ ...wireRecord(record, marks.get(record.id)), ...memoryKindOf(record) }))
      .filter((record) => (workspaceId === undefined || record.workspaceId === workspaceId) && (ownerId === undefined || record.ownerId === ownerId) &&
        (sessionId === undefined || record.sessionId === sessionId) && (scope === undefined || record.scope === scope))
      .sort((a, b) => timeOf(b.createdAt) - timeOf(a.createdAt))
      .slice(0, limit);
    context.reply.json(200, { records });
  }
}, {
  method: "GET", path: "/studio/v1/memory/blocks", group: "api", operationId: "listProjectMemoryBlocks",
  handle: async (context) => {
    const params = context.url.searchParams;
    refuseUnknownQuery(params, ["workspaceId"]);
    const workspaceId = queryValue(params, "workspaceId");
    const store = projectStore(context);
    const connector = store as MemoryStore & { listBlocks?: (filter: { readonly workspaceId?: string }) => Promise<MemoryBlock[]> };
    // A store that keeps no shared blocks has none to list.
    if (typeof connector.listBlocks !== "function") { context.reply.json(200, { blocks: [] }); return; }
    const blocks = await guarded(() => connector.listBlocks!(workspaceId === undefined ? {} : { workspaceId }));
    context.reply.json(200, { blocks: blocks.map(wireBlock) });
  }
}, {
  method: "POST", path: "/studio/v1/memory/erase", group: "api", operationId: "eraseProjectMemory",
  handle: async (context) => {
    const selectors = eraseSelectors(parseJsonBody(await readBody(context.req, context.state.maxBodyBytes)));
    const store = projectStore(context);
    // The selection erase-user.mjs makes: the owner's records, the workspace's, and those of the named sessions (a record
    // written at another scope keeps its session in its metadata, as the runtime writes it).
    const ids = await guarded(async () => (await store.list()).filter((record) => {
      const sessionId = sessionOf(record);
      return (selectors.ownerId !== undefined && own(record, "ownerId") === selectors.ownerId) ||
        (selectors.workspaceId !== undefined && own(record, "workspaceId") === selectors.workspaceId) ||
        (selectors.sessionIds !== undefined && sessionId !== undefined && selectors.sessionIds.has(sessionId));
    }).map((record) => record.id));
    let answer: StudioProjectMemoryErased;
    try {
      const receipts = await verifiablyDeleteMemories(store, ids, { reason: "Erasure request through the project memory erase route", requestedBy: studioReceiptActor(context) });
      const json: JsonObject[] = receipts.map((receipt) => memoryDeletionReceiptToJson(receipt));
      answer = { erased: receipts.filter((receipt) => receipt.deleted).length, verified: receipts.filter((receipt) => receipt.verified).length, receipts: json };
    } catch (error: unknown) { if (own(error, "name") === "MemoryFileReadOnlyError") throw new StudioProtocolError("storage_unavailable", "This server only reads the project memory file. Nothing was erased; the line omega serve printed at start says why.", 503);
      // A store that fails part way has erased some of the selection: say how many (counts only, of the operator's own
      // selection), so the operator erases again with the same selection to finish and receive the remaining receipts.
      const left = await store.list().then((records) => records.filter((record) => ids.includes(record.id)).length, () => undefined);
      throw new StudioProtocolError("storage_unavailable",
        "The project memory store stopped the erase part way; erase again with the same selection to finish.", 503,
        left === undefined ? { selected: ids.length } : { selected: ids.length, erased: ids.length - left, kept: left });
    }
    context.reply.json(200, answer);
  }
}];

/** The record's own MemoryKind as `memoryKind`, a property of its own beside the writer classification `kind`; nothing when it has none. */
function memoryKindOf(record: MemoryRecord): Pick<StudioProjectMemoryRecord, "memoryKind"> {
  const memoryKind = recordMemoryKind(record);
  return memoryKind === undefined ? {} : { memoryKind };
}
