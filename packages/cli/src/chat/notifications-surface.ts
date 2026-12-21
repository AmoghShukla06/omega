import { slashToken, type ChatSlashCommand } from "../chat-slash-registry.js";
import {
  buildMessagingHandoffPath,
  type ChatMessagingHandoffPath
} from "./connection-surface.js";
import {
  buildWorkflowCockpitSummary,
  type ChatWorkflowCockpitSummary
} from "./workflow-cockpit-summary.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";
import type { ChatCommandIo } from "./types.js";
import { writeOut } from "./utils.js";
import {
  fileNotifySettingsStore,
  type NotifySettings,
  type NotifySettingsStore
} from "./notify-sinks.js";
import { NOTIFY_EVENT_KINDS, type NotifyEventKind } from "./tui/notify-policy.js";

const CHAT_NOTIFICATIONS_STATUS_PROTOCOL = "omega-chat-notifications-status/v0";
const CHAT_NOTIFICATIONS_LOCAL_SNAPSHOT_PROTOCOL = "omega-chat-notifications-local-snapshot/v0";
const CHAT_NOTIFICATIONS_SETTINGS_PROTOCOL = "omega-chat-notifications-settings/v1";
const NOTIFICATION_ALIASES = ["/notify-status", "/presence"] as const;

export type ChatNotificationSurfaceId =
  | "local-terminal-presence"
  | "background-task-notifications"
  | "realtime-notification-receipt"
  | "external-messaging-notifications"
  | "release-handoff-notifications";

export type ChatNotificationSurfaceStatus =
  | "active"
  | "attention"
  | "available"
  | "next-action"
  | "quiet"
  | "setup-required";

export type ChatNotificationConnectionState =
  | "connected"
  | "disconnected"
  | "next-action";

export type ChatNotificationBackgroundTaskStatus =
  | "running"
  | "waiting"
  | "done"
  | "failed"
  | "stale"
  | "cancelled";

export interface ChatNotificationBackgroundTask {
  readonly id: string;
  readonly target: string;
  readonly task: string;
  readonly status: ChatNotificationBackgroundTaskStatus;
  readonly artifact?: { readonly id: string };
  readonly error?: string;
}

export interface NotificationsSlashCommandInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly sessionId?: string;
  readonly projectId?: string;
  readonly isTty?: boolean;
  readonly usingReadline?: boolean;
  readonly localSnapshot?: ChatNotificationsLocalSnapshot;
  readonly getBackgroundTasks?: () => readonly ChatNotificationBackgroundTask[];
  readonly getLastWorkflowReceipt?: () => ChatWorkflowTurnReceipt | undefined;
  /**
   * W2-15 — the durable per-event toggle + sink settings store. Defaults to the real file store
   * (`~/.omega/notify-settings.json`); tests inject the memory store.
   */
  readonly notifySettingsStore?: NotifySettingsStore;
}

export interface ChatNotificationsLocalSnapshot {
  readonly protocol: typeof CHAT_NOTIFICATIONS_LOCAL_SNAPSHOT_PROTOCOL;
  readonly status: "local-only";
  readonly checksRun: false;
  readonly session: {
    readonly id: string;
    readonly projectId: string;
  };
  readonly terminal: {
    readonly isTty: boolean;
    readonly usingReadline: boolean;
  };
  readonly realtime: {
    readonly attached: boolean;
    readonly sessionId?: string;
    readonly serverUrl?: string;
  };
  readonly backgroundTasks: {
    readonly total: number;
    readonly running: number;
    readonly done: number;
    readonly failed: number;
    readonly stale: number;
    readonly cancelled: number;
    readonly attention: number;
  };
  readonly setup?: ChatNotificationsSetupPolicySnapshot;
  readonly commands: {
    readonly status: "/status --json";
    readonly tasks: "/tasks --json";
    readonly copyContext: "/copy-context --json";
    readonly channels: "/channels --json";
    readonly release: "/release --json";
    readonly handoff: "/handoff --json";
    readonly sessions: "/sessions --json";
    readonly realtimeNotifications: "/realtime notifications --once --json";
  };
  readonly safety: {
    readonly commandOnly: true;
    readonly runsCommands: false;
    readonly runsShell: false;
    readonly opensBrowser: false;
    readonly startsOAuth: false;
    readonly readsSecrets: false;
    readonly liveNetwork: false;
    readonly writes: false;
    readonly deliversNotifications: false;
    readonly probesExternalMessaging: false;
    readonly modelTurn: false;
  };
}

export interface ChatNotificationsSetupPolicySnapshot {
  readonly configured: boolean;
  readonly completed: boolean;
  readonly realtimePolicy?: string;
  readonly notificationPolicy?: string;
  readonly smokePreference?: string;
}

/**
 * W2-15 — the delivery posture: per-event toggles (defaults applied, so every kind is present),
 * the argv hook, and the Telegram sink state. Read-only here; changed via the settings verbs.
 */
export interface ChatNotificationsDeliverySnapshot {
  readonly events: Readonly<Record<NotifyEventKind, boolean>>;
  readonly notifyCommand?: readonly string[];
  readonly telegram: {
    readonly configured: boolean;
    readonly chatId?: string;
    /** Whether TELEGRAM_BOT_TOKEN is present in this process env — sends need it. */
    readonly tokenPresent: boolean;
  };
  readonly store: { readonly persistent: boolean };
}

/** Expand stored settings into the full delivery snapshot (every event kind present). Pure. */
export function buildNotificationsDeliverySnapshot(
  settings: NotifySettings,
  options: { readonly persistent: boolean; readonly tokenPresent: boolean }
): ChatNotificationsDeliverySnapshot {
  const events = Object.fromEntries(
    NOTIFY_EVENT_KINDS.map((kind) => [kind, settings.events[kind] !== false])
  ) as Record<NotifyEventKind, boolean>;
  return {
    events,
    ...(settings.notifyCommand !== undefined ? { notifyCommand: settings.notifyCommand } : {}),
    telegram: {
      configured: settings.telegramChatId !== undefined,
      ...(settings.telegramChatId !== undefined ? { chatId: settings.telegramChatId } : {}),
      tokenPresent: options.tokenPresent
    },
    store: { persistent: options.persistent }
  };
}

export interface ChatNotificationTaskCounts {
  readonly total: number;
  readonly running: number;
  readonly done: number;
  readonly failed: number;
  readonly stale: number;
  readonly cancelled: number;
  readonly attention: number;
}

export interface ChatNotificationStatusRow {
  readonly id: ChatNotificationSurfaceId;
  readonly label: string;
  readonly status: ChatNotificationSurfaceStatus;
  readonly connectionState: ChatNotificationConnectionState;
  readonly available: boolean;
  readonly attention: boolean;
  readonly detail: string;
  readonly commands: readonly string[];
  readonly nextSafeCommand: string;
  readonly nextSafeReason: string;
  readonly executesInReceipt: false;
  readonly counts?: ChatNotificationTaskCounts;
}

export interface ChatNotificationStatusCheck {
  readonly id: ChatNotificationSurfaceId;
  readonly label: string;
  readonly status: ChatNotificationSurfaceStatus;
  readonly connectionState: ChatNotificationConnectionState;
  readonly available: boolean;
  readonly attention: boolean;
  readonly check: "static-local" | "in-memory-background-snapshot";
  readonly nextSafeCommand: string;
  readonly executesInReceipt: false;
}

export interface ChatNotificationNextAction {
  readonly id: ChatNotificationSurfaceId;
  readonly label: string;
  readonly command: string;
  readonly reason: string;
  readonly executesInReceipt: false;
}

export interface ChatNotificationsStatusReceipt {
  readonly protocol: typeof CHAT_NOTIFICATIONS_STATUS_PROTOCOL;
  readonly command: "/notifications";
  readonly aliases: typeof NOTIFICATION_ALIASES;
  readonly source: "chat-notifications-surface";
  readonly invokedAs: string;
  readonly status: "ready" | "attention";
  readonly localSnapshot?: ChatNotificationsLocalSnapshot;
  readonly summary: {
    readonly surfaces: number;
    readonly available: number;
    readonly setupRequired: number;
    readonly attention: number;
    readonly checksRun: false;
    readonly localOnly: true;
    readonly backgroundTasks: ChatNotificationTaskCounts;
    readonly terminal: {
      readonly sessionId?: string;
      readonly projectId?: string;
      readonly tty: boolean;
      readonly readline: boolean;
    };
    readonly connectionStates: {
      readonly connected: number;
      readonly disconnected: number;
      readonly nextAction: number;
    };
    readonly setupPolicy?: ChatNotificationsSetupPolicySnapshot;
  };
  readonly rows: readonly ChatNotificationStatusRow[];
  readonly checks: readonly ChatNotificationStatusCheck[];
  readonly nextActions: readonly ChatNotificationNextAction[];
  /** W2-15 — per-event toggles + argv hook + Telegram sink state (read-only in this receipt). */
  readonly delivery?: ChatNotificationsDeliverySnapshot;
  readonly messagingHandoff: ChatMessagingHandoffPath;
  readonly workflow?: ChatWorkflowCockpitSummary;
  readonly next: readonly string[];
  readonly safety: {
    readonly receiptOnly: true;
    readonly commandOnly: true;
    readonly runsCommands: false;
    readonly runsShell: false;
    readonly writes: false;
    readonly startsServer: false;
    readonly opensBrowser: false;
    readonly startsOAuth: false;
    readonly readsSecrets: false;
    readonly liveNetwork: false;
    readonly modelTurn: false;
    readonly noModelTurn: true;
    readonly noNetwork: true;
    readonly noShell: true;
    readonly noWrites: true;
    readonly deliversNotifications: false;
    readonly probesExternalMessaging: false;
  };
}

type ParsedNotificationsCommand =
  | { readonly ok: true; readonly json: boolean; readonly action: "status" }
  | {
      readonly ok: true;
      readonly json: boolean;
      readonly action: "toggle";
      readonly enabled: boolean;
      readonly events: readonly NotifyEventKind[];
    }
  | {
      readonly ok: true;
      readonly json: boolean;
      readonly action: "set-command";
      /** null clears the hook. */
      readonly argv: readonly string[] | null;
    }
  | {
      readonly ok: true;
      readonly json: boolean;
      readonly action: "set-telegram";
      /** null clears the sink. */
      readonly chatId: string | null;
    };

interface InvalidNotificationsCommand {
  readonly ok: false;
  readonly json: boolean;
  readonly args: string;
}

export function createNotificationsSlashCommand<Ctx>(
  input: NotificationsSlashCommandInput
): ChatSlashCommand<Ctx> {
  return {
    name: "/notifications",
    aliases: NOTIFICATION_ALIASES,
    summary: "show notification status and set per-event delivery: on/off toggles, an argv hook, a Telegram sink",
    acceptsArgs: true,
    source: "builtin",
    run: (line) => {
      const parsed = parseNotificationsCommand(input, line);
      if (!parsed.ok) {
        writeOut(input.io, formatNotificationsArgumentError(line, slashToken(line), parsed.args, parsed.json));
        return;
      }
      // W2-15 — lazily bind the durable settings store: the injected one (tests), else the real file.
      const store = input.notifySettingsStore ?? fileNotifySettingsStore();
      const env = input.io.env ?? process.env;
      const tokenPresent = (env.TELEGRAM_BOT_TOKEN ?? "").trim().length > 0;
      if (parsed.action !== "status") {
        const receipt = applyNotificationsSettingsChange(parsed, store, tokenPresent);
        writeOut(input.io, formatChatNotificationsSettingsReceipt(receipt, parsed.json));
        return;
      }
      const receipt = buildChatNotificationsStatusReceipt({
        invokedAs: slashToken(line) || "/notifications",
        ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
        ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
        ...(input.isTty !== undefined ? { isTty: input.isTty } : {}),
        ...(input.usingReadline !== undefined ? { usingReadline: input.usingReadline } : {}),
        ...(input.localSnapshot !== undefined ? { localSnapshot: input.localSnapshot } : {}),
        ...(input.getLastWorkflowReceipt !== undefined
          ? { workflow: buildWorkflowCockpitSummary(input.getLastWorkflowReceipt()) }
          : {}),
        delivery: buildNotificationsDeliverySnapshot(store.load(), { persistent: store.persistent, tokenPresent }),
        backgroundTasks: input.getBackgroundTasks?.() ?? []
      });
      writeOut(input.io, formatChatNotificationsStatusReceipt(receipt, parsed.json));
    }
  };
}

/** W2-15 — a settings change receipt: what changed, whether it landed on disk, and the full posture after. */
export interface ChatNotificationsSettingsReceipt {
  readonly protocol: typeof CHAT_NOTIFICATIONS_SETTINGS_PROTOCOL;
  readonly command: "/notifications";
  readonly action: "toggle" | "set-command" | "set-telegram";
  readonly change:
    | { readonly kind: "toggle"; readonly enabled: boolean; readonly events: readonly NotifyEventKind[] }
    | { readonly kind: "set-command"; readonly argv: readonly string[] | null }
    | { readonly kind: "set-telegram"; readonly chatId: string | null };
  /** True only when the store is durable AND this write actually landed. */
  readonly persisted: boolean;
  /** False when the file store's write failed — the change then applied to NOTHING. */
  readonly applied: boolean;
  readonly delivery: ChatNotificationsDeliverySnapshot;
  readonly safety: {
    readonly writesSettingsFileOnly: true;
    readonly runsCommands: false;
    readonly runsShell: false;
    readonly liveNetwork: false;
    readonly deliversNotifications: false;
    readonly modelTurn: false;
  };
}

function applyNotificationsSettingsChange(
  parsed: Exclude<ParsedNotificationsCommand, { action: "status" }>,
  store: NotifySettingsStore,
  tokenPresent: boolean
): ChatNotificationsSettingsReceipt {
  const saved =
    parsed.action === "toggle"
      ? store.save({ events: Object.fromEntries(parsed.events.map((kind) => [kind, parsed.enabled])) })
      : parsed.action === "set-command"
        ? store.save({ notifyCommand: parsed.argv })
        : store.save({ telegramChatId: parsed.chatId });
  return {
    protocol: CHAT_NOTIFICATIONS_SETTINGS_PROTOCOL,
    command: "/notifications",
    action: parsed.action,
    change:
      parsed.action === "toggle"
        ? { kind: "toggle", enabled: parsed.enabled, events: parsed.events }
        : parsed.action === "set-command"
          ? { kind: "set-command", argv: parsed.argv }
          : { kind: "set-telegram", chatId: parsed.chatId },
    persisted: saved && store.persistent,
    applied: saved,
    delivery: buildNotificationsDeliverySnapshot(store.load(), { persistent: store.persistent, tokenPresent }),
    safety: {
      writesSettingsFileOnly: true,
      runsCommands: false,
      runsShell: false,
      liveNetwork: false,
      deliversNotifications: false,
      modelTurn: false
    }
  };
}

export function formatChatNotificationsSettingsReceipt(
  receipt: ChatNotificationsSettingsReceipt,
  json: boolean
): string {
  if (json) {
    return `${JSON.stringify({ notificationsSettings: receipt })}\n`;
  }
  // "(saved)" is keyed on the REAL write outcome; a failed file write applied to nothing.
  if (!receipt.applied) {
    return [
      "",
      "  Nothing changed — the notification settings file could not be written.",
      "  Check that your home directory is writable, then retry.",
      ""
    ].join("\n");
  }
  const durability = receipt.persisted ? " (saved)" : " (this session only)";
  const lines: string[] = [""];
  if (receipt.change.kind === "toggle") {
    const state = receipt.change.enabled ? "on" : "off";
    lines.push(`  ✓ notifications: ${receipt.change.events.join(", ")} → ${state}${durability}`);
  } else if (receipt.change.kind === "set-command") {
    lines.push(
      receipt.change.argv === null
        ? `  ✓ notify command cleared${durability}`
        : `  ✓ notify command set: ${receipt.change.argv.join(" ")}${durability}`
    );
    if (receipt.change.argv !== null) {
      lines.push("    It runs on every delivered notification, with a JSON payload as its final argument.");
    }
  } else {
    lines.push(
      receipt.change.chatId === null
        ? `  ✓ Telegram notifications off${durability}`
        : `  ✓ Telegram notifications → chat ${receipt.change.chatId}${durability}`
    );
    if (receipt.change.chatId !== null) {
      lines.push(
        receipt.delivery.telegram.tokenPresent
          ? "    TELEGRAM_BOT_TOKEN found — messages send from this machine when notifications fire."
          : "    Set TELEGRAM_BOT_TOKEN to actually send — nothing goes out without it."
      );
    }
  }
  lines.push("  Current toggles: " + formatDeliveryToggleLine(receipt.delivery), "");
  return lines.join("\n");
}

function formatDeliveryToggleLine(delivery: ChatNotificationsDeliverySnapshot): string {
  return NOTIFY_EVENT_KINDS.map((kind) => `${kind} ${delivery.events[kind] ? "on" : "off"}`).join(" · ");
}

export function buildChatNotificationsStatusReceipt(input: {
  readonly invokedAs?: string;
  readonly sessionId?: string;
  readonly projectId?: string;
  readonly isTty?: boolean;
  readonly usingReadline?: boolean;
  readonly localSnapshot?: ChatNotificationsLocalSnapshot;
  readonly backgroundTasks?: readonly ChatNotificationBackgroundTask[];
  readonly workflow?: ChatWorkflowCockpitSummary;
  readonly delivery?: ChatNotificationsDeliverySnapshot;
} = {}): ChatNotificationsStatusReceipt {
  const backgroundTasks = input.backgroundTasks ?? [];
  const counts = countBackgroundTasks(backgroundTasks);
  const setupPolicy = input.localSnapshot?.setup;
  const messagingHandoff = buildMessagingHandoffPath();
  const rows = buildRows({
    counts,
    ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
    ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
    isTty: input.isTty === true,
    usingReadline: input.usingReadline === true,
    ...(setupPolicy !== undefined ? { setupPolicy } : {})
  });
  const checks = rows.map((row): ChatNotificationStatusCheck => ({
    id: row.id,
    label: row.label,
    status: row.status,
    connectionState: row.connectionState,
    available: row.available,
    attention: row.attention,
    check: row.id === "background-task-notifications" ? "in-memory-background-snapshot" : "static-local",
    nextSafeCommand: row.nextSafeCommand,
    executesInReceipt: false
  }));
  const nextActions = rows.map((row): ChatNotificationNextAction => ({
    id: row.id,
    label: row.label,
    command: row.nextSafeCommand,
    reason: row.nextSafeReason,
    executesInReceipt: false
  }));

  return {
    protocol: CHAT_NOTIFICATIONS_STATUS_PROTOCOL,
    command: "/notifications",
    aliases: NOTIFICATION_ALIASES,
    source: "chat-notifications-surface",
    invokedAs: input.invokedAs ?? "/notifications",
    status: rows.some((row) => row.attention) ? "attention" : "ready",
    ...(input.localSnapshot !== undefined ? { localSnapshot: input.localSnapshot } : {}),
    summary: {
      surfaces: rows.length,
      available: rows.filter((row) => row.available).length,
      setupRequired: rows.filter((row) => row.status === "setup-required").length,
      attention: rows.filter((row) => row.attention).length,
      checksRun: false,
      localOnly: true,
      backgroundTasks: counts,
      terminal: {
        ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
        ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
        tty: input.isTty === true,
        readline: input.usingReadline === true
      },
      connectionStates: {
        connected: rows.filter((row) => row.connectionState === "connected").length,
        disconnected: rows.filter((row) => row.connectionState === "disconnected").length,
        nextAction: rows.filter((row) => row.connectionState === "next-action").length
      },
      ...(setupPolicy !== undefined ? { setupPolicy } : {})
    },
    rows,
    checks,
    nextActions,
    ...(input.delivery !== undefined ? { delivery: input.delivery } : {}),
    messagingHandoff,
    ...(input.workflow !== undefined ? { workflow: input.workflow } : {}),
    next: dedupeCommands([
      "/status --json",
      "/tasks --json",
      "/realtime notifications --once --json",
      ...messagingHandoff.localNextCommands,
      "/release --json",
      "/sessions --json"
    ]),
    safety: {
      receiptOnly: true,
      commandOnly: true,
      runsCommands: false,
      runsShell: false,
      writes: false,
      startsServer: false,
      opensBrowser: false,
      startsOAuth: false,
      readsSecrets: false,
      liveNetwork: false,
      modelTurn: false,
      noModelTurn: true,
      noNetwork: true,
      noShell: true,
      noWrites: true,
      deliversNotifications: false,
      probesExternalMessaging: false
    }
  };
}

export function formatChatNotificationsStatusReceipt(
  receipt: ChatNotificationsStatusReceipt,
  json: boolean
): string {
  if (json) {
    return `${JSON.stringify({ notifications: receipt })}\n`;
  }
  // Human view: where updates show up + the one thing that needs attention. Protocol/boundary/audit
  // internals stay in --json only.
  const tasks = receipt.summary.backgroundTasks;
  const taskLine = tasks.attention > 0
    ? `Background tasks: ${tasks.failed} failed, ${tasks.stale} stalled — review them with /tasks`
    : tasks.running > 0
      ? `Background tasks: ${tasks.running} running — /tasks shows progress`
      : tasks.total === 0
        ? "Background tasks: none yet — updates will appear here when Omega works in the background"
        : "Background tasks: all finished — /tasks shows results";
  const delivery = receipt.delivery;
  // W2-15 — the delivery posture, when the caller provided it: per-event toggles + hook + Telegram.
  const deliveryLines = delivery === undefined ? [] : [
    `    Events: ${formatDeliveryToggleLine(delivery)} — /notifications on|off <event> changes one`,
    delivery.notifyCommand !== undefined
      ? `    Hook: ${delivery.notifyCommand.join(" ")} — runs per delivered notification with a JSON payload`
      : "    Hook: none — /notifications command <program …> runs one per delivered notification",
    delivery.telegram.configured
      ? `    Telegram: chat ${delivery.telegram.chatId ?? ""}${delivery.telegram.tokenPresent ? "" : " — set TELEGRAM_BOT_TOKEN or nothing sends"}`
      : "    Telegram: off — /notifications telegram <chat-id> (needs TELEGRAM_BOT_TOKEN to send)"
  ];
  const externalLine = delivery?.telegram.configured === true
    ? "    Phone / email / other apps: Telegram is set up (above). Omega can also prepare a message for you to paste yourself (/copy-context)."
    : "    Phone / email / other apps: not set up. Omega can prepare a message for you to paste yourself (/copy-context).";
  return [
    "",
    "  Notifications",
    "    This terminal: on — updates appear right here in the chat",
    `    ${taskLine}`,
    ...deliveryLines,
    externalLine,
    "    Nothing was sent by this command. Details: /notifications --json",
    ""
  ].join("\n");
}

function buildRows(input: {
  readonly counts: ChatNotificationTaskCounts;
  readonly sessionId?: string;
  readonly projectId?: string;
  readonly isTty: boolean;
  readonly usingReadline: boolean;
  readonly setupPolicy?: ChatNotificationsSetupPolicySnapshot;
}): readonly ChatNotificationStatusRow[] {
  const background = backgroundTaskRow(input.counts);
  const realtimeReceipt = realtimeNotificationReceiptRow(input.setupPolicy);
  const externalMessaging = externalMessagingNotificationsRow(input.setupPolicy);
  return [
    {
      id: "local-terminal-presence",
      label: "Local terminal presence",
      status: "active",
      connectionState: "connected",
      available: true,
      attention: false,
      detail: `current chat process is attached locally${input.isTty ? " with a TTY" : ""}${input.usingReadline ? " and readline input" : ""}`,
      commands: ["/status --json", "/terminal-setup --json", "/channels --json"],
      nextSafeCommand: "/status --json",
      nextSafeReason: "Inspect the current terminal session without starting a model turn.",
      executesInReceipt: false
    },
    background,
    realtimeReceipt,
    externalMessaging,
    {
      id: "release-handoff-notifications",
      label: "Release and handoff notifications",
      status: "available",
      connectionState: "connected",
      available: true,
      attention: false,
      detail: "release, release notes, handoff, and session continuation receipts are local command-only routes",
      commands: ["/release --json", "/release-notes --json", "/handoff --json", "/sessions --json"],
      nextSafeCommand: "/handoff --json",
      nextSafeReason: "Emit deterministic continuation context for another terminal or operator.",
      executesInReceipt: false
    }
  ];
}

function realtimeNotificationReceiptRow(setup: ChatNotificationsSetupPolicySnapshot | undefined): ChatNotificationStatusRow {
  const configured = setup?.notificationPolicy !== undefined || setup?.realtimePolicy !== undefined;
  return {
    id: "realtime-notification-receipt",
    label: "Realtime notification receipt",
    status: configured ? "available" : "next-action",
    connectionState: "next-action",
    available: true,
    attention: false,
    detail: configured
      ? `one-shot notification receipt is configured by setup policy: realtime=${setup?.realtimePolicy ?? "not-set"}; notifications=${setup?.notificationPolicy ?? "not-set"}`
      : "one-shot notification receipt is available; no watcher, external delivery, network probe, or delivery runs from /notifications",
    commands: ["/realtime notifications --once --json", "/realtime --json", "/notifications --json"],
    nextSafeCommand: "/realtime notifications --once --json",
    nextSafeReason: "Run the one-shot notification receipt explicitly when you want to check notification routing.",
    executesInReceipt: false
  };
}

function externalMessagingNotificationsRow(setup: ChatNotificationsSetupPolicySnapshot | undefined): ChatNotificationStatusRow {
  if (setup?.notificationPolicy !== undefined || setup?.realtimePolicy !== undefined) {
    return {
      id: "external-messaging-notifications",
      label: "External messaging notifications",
      status: "available",
      connectionState: "next-action",
      available: true,
      attention: false,
      detail: `setup policy configured: realtime=${setup.realtimePolicy ?? "not-set"}; notifications=${setup.notificationPolicy ?? "not-set"}; this receipt delivered nothing`,
      commands: [...buildMessagingHandoffPath().localNextCommands, "/realtime notifications --once --json"],
      nextSafeCommand: "/realtime notifications --once --json",
      nextSafeReason: "Run a one-shot local notification receipt before any persistent watcher or external messaging setup.",
      executesInReceipt: false
    };
  }
  return {
    id: "external-messaging-notifications",
    label: "External messaging notifications",
    status: "next-action",
    connectionState: "next-action",
    available: true,
    attention: false,
    detail: "messaging notifications are not probed or delivered here; manual paste handoff is available now",
    commands: buildMessagingHandoffPath().localNextCommands,
    nextSafeCommand: "/copy-context --json",
    nextSafeReason: "Package the current chat context for manual paste into an external conversation without delivering notifications or probing external messaging.",
    executesInReceipt: false
  };
}

function backgroundTaskRow(counts: ChatNotificationTaskCounts): ChatNotificationStatusRow {
  if (counts.attention > 0) {
    return {
      id: "background-task-notifications",
      label: "Background task notifications",
      status: "attention",
      connectionState: "next-action",
      available: true,
      attention: true,
      detail: `${counts.failed} failed and ${counts.stale} stale task(s) need operator review`,
      commands: ["/tasks --json", "/ps --json", "/task <id> --json", "/cancel-task <id> --json"],
      nextSafeCommand: "/tasks --json",
      nextSafeReason: "Inspect background task artifacts before cancelling, resuming, or merging anything.",
      executesInReceipt: false,
      counts
    };
  }
  if (counts.running > 0) {
    return {
      id: "background-task-notifications",
      label: "Background task notifications",
      status: "active",
      connectionState: "connected",
      available: true,
      attention: false,
      detail: `${counts.running} background task(s) running; this receipt does not poll or wait`,
      commands: ["/tasks --json", "/ps --json", "/task <id> --json"],
      nextSafeCommand: "/tasks --json",
      nextSafeReason: "Inspect current background lanes from local in-memory state.",
      executesInReceipt: false,
      counts
    };
  }
  return {
    id: "background-task-notifications",
    label: "Background task notifications",
    status: "quiet",
    connectionState: "connected",
    available: true,
    attention: false,
    detail: counts.total === 0 ? "no background tasks in this session" : "no background task currently needs attention",
    commands: ["/tasks --json", "/background researcher <task> --json", "/agents --json"],
    nextSafeCommand: "/tasks --json",
    nextSafeReason: "Inspect the local background lane inventory.",
    executesInReceipt: false,
    counts
  };
}

function countBackgroundTasks(tasks: readonly ChatNotificationBackgroundTask[]): ChatNotificationTaskCounts {
  const counts = {
    total: tasks.length,
    running: 0,
    done: 0,
    failed: 0,
    stale: 0,
    cancelled: 0,
    attention: 0
  };
  for (const task of tasks) {
    counts[task.status === "waiting" ? "running" : task.status] += 1;
  }
  counts.attention = counts.failed + counts.stale;
  return counts;
}

function parseNotificationsCommand(
  input: Pick<NotificationsSlashCommandInput, "json">,
  line: string
): ParsedNotificationsCommand | InvalidNotificationsCommand {
  const args = line.trim().split(/\s+/).slice(1);
  const json = input.json || args.includes("--json");
  const verbs = args.filter((arg) => arg !== "--json");
  if (verbs.length === 0) {
    return { ok: true, json, action: "status" };
  }
  const verb = (verbs[0] ?? "").toLowerCase();
  if ((verb === "on" || verb === "off") && verbs.length === 2) {
    const target = (verbs[1] ?? "").toLowerCase();
    const events = target === "all"
      ? [...NOTIFY_EVENT_KINDS]
      : (NOTIFY_EVENT_KINDS as readonly string[]).includes(target)
        ? [target as NotifyEventKind]
        : undefined;
    if (events !== undefined) {
      return { ok: true, json, action: "toggle", enabled: verb === "on", events };
    }
    return { ok: false, json, args: args.join(" ") };
  }
  if (verb === "command" && verbs.length >= 2) {
    // The hook argv is taken VERBATIM after the verb (a hook's own `--json` flag must survive),
    // so `--json` only means machine output when it appears before/without a verb.
    const rest = args.slice(args.findIndex((arg) => arg.toLowerCase() === "command") + 1);
    if (rest.length === 1 && (rest[0] ?? "").toLowerCase() === "off") {
      return { ok: true, json: input.json, action: "set-command", argv: null };
    }
    return { ok: true, json: input.json, action: "set-command", argv: rest };
  }
  if (verb === "telegram" && verbs.length === 2) {
    const target = verbs[1] ?? "";
    if (target.toLowerCase() === "off") {
      return { ok: true, json, action: "set-telegram", chatId: null };
    }
    if (target.length > 0 && !/\s/.test(target)) {
      return { ok: true, json, action: "set-telegram", chatId: target };
    }
  }
  return { ok: false, json, args: args.join(" ") };
}

function formatNotificationsArgumentError(
  line: string,
  token: string,
  args: string,
  json: boolean
): string {
  const commandToken = token || "/notifications";
  const error = {
    protocol: "omega-chat-command-error/v0",
    input: line.trim(),
    token: commandToken,
    reason: "unexpected-arguments",
    args,
    valid: ["--json", "on <event>|all", "off <event>|all", "command <program …>|off", "telegram <chat-id>|off"],
    events: [...NOTIFY_EVENT_KINDS],
    examples: [
      `${commandToken} --json`,
      "/notifications",
      "/notifications off lane-settled",
      "/notifications command notify-send",
      "/notifications telegram 123456789"
    ],
    next: {
      help: "/help notifications",
      commandsJson: "/commands notifications --json"
    }
  };
  if (json) {
    return `${JSON.stringify({ commandError: error })}\n`;
  }
  return [
    "",
    `  Command not run: ${commandToken} didn't understand "${args}".`,
    `  Try: ${commandToken} · ${commandToken} on|off <event> · ${commandToken} command <program …> · ${commandToken} telegram <chat-id>`,
    `  Events: ${NOTIFY_EVENT_KINDS.join(", ")} (or "all")`,
    "  (add --json for machine-readable output) · /help notifications",
    ""
  ].join("\n");
}

function dedupeCommands(commands: readonly string[]): readonly string[] {
  return [...new Set(commands)];
}
