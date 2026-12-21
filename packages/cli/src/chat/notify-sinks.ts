import { stringifyTerminalSafeJson } from "./terminal-text-sanitizer.js";
/**
 * W2-15 — notification routing sinks. One concern: take a notify-worthy event, run it through the
 * pure policy (tui/notify-policy.ts) gated by durable per-event toggles, and fan the decision out
 * to the configured sinks:
 *
 *   1. the terminal (OSC-9 + title + bell — notify.ts, unchanged W1-04 behavior),
 *   2. an operator-configured `notifyCommand` argv hook — spawned per event with a JSON payload
 *      (`omega-notify-event/v1`) appended as its final argument,
 *   3. an optional Telegram send through the EXISTING gateway request builder
 *      (gateway/telegram-adapter.ts) — token from TELEGRAM_BOT_TOKEN (same env var the
 *      `omega gateway` command uses), chat id from the settings store.
 *
 * Settings live in `~/.omega/notify-settings.json` (OMEGA_HOME honored) and follow the wave-1
 * durable-store invariants: atomic 0600 tmp+rename writes, a corrupt file quarantined to
 * `*.corrupt-<ts>` (never silently overwritten), and `save` returns whether the write actually
 * landed so receipts key "(saved)" on the real outcome. Every sink is best-effort: a broken hook,
 * an unreachable Telegram API, or an unwritable disk must never break the session.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { connectHomeDir } from "../connect/store.js";
import { buildSendMessageRequest } from "@omega/gateway";
import {
  decideTurnNotification,
  NOTIFY_EVENT_KINDS,
  type NotifyEventKind,
  type NotifyEventToggles,
  type TuiNotifyDecision,
  type TuiNotifyEvent
} from "./tui/notify-policy.js";
import { notifyTerminal } from "./tui/notify.js";

export const NOTIFY_SETTINGS_PROTOCOL = "omega-notify-settings/v1";
export const NOTIFY_EVENT_PAYLOAD_PROTOCOL = "omega-notify-event/v1";

/** The persisted delivery settings (all optional — absence means defaults: every event ON, no sinks). */
export interface NotifySettings {
  /** Per-event on/off. Missing kinds are ON. */
  readonly events: NotifyEventToggles;
  /** Argv hook: `[program, ...args]`, spawned per routed event with the JSON payload appended. */
  readonly notifyCommand?: readonly string[];
  /** Telegram chat id (numeric id or @channelusername) — sends only when TELEGRAM_BOT_TOKEN is set. */
  readonly telegramChatId?: string;
}

/** A partial update. `null` clears a key; `undefined` leaves it untouched. Event toggles merge per kind. */
export interface NotifySettingsUpdate {
  readonly events?: NotifyEventToggles;
  readonly notifyCommand?: readonly string[] | null;
  readonly telegramChatId?: string | null;
}

export interface NotifySettingsStore {
  /** True when saves outlive this process (the file store). Receipts key "(saved)" on this + the save result. */
  readonly persistent: boolean;
  readonly load: () => NotifySettings;
  /** Returns whether the write actually LANDED (false on unwritable home / disk full). */
  readonly save: (update: NotifySettingsUpdate) => boolean;
}

/** The durable settings file, honoring `OMEGA_HOME` like the rest of the config system. */
export function notifySettingsFilePath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(connectHomeDir(env), "notify-settings.json");
}

const KNOWN_KINDS = new Set<string>(NOTIFY_EVENT_KINDS);

/**
 * Drop anything that is not a known setting with a valid value (unknown event kinds, non-boolean
 * toggles, an empty/whitespace argv, a chat id with whitespace). Pure; never throws.
 */
export function sanitizeNotifySettings(raw: unknown): NotifySettings {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return { events: {} };
  }
  const input = raw as Record<string, unknown>;
  const events: Partial<Record<NotifyEventKind, boolean>> = {};
  if (input.events !== null && typeof input.events === "object" && !Array.isArray(input.events)) {
    for (const [kind, value] of Object.entries(input.events as Record<string, unknown>)) {
      if (KNOWN_KINDS.has(kind) && typeof value === "boolean") {
        events[kind as NotifyEventKind] = value;
      }
    }
  }
  const out: { events: NotifyEventToggles; notifyCommand?: readonly string[]; telegramChatId?: string } = { events };
  if (
    Array.isArray(input.notifyCommand) &&
    input.notifyCommand.length > 0 &&
    input.notifyCommand.every((item): item is string => typeof item === "string" && item.trim().length > 0)
  ) {
    out.notifyCommand = [...(input.notifyCommand as string[])];
  }
  if (typeof input.telegramChatId === "string") {
    const chatId = input.telegramChatId.trim();
    if (chatId.length > 0 && !/\s/.test(chatId)) {
      out.telegramChatId = chatId;
    }
  }
  return out;
}

/**
 * The real store: a small owner-only JSON file with atomic writes. Missing file → defaults; a file
 * that does not parse is quarantined to `<file>.corrupt-<ts>` (evidence kept, never re-read) and
 * treated as defaults.
 */
export function fileNotifySettingsStore(filePath = notifySettingsFilePath()): NotifySettingsStore {
  // Raw on-disk object (not sanitized): unknown keys a newer binary wrote must survive a save.
  const readRaw = (): Record<string, unknown> => {
    if (!existsSync(filePath)) {
      return {};
    }
    try {
      const parsed = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // fall through to quarantine
    }
    try {
      renameSync(filePath, `${filePath}.corrupt-${Date.now()}`);
    } catch {
      // quarantine is best-effort; defaults still apply
    }
    return {};
  };
  return {
    persistent: true,
    load: () => sanitizeNotifySettings(readRaw()),
    save: (update) => {
      const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
      try {
        const raw = readRaw();
        const next = applyNotifySettingsUpdate(raw, update);
        mkdirSync(path.dirname(filePath), { recursive: true });
        // Atomic + owner-only: write the whole document to a tmp file, then rename over the target —
        // a crash mid-write can never leave a half-written settings file behind.
        writeFileSync(tmpPath, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
        renameSync(tmpPath, filePath);
        return true;
      } catch {
        try { rmSync(tmpPath, { force: true }); } catch { /* best-effort tmp cleanup */ }
        return false;
      }
    }
  };
}

/** Session-only store (tests / bare contexts). `persistent: false` keeps receipts honest — no "(saved)". */
export function memoryNotifySettingsStore(initial: NotifySettings = { events: {} }): NotifySettingsStore {
  const sanitized = sanitizeNotifySettings(initial);
  let raw: Record<string, unknown> = {
    events: { ...sanitized.events },
    ...(sanitized.notifyCommand !== undefined ? { notifyCommand: [...sanitized.notifyCommand] } : {}),
    ...(sanitized.telegramChatId !== undefined ? { telegramChatId: sanitized.telegramChatId } : {})
  };
  return {
    persistent: false,
    load: () => sanitizeNotifySettings(raw),
    save: (update) => {
      raw = applyNotifySettingsUpdate(raw, update);
      return true;
    }
  };
}

/**
 * Merge an update into the raw on-disk document (pure): event toggles merge per kind (unknown kinds
 * a newer binary wrote round-trip untouched), `null` clears a sink key, unknown top-level keys are
 * preserved. The protocol marker is (re)stamped on every write.
 */
export function applyNotifySettingsUpdate(
  raw: Record<string, unknown>,
  update: NotifySettingsUpdate
): Record<string, unknown> {
  const rawEvents =
    raw.events !== null && typeof raw.events === "object" && !Array.isArray(raw.events)
      ? (raw.events as Record<string, unknown>)
      : {};
  const next: Record<string, unknown> = {
    ...raw,
    protocol: NOTIFY_SETTINGS_PROTOCOL,
    events: { ...rawEvents, ...(update.events ?? {}) }
  };
  if (update.notifyCommand !== undefined) {
    if (update.notifyCommand === null) {
      delete next.notifyCommand;
    } else {
      next.notifyCommand = [...update.notifyCommand];
    }
  }
  if (update.telegramChatId !== undefined) {
    if (update.telegramChatId === null) {
      delete next.telegramChatId;
    } else {
      next.telegramChatId = update.telegramChatId;
    }
  }
  return next;
}

/** The JSON document handed to the `notifyCommand` argv hook (its final argument). */
export interface NotifyEventPayload {
  readonly protocol: typeof NOTIFY_EVENT_PAYLOAD_PROTOCOL;
  readonly kind: NotifyEventKind;
  /** The exact sanitized one-line message the terminal sink shows. */
  readonly message: string;
  readonly title?: string;
  readonly bell: boolean;
  /** ISO-8601 timestamp of the routing moment. */
  readonly at: string;
  /** The full policy event, for hooks that want structure instead of copy. */
  readonly event: TuiNotifyEvent;
}

export function buildNotifyEventPayload(
  event: TuiNotifyEvent,
  decision: TuiNotifyDecision,
  at: Date
): NotifyEventPayload {
  return {
    protocol: NOTIFY_EVENT_PAYLOAD_PROTOCOL,
    kind: event.kind,
    message: decision.message,
    ...(decision.title !== undefined ? { title: decision.title } : {}),
    bell: decision.bell,
    at: at.toISOString(),
    event
  };
}

export interface NotifyDeliveryFailure {
  readonly sink: "telegram";
  readonly kind: NotifyEventKind;
  /** A single-line, bounded reason safe to put in the status line and stderr log. */
  readonly reason: string;
}

/** Stable human copy shared by the TUI status line and the line-mode diagnostic log. */
export function formatNotifyDeliveryFailure(failure: NotifyDeliveryFailure): string {
  return `Telegram notification failed for ${failure.kind}: ${failure.reason}`;
}

function boundedFailureReason(reason: string): string {
  const compact = reason.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();
  if (compact.length === 0) return "unknown error";
  return compact.length <= 160 ? compact : `${compact.slice(0, 157)}…`;
}

/** Default argv hook runner: detached fire-and-forget spawn; a missing/broken program never throws. */
export function spawnNotifyCommandHook(argv: readonly string[], payloadJson: string): void {
  const [command, ...args] = argv;
  if (command === undefined) {
    return;
  }
  const child = spawn(command, [...args, payloadJson], { stdio: "ignore", detached: true });
  child.on("error", () => undefined);
  child.unref();
}

interface TelegramNotificationResult {
  readonly ok: boolean;
  readonly reason?: string;
}

/** Send one notification text to a Telegram chat via the existing gateway request builder. Best-effort. */
async function sendTelegramNotificationResult(input: {
  readonly fetchImpl: typeof fetch;
  readonly token: string;
  readonly chatId: string;
  readonly text: string;
}): Promise<TelegramNotificationResult> {
  try {
    const { url, body } = buildSendMessageRequest(input.token, input.chatId, input.text);
    const res = await input.fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body)
    });
    const status = typeof res.status === "number" && res.status > 0 ? `HTTP ${res.status}` : undefined;
    let json: { ok?: boolean; description?: unknown };
    try {
      json = (await res.json()) as { ok?: boolean; description?: unknown };
    } catch {
      return { ok: false, reason: status ?? "invalid Telegram response" };
    }
    if (json.ok !== true) {
      const description = typeof json.description === "string" ? json.description : undefined;
      return { ok: false, reason: boundedFailureReason(description ?? status ?? "Telegram API rejected the message") };
    }
    if (res.ok === false) {
      return { ok: false, reason: boundedFailureReason(status ?? "Telegram API rejected the message") };
    }
    return { ok: true };
  } catch (error) {
    // The bot token is part of the request URL, so a transport error may quote it.
    const message = error instanceof Error ? error.message.split(input.token).join("<token>") : "";
    return { ok: false, reason: boundedFailureReason(message.trim().length > 0 ? message : "request failed") };
  }
}

/** Backward-compatible boolean helper for callers that only need delivery success. */
export async function sendTelegramNotification(input: {
  readonly fetchImpl: typeof fetch;
  readonly token: string;
  readonly chatId: string;
  readonly text: string;
}): Promise<boolean> {
  return (await sendTelegramNotificationResult(input)).ok;
}

export interface NotifyRouterDeps {
  /** Read the CURRENT settings — called per event so a mid-session toggle applies immediately. */
  readonly loadSettings: () => NotifySettings;
  /** Terminal sink. Default: notifyTerminal (stdout escape codes). */
  readonly writeTerminal?: (decision: TuiNotifyDecision) => void;
  /** Argv hook runner. Default: detached spawn. */
  readonly runHook?: (argv: readonly string[], payloadJson: string) => void;
  /** HTTP for the Telegram sink. Default: global fetch. */
  readonly fetchImpl?: typeof fetch;
  /** Env for TELEGRAM_BOT_TOKEN. Default: process.env. */
  readonly env?: NodeJS.ProcessEnv;
  /** Optional observer invoked whenever a notification is routed (e.g. declarative Notification hooks). */
  readonly onNotify?: (payload: NotifyEventPayload) => void;
  /** Optional observer for a failed external delivery; called once with a bounded reason. */
  readonly onDeliveryFailure?: (failure: NotifyDeliveryFailure) => void;
  readonly now?: () => Date;
}

/**
 * The one entry point callers use: decide (policy + toggles) and, when the decision stands, fan out
 * to every configured sink. Returns the decision so callers can keep their own bookkeeping (the
 * live controller's stale-title reset keys on `decision.title`).
 */
export function createNotifyRouter(deps: NotifyRouterDeps): (event: TuiNotifyEvent) => TuiNotifyDecision | undefined {
  const writeTerminal = deps.writeTerminal ?? ((decision: TuiNotifyDecision) => { notifyTerminal(decision); });
  const runHook = deps.runHook ?? spawnNotifyCommandHook;
  const env = deps.env ?? process.env;
  const now = deps.now ?? (() => new Date());
  const reportDeliveryFailure = (kind: NotifyEventKind, reason: string): void => {
    if (deps.onDeliveryFailure === undefined) return;
    try {
      deps.onDeliveryFailure({ sink: "telegram", kind, reason: boundedFailureReason(reason) });
    } catch {
      // Reporting a failed sink must not become a second failure in the session.
    }
  };
  return (event) => {
    let settings: NotifySettings;
    try {
      settings = deps.loadSettings();
    } catch {
      settings = { events: {} }; // an unreadable store must never mute OR break a session — defaults apply
    }
    const decision = decideTurnNotification(event, settings.events);
    if (decision === undefined) {
      return undefined;
    }
    try { writeTerminal(decision); } catch { /* a broken sink never breaks the session */ }
    const notifyCommand = settings.notifyCommand;
    const telegramChatId = settings.telegramChatId;
    if (notifyCommand !== undefined || telegramChatId !== undefined || deps.onNotify !== undefined) {
      const payload = buildNotifyEventPayload(event, decision, now());
      if (deps.onNotify !== undefined) {
        try { deps.onNotify(payload); } catch { /* best-effort */ }
      }
      if (notifyCommand !== undefined) {
        try { runHook(notifyCommand, event.kind === "approval" ? stringifyTerminalSafeJson(payload) : JSON.stringify(payload)); } catch { /* best-effort */ }
      }
      if (telegramChatId !== undefined) {
        const token = (env.TELEGRAM_BOT_TOKEN ?? "").trim();
        const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
        if (token.length === 0) {
          reportDeliveryFailure(event.kind, "TELEGRAM_BOT_TOKEN is not set");
        } else if (fetchImpl === undefined) {
          reportDeliveryFailure(event.kind, "fetch is unavailable");
        } else {
          void sendTelegramNotificationResult({ fetchImpl, token, chatId: telegramChatId, text: decision.message })
            .then((result) => {
              if (!result.ok) reportDeliveryFailure(event.kind, result.reason ?? "request failed");
            })
            .catch(() => reportDeliveryFailure(event.kind, "request failed"));
        }
      }
    }
    return decision;
  };
}
