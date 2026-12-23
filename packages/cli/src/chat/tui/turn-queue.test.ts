import { describe, expect, it, vi } from "vitest";
import {
  createTuiTurnQueue,
  createTuiTurnQueuePersistence,
  formatQueuePreviewFooter,
  formatTuiTurnQueueAddRefusal,
  runNextTuiQueueItem,
  TUI_TURN_QUEUE_MAX_ITEMS,
  TUI_TURN_QUEUE_MAX_PAYLOAD_BYTES,
  tuiTurnQueueOf,
  type TuiTurnQueueAddResult,
  type TuiTurnQueuePersistedState
} from "./turn-queue.js";

function queuedItem(result: TuiTurnQueueAddResult) {
  if (!result.accepted) {
    throw new Error(`queue add rejected: ${result.reason}`);
  }
  return result.item;
}

function rejectedResult(result: TuiTurnQueueAddResult) {
  if (result.accepted) {
    throw new Error("queue add unexpectedly accepted");
  }
  return result;
}

describe("createTuiTurnQueue — one queue in the line-mode active-turn snapshot shape", () => {
  it("adds items with stable incrementing ids and the active-turn-queue snapshot shape", () => {
    const queue = createTuiTurnQueue();
    const first = queuedItem(queue.add("write the report"));
    const second = queuedItem(queue.add("then email it"));
    expect(first.id).toBe(1);
    expect(second.id).toBe(2);

    const snap = queue.snapshot();
    expect(snap.protocol).toBe("omega-chat-active-turn-queue/v0");
    expect(snap.items.map((i) => i.input)).toEqual(["write the report", "then email it"]);
    expect(snap.totals).toEqual({ queued: 2, afterTurnCommands: 0, nextTurnInputs: 2, loopCommands: 0 });
    // Base contract fields ride along unchanged (what queue-surface renders).
    expect(snap.policy.stopCancel).toBe("abort-active-turn");
    expect(snap.inspect.command).toBe("/queue --json");
    expect(snap.safety.modelTurn).toBe(false);
  });

  it("classifies prompts vs slash lines; prompts drain on the next model turn", () => {
    const queue = createTuiTurnQueue();
    const prompt = queuedItem(queue.add("  summarize the diff  "));
    const slash = queuedItem(queue.add("/status --json"));
    expect(prompt).toMatchObject({ input: "summarize the diff", kind: "next-turn-prompt", drain: "next-model-turn", disposition: "queue" });
    expect(prompt.token).toBeUndefined();
    expect(slash).toMatchObject({ kind: "model-turn-slash", token: "/status", drain: "next-model-turn" });
  });

  it("caps the preview at 80 chars (same rule as the line-mode queue)", () => {
    const queue = createTuiTurnQueue();
    const item = queuedItem(queue.add("x".repeat(100)));
    expect(item.preview.length).toBe(80);
    expect(item.preview.endsWith("...")).toBe(true);
    expect(item.input.length).toBe(100); // the full text still runs
  });

  it("bounds adds by item count without consuming an id or notifying on refusal", () => {
    const queue = createTuiTurnQueue();
    for (let index = 0; index < TUI_TURN_QUEUE_MAX_ITEMS; index += 1) {
      expect(queue.add(`turn ${index}`).accepted).toBe(true);
    }
    const before = queue.snapshot();
    const listener = vi.fn();
    queue.onChanged(listener);
    const rejected = rejectedResult(queue.add("one too many"));
    expect(rejected).toMatchObject({ accepted: false, reason: "item-limit" });
    expect(formatTuiTurnQueueAddRefusal(rejected)).toContain("100 items maximum");
    expect(queue.snapshot()).toEqual(before);
    expect(listener).not.toHaveBeenCalled();
    queue.shiftNext();
    expect(queuedItem(queue.add("after drain")).id).toBe(TUI_TURN_QUEUE_MAX_ITEMS + 1);
  });

  it("bounds total payload by UTF-8 bytes, including multibyte text and one oversized item", () => {
    const exact = "x".repeat(TUI_TURN_QUEUE_MAX_PAYLOAD_BYTES);
    const queue = createTuiTurnQueue();
    expect(queue.add(exact).accepted).toBe(true);
    const byteRejected = rejectedResult(queue.add("x"));
    expect(byteRejected).toMatchObject({ accepted: false, reason: "byte-limit", payloadBytes: 1 });
    expect(formatTuiTurnQueueAddRefusal(byteRejected)).toContain("4 MiB maximum");

    const unicodeQueue = createTuiTurnQueue();
    const emoji = "🙂";
    const multibyte = emoji.repeat(Math.floor(TUI_TURN_QUEUE_MAX_PAYLOAD_BYTES / Buffer.byteLength(emoji, "utf8")) + 1);
    expect(Buffer.byteLength(multibyte, "utf8")).toBeGreaterThan(TUI_TURN_QUEUE_MAX_PAYLOAD_BYTES);
    expect(unicodeQueue.add(multibyte)).toMatchObject({ accepted: false, reason: "byte-limit" });
  });

  it("releases payload bytes on drain, pop, remove, edit, and clear", () => {
    const payload = "x".repeat(TUI_TURN_QUEUE_MAX_PAYLOAD_BYTES);
    const queue = createTuiTurnQueue();
    expect(queue.add(payload).accepted).toBe(true);
    expect(queue.shiftNext()?.payload).toBe(payload);
    expect(queue.add(payload).accepted).toBe(true);
    expect(queue.popLast()).toBe(payload);
    expect(queue.add(payload).accepted).toBe(true);
    queue.clear();

    const blockedEdit = queuedItem(queue.add("a"));
    queue.add("b");
    expect(queue.edit(blockedEdit.id, payload).status).toBe("limit");
    expect(queue.snapshot().items[0]?.input).toBe("a");
    queue.clear();

    const editable = queuedItem(queue.add("small"));
    expect(queue.edit(editable.id, payload).status).toBe("edited");
    expect(queue.add("x").accepted).toBe(false);
    expect(queue.edit(editable.id, "small").status).toBe("edited");
    expect(queue.remove(editable.id).status).toBe("removed");
    expect(queue.add(payload).accepted).toBe(true);
    queue.clear();
    expect(queue.add(payload).accepted).toBe(true);
  });

  it("shiftNext drains in arrival order; popLast releases the newest (alt+↑)", () => {
    const queue = createTuiTurnQueue();
    queue.add("first");
    queue.add("second");
    queue.add("third");
    expect(queue.popLast()).toBe("third");
    expect(queue.shiftNext()).toEqual({ payload: "first", display: "first" });
    expect(queue.shiftNext()).toEqual({ payload: "second", display: "second" });
    expect(queue.shiftNext()).toBeUndefined();
    expect(queue.popLast()).toBeUndefined();
    expect(queue.size()).toBe(0);
  });

  it("moves a queued item to a one-based position without changing its id", () => {
    const queue = createTuiTurnQueue();
    const first = queuedItem(queue.add("first"));
    const second = queuedItem(queue.add("second"));
    const third = queuedItem(queue.add("third"));
    expect(queue.move(third.id, 1).status).toBe("moved");
    expect(queue.snapshot().items.map((item) => item.input)).toEqual(["third", "first", "second"]);
    expect(queue.snapshot().items[0]?.id).toBe(third.id);
    expect(queue.move(first.id, 0).status).toBe("invalid-position");
    expect(queue.move(99, 1).status).toBe("not-found");
    expect(second.id).toBe(2);
  });

  it("round-trips persisted queue state and keeps restored work held until /queue move or edit", () => {
    const source = createTuiTurnQueue();
    const first = queuedItem(source.add("first", "first display"));
    const second = queuedItem(source.add("second", undefined, { echoOnDrain: false }));
    const target = createTuiTurnQueue();
    expect(target.restore(source.persistedState())).toBe(2);
    expect(target.snapshot().items.map((item) => item.input)).toEqual(["first", "second"]);
    expect(target.shiftNext()).toBeUndefined();
    expect(target.size()).toBe(2);
    const fresh = queuedItem(target.add("after"));
    expect(fresh.id).toBe(first.id + 2);
    expect(target.shiftNext()).toEqual({ payload: "after", display: "after" });
    expect(target.shiftNext()).toBeUndefined();
    expect(target.move(second.id, 1).status).toBe("moved");
    expect(target.shiftNext()).toEqual({ payload: "second", display: "second", echoOnDrain: false });
    expect(target.shiftNext()).toBeUndefined();
    expect(target.edit(first.id, "first, revised").status).toBe("edited");
    expect(target.shiftNext()).toEqual({ payload: "first, revised", display: "first, revised" });
    expect(target.size()).toBe(0);
  });

  it("W1-13 — an item queued with a display line drains {payload, display}: the expanded paste runs, the short token echoes", () => {
    const queue = createTuiTurnQueue();
    const payload = `summarize this\n${"log line\n".repeat(300)}`;
    queue.add(payload, "summarize this [pasted 300 lines — sent in full]");
    // The /queue snapshot keeps the REAL input (what runs) — display is echo-only.
    expect(queue.snapshot().items[0]?.input).toBe(payload.trim());
    expect(queue.shiftNext()).toEqual({
      payload: payload.trim(),
      display: "summarize this [pasted 300 lines — sent in full]"
    });
  });

  it("can suppress a second transcript echo for input that was already shown", () => {
    const queue = createTuiTurnQueue();
    queue.add("late steer payload", "late steer display", { echoOnDrain: false });
    expect(queue.shiftNext()).toEqual({
      payload: "late steer payload",
      display: "late steer display",
      echoOnDrain: false,
    });
  });

  it("W1-13 — /queue edit rewrites the text, so the stale collapsed-paste display is dropped", () => {
    const queue = createTuiTurnQueue();
    const item = queuedItem(queue.add("big payload text", "[pasted 12 lines — sent in full]"));
    queue.edit(item.id, "new explicit text");
    expect(queue.shiftNext()).toEqual({ payload: "new explicit text", display: "new explicit text" });
  });

  it("noteTurnActive flips snapshot.activeTurn + status (what /queue reports mid-turn)", () => {
    const queue = createTuiTurnQueue();
    expect(queue.snapshot()).toMatchObject({ activeTurn: false, status: "idle" });
    queue.noteTurnActive(true);
    expect(queue.snapshot()).toMatchObject({ activeTurn: true, status: "active" });
    queue.noteTurnActive(false);
    expect(queue.snapshot().status).toBe("idle");
  });

  it("remove: by id with a receipt; unknown id → not-found", () => {
    const queue = createTuiTurnQueue();
    queue.add("keep me");
    const target = queuedItem(queue.add("remove me"));
    const receipt = queue.remove(target.id);
    expect(receipt.protocol).toBe("omega-chat-active-turn-queue-mutation/v0");
    expect(receipt.status).toBe("removed");
    expect(receipt.removed.map((i) => i.input)).toEqual(["remove me"]);
    expect(receipt.totals.before.queued).toBe(2);
    expect(receipt.totals.after.queued).toBe(1);
    expect(queue.snapshot().items.map((i) => i.input)).toEqual(["keep me"]);

    const missing = queue.remove(99);
    expect(missing.status).toBe("not-found");
    expect(missing.requestedId).toBe(99);
    expect(queue.size()).toBe(1);
  });

  it("edit: rewrites input + preview in place (id stable); empty text and unknown ids are honest", () => {
    const queue = createTuiTurnQueue();
    const item = queuedItem(queue.add("old text"));
    const edited = queue.edit(item.id, "  new text  ");
    expect(edited.status).toBe("edited");
    expect(edited.edited?.[0]).toMatchObject({ id: item.id, input: "new text", preview: "new text" });
    expect(queue.snapshot().items[0]?.input).toBe("new text");

    expect(queue.edit(item.id, "   ").status).toBe("empty");
    expect(queue.edit(42, "whatever").status).toBe("not-found");
    expect(queue.snapshot().items[0]?.input).toBe("new text"); // failed mutations change nothing
  });

  it("clear: removes everything with a receipt; clearing an empty queue says so", () => {
    const queue = createTuiTurnQueue();
    queue.add("a");
    queue.add("b");
    const receipt = queue.clear();
    expect(receipt.status).toBe("cleared");
    expect(receipt.removed.map((i) => i.input)).toEqual(["a", "b"]);
    expect(queue.size()).toBe(0);
    expect(queue.clear().status).toBe("empty");
  });

  it("mutations are never blocked (TUI items live in this store, not a readline buffer)", () => {
    const queue = createTuiTurnQueue();
    const item = queuedItem(queue.add("editable"));
    expect(queue.edit(item.id, "changed").blocked).toEqual([]);
    expect(queue.remove(item.id).blocked).toEqual([]);
    expect(queue.clear().blocked).toEqual([]);
  });

  it("onChanged fires on every item mutation with the fresh snapshot; unsubscribe stops it", () => {
    const queue = createTuiTurnQueue();
    const seen: number[] = [];
    const stop = queue.onChanged((snap) => seen.push(snap.totals.queued));
    const item = queuedItem(queue.add("one")); // → 1
    queue.add("two"); // → 2
    queue.edit(item.id, "one edited"); // → 2
    queue.remove(item.id); // → 1
    queue.shiftNext(); // → 0
    expect(seen).toEqual([1, 2, 2, 1, 0]);
    stop();
    queue.add("silent");
    expect(seen).toEqual([1, 2, 2, 1, 0]);
  });

  it("failed mutations (not-found/empty) do not notify", () => {
    const queue = createTuiTurnQueue();
    const listener = vi.fn();
    queue.onChanged(listener);
    queue.remove(7);
    queue.edit(7, "text");
    queue.clear(); // empty → no change
    expect(listener).not.toHaveBeenCalled();
  });
});

describe("a session that opens after something was queued", () => {
  const inputs = (queue: ReturnType<typeof createTuiTurnQueue>): string[] => queue.snapshot().items.map((item) => item.input);
  const saved = (...prompts: string[]): TuiTurnQueuePersistedState => {
    const source = createTuiTurnQueue();
    for (const prompt of prompts) { source.add(prompt); }
    return source.persistedState();
  };

  it("restore with keepWaiting puts the saved items first and keeps the new ones as they were", () => {
    const queue = createTuiTurnQueue();
    const typed = queuedItem(queue.add("typed payload", "typed display"));
    queue.add("/tools", "/tools", { echoOnDrain: false, run: "slash" });
    expect(queue.restore(saved("saved one", "saved two"), { keepWaiting: true })).toBe(2);
    expect(inputs(queue)).toEqual(["saved one", "saved two", "typed payload", "/tools"]);
    expect(new Set(queue.snapshot().items.map((item) => item.id)).size).toBe(4);
    expect(queue.snapshot().items[2]?.id).toBe(typed.id); // the number on screen does not change
    expect(queue.shiftNext()).toEqual({ payload: "typed payload", display: "typed display" });
    expect(queue.shiftNext()).toEqual({ payload: "/tools", display: "/tools", echoOnDrain: false, run: "slash" });
    expect(queue.shiftNext()).toBeUndefined(); // the saved ones are held
    expect(queuedItem(queue.add("later")).id).toBeGreaterThan(4);
  });

  it("keeps the new items when the session has no saved queue or an unreadable one", () => {
    for (const value of [undefined, { protocol: "something else" }]) {
      const queue = createTuiTurnQueue();
      queue.add("typed");
      expect(queue.restore(value, { keepWaiting: true })).toBe(0);
      expect(queue.shiftNext()).toEqual({ payload: "typed", display: "typed" });
    }
  });

  it("keeps a new item over the limit, and saves a record that can be read again", () => {
    const queue = createTuiTurnQueue();
    queue.add("typed");
    const full = saved(...Array.from({ length: TUI_TURN_QUEUE_MAX_ITEMS }, (_, index) => `saved ${index}`));
    expect(queue.restore(full, { keepWaiting: true })).toBe(TUI_TURN_QUEUE_MAX_ITEMS);
    expect(queue.size()).toBe(TUI_TURN_QUEUE_MAX_ITEMS + 1);
    expect(createTuiTurnQueue().restore(queue.persistedState())).toBe(TUI_TURN_QUEUE_MAX_ITEMS);
    expect(queue.shiftNext()?.payload).toBe("typed");
  });

  it("takeWaiting takes what was sent now and leaves the held items", () => {
    const queue = createTuiTurnQueue();
    queue.add("one");
    queue.add("!ls", "!ls", { run: "shell" });
    queue.restore(saved("saved"), { keepWaiting: true });
    expect(queue.takeWaiting()).toEqual([{ input: "one" }, { input: "!ls", run: "shell" }]);
    expect(inputs(queue)).toEqual(["saved"]);
    expect(queue.takeWaiting()).toEqual([]);
  });

  it("saves with the live session: what waits moves along, what is held stays with its own record", async () => {
    const records = new Map<string, readonly string[]>();
    let live = "a";
    const queue = createTuiTurnQueue();
    const persistence = createTuiTurnQueuePersistence<object>(queue, {
      liveRecordId: () => live,
      save: async (_store, id, state) => { records.set(id, state.items.map((item) => item.input)); }
    });
    queue.add("sent while it opened");
    expect(persistence.begin({}, "a", saved("held in a"))).toBe(1);
    expect(records.get("a")).toEqual(["held in a", "sent while it opened"]);
    expect(persistence.switchTo(saved("an older copy"))).toBe(1); // the same session: nothing is replaced
    expect(inputs(queue)).toEqual(["held in a", "sent while it opened"]);

    live = "b";
    expect(persistence.switchTo(saved("held in b"))).toBe(1);
    await persistence.written();
    expect(records.get("a")).toEqual(["held in a"]);
    expect(records.get("b")).toEqual(["held in b", "sent while it opened"]);

    live = "c"; // `/new`: no saved queue to restore, the queue on screen goes along
    queue.add("sent after the switch");
    await persistence.written();
    expect(records.get("b")).toEqual([]);
    expect(records.get("c")).toEqual(["held in b", "sent while it opened", "sent after the switch"]);
  });
});

describe("queued commands", () => {
  const runner = (busyAfter: readonly string[]) => {
    const ran: string[] = [];
    let busy = false;
    const run = (kind: string) => (text: string): void => { ran.push(`${kind} ${text}`); busy = busyAfter.includes(text); };
    return { ran, runner: { isBusy: () => busy, echo: (text: string) => { ran.push(`echo ${text}`); }, submit: run("submit"), slash: run("slash"), shell: run("shell") } };
  };

  it("run as commands, in order, and stop at the first one that is still working", () => {
    const queue = createTuiTurnQueue();
    queue.add("/instant", "/instant", { echoOnDrain: false, run: "slash" });
    queue.add("! make test", "!make test", { echoOnDrain: false, run: "shell" });
    queue.add("a message");
    const first = runner(["make test"]);
    runNextTuiQueueItem(queue, first.runner);
    expect(first.ran).toEqual(["slash /instant", "shell make test"]);
    const second = runner([]);
    queue.add("another message");
    runNextTuiQueueItem(queue, second.runner);
    expect(second.ran).toEqual(["echo a message", "submit a message"]);
    expect(queue.size()).toBe(1);
  });

  it("are never saved, and become text when edited into text", () => {
    const queue = createTuiTurnQueue();
    queue.add("/tools", "/tools", { run: "slash" });
    queue.add("!ls", "!ls", { run: "shell" });
    expect(queue.persistedState().items).toEqual([]);
    const [slash, shell] = queue.snapshot().items;
    expect([queue.commandOf(slash!.id), queue.commandOf(shell!.id)]).toEqual(["slash", "shell"]);
    queue.edit(slash!.id, "/tools all");
    queue.edit(shell!.id, "list the files");
    expect(queue.shiftNext()).toEqual({ payload: "/tools all", display: "/tools all", run: "slash" });
    expect(queue.shiftNext()).toEqual({ payload: "list the files", display: "list the files" });
  });

  it("popLast can pass over them: a command cannot steer a turn", () => {
    const queue = createTuiTurnQueue();
    queue.add("a message");
    queue.add("/tools", "/tools", { run: "slash" });
    expect(queue.popLast({ messagesOnly: true })).toBe("a message");
    expect(queue.popLast({ messagesOnly: true })).toBeUndefined();
    expect(queue.popLast()).toBe("/tools");
  });
});

describe("tuiTurnQueueOf — narrowing the controller's exposed queue", () => {
  it("returns the queue when a controller carries one, undefined otherwise", () => {
    const queue = createTuiTurnQueue();
    expect(tuiTurnQueueOf({ turnQueue: queue })).toBe(queue);
    expect(tuiTurnQueueOf({})).toBeUndefined();
    expect(tuiTurnQueueOf(undefined)).toBeUndefined();
    expect(tuiTurnQueueOf({ turnQueue: { add: () => undefined } })).toBeUndefined(); // wrong shape
  });
});

describe("formatQueuePreviewFooter", () => {
  it("advertises steer-now, edit, and management; prefixes hidden count only when cut off", () => {
    // OMEGA-QA-003 — the ⌃S half is no longer a constant promise. This panel and the composer
    // footer render the SAME policy, so they cannot describe one keystroke differently while a
    // shell or slash command holds the HUD and no steer would register.
    expect(formatQueuePreviewFooter(2, 2)).toBe("⌃S steer now · alt+↑ edit last · /queue manage");
    expect(formatQueuePreviewFooter(6, 4)).toBe("…and 2 more · ⌃S steer now · alt+↑ edit last · /queue manage");
  });

  it("says queue-now when nothing steerable is running", () => {
    expect(formatQueuePreviewFooter(2, 2, false)).toBe("⌃S queue now · alt+↑ edit last · /queue manage");
    expect(formatQueuePreviewFooter(6, 4, false)).toBe("…and 2 more · ⌃S queue now · alt+↑ edit last · /queue manage");
  });
});
