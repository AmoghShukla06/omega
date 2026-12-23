import { slashToken, type ChatSlashCommand } from "../chat-slash-registry.js";
import type { ChatActiveTurnQueueMutationReceipt, ChatActiveTurnQueueSnapshot } from "./active-turn-command-queue.js";
import {
  emptyChatActiveTurnQueueSnapshot,
  formatChatActiveTurnQueueChip,
  formatChatActiveTurnQueueStatusChip
} from "./active-turn-command-queue.js";
import type { ChatCommandIo } from "./types.js";
import { writeOut } from "./utils.js";
import {
  buildWorkflowCockpitSummary,
  formatWorkflowCockpitSummary,
  type ChatWorkflowCockpitSummary
} from "./workflow-cockpit-summary.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

const COMMAND_ERROR_PROTOCOL = "omega-chat-command-error/v0";
const QUEUE_SURFACE_PROTOCOL = "omega-chat-queue-surface/v0";

export const QUEUE_ALIASES = ["/queued", "/turn-queue"] as const;
const QUEUE_INSPECT_COMMANDS = ["/queue --json", "/now --json", "/actions --json", "/status --json", "/activity --json"] as const;
const QUEUE_MANAGE_COMMANDS = ["/queue remove <id>", "/queue edit <id> <text>", "/queue move <id> <position>", "/queue clear"] as const;
const QUEUE_STOP_COMMANDS = ["/stop", "/cancel"] as const;
const QUEUE_NEXT_SAFE_ACTIONS = [
  { command: "/queue --json", detail: "inspect local queue" },
  { command: "/now --json", detail: "inspect active turn" },
  { command: "/status --json", detail: "inspect session state" },
  { command: "/activity --json", detail: "inspect loading or recovery state" },
  { command: "/queue clear", detail: "remove queued local follow-ups" },
  { command: "/stop or /cancel", detail: "abort active turn" }
] as const;
const QUEUE_RECOVERY_CARD_COMMANDS = {
  preview: "/retry --json",
  inspect: "/queue --json",
  clear: "/queue clear",
  replay: "/retry"
} as const;
const QUEUE_DRAIN_POLICY = {
  commandOnlySlash: "command-only slash entries drain only after the active turn settles",
  nextTurnInput: "prompt text, model-turn slash, workflow slash, and unknown slash stay queued for the next model turn",
  stopCancel: "/stop and /cancel abort the active turn immediately and are never queued"
} as const;
const QUEUE_RECOVERY_COMMANDS = [
  "/retry --json",
  "/retry",
  "/now --json",
  "/actions --json",
  "/status --json",
  "/activity --json",
  "/queue --json",
  "/queue clear"
] as const;

export interface QueueSlashCommandInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly compactIdle?: boolean;
  readonly getSnapshot?: () => ChatActiveTurnQueueSnapshot;
  readonly removeItem?: (id: number) => ChatActiveTurnQueueMutationReceipt;
  readonly editItem?: (id: number, text: string) => ChatActiveTurnQueueMutationReceipt;
  readonly moveItem?: (id: number, position: number) => ChatActiveTurnQueueMutationReceipt;
  readonly clearItems?: () => ChatActiveTurnQueueMutationReceipt;
  readonly getLastWorkflowReceipt?: () => ChatWorkflowTurnReceipt | undefined;
}

export interface ChatQueueSurfaceReceipt {
  readonly protocol: typeof QUEUE_SURFACE_PROTOCOL;
  readonly source: "chat-queue-surface";
  readonly status: ChatActiveTurnQueueSnapshot["status"] | ChatActiveTurnQueueMutationReceipt["status"];
  readonly summary: string;
  readonly statusChip: string;
  readonly queueChip: string;
  readonly chip: {
    readonly text: string;
    readonly tone: "active" | "queued" | "empty" | "blocked";
  };
  readonly language: {
    readonly active: string;
    readonly empty: string;
    readonly loading: string;
    readonly streaming: string;
    readonly retry: string;
    readonly blocked: string;
  };
  readonly guidance: {
    readonly activeTurn: string;
    readonly drainOrder: string;
    readonly recovery: string;
  };
  readonly nextSafeActions: typeof QUEUE_NEXT_SAFE_ACTIONS;
  readonly recoveryCard: {
    readonly title: "Queue recovery";
    readonly state: "active" | "queued" | "empty" | "blocked";
    readonly detail: string;
    readonly metadata: {
      readonly activeTurn: boolean;
      readonly queued: number;
      readonly afterTurnCommands: number;
      readonly nextTurnInputs: number;
      readonly loopCommands: number;
    };
    readonly commands: typeof QUEUE_RECOVERY_CARD_COMMANDS;
  };
  readonly drainPolicy: typeof QUEUE_DRAIN_POLICY;
  readonly commands: {
    readonly inspect: typeof QUEUE_INSPECT_COMMANDS;
    readonly manage: typeof QUEUE_MANAGE_COMMANDS;
    readonly stopCancel: typeof QUEUE_STOP_COMMANDS;
    readonly recovery: typeof QUEUE_RECOVERY_COMMANDS;
  };
  readonly workflow?: ChatWorkflowCockpitSummary;
  readonly safety: {
    readonly receiptOnly: true;
    readonly commandOnly: true;
    readonly runsCommands: false;
    readonly runsShell: false;
    readonly writes: false;
    readonly liveNetwork: false;
    readonly readsSecrets: false;
    readonly modelTurn: false;
  };
}

export function createQueueSlashCommand<Ctx>(
  input: QueueSlashCommandInput
): ChatSlashCommand<Ctx> {
  return {
    name: "/queue",
    aliases: QUEUE_ALIASES,
    summary: "show or manage active-turn queued commands and next-turn input — /queue [remove <id>|edit <id> <text>|move <id> <position>|clear] [--json]",
    acceptsArgs: true,
    source: "builtin",
    run: (line) => {
      const parsed = parseQueueArgs(line, input.json);
      if (!parsed.ok) {
        writeOut(input.io, formatQueueArgumentError(line, parsed.args, parsed.json));
        return;
      }
      const workflow = input.getLastWorkflowReceipt !== undefined
        ? buildWorkflowCockpitSummary(input.getLastWorkflowReceipt())
        : undefined;
      if (parsed.action === "remove") {
        const receipt = input.removeItem?.(parsed.id) ?? unavailableMutationReceipt("remove", parsed.id);
        writeOut(input.io, formatQueueMutationReceipt(receipt, parsed.json, workflow));
        return;
      }
      if (parsed.action === "edit") {
        const receipt = input.editItem?.(parsed.id, parsed.text) ?? unavailableMutationReceipt("edit", parsed.id);
        writeOut(input.io, formatQueueMutationReceipt(receipt, parsed.json, workflow));
        return;
      }
      if (parsed.action === "move") {
        const receipt = input.moveItem?.(parsed.id, parsed.position) ?? unavailableMutationReceipt("move", parsed.id);
        writeOut(input.io, formatQueueMutationReceipt(receipt, parsed.json, workflow));
        return;
      }
      if (parsed.action === "clear") {
        const receipt = input.clearItems?.() ?? unavailableMutationReceipt("clear");
        writeOut(input.io, formatQueueMutationReceipt(receipt, parsed.json, workflow));
        return;
      }
      const snapshot = input.getSnapshot?.() ?? emptyChatActiveTurnQueueSnapshot();
      writeOut(input.io, formatQueueSnapshot(snapshot, parsed.json, workflow, input.compactIdle));
    }
  };
}

export function formatQueueSnapshot(
  snapshot: ChatActiveTurnQueueSnapshot,
  json: boolean,
  workflow?: ChatWorkflowCockpitSummary,
  compactIdle = false
): string {
  if (json) {
    return `${JSON.stringify({ queue: snapshot, queueSurface: buildQueueSurfaceReceipt(snapshot, workflow) })}\n`;
  }
  if (compactIdle && snapshot.status === "idle" && snapshot.items.length === 0) {
    return [
      "",
      "  active-turn queue:",
      "    status  idle (nothing queued)",
      "    manage  /queue remove <id> | /queue edit <id> <text> | /queue move <id> <position> | /queue clear · /queue --json",
      ""
    ].join("\n");
  }
  const receipt = buildQueueSurfaceReceipt(snapshot, workflow);
  const items = snapshot.items.length === 0
    ? ["    items   none"]
    : snapshot.items.map(formatQueueItemLine);
  return [
    "",
    "  active-turn queue:",
    `    chip    ${receipt.chip.text}`,
    `    live    ${receipt.statusChip} ${receipt.queueChip}`,
    `    status  ${snapshot.status}`,
    ...(receipt.workflow !== undefined ? [`    workflow ${formatWorkflowCockpitSummary(receipt.workflow)}`] : []),
    `    totals  queued=${snapshot.totals.queued} command-only=${snapshot.totals.afterTurnCommands} next-turn=${snapshot.totals.nextTurnInputs} loop=${snapshot.totals.loopCommands}`,
    `    turn    ${receipt.guidance.activeTurn}`,
    `    order   ${receipt.guidance.drainOrder}`,
    `    active  ${receipt.language.active}`,
    `    empty   ${receipt.language.empty}`,
    `    loading ${receipt.language.loading}`,
    `    stream  ${receipt.language.streaming}`,
    `    retry   ${receipt.language.retry}`,
    `    blocked ${receipt.language.blocked}`,
    ...items,
    `    next    ${formatNextSafeActions(receipt.nextSafeActions)}`,
    `    card    ${formatRecoveryCard(receipt.recoveryCard)}`,
    `    recover ${receipt.guidance.recovery}`,
    `    drain   ${receipt.drainPolicy.commandOnlySlash}; ${receipt.drainPolicy.nextTurnInput}`,
    "    manage  /queue remove <id> | /queue edit <id> <text> | /queue move <id> <position> | /queue clear",
    `    stops   ${receipt.drainPolicy.stopCancel}`,
    `    inspect ${QUEUE_INSPECT_COMMANDS.join(" | ")}`,
    "    safety  command-only receipt; no shell, network, writes, secrets, or model turn",
    ""
  ].join("\n");
}

export function formatQueueMutationReceipt(
  receipt: ChatActiveTurnQueueMutationReceipt,
  json: boolean,
  workflow?: ChatWorkflowCockpitSummary
): string {
  if (json) {
    return `${JSON.stringify({ queueMutation: receipt, queueSurface: buildQueueMutationSurfaceReceipt(receipt, workflow) })}\n`;
  }
  const removed = receipt.action === "edit"
    ? []
    : receipt.removed.length === 0
      ? ["    removed none"]
      : receipt.removed.map((item) =>
          `    removed #${item.id} ${item.kind.padEnd(19)} ${item.drain.padEnd(17)} ${item.preview}`
        );
  const edited = receipt.action !== "edit"
    ? []
    : (receipt.edited ?? []).length === 0
      ? ["    edited none"]
      : (receipt.edited ?? []).map((item) =>
          `    edited #${item.id} ${item.kind.padEnd(19)} ${item.drain.padEnd(17)} ${item.preview}`
        );
  const moved = receipt.action !== "move"
    ? []
    : (receipt.edited ?? []).length === 0
      ? ["    moved none"]
      : (receipt.edited ?? []).map((item) =>
          `    moved  #${item.id} ${item.kind.padEnd(19)} ${item.drain.padEnd(17)} ${item.preview}`
        );
  const blocked = receipt.blocked.length === 0
    ? []
    : receipt.blocked.flatMap((item) => [
        `    blocked #${item.id} ${item.reason} ${item.preview}`,
        `    blocked-next #${item.id} ${item.next}`
      ]);
  const surface = buildQueueMutationSurfaceReceipt(receipt, workflow);
  return [
    "",
    `  queue ${receipt.action}:`,
    `    chip    ${surface.chip.text}`,
    `    live    ${surface.statusChip} ${surface.queueChip}`,
    `    status  ${receipt.status}`,
    ...(surface.workflow !== undefined ? [`    workflow ${formatWorkflowCockpitSummary(surface.workflow)}`] : []),
    `    totals  before=${formatQueueTotals(receipt.totals.before)} after=${formatQueueTotals(receipt.totals.after)}`,
    `    state   ${queueMutationStateLine(receipt)}`,
    ...removed,
    ...edited,
    ...moved,
    ...blocked,
    ...(receipt.blocked.length > 0 ? ["    blocked-hint inspect with /queue --json, /now --json, or /status --json before trying again"] : []),
    `    next    ${formatNextSafeActions(surface.nextSafeActions)}`,
    `    card    ${formatRecoveryCard(surface.recoveryCard)}`,
    `    recover ${formatRecoveryCommands(surface.recoveryCard.commands)}`,
    `    drain   ${surface.drainPolicy.commandOnlySlash}; ${surface.drainPolicy.nextTurnInput}`,
    "    safety  command-only receipt; no shell, network, writes, secrets, or model turn",
    ""
  ].join("\n");
}

function parseQueueArgs(
  line: string,
  globalJson: boolean
): (
  | { readonly ok: true; readonly action: "show"; readonly json: boolean }
  | { readonly ok: true; readonly action: "remove"; readonly id: number; readonly json: boolean }
  | { readonly ok: true; readonly action: "edit"; readonly id: number; readonly text: string; readonly json: boolean }
  | { readonly ok: true; readonly action: "move"; readonly id: number; readonly position: number; readonly json: boolean }
  | { readonly ok: true; readonly action: "clear"; readonly json: boolean }
  | { readonly ok: false; readonly json: boolean; readonly args: string }
) {
  const args = line.trim().split(/\s+/).slice(1);
  const json = globalJson || args.includes("--json");
  const extras = args.filter((arg) => arg !== "--json");
  if (extras.length === 0) {
    return { ok: true, action: "show", json };
  }
  const [action, idText, ...rest] = extras;
  if (action === "clear" && idText === undefined) {
    return { ok: true, action: "clear", json };
  }
  if ((action === "remove" || action === "rm") && rest.length === 0) {
    const id = Number(idText);
    if (Number.isInteger(id) && id > 0) {
      return { ok: true, action: "remove", id, json };
    }
  }
  if (action === "edit") {
    const id = Number(idText);
    // New text can contain spaces, so slice the verbatim remainder of the raw line
    // (everything after `edit <id>`) instead of re-splitting on whitespace.
    const text = sliceEditText(line, idText ?? "");
    if (Number.isInteger(id) && id > 0 && text.length > 0) {
      return { ok: true, action: "edit", id, text, json };
    }
  }
  if (action === "move" || action === "mv") {
    const id = Number(idText);
    const position = Number(rest[0]);
    if (rest.length === 1 && Number.isInteger(id) && id > 0 && Number.isInteger(position) && position > 0) {
      return { ok: true, action: "move", id, position, json };
    }
  }
  return { ok: false, json, args: args.join(" ") };
}

export function sliceEditText(line: string, idText: string): string {
  const trimmed = line.trim();
  // Locate the id token after the `edit` keyword, then take everything after it verbatim.
  const editMatch = /^\S+\s+edit\s+/u.exec(trimmed);
  if (editMatch === null) {
    return "";
  }
  const afterEdit = trimmed.slice(editMatch[0].length);
  if (!afterEdit.startsWith(idText)) {
    return "";
  }
  let text = afterEdit.slice(idText.length).trim();
  // Honor a trailing `--json` flag without folding it into the new text.
  text = text.replace(/\s*--json\s*$/u, "").trim();
  return text;
}

function unavailableMutationReceipt(
  action: ChatActiveTurnQueueMutationReceipt["action"],
  requestedId?: number
): ChatActiveTurnQueueMutationReceipt {
  const empty = emptyChatActiveTurnQueueSnapshot();
  return {
    protocol: "omega-chat-active-turn-queue-mutation/v0",
    action,
    status: "blocked",
    ...(requestedId !== undefined ? { requestedId } : {}),
    removed: [],
    blocked: [],
    totals: {
      before: empty.totals,
      after: empty.totals
    },
    inspect: empty.inspect,
    safety: empty.safety
  };
}

function buildQueueSurfaceReceipt(
  snapshot: ChatActiveTurnQueueSnapshot,
  workflow?: ChatWorkflowCockpitSummary
): ChatQueueSurfaceReceipt {
  return {
    protocol: QUEUE_SURFACE_PROTOCOL,
    source: "chat-queue-surface",
    status: snapshot.status,
    summary: queueSurfaceSummary(snapshot),
    statusChip: formatChatActiveTurnQueueStatusChip(snapshot),
    queueChip: formatChatActiveTurnQueueChip(snapshot),
    chip: queueSurfaceChip(snapshot),
    language: queueSurfaceLanguage(),
    guidance: queueSurfaceGuidance(snapshot),
    nextSafeActions: QUEUE_NEXT_SAFE_ACTIONS,
    recoveryCard: queueRecoveryCard(snapshot),
    drainPolicy: QUEUE_DRAIN_POLICY,
    commands: queueSurfaceCommands(),
    ...(workflow !== undefined ? { workflow } : {}),
    safety: queueSurfaceSafety()
  };
}

function queueSurfaceSummary(snapshot: ChatActiveTurnQueueSnapshot): string {
  if (snapshot.activeTurn) {
    return `active turn live; queued=${snapshot.totals.queued} local follow-up${snapshot.totals.queued === 1 ? "" : "s"} (command-only=${snapshot.totals.afterTurnCommands}, next-turn=${snapshot.totals.nextTurnInputs}, loop=${snapshot.totals.loopCommands})`;
  }
  if (snapshot.totals.queued > 0) {
    return `queue ready with ${snapshot.totals.queued} local follow-up${snapshot.totals.queued === 1 ? "" : "s"}; next-turn=${snapshot.totals.nextTurnInputs}, command-only=${snapshot.totals.afterTurnCommands}, loop=${snapshot.totals.loopCommands}`;
  }
  return "queue empty; no active turn and no local follow-ups";
}

function buildQueueMutationSurfaceReceipt(
  receipt: ChatActiveTurnQueueMutationReceipt,
  workflow?: ChatWorkflowCockpitSummary
): ChatQueueSurfaceReceipt {
  const snapshot = queueMutationSnapshot(receipt);
  const recoveryState = queueMutationRecoveryState(receipt, snapshot);
  return {
    protocol: QUEUE_SURFACE_PROTOCOL,
    source: "chat-queue-surface",
    status: receipt.status,
    summary: receipt.status === "blocked" || receipt.status === "partial" || receipt.blocked.length > 0
      ? `queue ${receipt.action} ${receipt.status}; inspect state before retrying or interrupting`
      : `queue ${receipt.action} ${receipt.status}; queued=${receipt.totals.after.queued} after mutation`,
    statusChip: formatChatActiveTurnQueueStatusChip(snapshot),
    queueChip: formatChatActiveTurnQueueChip(snapshot),
    chip: queueSurfaceChip(snapshot, recoveryState),
    language: queueSurfaceLanguage(),
    guidance: queueSurfaceGuidance(snapshot),
    nextSafeActions: QUEUE_NEXT_SAFE_ACTIONS,
    recoveryCard: queueRecoveryCard(snapshot, recoveryState),
    drainPolicy: QUEUE_DRAIN_POLICY,
    commands: queueSurfaceCommands(),
    ...(workflow !== undefined ? { workflow } : {}),
    safety: queueSurfaceSafety()
  };
}

function queueSurfaceLanguage(): ChatQueueSurfaceReceipt["language"] {
  return {
    active: "active turn live; queued input stays local terminal state until the turn settles",
    empty: "empty queue means no local follow-ups are waiting; /queue stays command-only",
    loading: "loading or tool work keeps the queue chip visible; queued input is local and not background work",
    streaming: "streaming answer text is not duplicated; the activity line clears before assistant content",
    retry: "/retry --json previews failed-turn replay without starting a model turn; /retry replays only when chosen",
    blocked: "blocked means stop implying progress and show inspect, clear, or interrupt commands"
  };
}

function queueSurfaceGuidance(snapshot: ChatActiveTurnQueueSnapshot): ChatQueueSurfaceReceipt["guidance"] {
  const followUpVerb = snapshot.totals.queued === 1 ? "remains" : "remain";
  return {
    activeTurn: snapshot.activeTurn
      ? "current turn is still live; queue entries are local terminal input waiting for the turn to settle"
      : snapshot.totals.queued > 0
        ? `${snapshot.totals.queued} queued follow-up${snapshot.totals.queued === 1 ? "" : "s"} ${followUpVerb} local for the following model turn; inspect or clear before sending new work`
        : "no queued follow-ups; next non-command input starts a normal model turn",
    drainOrder: `${QUEUE_DRAIN_POLICY.commandOnlySlash}; ${QUEUE_DRAIN_POLICY.nextTurnInput}`,
    recovery: formatRecoveryCommands(QUEUE_RECOVERY_CARD_COMMANDS)
  };
}

function queueSurfaceCommands(): ChatQueueSurfaceReceipt["commands"] {
  return {
    inspect: QUEUE_INSPECT_COMMANDS,
    manage: QUEUE_MANAGE_COMMANDS,
    stopCancel: QUEUE_STOP_COMMANDS,
    recovery: QUEUE_RECOVERY_COMMANDS
  };
}

function queueSurfaceSafety(): ChatQueueSurfaceReceipt["safety"] {
  return {
    receiptOnly: true,
    commandOnly: true,
    runsCommands: false,
    runsShell: false,
    writes: false,
    liveNetwork: false,
    readsSecrets: false,
    modelTurn: false
  };
}

function queueSurfaceChip(
  snapshot: ChatActiveTurnQueueSnapshot,
  state: ChatQueueSurfaceReceipt["recoveryCard"]["state"] = queueRecoveryState(snapshot)
): ChatQueueSurfaceReceipt["chip"] {
  if (state === "blocked") {
    return {
      text: `Queue: blocked - inspect before retry (${formatQueueBreakdown(snapshot.totals)})`,
      tone: "blocked"
    };
  }
  if (state === "active") {
    return {
      text: `Queue: active - ${formatQueuedFollowUpCount(snapshot.totals.queued)} (${formatQueueBreakdown(snapshot.totals)})`,
      tone: "active"
    };
  }
  if (state === "queued") {
    return {
      text: `Queue: ready - ${formatQueuedFollowUpCount(snapshot.totals.queued)} (${formatQueueBreakdown(snapshot.totals)})`,
      tone: "queued"
    };
  }
  return {
    text: "Queue: empty - no local follow-ups",
    tone: "empty"
  };
}

function queueRecoveryCard(
  snapshot: ChatActiveTurnQueueSnapshot,
  state: ChatQueueSurfaceReceipt["recoveryCard"]["state"] = queueRecoveryState(snapshot)
): ChatQueueSurfaceReceipt["recoveryCard"] {
  return {
    title: "Queue recovery",
    state,
    detail: queueRecoveryDetail(state),
    metadata: {
      activeTurn: snapshot.activeTurn,
      queued: snapshot.totals.queued,
      afterTurnCommands: snapshot.totals.afterTurnCommands,
      nextTurnInputs: snapshot.totals.nextTurnInputs,
      loopCommands: snapshot.totals.loopCommands
    },
    commands: QUEUE_RECOVERY_CARD_COMMANDS
  };
}

function queueRecoveryState(snapshot: ChatActiveTurnQueueSnapshot): ChatQueueSurfaceReceipt["recoveryCard"]["state"] {
  if (snapshot.activeTurn) {
    return "active";
  }
  if (snapshot.totals.queued > 0) {
    return "queued";
  }
  return "empty";
}

function queueMutationRecoveryState(
  receipt: ChatActiveTurnQueueMutationReceipt,
  snapshot: ChatActiveTurnQueueSnapshot
): ChatQueueSurfaceReceipt["recoveryCard"]["state"] {
  if (receipt.status === "blocked" || receipt.status === "partial" || receipt.blocked.length > 0) {
    return "blocked";
  }
  return queueRecoveryState(snapshot);
}

function queueRecoveryDetail(state: ChatQueueSurfaceReceipt["recoveryCard"]["state"]): string {
  switch (state) {
    case "active":
      return "active turn is live; inspect queue state before clearing or retrying";
    case "queued":
      return "queued follow-ups are local; inspect or clear before sending new work";
    case "empty":
      return "no queued follow-ups; retry preview is available after a failed turn";
    case "blocked":
      return "queue edit is blocked by buffered input; inspect state or interrupt the active turn";
  }
}

function queueMutationSnapshot(receipt: ChatActiveTurnQueueMutationReceipt): ChatActiveTurnQueueSnapshot {
  return {
    ...emptyChatActiveTurnQueueSnapshot(),
    status: receipt.totals.after.queued > 0 ? "active" : "idle",
    activeTurn: receipt.totals.after.queued > 0,
    totals: receipt.totals.after
  };
}

function queueMutationStateLine(receipt: ChatActiveTurnQueueMutationReceipt): string {
  switch (receipt.status) {
    case "removed":
      return "removed: selected queue entry was removed from local queue";
    case "edited":
      return "edited: selected queue entry text was rewritten in place";
    case "moved":
      return "moved: selected queue entry was reordered in the local queue";
    case "invalid-position":
      return `invalid-position: queue position must be between 1 and ${receipt.totals.before.queued}`;
    case "cleared":
      return "cleared: local queued follow-ups were removed";
    case "empty":
      return "empty: no queued follow-ups were present";
    case "not-found":
      return `not-found: queued item #${receipt.requestedId ?? "?"} was not present`;
    case "blocked":
      return "blocked: buffered next-turn input could not be edited safely; inspect before retrying";
    case "partial":
      return "partial: removed available entries; some buffered next-turn input remains";
    case "limit":
      return "limit: edited queue entry exceeds the TUI queue limit; the entry was unchanged";
  }
}

function formatNextSafeActions(actions: typeof QUEUE_NEXT_SAFE_ACTIONS): string {
  return actions.map((action) => `${action.command} ${action.detail}`).join(" | ");
}

function formatRecoveryCommands(commands: typeof QUEUE_RECOVERY_CARD_COMMANDS): string {
  return `${commands.preview} preview replay | ${commands.inspect} inspect local follow-ups | ${commands.clear} remove local follow-ups | ${commands.replay} replay when chosen`;
}

function formatRecoveryCard(card: ChatQueueSurfaceReceipt["recoveryCard"]): string {
  return `${card.title} state=${card.state} active=${String(card.metadata.activeTurn)} queued=${card.metadata.queued} command-only=${card.metadata.afterTurnCommands} next-turn=${card.metadata.nextTurnInputs} loop=${card.metadata.loopCommands}`;
}

function formatQueuedFollowUpCount(count: number): string {
  return `${count} queued follow-up${count === 1 ? "" : "s"}`;
}

function formatQueueBreakdown(totals: ChatActiveTurnQueueSnapshot["totals"]): string {
  return [
    `${totals.afterTurnCommands} command-only slash${totals.afterTurnCommands === 1 ? "" : "es"}`,
    `${totals.nextTurnInputs} next-turn input${totals.nextTurnInputs === 1 ? "" : "s"}`,
    `${totals.loopCommands} loop command${totals.loopCommands === 1 ? "" : "s"}`
  ].join(", ");
}

function formatQueueItemLine(item: ChatActiveTurnQueueSnapshot["items"][number]): string {
  return `    #${item.id} ${queueItemKindLabel(item.kind).padEnd(19)} ${queueDrainLabel(item.drain).padEnd(21)} ${item.preview}`;
}

function queueItemKindLabel(kind: ChatActiveTurnQueueSnapshot["items"][number]["kind"]): string {
  switch (kind) {
    case "command-only-slash":
      return "command after turn";
    case "loop-command":
      return "loop command";
    case "next-turn-prompt":
      return "prompt next turn";
    case "model-turn-slash":
      return "slash next turn";
    case "model-workflow-slash":
      return "workflow next turn";
    case "unknown-slash":
      return "unknown next turn";
  }
}

function queueDrainLabel(drain: ChatActiveTurnQueueSnapshot["items"][number]["drain"]): string {
  return drain === "after-active-turn" ? "after current turn" : "next model turn";
}

function formatQueueTotals(totals: ChatActiveTurnQueueSnapshot["totals"]): string {
  return `${totals.queued}/${totals.afterTurnCommands}/${totals.nextTurnInputs}/${totals.loopCommands}`;
}

function formatQueueArgumentError(line: string, args: string, json: boolean): string {
  const error = {
    protocol: COMMAND_ERROR_PROTOCOL,
    input: line.trim(),
    token: slashToken(line) || "/queue",
    reason: "unexpected-arguments",
    args,
    valid: ["--json", "remove <id>", "edit <id> <text>", "move <id> <position>", "clear"],
    examples: ["/queue", "/queue --json", "/queue remove 1", "/queue edit 1 /status --json", "/queue clear --json", "/queued --json"],
    next: {
      queue: "/queue --json",
      now: "/now --json",
      actions: "/actions --json",
      retryPreview: "/retry --json",
      status: "/status --json",
      activity: "/activity --json"
    }
  };
  if (json) {
    return `${JSON.stringify({ commandError: error })}\n`;
  }
  return [
    "",
    "  Command not run: /queue accepts inspect, remove <id>, edit <id> <text>, move <id> <position>, or clear.",
    `  Extra arguments: ${args}`,
    "  Try: /queue --json | /queue remove 1 | /queue edit 1 /status --json | /queue clear",
    "  Inspect: /now --json | /actions --json | /status --json | /retry --json",
    "  Search: /help queue",
    ""
  ].join("\n");
}
