/**
 * What is typed or sent while a session starts, switches or fails to start is never lost, and runs once.
 *
 * Each test puts the text into the exact moment under test (inside the controller's own "starting" or
 * "ready" frame, or right after a session switch began), so a fast machine cannot hide the fault and a
 * slow one cannot cause a false alarm.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { rm } from "node:fs/promises";
import path from "node:path";
import { InMemoryDurableRunStore, InMemoryMemoryStore, type DurableRunStore } from "@omega/core";
import { ChatApp } from "./App.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { createLiveTuiController } from "./live-controller.js";
import { createTuiTurnQueue, tuiTurnQueueOf, type TuiTurnQueue } from "./turn-queue.js";
import {
  collector,
  createGitTestWorkspace,
  createPressureController,
  lastUserText,
  registerSettleCleanup,
  runSettleCleanups,
  settledCount,
  type ContextPressureProvider,
  type SettleCollector,
} from "./settle-fixture.test-helper.js";
import type { ChatTuiController, TuiEventHandlers, TuiStatus } from "./types.js";

/** Tests must never read the developer's real home (saved logins reorder the auth menu). */
vi.mock("../reusable-login.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../reusable-login.js")>()),
  detectReusableLogins: () => [],
}));

const { render, cleanup } = createTrackedInkRenderer();
afterEach(async () => {
  cleanup();
  await runSettleCleanups();
});

const STATUS = {
  model: "fixture",
  branch: "main",
  sandbox: true,
  turn: 0,
  inputTokens: 0,
  outputTokens: 0,
  costUsd: 0,
  busy: false,
  statusLabel: "ready",
} as TuiStatus;

const queueOf = (controller: ChatTuiController): TuiTurnQueue => tuiTurnQueueOf(controller)!;
const queued = (controller: ChatTuiController): string[] =>
  queueOf(controller)
    .snapshot()
    .items.map((item) => item.input);
/** How often each of `texts` reached the model as the newest user message, in order of arrival. */
const sent = (provider: ContextPressureProvider, texts: readonly string[]): string[] =>
  provider.requests.map(lastUserText).filter((text) => texts.includes(text));

/** The App on a real controller, with every frame recorded; `onStatus` runs inside the frame. */
function renderOn(
  real: ChatTuiController,
  props: Partial<Parameters<typeof ChatApp>[0]> = {},
  onStatus?: (status: Partial<TuiStatus>) => void,
) {
  const recorded: { c?: SettleCollector } = {};
  const wrapped = Object.create(real) as ChatTuiController;
  (wrapped as { start: ChatTuiController["start"] }).start = (handlers: TuiEventHandlers) => {
    recorded.c = collector({
      ...handlers,
      onStatus: (status) => {
        handlers.onStatus(status);
        onStatus?.(status);
      },
    });
    return real.start(recorded.c.handlers);
  };
  const ui = render(
    <ChatApp controller={wrapped} initialStatus={STATUS} columns={120} {...props} />,
  );
  return { ...ui, frame: () => ui.lastFrame() ?? "", c: () => recorded.c! };
}

/** Everything the queue ever showed, as one list per change. */
const recordQueue = (controller: ChatTuiController): string[][] => {
  const seen: string[][] = [];
  queueOf(controller).onChanged((snapshot) => {
    seen.push(snapshot.items.map((item) => item.input));
  });
  return seen;
};

/** A session on `store` with these prompts saved in its queue; returns its id. */
async function savedSession(
  store: DurableRunStore,
  workspaceRoot: string,
  id: string,
  prompts: readonly string[],
): Promise<string> {
  const { controller } = await createPressureController({
    autoFold: false,
    store,
    workspaceRoot,
    args: ["--session", id],
  });
  await controller.start(collector().handlers);
  for (const prompt of prompts) {
    queueOf(controller).add(prompt);
  }
  await controller.shutdown!();
  return id;
}

const savedPrompts = async (store: DurableRunStore, session: string): Promise<string[]> => {
  const records = await store.list();
  const record = records.find((candidate) => JSON.stringify(candidate).includes(session));
  const saved = record?.metadata?.["tuiTurnQueue"] as { items?: { input: string }[] } | undefined;
  return (saved?.items ?? []).map((item) => item.input);
};

describe("text sent while the session starts", () => {
  it("runs once, in the order sent, and leaves the unsent draft in the message box", async () => {
    const { controller, provider } = await createPressureController({ autoFold: false });
    const texts = ["first question", "second question", "third question"];
    const seen = recordQueue(controller);
    let third = false;
    const ui = renderOn(
      controller,
      { initialSubmits: [{ text: texts[0]! }, { text: texts[1]! }], initialDraft: "not sent yet" },
      (status) => {
        // Sent when the controller already reports "ready" but the App still shows "starting": it queues.
        if (status.sessionReady === true && !third) {
          third = true;
          queueOf(controller).add(texts[2]!);
        }
      },
    );
    await vi.waitFor(() => expect(new Set(sent(provider, texts)).size).toBe(3), {
      timeout: 30_000,
    });
    expect(seen).toContainEqual(texts.slice(0, 2));
    await vi.waitFor(() => expect(queued(controller)).toEqual([]));
    await vi.waitFor(() => expect(settledCount(ui.c().status)).toBeGreaterThanOrEqual(3), {
      timeout: 20_000,
    });
    expect(ui.frame()).toContain("not sent yet");
    expect(sent(provider, texts)).toEqual(texts);
  }, 90_000);

  it("keeps a draft that is still being typed while the session becomes ready", async () => {
    const { controller, provider } = await createPressureController({ autoFold: false });
    const ui = renderOn(controller, { initialDraft: "draft from the first screen" });
    ui.stdin.write(", edited");
    await vi.waitFor(() => expect(ui.frame()).toContain("draft from the first screen, edited"));
    await vi.waitFor(
      () => expect(ui.c().status.some((status) => status.sessionReady === true)).toBe(true),
      { timeout: 20_000 },
    );
    ui.stdin.write(" twice");
    await vi.waitFor(() =>
      expect(ui.frame()).toContain("draft from the first screen, edited twice"),
    );
    expect(provider.requests).toEqual([]);
  }, 60_000);

  it("runs a command and the messages around it in the order they were sent", async () => {
    const { controller, provider } = await createPressureController({ autoFold: false });
    const seen = recordQueue(controller);
    const order: string[] = [];
    let requests = 0;
    const slash = controller.dispatchSlash!.bind(controller);
    controller.dispatchSlash = (line) => {
      requests = provider.requests.length;
      order.push(...sent(provider, ["before it", "after it"]), line);
      slash(line);
    };
    const ui = renderOn(controller, {
      initialSubmits: [{ text: "before it" }, { text: "/tools" }, { text: "after it" }],
    });

    await vi.waitFor(() => expect(sent(provider, ["after it"])).toHaveLength(1), {
      timeout: 30_000,
    });
    expect(seen).toContainEqual(["before it", "/tools", "after it"]);
    // The first call is the App handing the line over while the session starts; the second one runs it.
    expect(order).toEqual(["/tools", "before it", "/tools"]);
    expect(requests).toBeGreaterThan(0);
    expect(sent(provider, ["/tools"])).toEqual([]);
    expect(
      ui
        .c()
        .messages.some(
          (message) => message.role === "system" && /file_read|terminal/.test(message.text),
        ),
    ).toBe(true);
  }, 90_000);

  it("comes after the prompts saved with the session, which stay held", async () => {
    const store = new InMemoryDurableRunStore();
    const workspaceRoot = await createGitTestWorkspace("omega-tui-held-");
    const id = await savedSession(store, workspaceRoot, "chat-saved-queue", [
      "saved one",
      "saved two",
    ]);
    const { controller, provider } = await createPressureController({
      autoFold: false,
      store,
      workspaceRoot,
      args: ["--session", id],
    });
    const seen: string[][] = [];
    renderOn(controller, { initialSubmits: [{ text: "typed now" }] }, (status) => {
      if (status.sessionReady === true) {
        seen.push(queued(controller));
      }
    });

    await vi.waitFor(() => expect(sent(provider, ["typed now"])).toEqual(["typed now"]), {
      timeout: 30_000,
    });
    expect(seen[0]).toEqual(["saved one", "saved two", "typed now"]);
    expect(queued(controller)).toEqual(["saved one", "saved two"]);
    expect(sent(provider, ["saved one", "saved two"])).toEqual([]);
    await controller.shutdown!();
    expect(await savedPrompts(store, id)).toEqual(["saved one", "saved two"]);
  }, 90_000);
});

describe("the ready step of the controller", () => {
  it("runs what the queue holds at that moment, one message at a time", async () => {
    const { controller, provider } = await createPressureController({ autoFold: false });
    const c = collector();
    const onStatus = c.handlers.onStatus;
    const started = controller.start({
      ...c.handlers,
      onStatus: (status) => {
        onStatus(status);
        if (status.sessionReady === true) {
          queueOf(controller).add("arrived with the ready frame");
        }
      },
    });
    controller.submit("sent before the session was ready");
    await started;

    await vi.waitFor(() => expect(settledCount(c.status)).toBe(1), { timeout: 30_000 });
    expect(sent(provider, ["sent before the session was ready"])).toHaveLength(1);
    // Nobody but the App runs the next item, and it was not started beside the first turn.
    expect(queued(controller)).toEqual(["arrived with the ready frame"]);
    expect(sent(provider, ["arrived with the ready frame"])).toEqual([]);
  }, 60_000);

  it("runs a prompt that was queued only on the ready frame", async () => {
    const { controller, provider } = await createPressureController({ autoFold: false });
    const c = collector();
    const onStatus = c.handlers.onStatus;
    await controller.start({
      ...c.handlers,
      onStatus: (status) => {
        onStatus(status);
        if (status.sessionReady === true) {
          queueOf(controller).add("late arrival");
        }
      },
    });
    await vi.waitFor(() => expect(sent(provider, ["late arrival"])).toEqual(["late arrival"]), {
      timeout: 30_000,
    });
    expect(
      c.messages.filter((message) => message.role === "user" && message.text === "late arrival"),
    ).toHaveLength(1);
    expect(queued(controller)).toEqual([]);
  }, 60_000);
});

describe("text sent while /resume switches the session", () => {
  it("moves to the resumed session, after its held prompts, and leaves no copy behind", async () => {
    const store = new InMemoryDurableRunStore();
    const workspaceRoot = await createGitTestWorkspace("omega-tui-held-");
    const target = await savedSession(store, workspaceRoot, "chat-switch-target", [
      "saved in the target",
    ]);
    const { controller, provider } = await createPressureController({
      autoFold: false,
      store,
      workspaceRoot,
      args: ["--session", "chat-switch-from"],
    });
    let switching = false;
    const ui = renderOn(controller, {}, (status) => {
      // What the App does with Enter while the command holds the session.
      if (status.statusLabel === "running /resume" && !switching) {
        switching = true;
        queueOf(controller).add("typed during the switch");
      }
    });
    await vi.waitFor(
      () => expect(ui.c().status.some((status) => status.sessionReady === true)).toBe(true),
      { timeout: 20_000 },
    );
    ui.stdin.write(`/resume ${target}`);
    await vi.waitFor(() => expect(ui.frame()).toContain(`/resume ${target}`));
    ui.stdin.write("\r");
    await vi.waitFor(
      () =>
        expect(sent(provider, ["typed during the switch"])).toEqual(["typed during the switch"]),
      { timeout: 30_000 },
    );
    expect(queued(controller)).toEqual(["saved in the target"]);
    await vi.waitFor(() => expect(settledCount(ui.c().status)).toBeGreaterThanOrEqual(2), {
      timeout: 20_000,
    });
    ui.stdin.write("draft after the switch");
    await vi.waitFor(() => expect(ui.frame()).toContain("draft after the switch"));
    expect(ui.frame()).toMatch(/you\s+typed during the switch/); // its bubble survives the redraw of the transcript
    await controller.shutdown!();
    expect(await savedPrompts(store, "chat-switch-from")).toEqual([]);
    expect(await savedPrompts(store, target)).toEqual(["saved in the target"]);
  }, 90_000);
});

describe("text sent while a session that cannot start is starting", () => {
  async function brokenController(): Promise<ChatTuiController> {
    const workspaceRoot = await createGitTestWorkspace("omega-tui-held-nostart-");
    const controller = createLiveTuiController({
      io: {
        memory: new InMemoryMemoryStore(),
        workspace: workspaceRoot,
        env: { OMEGA_HOME: path.join(workspaceRoot, "empty-omega-home") },
      },
      args: ["--backend", "openrouter"],
      workspaceRoot,
    });
    registerSettleCleanup(async () => {
      await controller.shutdown?.();
      await rm(workspaceRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
    });
    return controller;
  }
  const inBox = (frame: string, lines: readonly string[]): boolean => {
    const at = lines.map((line) => frame.lastIndexOf(line));
    return at.every(
      (position, index) => position >= 0 && (index === 0 || position > at[index - 1]!),
    );
  };

  it("goes back into the message box in order, before the unsent draft; commands are named", async () => {
    const controller = await brokenController();
    const ui = renderOn(controller, {
      initialSubmits: [{ text: "first question" }, { text: "/tools" }, { text: "second question" }],
      initialDraft: "not sent yet",
    });
    await vi.waitFor(
      () => expect(ui.c().status.some((status) => status.statusLabel === "no backend")).toBe(true),
      { timeout: 20_000 },
    );
    await vi.waitFor(() =>
      expect(
        inBox(ui.frame(), ["first question", "second question", "not sent yet"]),
        ui.frame(),
      ).toBe(true),
    );
    const notes = ui
      .c()
      .messages.filter((message) => message.text.includes("did NOT run"))
      .map((message) => message.text);
    expect(notes).toHaveLength(2);
    expect(notes[0]).toContain("“/tools”");
    expect(notes[1]).toContain("The 2 messages you sent");
    expect(queued(controller)).toEqual([]);
  }, 60_000);

  it("a message sent after the failure also comes back, and a command typed behind it still runs", async () => {
    const controller = await brokenController();
    const commands: string[] = [];
    const ui = renderOn(controller);
    await vi.waitFor(
      () => expect(ui.c().status.some((status) => status.statusLabel === "no backend")).toBe(true),
      { timeout: 20_000 },
    );
    controller.dispatchSlash = (line) => {
      commands.push(line);
    };
    ui.stdin.write("please keep me");
    await vi.waitFor(() => expect(ui.frame()).toContain("please keep me"));
    ui.stdin.write("\r");
    await vi.waitFor(() =>
      expect(ui.c().messages.some((message) => message.text.includes("Not sent"))).toBe(true),
    );
    await vi.waitFor(() => expect(ui.frame().split("please keep me")).toHaveLength(3), {
      timeout: 5_000,
    }); // the bubble and the box
    ui.stdin.write("/tools");
    await vi.waitFor(() => expect(ui.frame()).toContain("/tools"));
    ui.stdin.write("\r");
    await vi.waitFor(() => expect(commands).toEqual(["/tools"]));
    await vi.waitFor(() => expect(ui.frame().split("please keep me")).toHaveLength(3));
  }, 60_000);
});

describe("two messages sent before the first turn is painted", () => {
  it("queues the second one: a second submit would stop the first turn", async () => {
    const turnQueue = createTuiTurnQueue();
    const submitted: string[] = [];
    let h: TuiEventHandlers | undefined;
    const controller = {
      turnQueue,
      start(handlers: TuiEventHandlers) {
        h = handlers;
        handlers.onStatus({ busy: false, statusLabel: "ready" });
      },
      submit(text: string) {
        submitted.push(text);
        h?.onStatus({ busy: true, statusLabel: "agent working" });
      },
      interrupt() {},
      resolveApproval() {},
      stop() {},
    } as unknown as ChatTuiController;
    render(
      <ChatApp
        controller={controller}
        initialStatus={STATUS}
        columns={100}
        initialSubmits={[{ text: "one" }, { text: "two" }]}
      />,
    );
    await vi.waitFor(() =>
      expect(turnQueue.snapshot().items.map((item) => item.input)).toEqual(["two"]),
    );
    expect(submitted).toEqual(["one"]);
    h?.onStatus({ busy: false, statusLabel: "ready", settledTurn: true });
    await vi.waitFor(() => expect(submitted).toEqual(["one", "two"]));
    expect(turnQueue.size()).toBe(0);
  });
});
