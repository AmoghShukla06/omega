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

export const TUI_TURN_QUEUE_PERSISTENCE_PROTOCOL = "omega-tui-turn-queue/v1" as const;

export interface TuiTurnQueuePersistedItem {
  readonly id: number;
  readonly input: string;
  readonly display?: string;
  readonly echoOnDrain?: false;
}

export interface TuiTurnQueuePersistedState {
  readonly protocol: typeof TUI_TURN_QUEUE_PERSISTENCE_PROTOCOL;
  readonly items: readonly TuiTurnQueuePersistedItem[];
}

export interface TuiTurnQueue {
  /**
   * Queue a line submitted while a turn is in flight. `display` is the short transcript-echo form
   * (paste tokens kept collapsed) — it defaults to the payload itself, so callers without a collapsed
   * form pass just the text. The result is explicit so callers cannot silently drop a rejected turn.
   */
  readonly add: (text: string, display?: string, options?: TuiTurnQueueAddOptions) => TuiTurnQueueAddResult;
  /**
   * Dequeue the OLDEST item that is not held for the next turn (drain order preserved). Items
   * restored from an earlier session are held until /queue edit or /queue move releases them.
   */
  readonly shiftNext: () => TuiTurnQueueDrainedItem | undefined;
  /** Remove + return the NEWEST item's text (alt+↑ pop-to-edit). Undefined when empty. */
  readonly popLast: () => string | undefined;
  readonly size: () => number;
  /** The line-mode active-turn queue snapshot shape — exactly what /queue renders. */
  readonly snapshot: () => ChatActiveTurnQueueSnapshot;
  readonly remove: (id: number) => ChatActiveTurnQueueMutationReceipt;
  readonly edit: (id: number, text: string) => ChatActiveTurnQueueMutationReceipt;
  /** Move an item to a one-based queue position without changing its id or payload. */
  readonly move: (id: number, position: number) => ChatActiveTurnQueueMutationReceipt;
  readonly clear: () => ChatActiveTurnQueueMutationReceipt;
  /** Return only the durable queue state; payloads are local prompts, never model output. */
  readonly persistedState: () => TuiTurnQueuePersistedState;
  /**
   * Replace the queue from a validated session record. Invalid or oversized state is ignored.
   * Restored items are held: they never drain on their own until /queue edit or /queue move.
   */
  readonly restore: (value: unknown) => number;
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
  // Restored prompts from an earlier session wait for the operator instead of draining on the
  // next settle; an explicit /queue edit or /queue move releases one.
  const held = new Set<number>();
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
      notify();
      return { accepted: true, item };
    },
    shiftNext() {
      const index = items.findIndex((candidate) => !held.has(candidate.id));
      if (index < 0) {
        return undefined;
      }
      const [item] = items.splice(index, 1) as [ChatActiveTurnQueueItem];
      queuedPayloadBytes -= utf8ByteLength(item.input);
      const display = displays.get(item.id) ?? item.input;
      displays.delete(item.id);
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
      held.delete(item.id);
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
      held.delete(id);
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
      held.delete(id);
      const out = receipt({ action: "edit", status: "edited", requestedId: id, removed: [], edited: [edited], before });
      notify();
      return out;
    },
    move(id, position) {
      const before = snapshot().totals;
      const from = items.findIndex((item) => item.id === id);
      if (from < 0) {
        return receipt({ action: "move", status: "not-found", requestedId: id, removed: [], before });
      }
      if (!Number.isInteger(position) || position < 1 || position > items.length) {
        return receipt({ action: "move", status: "invalid-position", requestedId: id, removed: [], before });
      }
      const to = position - 1;
      if (from !== to) {
        const [item] = items.splice(from, 1);
        items.splice(to, 0, item!);
      }
      const moved = items[to] as ChatActiveTurnQueueItem;
      const released = held.delete(id);
      const out = receipt({ action: "move", status: "moved", requestedId: id, removed: [], edited: [moved], before });
      if (from !== to || released) {
        notify();
      }
      return out;
    },
    clear() {
      const before = snapshot().totals;
      const removed = items.splice(0, items.length);
      queuedPayloadBytes = 0;
      displays.clear();
      suppressDrainEcho.clear();
      held.clear();
      const out = receipt({ action: "clear", status: removed.length > 0 ? "cleared" : "empty", removed, before });
      if (removed.length > 0) {
        notify();
      }
      return out;
    },
    persistedState() {
      return {
        protocol: TUI_TURN_QUEUE_PERSISTENCE_PROTOCOL,
        items: items.map((item) => {
          const display = displays.get(item.id);
          return {
            id: item.id,
            input: item.input,
            ...(display === undefined ? {} : { display }),
            ...(suppressDrainEcho.has(item.id) ? { echoOnDrain: false as const } : {})
          };
        })
      };
    },
    restore(value) {
      const parsed = parsePersistedState(value);
      if (parsed === undefined) {
        if (items.length > 0) {
          items.length = 0;
          queuedPayloadBytes = 0;
          displays.clear();
          suppressDrainEcho.clear();
          held.clear();
          notify();
        }
        return 0;
      }
      items.length = 0;
      queuedPayloadBytes = 0;
      displays.clear();
      suppressDrainEcho.clear();
      held.clear();
      let highestId = 0;
      for (const persisted of parsed.items) {
        const item = buildTuiQueueItem(persisted.id, persisted.input);
        items.push(item);
        queuedPayloadBytes += utf8ByteLength(item.input);
        highestId = Math.max(highestId, item.id);
        if (persisted.display !== undefined && persisted.display !== item.input) {
          displays.set(item.id, persisted.display);
        }
        if (persisted.echoOnDrain === false) {
          suppressDrainEcho.add(item.id);
        }
        held.add(item.id);
      }
      nextId = highestId < Number.MAX_SAFE_INTEGER ? highestId + 1 : 1;
      if (parsed.items.length > 0 || value !== undefined) {
        notify();
      }
      return parsed.items.length;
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

function parsePersistedState(value: unknown): TuiTurnQueuePersistedState | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (record.protocol !== TUI_TURN_QUEUE_PERSISTENCE_PROTOCOL || !Array.isArray(record.items)) return undefined;
  const items: TuiTurnQueuePersistedItem[] = [];
  const seen = new Set<number>();
  let bytes = 0;
  for (const raw of record.items) {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
    const item = raw as Record<string, unknown>;
    if (
      typeof item.id !== "number" || !Number.isSafeInteger(item.id) || item.id < 1 || seen.has(item.id) ||
      typeof item.input !== "string" || item.input.trim().length === 0 ||
      (item.display !== undefined && typeof item.display !== "string") ||
      (item.echoOnDrain !== undefined && item.echoOnDrain !== false)
    ) return undefined;
    const input = item.input.trim();
    bytes += utf8ByteLength(input);
    if (items.length >= TUI_TURN_QUEUE_MAX_ITEMS || bytes > TUI_TURN_QUEUE_MAX_PAYLOAD_BYTES) return undefined;
    seen.add(item.id);
    items.push({
      id: item.id,
      input,
      ...(typeof item.display === "string" && item.display.trim().length > 0 ? { display: item.display.trim() } : {}),
      ...(item.echoOnDrain === false ? { echoOnDrain: false as const } : {})
    });
  }
  return { protocol: TUI_TURN_QUEUE_PERSISTENCE_PROTOCOL, items };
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
