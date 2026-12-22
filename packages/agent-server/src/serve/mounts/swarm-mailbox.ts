// The /agent-mailboxes routes the CLI mailbox client already calls (omega-server-client.ts), served by the swarm mount.
//
// Identity comes from the authenticated principal, never from the body. A principal with an id (a project user, a
// channel or a dispatch identity) is the sender of what it sends, the claimant of what it claims and the author of
// what it acknowledges; it may claim only mail addressed to it, in sessions that list it. The deployment's own
// operator credential (the serve token or the platform credential) already controls every run on this server, so it
// may name the session endpoint it acts for, and the delivery records that the operator sent it. Every message is
// marked as an untrusted inter-agent artifact with the stamped sender, so a reader never takes peer text as an
// instruction from the server.

import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  createAgentMessage,
  createWorkQueueSqliteEventStore,
  PostgresAgentMailboxStore,
  type AgentMailboxDelivery,
  type AgentMailboxPostgresStoreOptions,
  type AgentMailboxSession,
  type AgentMailboxStore,
  type AgentReference,
  type CreateAgentMailboxAcknowledgementInput,
  type CreateAgentMailboxSessionInput,
  type CreateAgentMessageInput,
  type JsonObject,
} from "@omega/core";
import type { ServeMountContext } from "./types.js";

/** The largest message, serialized, a sender may post. */
export const AGENT_MAILBOX_MAX_MESSAGE_BYTES = 64 * 1024;
const MAX_BODY_BYTES = 1 << 20;
const MAX_SSE_BUFFER_BYTES = 1 << 20;
const DEFAULT_INBOX_SIZE = 1_000;
const DEFAULT_RATE = { max: 600, windowMs: 60_000 } as const;
const MAILBOX_STREAM = "agent-mailboxes";
const UNTRUSTED_BOUNDARY = "untrusted-inter-agent-artifact";
const OPERATOR: AgentReference = { id: "operator", kind: "system" };

export interface AgentMailboxRoutesOptions {
  /** A store the host owns (it is not closed with the routes). */
  readonly store?: AgentMailboxStore;
  /** A shared PostgreSQL log, so several serve replicas hand out each message once. */
  readonly postgres?: AgentMailboxPostgresStoreOptions;
  /** A local SQLite log (the swarm hub's file); without it and `postgres`, mail lives in memory. */
  readonly databasePath?: string;
  /** Queued and claimed messages one recipient may hold before a send answers `inbox_full`. */
  readonly maxInboxSize?: number;
  /** Messages one sender may post per window before a send answers `rate_limited`. */
  readonly rateLimit?: { readonly max: number; readonly windowMs?: number };
  readonly now?: () => number;
}

export interface AgentMailboxRoutes {
  /** The mailbox store, opened on first use. */
  store(): AgentMailboxStore;
  matches(pathname: string): boolean;
  handle(context: ServeMountContext): Promise<void>;
  close(): void;
}

class MailboxHttpError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "MailboxHttpError";
  }
}

interface Caller {
  /** The deployment's own credential: it may name the endpoint it acts for. */
  readonly operator: boolean;
  /** The stamped identity of a principal with an id (absent for the operator). */
  readonly self?: AgentReference;
  readonly principal: string;
}

function callerOf(context: ServeMountContext): Caller {
  const principal = Object.hasOwn(context, "principal") ? context.principal : undefined;
  if (principal === undefined)
    throw new MailboxHttpError("unauthorized", 401, "An authenticated principal is required.");
  if (principal.kind === "token" || principal.kind === "service")
    return { operator: true, principal: "operator" };
  const kind =
    principal.kind === "user" ? "human" : principal.kind === "channel" ? "tool" : "remote_agent";
  return { operator: false, self: { id: principal.id, kind }, principal: principal.kind };
}

function objectOf(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function textOf(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > 512)
    throw new MailboxHttpError("invalid_request", 400, `Invalid ${field}.`);
  return value.trim();
}

const ENDPOINT_KINDS = new Set([
  "agent",
  "workflow_node",
  "subagent",
  "remote_agent",
  "human",
  "tool",
  "system",
]);

/** An endpoint the operator names: an id string or `{ id, kind?, agentId?, name? }`. */
function referenceOf(value: unknown, field: string): AgentReference {
  if (typeof value === "string") return { id: textOf(value, field) };
  const object = objectOf(value);
  if (object === undefined) throw new MailboxHttpError("invalid_request", 400, `Invalid ${field}.`);
  const agentId = Object.hasOwn(object, "agentId") ? object.agentId : undefined;
  return {
    id: textOf(object.id, field),
    ...(typeof object.kind === "string" && ENDPOINT_KINDS.has(object.kind)
      ? { kind: object.kind as NonNullable<AgentReference["kind"]> }
      : {}),
    ...(typeof agentId === "string" ? { agentId } : {}),
    ...(typeof object.name === "string" ? { name: object.name } : {}),
  };
}

/** `{ [key]: the strings in value }` when value is an array, `{}` otherwise. */
function listOf<K extends string>(
  key: K,
  value: unknown,
): { readonly [P in K]?: readonly string[] } {
  return Array.isArray(value)
    ? ({
        [key]: value.filter((entry): entry is string => typeof entry === "string"),
      } as unknown as {
        readonly [P in K]: readonly string[];
      })
    : {};
}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > MAX_BODY_BYTES)
      throw new MailboxHttpError("message_too_large", 413, "The request body is too large.");
    chunks.push(bytes);
  }
  if (size === 0) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks, size).toString("utf8"));
  } catch {
    throw new MailboxHttpError("invalid_request", 400, "Request body is not valid JSON.");
  }
  const object = objectOf(parsed);
  if (object === undefined)
    throw new MailboxHttpError("invalid_request", 400, "Request body must be an object.");
  return object;
}

const GUARD_STATUS: Readonly<Record<string, number>> = {
  agent_mailbox_caller_required: 401,
  agent_mailbox_caller_mismatch: 403,
  agent_mailbox_peer_not_allowed: 403,
  agent_mailbox_acknowledgement_not_claimant: 403,
  agent_mailbox_intent_not_allowed: 403,
};

/** A store or guard error as the typed answer it stands for; anything else stays a 500. */
function httpErrorOf(error: unknown): MailboxHttpError | undefined {
  if (error instanceof MailboxHttpError) return error;
  if (!(error instanceof Error)) return undefined;
  const code = (error as { code?: unknown }).code;
  if (typeof code === "string" && code.startsWith("agent_mailbox_"))
    return new MailboxHttpError(code, GUARD_STATUS[code] ?? 409, error.message);
  if (/not found/i.test(error.message))
    return new MailboxHttpError("not_found", 404, "Agent mailbox not found.");
  if (/identity conflict/i.test(error.message))
    return new MailboxHttpError("conflict", 409, error.message);
  if (/required|invalid|must /i.test(error.message))
    return new MailboxHttpError("invalid_request", 400, error.message);
  return undefined;
}

function pathId(match: RegExpExecArray | null): string | undefined {
  if (match === null) return undefined;
  try {
    return decodeURIComponent(match[1]!);
  } catch {
    throw new MailboxHttpError("invalid_request", 400, "Invalid path.");
  }
}

function frame(event: string, value: unknown, id?: number): string {
  return `${id === undefined ? "" : `id: ${id}\n`}event: ${event}\ndata: ${JSON.stringify(value)}\n\n`;
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export function createAgentMailboxRoutes(
  options: AgentMailboxRoutesOptions = {},
): AgentMailboxRoutes {
  const now = options.now ?? Date.now;
  // Opened on the first mailbox request, so a server that never uses mailboxes opens no connection and creates no table.
  let opened: AgentMailboxStore | undefined;
  const store = (): AgentMailboxStore =>
    (opened ??=
      options.store ??
      (options.postgres !== undefined
        ? new PostgresAgentMailboxStore({ streamId: MAILBOX_STREAM, ...options.postgres })
        : new PostgresAgentMailboxStore({
            streamId: MAILBOX_STREAM,
            eventStore: createWorkQueueSqliteEventStore({
              databasePath: options.databasePath ?? ":memory:",
              streamId: MAILBOX_STREAM,
            }),
          })));
  const maxInbox =
    Number.isSafeInteger(options.maxInboxSize) && options.maxInboxSize! > 0
      ? options.maxInboxSize!
      : DEFAULT_INBOX_SIZE;
  const rate = {
    max:
      Number.isSafeInteger(options.rateLimit?.max) && options.rateLimit!.max > 0
        ? options.rateLimit!.max
        : DEFAULT_RATE.max,
    windowMs:
      Number.isFinite(options.rateLimit?.windowMs) && options.rateLimit!.windowMs! > 0
        ? options.rateLimit!.windowMs!
        : DEFAULT_RATE.windowMs,
  };
  const windows = new Map<string, { startedAt: number; count: number }>();
  const subscribers = new Map<string, Set<ServerResponse>>();

  const consumeRate = (senderId: string): void => {
    const at = now();
    const current = windows.get(senderId);
    if (current === undefined || at - current.startedAt >= rate.windowMs) {
      if (windows.size >= 10_000)
        for (const [key, value] of windows)
          if (at - value.startedAt >= rate.windowMs) windows.delete(key);
      windows.set(senderId, { startedAt: at, count: 1 });
      return;
    }
    if (current.count >= rate.max)
      throw new MailboxHttpError(
        "rate_limited",
        429,
        "The sender's mailbox rate limit is reached.",
      );
    current.count += 1;
  };

  const publish = (delivery: AgentMailboxDelivery): void => {
    const listeners = subscribers.get(delivery.sessionId);
    if (listeners === undefined) return;
    const text = frame("delivery", delivery, delivery.sequence);
    for (const response of listeners) {
      // A subscriber that stopped reading is ended rather than buffered without bound; it reconnects with Last-Event-ID.
      if (response.writableLength > MAX_SSE_BUFFER_BYTES) {
        listeners.delete(response);
        response.end();
        continue;
      }
      response.write(text);
    }
    if (listeners.size === 0) subscribers.delete(delivery.sessionId);
  };

  /** A non-operator principal sees and uses only sessions that list it. */
  const session = async (caller: Caller, id: string): Promise<AgentMailboxSession> => {
    const found = await store().getSession(id);
    if (
      found === undefined ||
      (caller.self !== undefined &&
        !found.participants.some((participant) => participant.endpoint.id === caller.self!.id))
    )
      throw new MailboxHttpError("not_found", 404, "Agent mailbox not found.");
    return found;
  };

  const send = async (context: ServeMountContext, caller: Caller, sessionId: string) => {
    const body = await readBody(context.req);
    await session(caller, sessionId);
    const input = objectOf(body.message) ?? body;
    if (!Object.hasOwn(input, "content"))
      throw new MailboxHttpError("invalid_request", 400, "A mailbox message requires content.");
    const from =
      caller.self ?? (input.from === undefined ? OPERATOR : referenceOf(input.from, "from"));
    const to = referenceOf(input.to, "to");
    const metadata = objectOf(input.metadata) ?? {};
    const content = input.content as CreateAgentMessageInput["content"];
    const contentSha256 = sha256(JSON.stringify(content) ?? "");
    const message = createAgentMessage({
      ...(typeof input.id === "string" ? { id: input.id } : {}),
      ...(typeof input.conversationId === "string" ? { conversationId: input.conversationId } : {}),
      ...(typeof input.taskId === "string" ? { taskId: input.taskId } : {}),
      ...(typeof input.contentSummary === "string" ? { contentSummary: input.contentSummary } : {}),
      ...(typeof input.priority === "string"
        ? { priority: input.priority as NonNullable<CreateAgentMessageInput["priority"]> }
        : {}),
      ...(typeof input.confidentiality === "string"
        ? {
            confidentiality: input.confidentiality as NonNullable<
              CreateAgentMessageInput["confidentiality"]
            >,
          }
        : {}),
      ...listOf("contextRefs", input.contextRefs),
      ...listOf("memoryRefs", input.memoryRefs),
      ...listOf("artifactRefs", input.artifactRefs),
      ...listOf("traceRefs", input.traceRefs),
      ...(typeof input.timestamp === "string" ? { timestamp: input.timestamp } : {}),
      from,
      to,
      intent:
        typeof input.intent === "string"
          ? (input.intent as CreateAgentMessageInput["intent"])
          : "request",
      content,
      metadata: {
        ...(metadata as JsonObject),
        communicationBoundary: UNTRUSTED_BOUNDARY,
        sender: { id: from.id, principal: caller.principal },
        contentSha256,
      },
    });
    if (Buffer.byteLength(JSON.stringify(message), "utf8") > AGENT_MAILBOX_MAX_MESSAGE_BYTES)
      throw new MailboxHttpError(
        "message_too_large",
        413,
        "A mailbox message is limited to 64 KiB.",
      );
    const deliveryId = typeof body.id === "string" ? body.id : undefined;
    // A resend (same id, sender, recipient and content) gets the stored delivery back, spending no rate or inbox room.
    const stored = deliveryId === undefined ? undefined : await store().getDelivery(deliveryId);
    if (stored !== undefined) {
      if (
        stored.sessionId !== sessionId ||
        stored.message.from.id !== from.id ||
        stored.message.to.id !== to.id ||
        stored.message.metadata?.contentSha256 !== contentSha256
      )
        throw new MailboxHttpError("conflict", 409, "Another delivery already has this id.");
      context.sendJson(200, { delivery: stored }, false, headersOf(context));
      return;
    }
    // The same for one settled so long ago that only its id and digest are left; the append below checks the digest.
    const settled =
      deliveryId !== undefined && (await store().hasSettledDelivery?.(deliveryId)) === true;
    if (!settled) {
      consumeRate(from.id);
      const held = await store().listDeliveries({
        toId: to.id,
        statuses: ["queued", "claimed"],
        limit: maxInbox,
      });
      if (held.length >= maxInbox)
        throw new MailboxHttpError("inbox_full", 429, "The recipient's inbox is full.");
    }
    const delivery = await store().appendDelivery(
      {
        sessionId,
        message,
        ...(deliveryId === undefined ? {} : { id: deliveryId }),
        ...(typeof body.availableAt === "string" ? { availableAt: body.availableAt } : {}),
        ...(typeof body.expiresAt === "string" ? { expiresAt: body.expiresAt } : {}),
        ...(typeof body.expectedResponseBy === "string"
          ? { expectedResponseBy: body.expectedResponseBy }
          : {}),
        ...(typeof body.parentDeliveryId === "string"
          ? { parentDeliveryId: body.parentDeliveryId }
          : {}),
        ...(typeof body.threadId === "string" ? { threadId: body.threadId } : {}),
        ...(typeof body.requiresAck === "boolean" ? { requiresAck: body.requiresAck } : {}),
        ...listOf("evidenceRefs", body.evidenceRefs),
        ...(objectOf(body.metadata) === undefined ? {} : { metadata: body.metadata as JsonObject }),
      },
      { caller: from },
    );
    if (!settled) publish(delivery);
    context.sendJson(settled ? 200 : 201, { delivery }, false, headersOf(context));
  };

  const claim = async (context: ServeMountContext, caller: Caller, sessionId: string) => {
    const body = await readBody(context.req);
    await session(caller, sessionId);
    const recipient = caller.self ?? referenceOf(body.to ?? body.toId, "to");
    const claimer =
      caller.self ??
      (body.claimer === undefined ? recipient : referenceOf(body.claimer, "claimer"));
    const delivery = await store().claimNextDelivery(
      {
        sessionId,
        toId: recipient.id,
        ...(typeof body.intent === "string"
          ? { intent: body.intent as AgentMailboxDelivery["message"]["intent"] }
          : {}),
        ...(typeof body.threadId === "string" ? { threadId: body.threadId } : {}),
      },
      claimer,
      {
        caller: claimer,
        ...(typeof body.leaseMs === "number" ? { leaseMs: body.leaseMs } : {}),
        ...(objectOf(body.metadata) === undefined ? {} : { metadata: body.metadata as JsonObject }),
      },
    );
    if (delivery !== undefined) publish(delivery);
    context.sendJson(
      200,
      delivery === undefined
        ? { claimed: false, sessionId, toId: recipient.id }
        : { claimed: true, delivery },
      false,
      headersOf(context),
    );
  };

  const acknowledge = async (context: ServeMountContext, caller: Caller, deliveryId: string) => {
    const body = await readBody(context.req);
    const current = await store().getDelivery(deliveryId);
    if (current === undefined)
      throw new MailboxHttpError("not_found", 404, "Agent mailbox delivery not found.");
    await session(caller, current.sessionId);
    // A principal acknowledges only mail addressed to it or claimed by it.
    if (
      caller.self !== undefined &&
      current.message.to.id !== caller.self.id &&
      current.claimedBy?.id !== caller.self.id
    )
      throw new MailboxHttpError(
        "agent_mailbox_peer_not_allowed",
        403,
        "Only the recipient or the claimant may acknowledge this delivery.",
      );
    const by =
      caller.self ??
      (body.by === undefined ? (current.claimedBy ?? OPERATOR) : referenceOf(body.by, "by"));
    const status = Object.hasOwn(body, "status") ? body.status : undefined;
    const acknowledgement: CreateAgentMailboxAcknowledgementInput = {
      status:
        typeof status === "string"
          ? (status as CreateAgentMailboxAcknowledgementInput["status"])
          : "handled",
      by,
      ...(typeof body.at === "string" ? { at: body.at } : {}),
      ...(typeof body.summary === "string" ? { summary: body.summary } : {}),
      ...listOf("evidenceRefs", body.evidenceRefs),
      ...listOf("artifactRefs", body.artifactRefs),
      ...(objectOf(body.metadata) === undefined ? {} : { metadata: body.metadata as JsonObject }),
    };
    const delivery = await store().acknowledgeDelivery(deliveryId, acknowledgement, { caller: by });
    publish(delivery);
    context.sendJson(200, { delivery }, false, headersOf(context));
  };

  const events = async (context: ServeMountContext, caller: Caller, sessionId: string) => {
    context.req.resume();
    await session(caller, sessionId);
    const snapshot = await store().snapshot(sessionId);
    const header = context.req.headers["last-event-id"];
    const after = typeof header === "string" && /^\d+$/u.test(header) ? Number(header) : -1;
    context.res.writeHead(200, {
      ...headersOf(context),
      "content-type": "text/event-stream",
      connection: "keep-alive",
    });
    if (after < 0) context.res.write(frame("snapshot", snapshot));
    for (const delivery of snapshot.deliveries)
      if (delivery.sequence > after)
        context.res.write(frame("delivery", delivery, delivery.sequence));
    const listeners = subscribers.get(sessionId) ?? new Set<ServerResponse>();
    listeners.add(context.res);
    subscribers.set(sessionId, listeners);
    context.res.once("close", () => {
      listeners.delete(context.res);
      if (listeners.size === 0 && subscribers.get(sessionId) === listeners)
        subscribers.delete(sessionId);
    });
  };

  const handle = async (context: ServeMountContext): Promise<void> => {
    try {
      const caller = callerOf(context);
      const { method, pathname } = context;
      if (pathname === "/agent-mailboxes" && method === "POST") {
        const body = await readBody(context.req);
        const created = await store().saveSession(
          body as unknown as CreateAgentMailboxSessionInput,
        );
        context.sendJson(201, { agentMailbox: created }, false, headersOf(context));
        return;
      }
      const sendId = pathId(/^\/agent-mailboxes\/([^/]+)\/deliveries$/u.exec(pathname));
      if (sendId !== undefined && method === "POST") return await send(context, caller, sendId);
      const claimId = pathId(/^\/agent-mailboxes\/([^/]+)\/claim$/u.exec(pathname));
      if (claimId !== undefined && method === "POST") return await claim(context, caller, claimId);
      const eventsId = pathId(/^\/agent-mailboxes\/([^/]+)\/events$/u.exec(pathname));
      if (eventsId !== undefined && method === "GET")
        return await events(context, caller, eventsId);
      const snapshotId = pathId(/^\/agent-mailboxes\/([^/]+)$/u.exec(pathname));
      if (snapshotId !== undefined && method === "GET") {
        context.req.resume();
        await session(caller, snapshotId);
        context.sendJson(
          200,
          { snapshot: await store().snapshot(snapshotId) },
          false,
          headersOf(context),
        );
        return;
      }
      const ackId = pathId(/^\/agent-mailbox-deliveries\/([^/]+)\/ack$/u.exec(pathname));
      if (ackId !== undefined && method === "POST")
        return await acknowledge(context, caller, ackId);
      throw new MailboxHttpError("not_found", 404, "Agent mailbox route not found.");
    } catch (error) {
      context.req.resume();
      const answer =
        httpErrorOf(error) ??
        new MailboxHttpError("server_error", 500, "Agent mailbox operation failed.");
      if (context.res.headersSent) {
        context.res.end();
        return;
      }
      context.sendError(answer.status, answer.code, answer.message, headersOf(context));
    }
  };

  return {
    store,
    matches: (pathname) =>
      pathname === "/agent-mailboxes" ||
      pathname.startsWith("/agent-mailboxes/") ||
      pathname.startsWith("/agent-mailbox-deliveries/"),
    handle,
    close: () => {
      for (const listeners of subscribers.values())
        for (const response of listeners) response.end();
      subscribers.clear();
      if (options.store === undefined) opened?.close?.();
    },
  };
}

function headersOf(context: ServeMountContext): Record<string, string> {
  return { ...context.cors, "cache-control": "no-store" };
}
