import type { ChatSlashRegistry } from "../chat-slash-registry.js";
import { resolveActiveTurnInputLine, type ChatActiveTurnInputDecision, type ChatActiveTurnInputDisposition } from "./active-turn-input.js";
import { commandPaletteRecords, renderUnknownSlashCommand } from "./command-palette.js";
import type { ChatBufferedLineQueueController } from "./input-source.js";
import { detectCorrection } from "./learning-workflow.js";
import type { ChatSlashRuntimeContext } from "./slash-command-runtime.js";
import type { ChatCommandIo } from "./types.js";
import { writeOut } from "./utils.js";

export interface ChatActiveTurnCommandQueueInput<Ctx extends ChatSlashRuntimeContext> {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly slashCtx: Ctx;
  readonly slashRegistry: ChatSlashRegistry<Ctx>;
  readonly stopCommands: ReadonlySet<string>;
  readonly loopCommands?: ReadonlySet<string>;
  readonly onLoopCommand?: (line: string) => void | Promise<void>;
  readonly onImmediateCommand?: (line: string) => void | Promise<void>;
  readonly bufferedLineQueue?: ChatBufferedLineQueueController;
  readonly onQueueChanged?: (snapshot: ChatActiveTurnQueueSnapshot) => void;
}

export interface ChatActiveTurnCommandQueue {
  readonly onBufferedLine: (line: string, pasted?: boolean) => ChatActiveTurnInputDisposition;
  /** An interrupt also drops pasted input that is still waiting. Typed follow-ups stay queued. */
  readonly discardPastedInput: () => void;
  readonly attachTurnAbort: (controller: AbortController) => () => void;
  readonly noteLineDequeued: (line: string) => void;
  readonly snapshot: () => ChatActiveTurnQueueSnapshot;
  readonly removeItem: (id: number) => ChatActiveTurnQueueMutationReceipt;
  readonly editItem: (id: number, text: string) => ChatActiveTurnQueueMutationReceipt;
  readonly clearItems: () => ChatActiveTurnQueueMutationReceipt;
  readonly drain: () => Promise<void>;
}

export interface ChatActiveTurnQueueSnapshot {
  readonly protocol: "omega-chat-active-turn-queue/v0";
  readonly status: "idle" | "active";
  readonly activeTurn: boolean;
  readonly totals: {
    readonly queued: number;
    readonly afterTurnCommands: number;
    readonly nextTurnInputs: number;
    readonly loopCommands: number;
  };
  readonly items: readonly ChatActiveTurnQueueItem[];
  readonly policy: {
    readonly commandOnlySlash: "drain-after-active-turn";
    readonly promptText: "next-model-turn";
    readonly modelTurnSlash: "next-model-turn";
    readonly unknownSlash: "next-model-turn";
    readonly stopCancel: "abort-active-turn";
  };
  readonly inspect: {
    readonly command: "/queue --json";
    readonly activity: "/activity --json";
    readonly status: "/status --json";
  };
  readonly safety: {
    readonly commandOnly: true;
    readonly runsCommands: false;
    readonly runsShell: false;
    readonly writes: false;
    readonly liveNetwork: false;
    readonly readsSecrets: false;
    readonly modelTurn: false;
  };
}

export type ChatActiveTurnQueueDisplayStatus = "idle" | "queued" | "active-empty" | "active-queued";

export interface ChatActiveTurnQueueItem {
  readonly id: number;
  readonly input: string;
  readonly preview: string;
  readonly kind: "command-only-slash" | "loop-command" | "next-turn-prompt" | "model-turn-slash" | "model-workflow-slash" | "unknown-slash";
  readonly disposition: ChatActiveTurnInputDisposition;
  readonly drain: "after-active-turn" | "next-model-turn";
  readonly token?: string;
  readonly turnEffect?: string;
}

export interface ChatActiveTurnQueueMutationReceipt {
  readonly protocol: "omega-chat-active-turn-queue-mutation/v0";
  readonly action: "remove" | "clear" | "edit" | "move";
  readonly status: "removed" | "cleared" | "edited" | "moved" | "empty" | "not-found" | "blocked" | "partial" | "limit" | "invalid-position";
  readonly requestedId?: number;
  readonly removed: readonly ChatActiveTurnQueueItem[];
  readonly edited?: readonly ChatActiveTurnQueueItem[];
  readonly blocked: readonly ChatActiveTurnQueueBlockedItem[];
  readonly totals: {
    readonly before: ChatActiveTurnQueueSnapshot["totals"];
    readonly after: ChatActiveTurnQueueSnapshot["totals"];
  };
  readonly inspect: ChatActiveTurnQueueSnapshot["inspect"];
  readonly safety: ChatActiveTurnQueueSnapshot["safety"];
}

export interface ChatActiveTurnQueueBlockedItem {
  readonly id: number;
  readonly input: string;
  readonly preview: string;
  readonly reason: "input-buffer-not-controllable" | "input-buffer-line-not-found";
  readonly next: string;
}

interface QueuedCommand {
  readonly id: number;
  readonly line: string;
  readonly item: ChatActiveTurnQueueItem;
  readonly pasted: boolean;
}

export function createChatActiveTurnCommandQueue<Ctx extends ChatSlashRuntimeContext>(
  input: ChatActiveTurnCommandQueueInput<Ctx>
): ChatActiveTurnCommandQueue {
  const queuedCommands: QueuedCommand[] = [];
  const queuedNextTurnInputs: ChatActiveTurnQueueItem[] = [];
  let activeTurnLineHandler: ((line: string, pasted?: boolean) => ChatActiveTurnInputDisposition) | undefined;
  let nextQueueId = 1;

  return {
    onBufferedLine(line, pasted) {
      return activeTurnLineHandler?.(line, pasted) ?? "queue";
    },
    discardPastedInput,
    attachTurnAbort(controller) {
      const handleActiveTurnLine = (submittedLine: string, pasted = false): ChatActiveTurnInputDisposition => {
        // Reading a typed line, not offering commands: a maintainer command the lists leave out (OMEGA_MAINTAINER
        // not 1) is still a registered command-only command, so it queues as one (OT-FIX-TUI-1-d).
        const records = commandPaletteRecords(input.slashRegistry.palette(), { includeMaintainer: true });
        const decision = resolveActiveTurnInputLine(submittedLine, records, {
          stopCommands: input.stopCommands,
          immediateInspectCommands: input.onImmediateCommand !== undefined
        });
        let queueChanged = false;
        if (decision.immediateCommand === true && input.onImmediateCommand !== undefined) {
          const line = submittedLine.trim();
          void runImmediateCommand(line);
        } else if (decision.afterTurnCommand) {
          const line = submittedLine.trim();
          queuedCommands.push({
            id: nextQueueId,
            line,
            pasted,
            item: buildQueueItem({
              id: nextQueueId,
              line,
              decision,
              loopCommand: input.loopCommands?.has((decision.token ?? "").toLowerCase()) === true
            })
          });
          nextQueueId += 1;
          queueChanged = true;
        } else if (decision.disposition === "queue") {
          const line = submittedLine.trim();
          queuedNextTurnInputs.push(buildQueueItem({
            id: nextQueueId,
            line,
            decision,
            loopCommand: false
          }));
          nextQueueId += 1;
          queueChanged = true;
        }
        if (queueChanged) {
          notifyQueueChanged();
        }
        if (decision.notice !== undefined && !input.json) {
          const recovery = decision.recoveryCommands === undefined
            ? ""
            : `\n  next: ${decision.recoveryCommands.join(" | ")}`;
          writeOut(input.io, `\n  ${decision.notice}${recovery}\n  queue: ${formatQueueCounts(snapshot())} | inspect: /queue --json\n`);
        }
        if (decision.interrupt) {
          discardPastedInput();
          controller.abort();
        }
        return decision.disposition;
      };

      activeTurnLineHandler = handleActiveTurnLine;
      const stopActiveTurnLineSubscription = input.io.onActiveTurnLine?.((submittedLine) => {
        handleActiveTurnLine(submittedLine);
      });
      return () => {
        activeTurnLineHandler = undefined;
        stopActiveTurnLineSubscription?.();
      };
    },
    noteLineDequeued(line) {
      const trimmed = line.trim();
      const index = queuedNextTurnInputs.findIndex((item) => item.input === trimmed);
      if (index >= 0) {
        queuedNextTurnInputs.splice(index, 1);
        notifyQueueChanged();
      }
    },
    snapshot,
    removeItem(id) {
      return removeQueuedItem(id);
    },
    editItem(id, text) {
      return editQueuedItem(id, text);
    },
    clearItems() {
      return clearQueuedItems();
    },
    async drain() {
      let drained = false;
      try {
        while (queuedCommands.length > 0) {
          const queued = queuedCommands.shift();
          if (queued === undefined) {
            break;
          }
          drained = true;
          const queuedLine = queued.line;
          try {
            input.slashCtx.pendingTurnInput = undefined;
            const queuedToken = queuedLine.trim().split(/\s+/, 1)[0]?.toLowerCase() ?? "";
            if (input.loopCommands?.has(queuedToken) === true) {
              await input.onLoopCommand?.(queuedLine);
              continue;
            }
            if (await input.slashRegistry.dispatch(queuedLine, input.slashCtx)) {
              input.slashCtx.pendingTurnInput = undefined;
              continue;
            }
            if (queuedLine.startsWith("/") && detectCorrection(queuedLine) === undefined) {
              writeOut(input.io, renderUnknownSlashCommand(queuedLine, input.slashRegistry.palette(), { json: input.json }));
            }
          } catch (error) {
            input.slashCtx.pendingTurnInput = undefined;
            writeOut(input.io, renderQueuedCommandDrainError(queued, error, input.json));
          }
        }
      } finally {
        if (drained) {
          notifyQueueChanged();
        }
      }
    }
  };

  function discardPastedInput(): void {
    const lines = input.bufferedLineQueue?.clearPasted() ?? [];
    for (const line of lines) {
      const index = queuedNextTurnInputs.findIndex((item) => item.input === line.trim());
      if (index >= 0) queuedNextTurnInputs.splice(index, 1);
    }
    const commands = queuedCommands.filter((entry) => entry.pasted);
    for (const entry of commands) queuedCommands.splice(queuedCommands.indexOf(entry), 1);
    const total = lines.length + commands.length;
    if (total === 0) return;
    notifyQueueChanged();
    if (!input.json) writeOut(input.io, `\n  cleared ${total} waiting pasted input${total === 1 ? "" : "s"}\n`);
  }

  function removeQueuedItem(id: number): ChatActiveTurnQueueMutationReceipt {
    const before = snapshot().totals;
    const commandIndex = queuedCommands.findIndex((entry) => entry.id === id);
    if (commandIndex >= 0) {
      const removed = queuedCommands.splice(commandIndex, 1).map((entry) => entry.item);
      const receipt = mutationReceipt({
        action: "remove",
        status: "removed",
        requestedId: id,
        removed,
        blocked: [],
        before
      });
      notifyQueueChanged();
      return receipt;
    }

    const inputIndex = queuedNextTurnInputs.findIndex((item) => item.id === id);
    if (inputIndex >= 0) {
      const item = queuedNextTurnInputs[inputIndex] as ChatActiveTurnQueueItem;
      const blocked = removeBufferedLineForItem(item);
      if (blocked !== undefined) {
        return mutationReceipt({
          action: "remove",
          status: "blocked",
          requestedId: id,
          removed: [],
          blocked: [blocked],
          before
        });
      }
      queuedNextTurnInputs.splice(inputIndex, 1);
      const receipt = mutationReceipt({
        action: "remove",
        status: "removed",
        requestedId: id,
        removed: [item],
        blocked: [],
        before
      });
      notifyQueueChanged();
      return receipt;
    }

    return mutationReceipt({
      action: "remove",
      status: "not-found",
      requestedId: id,
      removed: [],
      blocked: [],
      before
    });
  }

  function editQueuedItem(id: number, text: string): ChatActiveTurnQueueMutationReceipt {
    const before = snapshot().totals;
    const nextText = text.trim();
    if (nextText.length === 0) {
      return mutationReceipt({
        action: "edit",
        status: "empty",
        requestedId: id,
        removed: [],
        blocked: [],
        before
      });
    }

    const commandIndex = queuedCommands.findIndex((entry) => entry.id === id);
    if (commandIndex >= 0) {
      const entry = queuedCommands[commandIndex] as QueuedCommand;
      const editedItem: ChatActiveTurnQueueItem = {
        ...entry.item,
        input: nextText,
        preview: previewQueueInput(nextText)
      };
      queuedCommands[commandIndex] = { id: entry.id, line: nextText, item: editedItem, pasted: false };
      const receipt = mutationReceipt({
        action: "edit",
        status: "edited",
        requestedId: id,
        removed: [],
        edited: [editedItem],
        blocked: [],
        before
      });
      notifyQueueChanged();
      return receipt;
    }

    const inputIndex = queuedNextTurnInputs.findIndex((item) => item.id === id);
    if (inputIndex >= 0) {
      // Next-turn input is mirrored from the readline buffer, which exposes no in-place
      // replace; edits would desync snapshot and buffer, so block like remove does.
      const item = queuedNextTurnInputs[inputIndex] as ChatActiveTurnQueueItem;
      return mutationReceipt({
        action: "edit",
        status: "blocked",
        requestedId: id,
        removed: [],
        blocked: [blockedItem(item, "input-buffer-not-controllable")],
        before
      });
    }

    return mutationReceipt({
      action: "edit",
      status: "not-found",
      requestedId: id,
      removed: [],
      blocked: [],
      before
    });
  }

  function clearQueuedItems(): ChatActiveTurnQueueMutationReceipt {
    const before = snapshot().totals;
    const removed = queuedCommands.splice(0, queuedCommands.length).map((entry) => entry.item);
    const blocked: ChatActiveTurnQueueBlockedItem[] = [];
    for (let index = 0; index < queuedNextTurnInputs.length;) {
      const item = queuedNextTurnInputs[index] as ChatActiveTurnQueueItem;
      const blockedItem = removeBufferedLineForItem(item);
      if (blockedItem !== undefined) {
        blocked.push(blockedItem);
        index += 1;
        continue;
      }
      removed.push(item);
      queuedNextTurnInputs.splice(index, 1);
    }
    const status: ChatActiveTurnQueueMutationReceipt["status"] =
      blocked.length > 0 && removed.length > 0
        ? "partial"
        : blocked.length > 0
          ? "blocked"
          : removed.length > 0
            ? "cleared"
            : "empty";
    const receipt = mutationReceipt({
      action: "clear",
      status,
      removed,
      blocked,
      before
    });
    if (removed.length > 0) {
      notifyQueueChanged();
    }
    return receipt;
  }

  function removeBufferedLineForItem(item: ChatActiveTurnQueueItem): ChatActiveTurnQueueBlockedItem | undefined {
    if (input.bufferedLineQueue === undefined) {
      return blockedItem(item, "input-buffer-not-controllable");
    }
    const removed = input.bufferedLineQueue.removeFirst((line) => line.trim() === item.input);
    if (removed === undefined) {
      return blockedItem(item, "input-buffer-line-not-found");
    }
    return undefined;
  }

  function blockedItem(
    item: ChatActiveTurnQueueItem,
    reason: ChatActiveTurnQueueBlockedItem["reason"]
  ): ChatActiveTurnQueueBlockedItem {
    return {
      id: item.id,
      input: item.input,
      preview: item.preview,
      reason,
      next: "Use /stop or /cancel to abort the active turn; next-turn input remains queued until the readline buffer can remove it."
    };
  }

  function mutationReceipt(inputReceipt: {
    readonly action: ChatActiveTurnQueueMutationReceipt["action"];
    readonly status: ChatActiveTurnQueueMutationReceipt["status"];
    readonly requestedId?: number;
    readonly removed: readonly ChatActiveTurnQueueItem[];
    readonly edited?: readonly ChatActiveTurnQueueItem[];
    readonly blocked: readonly ChatActiveTurnQueueBlockedItem[];
    readonly before: ChatActiveTurnQueueSnapshot["totals"];
  }): ChatActiveTurnQueueMutationReceipt {
    const after = snapshot();
    return {
      protocol: "omega-chat-active-turn-queue-mutation/v0",
      action: inputReceipt.action,
      status: inputReceipt.status,
      ...(inputReceipt.requestedId !== undefined ? { requestedId: inputReceipt.requestedId } : {}),
      removed: inputReceipt.removed,
      ...(inputReceipt.edited !== undefined ? { edited: inputReceipt.edited } : {}),
      blocked: inputReceipt.blocked,
      totals: {
        before: inputReceipt.before,
        after: after.totals
      },
      inspect: after.inspect,
      safety: after.safety
    };
  }

  function snapshot(): ChatActiveTurnQueueSnapshot {
    const items = [...queuedCommands.map((entry) => entry.item), ...queuedNextTurnInputs]
      .sort((a, b) => a.id - b.id);
    const loopCommands = items.filter((item) => item.kind === "loop-command").length;
    const afterTurnCommands = items.filter((item) => item.drain === "after-active-turn").length;
    const nextTurnInputs = items.filter((item) => item.drain === "next-model-turn").length;
    return {
      protocol: "omega-chat-active-turn-queue/v0",
      status: activeTurnLineHandler === undefined ? "idle" : "active",
      activeTurn: activeTurnLineHandler !== undefined,
      totals: {
        queued: items.length,
        afterTurnCommands,
        nextTurnInputs,
        loopCommands
      },
      items,
      policy: {
        commandOnlySlash: "drain-after-active-turn",
        promptText: "next-model-turn",
        modelTurnSlash: "next-model-turn",
        unknownSlash: "next-model-turn",
        stopCancel: "abort-active-turn"
      },
      inspect: {
        command: "/queue --json",
        activity: "/activity --json",
        status: "/status --json"
      },
      safety: {
        commandOnly: true,
        runsCommands: false,
        runsShell: false,
        writes: false,
        liveNetwork: false,
        readsSecrets: false,
        modelTurn: false
      }
    };
  }

  function notifyQueueChanged(): void {
    input.onQueueChanged?.(snapshot());
  }

  async function runImmediateCommand(line: string): Promise<void> {
    try {
      await input.onImmediateCommand?.(line);
    } catch (error) {
      writeOut(input.io, renderImmediateCommandError(line, error, input.json));
    }
  }
}

export function emptyChatActiveTurnQueueSnapshot(): ChatActiveTurnQueueSnapshot {
  return {
    protocol: "omega-chat-active-turn-queue/v0",
    status: "idle",
    activeTurn: false,
    totals: {
      queued: 0,
      afterTurnCommands: 0,
      nextTurnInputs: 0,
      loopCommands: 0
    },
    items: [],
    policy: {
      commandOnlySlash: "drain-after-active-turn",
      promptText: "next-model-turn",
      modelTurnSlash: "next-model-turn",
      unknownSlash: "next-model-turn",
      stopCancel: "abort-active-turn"
    },
    inspect: {
      command: "/queue --json",
      activity: "/activity --json",
      status: "/status --json"
    },
    safety: {
      commandOnly: true,
      runsCommands: false,
      runsShell: false,
      writes: false,
      liveNetwork: false,
      readsSecrets: false,
      modelTurn: false
    }
  };
}

export function resolveChatActiveTurnQueueDisplayStatus(
  snapshot: ChatActiveTurnQueueSnapshot
): ChatActiveTurnQueueDisplayStatus {
  if (snapshot.activeTurn && snapshot.totals.queued > 0) {
    return "active-queued";
  }
  if (snapshot.activeTurn) {
    return "active-empty";
  }
  if (snapshot.totals.queued > 0) {
    return "queued";
  }
  return "idle";
}

export function formatChatActiveTurnQueueStatusChip(snapshot: ChatActiveTurnQueueSnapshot): string {
  return `status=${resolveChatActiveTurnQueueDisplayStatus(snapshot)}`;
}

export function formatChatActiveTurnQueueChip(
  value: ChatActiveTurnQueueSnapshot | ChatActiveTurnQueueSnapshot["totals"]
): string {
  const totals = "totals" in value ? value.totals : value;
  return `queue=${totals.queued}/${totals.nextTurnInputs}next/${totals.afterTurnCommands}cmd`;
}

function buildQueueItem(input: {
  readonly id: number;
  readonly line: string;
  readonly decision: ChatActiveTurnInputDecision;
  readonly loopCommand: boolean;
}): ChatActiveTurnQueueItem {
  const kind = queueItemKind(input.decision, input.line, input.loopCommand);
  return {
    id: input.id,
    input: input.line,
    preview: previewQueueInput(input.line),
    kind,
    disposition: input.decision.disposition,
    drain: input.decision.afterTurnCommand === true ? "after-active-turn" : "next-model-turn",
    ...(input.decision.token !== undefined ? { token: input.decision.token } : {}),
    ...(input.decision.turnEffect !== undefined ? { turnEffect: input.decision.turnEffect } : {})
  };
}

function queueItemKind(
  decision: ChatActiveTurnInputDecision,
  line: string,
  loopCommand: boolean
): ChatActiveTurnQueueItem["kind"] {
  if (loopCommand) {
    return "loop-command";
  }
  if (decision.afterTurnCommand === true) {
    return "command-only-slash";
  }
  if (!line.startsWith("/")) {
    return "next-turn-prompt";
  }
  if (decision.turnEffect === "model-turn") {
    return "model-turn-slash";
  }
  if (decision.turnEffect === "model-workflow") {
    return "model-workflow-slash";
  }
  return "unknown-slash";
}

function formatQueueCounts(snapshot: ChatActiveTurnQueueSnapshot): string {
  return `total=${snapshot.totals.queued} command-only=${snapshot.totals.afterTurnCommands} next-turn=${snapshot.totals.nextTurnInputs}`;
}

function renderQueuedCommandDrainError(queued: QueuedCommand, error: unknown, json: boolean): string {
  const detail = commandFailureMessage(error);
  const token = queued.line.trim().split(/\s+/, 1)[0]?.toLowerCase() ?? "";
  const receipt = {
    protocol: "omega-chat-command-error/v0",
    input: queued.line,
    token,
    reason: "queued-command-dispatch-failed",
    detail,
    queue: {
      id: queued.id,
      kind: queued.item.kind,
      drain: queued.item.drain
    },
    next: {
      queue: "/queue --json",
      status: "/status --json",
      activity: "/activity --json"
    }
  };
  if (json) {
    return `${JSON.stringify({ commandError: receipt })}\n`;
  }
  return [
    "",
    `  Command not run after active turn: ${queued.line}`,
    `  Error: ${detail}`,
    "  Queue continued; inspect: /queue --json",
    ""
  ].join("\n");
}

function renderImmediateCommandError(line: string, error: unknown, json: boolean): string {
  const detail = commandFailureMessage(error);
  const token = line.trim().split(/\s+/, 1)[0]?.toLowerCase() ?? "";
  const receipt = {
    protocol: "omega-chat-command-error/v0",
    input: line,
    token,
    reason: "live-inspect-dispatch-failed",
    detail,
    next: {
      queue: "/queue --json",
      status: "/status --json",
      activity: "/activity --json"
    }
  };
  if (json) {
    return `${JSON.stringify({ commandError: receipt })}\n`;
  }
  return [
    "",
    `  Live inspect command failed during active turn: ${line}`,
    `  Error: ${detail}`,
    "  The active turn is still running; inspect: /activity --json or /queue --json",
    ""
  ].join("\n");
}

function commandFailureMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message.trim();
  }
  if (typeof error === "string" && error.trim().length > 0) {
    return error.trim();
  }
  return "queued command handler failed";
}

function previewQueueInput(input: string, max = 80): string {
  const value = input.replace(/\s+/g, (space) => (space.includes("\n") ? " " : space));
  return value.length <= max ? value : `${value.slice(0, Math.max(0, max - 3))}...`;
}
