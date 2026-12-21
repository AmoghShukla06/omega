import type { AgentMailboxDelivery, JsonObject, JsonValue } from "@omega/core";
import {
  acknowledgeRemoteAgentMailboxDelivery,
  appendRemoteAgentMailboxDelivery,
  claimRemoteAgentMailboxDelivery,
  type OmegaCliServerAuth,
} from "../omega-server-client.js";
import type { TuiNotifyEvent } from "./tui/notify-policy.js";
import { sanitizeExternalTerminalText } from "./terminal-text-sanitizer.js";

/** Durable, cross-machine lane lifecycle events carried by an agent mailbox. */
export const REMOTE_LANE_EVENT_PROTOCOL = "omega-chat-remote-lane-event/v1" as const;

export type RemoteLaneEventStatus = "done" | "failed" | "quota-stalled";

export interface RemoteLaneEvent {
  readonly protocol: typeof REMOTE_LANE_EVENT_PROTOCOL;
  /** Stable across retries so the mailbox append is idempotent. */
  readonly eventId: string;
  readonly parentId: string;
  readonly workerId: string;
  readonly laneId: string;
  readonly status: RemoteLaneEventStatus;
  readonly task: string;
  readonly at: string;
}

export interface RemoteLaneEventRelayConfig {
  readonly serverUrl: string;
  readonly auth: OmegaCliServerAuth;
  readonly mailboxSessionId: string;
  /** Authenticated parent endpoint. The event envelope must match this on receipt. */
  readonly parentId: string;
  /** Worker endpoint used for sends. Required for publishing; defaults to the process id from env. */
  readonly workerId: string;
  readonly role: "parent" | "worker";
  readonly now?: () => Date;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly publishRetries?: number;
  readonly retryDelayMs?: number;
  readonly pollIntervalMs?: number;
}

export interface RemoteLaneEventRelayTransport {
  readonly append: typeof appendRemoteAgentMailboxDelivery;
  readonly claim: typeof claimRemoteAgentMailboxDelivery;
  readonly acknowledge: typeof acknowledgeRemoteAgentMailboxDelivery;
}

export interface RemoteLaneEventRelay {
  readonly publish: (event: RemoteLaneEvent) => Promise<boolean>;
  /** Claim one event without acknowledging it; callers that render it should use consume instead. */
  readonly poll: () => Promise<RemoteLaneEvent | undefined>;
  /** Apply one event and acknowledge it. A failed callback leaves the delivery retryable. */
  readonly consume: (
    onEvent: (event: RemoteLaneEvent) => void | Promise<void>,
  ) => Promise<RemoteLaneEvent | undefined>;
  readonly start: (
    onEvent: (event: RemoteLaneEvent) => void | Promise<void>,
  ) => RemoteLaneEventRelayHandle;
}

export interface RemoteLaneEventRelayHandle {
  readonly stop: () => void;
}

const DEFAULT_PUBLISH_RETRIES = 3;
const DEFAULT_RETRY_DELAY_MS = 250;
const DEFAULT_POLL_INTERVAL_MS = 1_000;
const MAX_EVENT_TEXT = 2_000;
/** The task travels only as a one-line preview: enough to recognise the lane, never the whole prompt. */
const MAX_TASK_PREVIEW = 500;

export function remoteLaneEventForSettlement(
  input: {
    readonly laneId: string;
    readonly task: string;
    readonly status: "done" | "failed";
    readonly error?: string;
  },
  env: NodeJS.ProcessEnv = process.env,
  now: () => Date = () => new Date(),
): RemoteLaneEvent | undefined {
  const identity = remoteLaneEventIdentityFromEnv(env);
  if (identity === undefined) return undefined;
  return createRemoteLaneEvent(
    {
      ...identity,
      laneId: input.laneId,
      task: input.task,
      status:
        input.status === "failed" && isQuotaStallError(input.error)
          ? "quota-stalled"
          : input.status,
    },
    now,
  );
}

export function createRemoteLaneEvent(
  input: Omit<RemoteLaneEvent, "protocol" | "eventId" | "at"> &
    Partial<Pick<RemoteLaneEvent, "eventId" | "at">>,
  now: () => Date = () => new Date(),
): RemoteLaneEvent {
  const at = input.at ?? now().toISOString();
  return {
    protocol: REMOTE_LANE_EVENT_PROTOCOL,
    eventId: input.eventId ?? `${input.workerId}:${input.laneId}:${input.status}:${at}`,
    parentId: input.parentId,
    workerId: input.workerId,
    laneId: input.laneId,
    status: input.status,
    task: taskPreview(input.task),
    at,
  };
}

/** Convert a remote lifecycle event to the existing notification policy without trusting its text. */
export function remoteLaneEventToNotifyEvent(event: RemoteLaneEvent): TuiNotifyEvent {
  if (event.status === "quota-stalled") {
    return {
      kind: "lane-stalled",
      laneId: safeOneLine(event.laneId),
      task: safeOneLine(event.task),
    };
  }
  return {
    kind: "lane-settled",
    laneId: safeOneLine(event.laneId),
    status: event.status,
    task: safeOneLine(event.task),
  };
}

export function formatRemoteLaneEvent(event: RemoteLaneEvent): string {
  const status = event.status === "quota-stalled" ? "quota-stalled" : event.status;
  const task = safeOneLine(event.task);
  return `Remote lane ${safeOneLine(event.laneId)} ${status}${task.length > 0 ? `: ${task}` : ""}`;
}

/** A provider failure that should remain visible as a quota stall instead of a generic failure. */
export function isQuotaStallError(error: unknown): boolean {
  const text =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : String(error ?? "");
  return /\b(?:quota|rate[- ]?limit|too many requests|usage[- ]limit|429|credits? exhausted)\b/i.test(
    text,
  );
}

export function createRemoteLaneEventRelay(
  config: RemoteLaneEventRelayConfig,
  transport: RemoteLaneEventRelayTransport = {
    append: appendRemoteAgentMailboxDelivery,
    claim: claimRemoteAgentMailboxDelivery,
    acknowledge: acknowledgeRemoteAgentMailboxDelivery,
  },
): RemoteLaneEventRelay {
  const now = config.now ?? (() => new Date());
  const sleep =
    config.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const publishRetries = Math.max(0, Math.floor(config.publishRetries ?? DEFAULT_PUBLISH_RETRIES));
  const retryDelayMs = Math.max(1, Math.floor(config.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS));
  const pollIntervalMs = Math.max(
    50,
    Math.floor(config.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS),
  );
  const handled = new Set<string>();
  const pendingAcks = new Map<
    string,
    { readonly deliveryId: string; readonly event: RemoteLaneEvent }
  >();

  const acknowledge = async (
    deliveryId: string,
    status: "handled" | "declined",
    summary: string,
  ): Promise<boolean> => {
    try {
      await transport.acknowledge(config.serverUrl, config.auth, deliveryId, {
        acknowledgement: {
          status,
          by: { id: config.parentId, kind: "agent" },
          summary,
          at: now().toISOString(),
          evidenceRefs: [],
          artifactRefs: [],
        },
      });
      return true;
    } catch {
      return false;
    }
  };

  const retryPendingAcks = async (): Promise<void> => {
    for (const [eventId, pending] of pendingAcks) {
      if (await acknowledge(pending.deliveryId, "handled", "Remote lane event handled.")) {
        pendingAcks.delete(eventId);
        handled.add(eventId);
      }
    }
  };

  const publish = async (event: RemoteLaneEvent): Promise<boolean> => {
    if (config.role !== "worker") return false;
    const normalized = parseRemoteLaneEvent(event);
    if (
      normalized === undefined ||
      normalized.workerId !== config.workerId ||
      normalized.parentId !== config.parentId
    ) {
      return false;
    }
    const input: JsonObject = {
      id: `remote-lane:${normalized.eventId}`,
      sessionId: config.mailboxSessionId,
      message: {
        id: normalized.eventId,
        from: { id: config.workerId, kind: "remote_agent" },
        to: { id: config.parentId, kind: "agent" },
        intent: "event",
        content: normalized as unknown as JsonValue,
        contentSummary: `Remote lane ${normalized.laneId} ${normalized.status}`,
        timestamp: normalized.at,
        metadata: { protocol: REMOTE_LANE_EVENT_PROTOCOL, parentId: config.parentId },
      } as unknown as JsonValue,
      requiresAck: true,
      metadata: {
        protocol: REMOTE_LANE_EVENT_PROTOCOL,
        parentId: config.parentId,
        workerId: config.workerId,
        eventId: normalized.eventId,
      },
    };
    for (let attempt = 0; attempt <= publishRetries; attempt += 1) {
      try {
        await transport.append(config.serverUrl, config.auth, config.mailboxSessionId, input);
        return true;
      } catch {
        if (attempt < publishRetries) await sleep(retryDelayMs * 2 ** attempt);
      }
    }
    return false;
  };

  const poll = async (): Promise<RemoteLaneEvent | undefined> => {
    if (config.role !== "parent") return undefined;
    await retryPendingAcks();
    if (pendingAcks.size > 0) return undefined;
    let delivery: AgentMailboxDelivery | undefined;
    try {
      delivery = await transport.claim(config.serverUrl, config.auth, config.mailboxSessionId, {
        claimer: { id: config.parentId, kind: "agent" },
        toId: config.parentId,
        intent: "event",
        availableOnly: true,
        metadata: { protocol: REMOTE_LANE_EVENT_PROTOCOL },
      });
    } catch {
      return undefined;
    }
    if (delivery === undefined) return undefined;
    const event = remoteLaneEventFromDelivery(delivery, config.parentId);
    if (event === undefined) {
      await acknowledge(delivery.id, "declined", "Not a valid remote lane event for this parent.");
      return undefined;
    }
    if (handled.has(event.eventId)) {
      await acknowledge(delivery.id, "handled", "Remote lane event already handled.");
      return undefined;
    }
    pendingAcks.set(event.eventId, { deliveryId: delivery.id, event });
    return event;
  };

  const consume = async (
    onEvent: (event: RemoteLaneEvent) => void | Promise<void>,
  ): Promise<RemoteLaneEvent | undefined> => {
    const event = await poll();
    if (event === undefined) return undefined;
    try {
      await onEvent(event);
    } catch {
      pendingAcks.delete(event.eventId);
      return undefined;
    }
    const pending = pendingAcks.get(event.eventId);
    if (
      pending !== undefined &&
      (await acknowledge(pending.deliveryId, "handled", "Remote lane event handled."))
    ) {
      pendingAcks.delete(event.eventId);
      handled.add(event.eventId);
    }
    return event;
  };

  const start = (
    onEvent: (event: RemoteLaneEvent) => void | Promise<void>,
  ): RemoteLaneEventRelayHandle => {
    if (config.role !== "parent") return { stop: () => undefined };
    let stopped = false;
    let running = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async (): Promise<void> => {
      if (stopped || running) return;
      running = true;
      try {
        for (;;) {
          const event = await consume(onEvent);
          if (event === undefined || stopped) break;
        }
      } finally {
        running = false;
        if (!stopped) {
          timer = setTimeout(() => {
            void tick();
          }, pollIntervalMs);
          timer.unref?.();
        }
      }
    };
    timer = setTimeout(() => {
      void tick();
    }, 0);
    timer.unref?.();
    return {
      stop: () => {
        stopped = true;
        if (timer !== undefined) clearTimeout(timer);
      },
    };
  };

  return { publish, poll, consume, start };
}

export function remoteLaneEventIdentityFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): { readonly parentId: string; readonly workerId: string } | undefined {
  const parentId = nonEmpty(env.OMEGA_REMOTE_LANE_PARENT_ID ?? env.OMEGA_AGENT_MAILBOX_PARENT_ID);
  if (parentId === undefined) return undefined;
  return {
    parentId,
    workerId:
      nonEmpty(env.OMEGA_REMOTE_LANE_WORKER_ID ?? env.OMEGA_AGENT_ID) ??
      `omega-chat-${process.pid}`,
  };
}

export function createRemoteLaneEventRelayFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  overrides: Partial<
    Pick<
      RemoteLaneEventRelayConfig,
      "role" | "now" | "sleep" | "publishRetries" | "retryDelayMs" | "pollIntervalMs"
    >
  > = {},
): RemoteLaneEventRelay | undefined {
  const serverUrl = nonEmpty(env.OMEGA_REMOTE_LANE_SERVER_URL ?? env.OMEGA_SERVER_URL);
  const mailboxSessionId = nonEmpty(
    env.OMEGA_REMOTE_LANE_MAILBOX_SESSION ?? env.OMEGA_AGENT_MAILBOX_SESSION,
  );
  const identity = remoteLaneEventIdentityFromEnv(env);
  if (serverUrl === undefined || mailboxSessionId === undefined || identity === undefined)
    return undefined;
  const token = nonEmpty(
    env.OMEGA_REMOTE_LANE_SERVER_TOKEN ??
      env.OMEGA_SERVER_TOKEN ??
      env.OMEGA_SERVER_API_KEY ??
      env.OMEGA_ACCOUNT_TOKEN,
  );
  const role =
    overrides.role ?? (nonEmpty(env.OMEGA_REMOTE_LANE_ROLE) === "worker" ? "worker" : "parent");
  return createRemoteLaneEventRelay({
    serverUrl: serverUrl.replace(/\/+$/u, ""),
    auth: {
      enabled: token !== undefined,
      headers: token === undefined ? {} : { authorization: `Bearer ${token}` },
    },
    mailboxSessionId,
    parentId: identity.parentId,
    workerId: identity.workerId,
    role,
    ...(overrides.now !== undefined ? { now: overrides.now } : {}),
    ...(overrides.sleep !== undefined ? { sleep: overrides.sleep } : {}),
    ...(overrides.publishRetries !== undefined ? { publishRetries: overrides.publishRetries } : {}),
    ...(overrides.retryDelayMs !== undefined ? { retryDelayMs: overrides.retryDelayMs } : {}),
    ...(overrides.pollIntervalMs !== undefined ? { pollIntervalMs: overrides.pollIntervalMs } : {}),
  });
}

function remoteLaneEventFromDelivery(
  delivery: AgentMailboxDelivery,
  parentId: string,
): RemoteLaneEvent | undefined {
  if (delivery.message.intent !== "event" || delivery.message.to.id !== parentId) return undefined;
  const event = parseRemoteLaneEvent(delivery.message.content);
  return event !== undefined &&
    event.parentId === parentId &&
    event.workerId === delivery.message.from.id
    ? event
    : undefined;
}

function parseRemoteLaneEvent(value: unknown): RemoteLaneEvent | undefined {
  if (!isRecord(value) || value.protocol !== REMOTE_LANE_EVENT_PROTOCOL) return undefined;
  const eventId = boundedString(value.eventId);
  const parentId = boundedString(value.parentId);
  const workerId = boundedString(value.workerId);
  const laneId = boundedString(value.laneId);
  const task = typeof value.task === "string" ? taskPreview(value.task) : undefined;
  const at = boundedString(value.at);
  const status = value.status;
  if (
    eventId === undefined ||
    parentId === undefined ||
    workerId === undefined ||
    laneId === undefined ||
    task === undefined ||
    at === undefined ||
    (status !== "done" && status !== "failed" && status !== "quota-stalled")
  ) {
    return undefined;
  }
  return {
    protocol: REMOTE_LANE_EVENT_PROTOCOL,
    eventId,
    parentId,
    workerId,
    laneId,
    status,
    task,
    at,
  };
}

function boundedString(value: unknown, pattern?: RegExp): string | undefined {
  if (typeof value !== "string") return undefined;
  const safe = sanitizeExternalTerminalText(value).trim();
  if (
    safe.length === 0 ||
    safe.length > MAX_EVENT_TEXT ||
    (pattern !== undefined && !pattern.test(safe))
  )
    return undefined;
  return safe;
}

function taskPreview(task: string): string {
  return safeOneLine(task).slice(0, MAX_TASK_PREVIEW);
}

function safeOneLine(value: string): string {
  return sanitizeExternalTerminalText(value)
    .replace(/[\r\n]+/gu, " ")
    .replace(/ {2,}/gu, " ")
    .trim();
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed.length === 0 ? undefined : trimmed;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
