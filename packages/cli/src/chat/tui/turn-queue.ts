/**
 * W1-03 — ONE turn queue for the TUI. Inputs submitted while a turn is in flight (typed tasks,
 * corrections, scheduled prompts) wait here, in the SAME snapshot shape as the line-mode
 * active-turn queue (src/chat/active-turn-command-queue.ts) — so the backend /queue command
 * (queue-surface.ts) lists, removes, edits, and clears the REAL items the TUI will run, with
 * real ids. Never a second queue shape.
 *
 * Pure state + subscribers (no Ink, no io):
 *  - the App renders `snapshot().items` and drains ONE item per turn completion via `shiftNext()`
 *    (arrival order preserved; a failed turn still settles busy:false, so later items stay
 *    isolated from an earlier error);
 *  - `popLast()` releases the NEWEST item for alt+↑ pop-to-edit;
 *  - the live controller wires `snapshot`/`remove`/`edit`/`clear` into the slash composition so
 *    /queue reads and mutates this same instance.
 */

import { busyComposerSteerVerb } from "./busy-input-policy.js";
import {
  emptyChatActiveTurnQueueSnapshot,
  type ChatActiveTurnQueueItem,
  type ChatActiveTurnQueueMutationReceipt,
  type ChatActiveTurnQueueSnapshot
} from "../active-turn-command-queue.js";

/** What `shiftNext` drains: the text that RUNS plus the short line the transcript echoes (W1-13). */
export interface TuiTurnQueueDrainedItem {
  /** The full text submitted to the model (expanded paste payloads included). */
  readonly payload: string;
  /** The short line the drain echoes into the transcript (the collapsed `[pasted N lines …]` form). */
  readonly display: string;
  /** False when the user input was already echoed when it first arrived (for example, a late steer). */
  readonly echoOnDrain?: false;
}

export interface TuiTurnQueueAddOptions {
  readonly echoOnDrain?: boolean;
  /** The scheduled task whose fire this item is, so cancelling the task can take it back out. */
  readonly scheduledTaskId?: string;
}

export const TUI_TURN_QUEUE_MAX_ITEMS = 100;
export const TUI_TURN_QUEUE_MAX_PAYLOAD_BYTES = 4 * 1024 * 1024;

export type TuiTurnQueueLimitReason = "item-limit" | "byte-limit";

export interface TuiTurnQueueAddAccepted {
  readonly accepted: true;
  readonly item: ChatActiveTurnQueueItem;
}

export interface TuiTurnQueueAddRejected {
  readonly accepted: false;
  readonly reason: TuiTurnQueueLimitReason;
  readonly payloadBytes: number;
}

export type TuiTurnQueueAddResult = TuiTurnQueueAddAccepted | TuiTurnQueueAddRejected;

export interface TuiTurnQueue {
  /**
   * Queue a line submitted while a turn is in flight. `display` is the short transcript-echo form
   * (paste tokens kept collapsed) — it defaults to the payload itself, so callers without a collapsed
   * form pass just the text. The result is explicit so callers cannot silently drop a rejected turn.
   */
  readonly add: (text: string, display?: string, options?: TuiTurnQueueAddOptions) => TuiTurnQueueAddResult;
  /** Dequeue the OLDEST item for the next turn (drain order preserved). Undefined when empty. */
  readonly shiftNext: () => TuiTurnQueueDrainedItem | undefined;
  /** Remove + return the NEWEST item's text (alt+↑ pop-to-edit). Undefined when empty. */
  readonly popLast: () => string | undefined;
  readonly size: () => number;
  /** The line-mode active-turn queue snapshot shape — exactly what /queue renders. */
  readonly snapshot: () => ChatActiveTurnQueueSnapshot;
  readonly remove: (id: number) => ChatActiveTurnQueueMutationReceipt;
  readonly edit: (id: number, text: string) => ChatActiveTurnQueueMutationReceipt;
  readonly clear: () => ChatActiveTurnQueueMutationReceipt;
  /**
   * Coalesce a fire of scheduled task `taskId` into a queued item with the same prompt. A scheduled
   * item records the task, so cancelling one of several tasks sharing it keeps the item for the rest.
   * Returns false when no item has this prompt (the caller queues it with `add`).
   */
  readonly mergeScheduled: (prompt: string, taskId: string) => boolean;
  /**
   * Detach scheduled task `taskId` from the queue; an item no other live task still holds is removed.
   * Returns the removed items.
   */
  readonly removeScheduled: (taskId: string) => readonly ChatActiveTurnQueueItem[];
  /** Mirror the App's busy flag so snapshot.activeTurn/status stay honest for /queue. */
  readonly noteTurnActive: (active: boolean) => void;
  /** Subscribe to item changes (add/drain/pop/remove/edit/clear); returns unsubscribe. */
  readonly onChanged: (listener: (snapshot: ChatActiveTurnQueueSnapshot) => void) => () => void;
}

export function createTuiTurnQueue(): TuiTurnQueue {
  const items: ChatActiveTurnQueueItem[] = [];
  // W1-13 — the short transcript-echo form per item id (paste tokens kept collapsed). Kept beside
  // the items so the /queue snapshot shape stays byte-identical to the line-mode contract.
  const displays = new Map<number, string>();
  const suppressDrainEcho = new Set<number>();
  // Every scheduled task whose fire an item stands for (several when fires of one prompt coalesced).
  const scheduledTasksOf = new Map<number, Set<string>>();
  const listeners = new Set<(snapshot: ChatActiveTurnQueueSnapshot) => void>();
  let queuedPayloadBytes = 0;
  let nextId = 1;
  let turnActive = false;

  const snapshot = (): ChatActiveTurnQueueSnapshot => ({
    // Reuse the line-mode base (protocol, policy, inspect, safety) so the two surfaces can never drift.
    ...emptyChatActiveTurnQueueSnapshot(),
    status: turnActive ? "active" : "idle",
    activeTurn: turnActive,
    totals: {
      queued: items.length,
      afterTurnCommands: 0, // TUI slash commands dispatch immediately — only next-turn inputs queue here
      nextTurnInputs: items.length,
      loopCommands: 0
    },
    items: [...items]
  });

  const notify = (): void => {
    const snap = snapshot();
    for (const listener of [...listeners]) {
      listener(snap);
    }
  };

  const receipt = (input: {
    readonly action: ChatActiveTurnQueueMutationReceipt["action"];
    readonly status: ChatActiveTurnQueueMutationReceipt["status"];
    readonly requestedId?: number;
    readonly removed: readonly ChatActiveTurnQueueItem[];
    readonly edited?: readonly ChatActiveTurnQueueItem[];
    readonly before: ChatActiveTurnQueueSnapshot["totals"];
  }): ChatActiveTurnQueueMutationReceipt => {
    const after = snapshot();
    return {
      protocol: "omega-chat-active-turn-queue-mutation/v0",
      action: input.action,
      status: input.status,
      ...(input.requestedId !== undefined ? { requestedId: input.requestedId } : {}),
      removed: input.removed,
      ...(input.edited !== undefined ? { edited: input.edited } : {}),
      blocked: [], // TUI items live in this store (no readline buffer) — mutations are never blocked
      totals: { before: input.before, after: after.totals },
      inspect: after.inspect,
      safety: after.safety
    };
  };

  return {
    add(text, display, options) {
      const item = buildTuiQueueItem(nextId, text);
      const payloadBytes = utf8ByteLength(item.input);
      const reason = queueLimitReason(items.length + 1, queuedPayloadBytes + payloadBytes);
      if (reason !== undefined) {
        return { accepted: false, reason, payloadBytes };
      }
      nextId += 1;
      items.push(item);
      queuedPayloadBytes += payloadBytes;
      const displayLine = display?.trim();
      if (displayLine !== undefined && displayLine.length > 0 && displayLine !== item.input) {
        displays.set(item.id, displayLine);
      }
      if (options?.echoOnDrain === false) {
        suppressDrainEcho.add(item.id);
      }
      if (options?.scheduledTaskId !== undefined) {
        scheduledTasksOf.set(item.id, new Set([options.scheduledTaskId]));
      }
      notify();
      return { accepted: true, item };
    },
    shiftNext() {
      const item = items.shift();
      if (item === undefined) {
        return undefined;
      }
      queuedPayloadBytes -= utf8ByteLength(item.input);
      const display = displays.get(item.id) ?? item.input;
      displays.delete(item.id);
      scheduledTasksOf.delete(item.id);
      const echoOnDrain = suppressDrainEcho.delete(item.id) ? false : undefined;
      notify();
      return { payload: item.input, display, ...(echoOnDrain === false ? { echoOnDrain } : {}) };
    },
    popLast() {
      const item = items.pop();
      if (item === undefined) {
        return undefined;
      }
      queuedPayloadBytes -= utf8ByteLength(item.input);
      displays.delete(item.id);
      suppressDrainEcho.delete(item.id);
      scheduledTasksOf.delete(item.id);
      notify();
      return item.input;
    },
    size() {
      return items.length;
    },
    snapshot,
    remove(id) {
      const before = snapshot().totals;
      const index = items.findIndex((item) => item.id === id);
      if (index < 0) {
        return receipt({ action: "remove", status: "not-found", requestedId: id, removed: [], before });
      }
      const removed = items.splice(index, 1);
      queuedPayloadBytes -= utf8ByteLength(removed[0]?.input ?? "");
      displays.delete(id);
      suppressDrainEcho.delete(id);
      scheduledTasksOf.delete(id);
      const out = receipt({ action: "remove", status: "removed", requestedId: id, removed, before });
      notify();
      return out;
    },
    edit(id, text) {
      const before = snapshot().totals;
      const nextText = text.trim();
      if (nextText.length === 0) {
        return receipt({ action: "edit", status: "empty", requestedId: id, removed: [], before });
      }
      const index = items.findIndex((item) => item.id === id);
      if (index < 0) {
        return receipt({ action: "edit", status: "not-found", requestedId: id, removed: [], before });
      }
      const current = items[index] as ChatActiveTurnQueueItem;
      const currentBytes = utf8ByteLength(current.input);
      const nextBytes = utf8ByteLength(nextText);
      const reason = queueLimitReason(items.length, queuedPayloadBytes - currentBytes + nextBytes);
      if (reason !== undefined) {
        return receipt({ action: "edit", status: "limit", requestedId: id, removed: [], before });
      }
      // Mirror the line-mode edit: input + preview are rewritten in place; id/kind stay stable.
      // An explicit edit replaces the whole text, so any collapsed-paste echo form is stale — drop it.
      const edited: ChatActiveTurnQueueItem = { ...current, input: nextText, preview: previewQueueInput(nextText) };
      items[index] = edited;
      queuedPayloadBytes += nextBytes - currentBytes;
      displays.delete(id);
      suppressDrainEcho.delete(id);
      scheduledTasksOf.delete(id);
      const out = receipt({ action: "edit", status: "edited", requestedId: id, removed: [], edited: [edited], before });
      notify();
      return out;
    },
    clear() {
      const before = snapshot().totals;
      const removed = items.splice(0, items.length);
      queuedPayloadBytes = 0;
      displays.clear();
      suppressDrainEcho.clear();
      scheduledTasksOf.clear();
      const out = receipt({ action: "clear", status: removed.length > 0 ? "cleared" : "empty", removed, before });
      if (removed.length > 0) {
        notify();
      }
      return out;
    },
    mergeScheduled(prompt, taskId) {
      const input = prompt.trim();
      const same = items.filter((item) => item.input === input);
      if (same.length === 0) {
        return false;
      }
      // Prefer a scheduled copy; an operator's own line with this text stays untagged, so a cancel never takes it.
      const scheduled = same.find((item) => scheduledTasksOf.has(item.id));
      if (scheduled !== undefined) {
        scheduledTasksOf.get(scheduled.id)?.add(taskId);
      }
      return true;
    },
    removeScheduled(taskId) {
      const removed: ChatActiveTurnQueueItem[] = [];
      for (const item of items) {
        const tasks = scheduledTasksOf.get(item.id);
        if (tasks === undefined || !tasks.delete(taskId)) continue;
        if (tasks.size === 0) removed.push(item);
      }
      if (removed.length === 0) {
        return [];
      }
      for (const item of removed) {
        items.splice(items.indexOf(item), 1);
        queuedPayloadBytes -= utf8ByteLength(item.input);
        displays.delete(item.id);
        suppressDrainEcho.delete(item.id);
        scheduledTasksOf.delete(item.id);
      }
      notify();
      return removed;
    },
    noteTurnActive(active) {
      turnActive = active;
    },
    onChanged(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    }
  };
}

/**
 * Narrow a controller's exposed turn queue back out (the live controller attaches its instance as
 * `turnQueue`). Returns undefined for controllers without one (mock/demo) — the App then creates a
 * local instance of the SAME implementation, so there is still only one queue shape.
 */
export function tuiTurnQueueOf(controller: unknown): TuiTurnQueue | undefined {
  if (typeof controller !== "object" || controller === null) {
    return undefined;
  }
  const candidate = (controller as { turnQueue?: unknown }).turnQueue;
  if (typeof candidate !== "object" || candidate === null) {
    return undefined;
  }
  const queue = candidate as Partial<TuiTurnQueue>;
  return typeof queue.add === "function" &&
    typeof queue.shiftNext === "function" &&
    typeof queue.popLast === "function" &&
    typeof queue.snapshot === "function" &&
    typeof queue.onChanged === "function"
    ? (candidate as TuiTurnQueue)
    : undefined;
}

/**
 * The queue preview panel's footer. Every action it names executes: alt+↑ pops the newest item into
 * the composer (App.tsx) and /queue lists/removes/edits/clears this same queue (queue-surface.ts).
 */
export function formatQueuePreviewFooter(total: number, shown: number, modelTurnSteerable = true): string {
  const hidden = Math.max(0, total - shown);
  // OMEGA-QA-003 — this panel is the second place that advertised ⌃S as "steer now" unconditionally.
  // It reads the same policy as the composer footer so the two cannot promise different things about
  // the same key while a shell or slash command holds the HUD.
  const manage = `${busyComposerSteerVerb(modelTurnSteerable)} · alt+↑ edit last · /queue manage`;
  return hidden > 0 ? `…and ${hidden} more · ${manage}` : manage;
}

export function formatTuiTurnQueueAddRefusal(result: TuiTurnQueueAddRejected): string {
  return result.reason === "item-limit"
    ? `turn not queued — the TUI queue is full (${TUI_TURN_QUEUE_MAX_ITEMS} items maximum)`
    : `turn not queued — the TUI queue payload limit was reached (${TUI_TURN_QUEUE_MAX_PAYLOAD_BYTES / (1024 * 1024)} MiB maximum)`;
}

function queueLimitReason(itemCount: number, payloadBytes: number): TuiTurnQueueLimitReason | undefined {
  if (itemCount > TUI_TURN_QUEUE_MAX_ITEMS) {
    return "item-limit";
  }
  if (payloadBytes > TUI_TURN_QUEUE_MAX_PAYLOAD_BYTES) {
    return "byte-limit";
  }
  return undefined;
}

function utf8ByteLength(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

function buildTuiQueueItem(id: number, text: string): ChatActiveTurnQueueItem {
  const input = text.trim();
  const slash = input.startsWith("/");
  const token = slash ? input.split(/\s+/, 1)[0]?.toLowerCase() : undefined;
  return {
    id,
    input,
    preview: previewQueueInput(input),
    // The App only queues model-turn inputs (slash commands dispatch immediately, even while busy) —
    // so every item drains on the next model turn; a slash line (e.g. rewritten via /queue edit)
    // is labelled as such.
    kind: slash ? "model-turn-slash" : "next-turn-prompt",
    disposition: "queue",
    drain: "next-model-turn",
    ...(token !== undefined ? { token } : {})
  };
}

/** Same cap as the line-mode queue's preview, so /queue rows read identically for both surfaces. */
function previewQueueInput(value: string, max = 80): string {
  return value.length <= max ? value : `${value.slice(0, Math.max(0, max - 3))}...`;
}
