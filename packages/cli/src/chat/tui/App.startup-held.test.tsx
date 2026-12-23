/**
 * What is typed or sent while a session starts, switches or fails to start is never lost, and runs once.
 *
 * Each test puts the text into the exact moment under test (inside the controller's own "starting" or
 * "ready" frame, or right after a session switch began), so a fast machine cannot hide the fault and a
 * slow one cannot cause a false alarm.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { InMemoryDurableRunStore, InMemoryMemoryStore, type DurableRunStore } from "@omega/core";
import { ChatApp } from "./App.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { createLiveTuiController } from "./live-controller.js";
import { savedDirectoryTrustDecision } from "../directory-trust.js";
import { setManagedSettingsSystemPathForTests } from "../managed-settings.js";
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

/** The lines are together in the message box: below everything else on the screen, in this order. */
const inBox = (frame: string, lines: readonly string[]): boolean => {
  const at = lines.map((line) => frame.lastIndexOf(line));
  return at.every((position, index) => position >= 0 && (index === 0 || position > at[index - 1]!));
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

describe("what must be in force before the first turn", () => {
  /** What was true when the first model request left, and what the chat had said by then. */
  function watchFirstRequest(controller: ChatTuiController, provider: ContextPressureProvider) {
    const watched = {
      seen: {} as { mode?: string | undefined; browser?: string | undefined; said?: string },
      messages: (): readonly { text: string }[] => [],
    };
    const push = provider.requests.push.bind(provider.requests);
    provider.requests.push = (...requests) => {
      if (provider.requests.length === 0) {
        watched.seen = {
          mode: controller.permissionMode?.(),
          browser: controller.browserAutonomy?.(),
          said: watched
            .messages()
            .map((message) => message.text)
            .join("\n"),
        };
      }
      return push(...requests);
    };
    return watched;
  }
  /** Save a chat setting in the user's config, as `/config` does. */
  const saveUserConfig = (chat: Record<string, unknown>): Promise<void> =>
    writeFile(path.join(process.env.OMEGA_HOME!, "config.json"), JSON.stringify({ chat }));
  const isStarting = (status: Partial<TuiStatus>): boolean => status.statusLabel === "starting";
  const isReady = (ui: ReturnType<typeof renderOn>) => (): void => {
    expect(ui.c().status.some((status) => status.sessionReady === true)).toBe(true);
  };
  const send = async (ui: ReturnType<typeof renderOn>, text: string): Promise<void> => {
    ui.stdin.write(text);
    await vi.waitFor(() => expect(ui.frame()).toContain(text));
    ui.stdin.write("\r");
  };

  it("runs a command that restricts before a message sent earlier, and drops the command it undoes", async () => {
    const { controller, provider } = await createPressureController({ autoFold: false });
    const ran: string[] = [];
    const slash = controller.dispatchSlash!.bind(controller);
    let ready = false;
    controller.dispatchSlash = (line) => {
      if (ready) {
        ran.push(`${line} after ${provider.requests.length} requests`);
      }
      slash(line);
    };
    const ui = renderOn(
      controller,
      {
        initialSubmits: [
          "first question",
          "/sandbox off",
          "/tools",
          "/sandbox on",
          "/permissions revoke 1",
        ].map((text) => ({ text })),
      },
      (status) => {
        if (status.sessionReady === true) {
          ready = true;
        }
      },
    );
    await vi.waitFor(() => expect(ran.some((line) => line.startsWith("/tools"))).toBe(true), {
      timeout: 30_000,
    });
    expect(ran.slice(0, 2)).toEqual([
      "/sandbox on after 0 requests",
      "/permissions revoke 1 after 0 requests",
    ]);
    expect(ran).toHaveLength(3);
    expect(sent(provider, ["first question"])).toEqual(["first question"]);
    const messages = ui.c().messages.map((message) => message.text);
    expect(messages.some((text) => text.includes("It replaces “/sandbox off”"))).toBe(true);
  }, 90_000);

  it("/queue clear drops the messages sent before it and the saved queue; none of them reaches the model", async () => {
    const store = new InMemoryDurableRunStore();
    const workspaceRoot = await createGitTestWorkspace("omega-tui-held-");
    const id = await savedSession(store, workspaceRoot, "chat-cleared-queue", ["saved one"]);
    const { controller, provider } = await createPressureController({
      autoFold: false,
      store,
      workspaceRoot,
      args: ["--session", id],
    });
    const all = [
      "saved one",
      "first question",
      "second question",
      "sent after the clear",
      "typed when ready",
    ];
    const ui = renderOn(controller, {
      initialSubmits: [
        "first question",
        "second question",
        "/queue clear",
        "sent after the clear",
      ].map((text) => ({ text })),
    });
    await vi.waitFor(() => expect(settledCount(ui.c().status)).toBeGreaterThanOrEqual(1), {
      timeout: 30_000,
    });
    await send(ui, "typed when ready");
    await vi.waitFor(() => expect(sent(provider, ["typed when ready"])).toHaveLength(1), {
      timeout: 20_000,
    });
    expect(sent(provider, all)).toEqual(["sent after the clear", "typed when ready"]);
    expect(queued(controller)).toEqual([]);
    await controller.shutdown!();
    expect(await savedPrompts(store, id)).toEqual([]);
  }, 90_000);

  it("/mode sent while the session starts is in force before an earlier message runs, against a looser saved mode", async () => {
    const { controller, provider } = await createPressureController({ autoFold: false });
    await saveUserConfig({ permissionMode: "full-access" });
    const watched = watchFirstRequest(controller, provider);
    const ui = renderOn(controller, {
      initialSubmits: ["first question", "/mode plan", "/browser approve"].map((text) => ({
        text,
      })),
    });
    watched.messages = () => ui.c().messages;
    await vi.waitFor(() => expect(sent(provider, ["first question"])).toHaveLength(1), {
      timeout: 30_000,
    });
    expect(watched.seen).toMatchObject({ mode: "plan", browser: "approve" });
    expect(watched.seen.said).toContain("permission mode → plan");
    expect(ui.c().status.some((status) => status.mode === "plan")).toBe(true);
  }, 90_000);

  it("a mode saved with /features while the session starts is in force before the first message runs", async () => {
    const { controller, provider } = await createPressureController({
      autoFold: false,
      args: ["--yolo"],
    });
    const watched = watchFirstRequest(controller, provider);
    renderOn(controller, {
      initialSubmits: ["first question", "/features permissions plan"].map((text) => ({ text })),
    });
    await vi.waitFor(() => expect(sent(provider, ["first question"])).toHaveLength(1), {
      timeout: 30_000,
    });
    expect(watched.seen.mode).toBe("plan");
  }, 90_000);

  it("Shift+Tab while the session starts is in force before the first message runs", async () => {
    const { controller, provider } = await createPressureController({ autoFold: false });
    await saveUserConfig({ permissionMode: "full-access" });
    const watched = watchFirstRequest(controller, provider);
    const pending: (boolean | undefined)[] = [];
    const ui = renderOn(controller, { initialSubmits: [{ text: "first question" }] }, (status) => {
      if (!isStarting(status)) {
        return;
      }
      setImmediate(() => {
        pending.push(ui.c().status.some((frame) => frame.sessionReady === true));
        ui.stdin.write("\u001B[Z"); // default → auto-edit
        ui.stdin.write("\u001B[Z"); // auto-edit → plan
      });
    });
    watched.messages = () => ui.c().messages;
    await vi.waitFor(() => expect(sent(provider, ["first question"])).toHaveLength(1), {
      timeout: 30_000,
    });
    expect(pending).toEqual([false]);
    expect(watched.seen.mode).toBe("plan");
  }, 90_000);

  it.each([
    ["/mode plan against managed policy", [], ["/mode plan"], "not permitted by managed policy"],
    ["a --mode value that is no mode", ["--mode", "plann"], [], "is not a permission mode"],
  ])(
    "%s: says so, sends nothing, and the messages go back into the message box",
    async (_name, args, commands, why) => {
      const { controller, provider } = await createPressureController({ autoFold: false, args });
      const policy = path.join(process.env.OMEGA_HOME!, "managed.json");
      await writeFile(
        policy,
        JSON.stringify({ modes: { allowedModes: ["default", "auto-edit"] } }),
      );
      setManagedSettingsSystemPathForTests(policy);
      try {
        const ui = renderOn(controller, {
          initialSubmits: ["first question", ...commands, "second question"].map((text) => ({
            text,
          })),
          initialDraft: "not sent yet",
        });
        await vi.waitFor(isReady(ui), { timeout: 20_000 });
        await vi.waitFor(() =>
          expect(
            inBox(ui.frame(), ["first question", "second question", "not sent yet"]),
            ui.frame(),
          ).toBe(true),
        );
        await vi.waitFor(() =>
          expect(ui.frame().split("second question"), ui.frame()).toHaveLength(2),
        ); // only the box: nothing was sent, so there is no bubble
        const said = ui.c().messages.map((message) => message.text);
        expect(said).toContainEqual(
          expect.stringMatching(new RegExp(`${why}.*still default`, "s")),
        );
        expect(said.some((text) => text.startsWith("Your 2 messages were not sent"))).toBe(true);
        expect(ui.frame()).not.toMatch(/permission mode → plan/);
        expect(controller.permissionMode!()).toBe("default");
        // The first request is the next one the user sends, with everything that came back.
        ui.stdin.write("\r");
        await vi.waitFor(() => expect(provider.requests.length).toBeGreaterThan(0), {
          timeout: 20_000,
        });
        expect(lastUserText(provider.requests[0]!)).toMatch(
          /first question\s+second question\s+not sent yet/,
        );
      } finally {
        setManagedSettingsSystemPathForTests(undefined);
      }
    },
    90_000,
  );

  it.each([[["--mode", "plan"]], [["--mode=plan"]]])(
    "the command line %j beats a looser saved mode",
    async (args) => {
      const { controller, provider } = await createPressureController({ autoFold: false, args });
      await saveUserConfig({ permissionMode: "full-access" });
      const watched = watchFirstRequest(controller, provider);
      renderOn(controller, { initialSubmits: [{ text: "first question" }] });
      await vi.waitFor(() => expect(sent(provider, ["first question"])).toHaveLength(1), {
        timeout: 30_000,
      });
      expect(watched.seen.mode).toBe("plan");
    },
    90_000,
  );

  it("/stop on the first screen takes the message back, before the unsent draft, and nothing that waited runs", async () => {
    const { controller, provider } = await createPressureController({ autoFold: false });
    const shell = vi.spyOn(controller, "runShell");
    const ui = renderOn(controller, {
      initialSubmits: ["first question", "!echo waited", "/stop"].map((text) => ({ text })),
      initialDraft: "not sent yet",
    });
    await vi.waitFor(isReady(ui), { timeout: 20_000 });
    await vi.waitFor(() =>
      expect(inBox(ui.frame(), ["first question", "not sent yet"]), ui.frame()).toBe(true),
    );
    expect(
      ui
        .c()
        .messages.some((message) => message.text.includes("Stopped before it ran: “!echo waited”")),
    ).toBe(true);
    expect(queued(controller)).toEqual([]);
    expect(provider.requests).toEqual([]);
    ui.stdin.write("\r");
    await vi.waitFor(() => expect(provider.requests.length).toBeGreaterThan(0), {
      timeout: 20_000,
    });
    expect(lastUserText(provider.requests[0]!)).toMatch(/first question\s+not sent yet/);
    expect(sent(provider, ["first question"])).toEqual([]);
    expect(shell).toHaveBeenCalledTimes(1); // handed over while starting, never run
  }, 90_000);

  it.each([
    ["/mode auto-edit", "auto-edit"],
    ["/mode full-access", "full-access"],
  ])(
    "%s covers only the messages sent after it",
    async (command, mode) => {
      const { controller, provider } = await createPressureController({ autoFold: false });
      const inForce: string[] = [];
      const push = provider.requests.push.bind(provider.requests);
      provider.requests.push = (...requests) => {
        for (const request of requests) {
          inForce.push(`${lastUserText(request)}: ${controller.permissionMode!()}`);
        }
        return push(...requests);
      };
      const ui = renderOn(controller, {
        initialSubmits: ["first question", command, "second question"].map((text) => ({ text })),
      });
      await vi.waitFor(() => expect(sent(provider, ["second question"])).toHaveLength(1), {
        timeout: 30_000,
      });
      expect(inForce.filter((line) => /^(first|second) question/.test(line))).toEqual([
        "first question: default",
        `second question: ${mode}`,
      ]);
      const said = ui.c().messages.map((message) => message.text);
      expect(said.filter((text) => text.startsWith("permission mode →"))).toHaveLength(1);
    },
    90_000,
  );

  it("a looser mode that managed policy refuses holds back only the messages sent after it", async () => {
    const { controller, provider } = await createPressureController({ autoFold: false });
    const policy = path.join(process.env.OMEGA_HOME!, "managed.json");
    await writeFile(policy, JSON.stringify({ modes: { allowedModes: ["default", "plan"] } }));
    setManagedSettingsSystemPathForTests(policy);
    try {
      const all = ["first question", "second question"];
      const ui = renderOn(controller, {
        initialSubmits: [all[0]!, "/mode full-access", all[1]!].map((text) => ({ text })),
      });
      await vi.waitFor(
        () =>
          expect(
            ui.c().messages.some((message) => message.text.startsWith("Your message was not sent")),
          ).toBe(true),
        { timeout: 30_000 },
      );
      expect(sent(provider, all)).toEqual(["first question"]);
      expect(queued(controller)).toEqual([]);
      await vi.waitFor(() => expect(ui.frame().split("second question")).toHaveLength(2)); // in the box only
      expect(controller.permissionMode!()).toBe("default");
    } finally {
      setManagedSettingsSystemPathForTests(undefined);
    }
  }, 90_000);

  it("Shift+Tab to a looser mode covers only the messages sent after it", async () => {
    const { controller, provider } = await createPressureController({ autoFold: false });
    const watched = watchFirstRequest(controller, provider);
    const ui = renderOn(controller, { initialSubmits: [{ text: "first question" }] }, (status) => {
      if (isStarting(status)) {
        setImmediate(() => {
          ui.stdin.write("\u001B[Z"); // default → auto-edit
        });
      }
    });
    await vi.waitFor(() => expect(sent(provider, ["first question"])).toHaveLength(1), {
      timeout: 30_000,
    });
    expect(watched.seen.mode).toBe("default");
    await vi.waitFor(() => expect(controller.permissionMode!()).toBe("auto-edit"), {
      timeout: 20_000,
    });
  }, 90_000);

  it.each([
    [["/permission-profile full-access", "question", "/permission-profile use readonly"], "plan"],
    [["/permission-profile use full-access", "question", "/mode plan"], "plan"],
    [["/mode full-access", "question", "/PERM-PROFILE readonly"], "plan"],
    [["question", "/permission-profile use full-access", "/mode auto-edit"], "default"],
    [["question", "/permission-mode full-access"], "default"],
    [["/mode plan", "question", "/permission-profile full-access"], "plan"],
  ])(
    "%j, with the last one sent while starting, on the ready frame or in the turn: the question has %s",
    async (lines, mode) => {
      for (const when of ["starting", "ready", "turn"] as const) {
        const { controller, provider } = await createPressureController({ autoFold: false });
        const release = provider.holdNextTurn();
        const last = lines.at(-1)!;
        const looser = mode !== "plan" || last.includes("full-access");
        const sendLast = (): void => {
          const target = /^\/mode (.+)$/u.exec(last)?.[1];
          if (target === undefined) {
            controller.dispatchSlash!(last);
          } else {
            controller.setPermissionMode!(target as "plan");
          }
        };
        const before = when === "starting" ? lines : lines.slice(0, -1);
        let done = when === "starting";
        const ui = renderOn(
          controller,
          { initialSubmits: before.map((text) => ({ text })) },
          (status) => {
            if (status.sessionReady === true && when === "ready" && !done) {
              done = true;
              sendLast();
            }
          },
        );
        await vi.waitFor(() => expect(sent(provider, ["question"])).toHaveLength(1), {
          timeout: 30_000,
        });
        if (!done) {
          sendLast();
        }
        // A looser choice in a chat that is ready is for the running turn too: the user sees it run.
        if (when === "starting" || !looser) {
          expect(controller.permissionMode!(), when).toBe(mode);
        }
        release();
        await vi.waitFor(() => expect(settledCount(ui.c().status)).toBeGreaterThan(0), {
          timeout: 20_000,
        });
        if (!looser) {
          expect(controller.permissionMode!(), `${when}, after the turn`).toBe(mode);
        }
        ui.unmount();
      }
    },
    120_000,
  );

  it("in a chat that is ready, a permission command is in force before the next key", async () => {
    const { controller } = await createPressureController({ autoFold: false });
    const c = collector();
    await controller.start(c.handlers);
    controller.dispatchSlash!("/permission-profile use full-access");
    expect(controller.permissionMode!()).toBe("full-access");
    controller.setPermissionMode!("plan");
    await vi.waitFor(() => expect(c.status.at(-1)?.busy).toBe(false));
    expect(controller.permissionMode!()).toBe("plan");
  }, 60_000);

  it("/trust sent between two messages opens after both, and the note says so", async () => {
    const workspaceRoot = await createGitTestWorkspace("omega-tui-held-");
    const { controller, provider } = await createPressureController({
      autoFold: false,
      workspaceRoot,
    });
    const releaseFirst = provider.holdNextTurn();
    const ui = renderOn(controller, {
      workspaceRoot,
      initialSubmits: ["first question", "/trust", "second question"].map((text) => ({ text })),
    });
    const all = ["first question", "second question"];
    await vi.waitFor(() => expect(sent(provider, all)).toEqual(["first question"]), {
      timeout: 30_000,
    });
    expect(ui.frame().replace(/\s+/gu, " ")).toContain(
      "/trust opens once everything you sent is done, also what you send after it. Until then nothing changes.",
    );
    const card = /Directory trust check|trust check/u;
    expect(ui.frame()).not.toMatch(card);
    const releaseSecond = provider.holdNextTurn();
    releaseFirst();
    await vi.waitFor(() => expect(sent(provider, all)).toEqual(all), { timeout: 20_000 });
    expect(ui.frame()).not.toMatch(card);
    releaseSecond();
    await vi.waitFor(() => expect(ui.frame()).toMatch(card), { timeout: 20_000 });
  }, 90_000);

  it("/queue edit and /queue move change what waits, before any of it runs", async () => {
    const { controller, provider } = await createPressureController({ autoFold: false });
    const all = ["first question", "second question", "better question"];
    renderOn(controller, {
      initialSubmits: [all[0]!, all[1]!, "/queue edit 1 better question", "/queue move 2 1"].map(
        (text) => ({ text }),
      ),
    });
    await vi.waitFor(() => expect(sent(provider, ["better question"])).toHaveLength(1), {
      timeout: 30_000,
    });
    expect(sent(provider, all)).toEqual(["second question", "better question"]);
  }, 90_000);

  it("/schedule cancel and /trust reset act while the session starts, not after it", async () => {
    const workspaceRoot = await createGitTestWorkspace("omega-tui-held-");
    const { controller, provider } = await createPressureController({
      autoFold: false,
      trusted: true,
      workspaceRoot,
    });
    const due = (prompt: string) =>
      controller.scheduleTask!({ prompt, trigger: { kind: "once", at: Date.now() - 1 } });
    const cancelled = await due("cancelled question");
    await due("scheduled question");
    const atReady: { status?: string | undefined; trust?: string | undefined } = { trust: "unset" };
    renderOn(
      controller,
      {
        workspaceRoot,
        initialSubmits: [`/schedule cancel ${cancelled.id}`, "/trust reset", "first question"].map(
          (text) => ({ text }),
        ),
      },
      (status) => {
        if (status.sessionReady === true) {
          atReady.status = controller.listScheduledTasks!().find(
            (task) => task.id === cancelled.id,
          )?.status;
          atReady.trust = savedDirectoryTrustDecision({ workspaceRoot });
        }
      },
    );
    // Both tasks were due before the session started. The one that was not cancelled runs.
    const all = ["first question", "cancelled question", "scheduled question"];
    await vi.waitFor(() => expect(sent(provider, all)).toHaveLength(2), { timeout: 30_000 });
    expect(sent(provider, all)).toEqual(["first question", "scheduled question"]);
    expect(atReady).toEqual({ status: "cancelled", trust: undefined });
  }, 90_000);
});
