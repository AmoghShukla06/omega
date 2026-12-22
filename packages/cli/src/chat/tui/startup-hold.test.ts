import { describe, expect, it } from "vitest";
import {
  dropWaitingCommands,
  holdSlashCommand as hold,
  returnUnsentWork,
  runsBeforeWaitingMessages,
} from "./startup-hold.js";
import {
  createTuiTurnQueue,
  createTuiTurnQueuePersistence,
  TUI_TURN_QUEUE_MAX_ITEMS,
  type TuiTurnQueue,
} from "./turn-queue.js";

const holdSlashCommand = (queue: TuiTurnQueue, line: string): string =>
  hold(queue, line, (text) => text.startsWith("/mode"));
const texts = (queue: TuiTurnQueue): string[] => queue.snapshot().items.map((item) => item.input);
const saved = (...inputs: string[]) => ({
  protocol: "omega-tui-turn-queue/v1",
  items: inputs.map((input, index) => ({ id: index + 1, input })),
});
/** A queue that got these lines, in this order, while the session was starting. */
const sentWhileStarting = (...lines: string[]): TuiTurnQueue => {
  const queue = createTuiTurnQueue();
  for (const line of lines) {
    if (line.startsWith("/")) {
      holdSlashCommand(queue, line);
    } else {
      queue.add(line);
    }
  }
  return queue;
};

describe("which commands run before the messages that wait for the session", () => {
  it.each([
    "/sandbox on",
    "/SANDBOX ON --json",
    "/permissions revoke 3",
    "/allowed-tools revoke 3",
    "/goal stop",
    "/goal halt",
    "/goal cancel",
    "/cancel-task bg-1",
    "/stop-task bg-1",
    "/scripts cancel run-1",
    "/share revoke abc",
  ])("%s goes first", (line) => {
    expect(runsBeforeWaitingMessages(line)).toBe(true);
    expect(texts(sentWhileStarting("one", "/tools", line, "two"))).toEqual([
      line,
      "one",
      "/tools",
      "two",
    ]);
  });

  it.each([
    "/sandbox off",
    "/sandbox",
    "/permissions",
    "/goal run ship it",
    "/goal stopwatch app",
    "/resume-task bg-1",
    "/scripts on",
    "/share",
    "/enable web",
    "/disable web",
    "/tools",
  ])("%s keeps its place", (line) => {
    expect(runsBeforeWaitingMessages(line)).toBe(false);
    expect(texts(sentWhileStarting("one", line, "two"))).toEqual(["one", line, "two"]);
  });

  it("keeps the order among themselves, and comes after prompts held from an earlier session", () => {
    const queue = createTuiTurnQueue();
    queue.restore(saved("held"));
    for (const line of ["/sandbox on", "/goal stop"]) {
      queue.add("message");
      holdSlashCommand(queue, line);
    }
    expect(texts(queue)).toEqual(["held", "/sandbox on", "/goal stop", "message", "message"]);
  });

  it("is not refused by a full queue", () => {
    const queue = createTuiTurnQueue();
    for (let index = 0; index < TUI_TURN_QUEUE_MAX_ITEMS; index += 1) {
      queue.add(`message ${index}`);
    }
    expect(queue.add("one more").accepted).toBe(false);
    holdSlashCommand(queue, "/sandbox on");
    expect(texts(queue)[0]).toBe("/sandbox on");
  });

  it.each([
    [["/sandbox off", "/sandbox on"], ["/sandbox on"]],
    [
      ["/sandbox on", "/sandbox off"],
      ["/sandbox on", "/sandbox off"],
    ],
    [["/goal run ship it", "/goal stop"], ["/goal stop"]],
    [
      ["/continue-task bg-1 go on", "/resume-task bg-2", "/cancel-task bg-1"],
      ["/cancel-task bg-1", "/resume-task bg-2"],
    ],
  ])("the last word on a control wins: %j", (lines, left) => {
    expect(texts(sentWhileStarting(...lines))).toEqual(left);
  });

  it("names the command it replaces", () => {
    const queue = sentWhileStarting("/sandbox off");
    expect(holdSlashCommand(queue, "/sandbox on")).toContain(
      "It replaces “/sandbox off”, which will not run.",
    );
  });
});

describe("/queue while the session starts", () => {
  it("clear drops what waits at that moment, keeps what comes later and every restriction", () => {
    const queue = sentWhileStarting("one", "/sandbox on", "/tools");
    expect(holdSlashCommand(queue, "/queue clear")).toContain(
      "2 waiting items will not run: “one”, “/tools”",
    );
    queue.add("two");
    holdSlashCommand(queue, "/goal stop");
    expect(texts(queue)).toEqual(["/sandbox on", "/goal stop", "two"]);
  });

  it("clear also drops the queue saved with the session, once, and its record", async () => {
    const queue = createTuiTurnQueue();
    const records: Record<string, readonly string[]> = {};
    const persistence = createTuiTurnQueuePersistence<object>(queue, {
      liveRecordId: () => undefined,
      save: async (_store, id, state) => {
        records[id] = state.items.map((item) => item.input);
      },
    });
    holdSlashCommand(queue, "/queued clear --json");
    queue.add("typed after");
    expect(persistence.begin({}, "first", saved("saved one", "saved two"))).toBe(0);
    await persistence.written();
    expect(texts(queue)).toEqual(["typed after"]);
    expect(records).toEqual({ first: ["typed after"] });
    // Only the queue of the session that was starting: the next one opens as usual.
    expect(queue.restore(saved("other session"))).toBe(1);
  });

  it("clear after the saved queue was opened drops the restored prompts, not those of a later session", () => {
    const queue = createTuiTurnQueue();
    queue.restore(saved("saved"));
    holdSlashCommand(queue, "/queue clear");
    expect(texts(queue)).toEqual([]);
    expect(queue.restore(saved("other session"))).toBe(1);
  });

  it("remove acts at once, and never on an item that gets the number later", () => {
    const queue = sentWhileStarting("one", "two");
    expect(holdSlashCommand(queue, "/queue remove 1")).toContain("“one”");
    expect(holdSlashCommand(queue, "/queue rm 3")).toContain("nothing removed");
    queue.add("three");
    expect(texts(queue)).toEqual(["two", "three"]);
  });

  it("edit and move act at once", () => {
    const queue = sentWhileStarting("one", "two", "/tools");
    expect(holdSlashCommand(queue, "/queue edit 1 one,  but better --json")).toContain(
      "edited item 1 in the queue: “one,  but better”",
    );
    expect(holdSlashCommand(queue, "/queue move 2 1")).toContain("moved item 2 to position 1");
    expect(texts(queue)).toEqual(["two", "one,  but better", "/tools"]);
    expect(queue.commandOf(1)).toBeUndefined();
  });

  it("edit and move say when there is nothing to change, and never wait for a later item", () => {
    const queue = sentWhileStarting("one");
    for (const line of ["/queue edit 2 text", "/queue move 2 1"]) {
      expect(holdSlashCommand(queue, line)).toContain("no item 2 waits");
    }
    expect(holdSlashCommand(queue, "/queue mv 1 5")).toBe("nothing moved — the queue has 1 item.");
    expect(texts(queue)).toEqual(["one"]);
  });

  it("no message moves in front of a command that restricts, and that command does not move back", () => {
    const queue = sentWhileStarting("one", "two", "/sandbox on");
    expect(holdSlashCommand(queue, "/queue move 2 1")).toContain("moved item 2 to position 2");
    expect(holdSlashCommand(queue, "/queue move 3 3")).toContain("keeps its place");
    expect(texts(queue)).toEqual(["/sandbox on", "two", "one"]);
  });

  it("an edited command gets the place of the new command", () => {
    const queue = sentWhileStarting("one", "/sandbox on", "two", "/sandbox status");
    holdSlashCommand(queue, "/queue edit 2 /sandbox off");
    expect(texts(queue)).toEqual(["one", "two", "/sandbox status", "/sandbox off"]);
    holdSlashCommand(queue, "/queue edit 4 /goal stop");
    expect(texts(queue)).toEqual(["/goal stop", "one", "two", "/sandbox off"]);
  });

  it("a command cannot become a permission command through an edit", () => {
    const queue = sentWhileStarting("one", "/tools");
    expect(holdSlashCommand(queue, "/queue edit 2 /mode full-access")).toContain("nothing edited");
    expect(texts(queue)).toEqual(["one", "/tools"]);
  });
});

describe("stop while commands wait", () => {
  it("drops them by name, leaves messages to the message box, and keeps restrictions for the start", () => {
    const queue = sentWhileStarting("one", "/tools", "/sandbox on");
    queue.add("!make", "!make", { run: "shell" });
    expect(dropWaitingCommands(queue, { keepFirst: true })).toContain("“/tools”, “!make”");
    expect(texts(queue)).toEqual(["/sandbox on", "one"]);
    expect(dropWaitingCommands(queue, { keepFirst: true })).toBeUndefined();
    expect(dropWaitingCommands(queue, { keepFirst: false })).toContain("“/sandbox on”");
  });
});

describe("work that is not sent", () => {
  it("returns unsent messages in order and names commands, but still runs restrictions", () => {
    const queue = sentWhileStarting("one", "/tools", "/sandbox on", "two");
    const said: string[] = [];
    const box: string[] = [];
    returnUnsentWork(
      queue,
      (text) => {
        said.push(text);
      },
      (text) => {
        box.push(text);
      },
    );
    expect(box).toEqual(["one", "two"]);
    expect(said[0]).toContain("“/tools”");
    expect(texts(queue)).toEqual(["/sandbox on"]);
  });
});
