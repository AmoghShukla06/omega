import { spawn } from "node:child_process";
import vm from "node:vm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { openBrowserViewer, type BrowserViewer } from "./viewer-bridge.js";
import { get } from "./viewer.test-support.js";

const IMPORT_LINE = 'import RFB from "/novnc/core/rfb.js";';

let SERVED_SCRIPT = "";
let scriptViewer: BrowserViewer | undefined;
beforeAll(async () => {
  scriptViewer = await openBrowserViewer({
    password: "Abcd2345",
    spawnTunnel: () => spawn("cat", [], { stdio: ["pipe", "pipe", "ignore"] }),
  });
  await get(scriptViewer.url);
  SERVED_SCRIPT = (await get(`http://127.0.0.1:${scriptViewer.port}/app.js`)).body;
});
afterAll(async () => {
  await scriptViewer?.close();
});
afterEach(() => {
  vi.useRealTimers();
});

interface Listener {
  readonly type: string;
  readonly fn: (event: FakeEvent) => void;
  readonly capture: boolean;
}
interface FakeEvent {
  readonly type: string;
  target?: FakeNode;
  stopped: boolean;
  defaultPrevented: boolean;
  readonly bubbles?: boolean;
  stopPropagation(): void;
  preventDefault(): void;
  readonly [key: string]: unknown;
}
interface Record_ {
  readonly type: "attributes" | "childList" | "characterData";
  readonly target: FakeNode;
  readonly attributeName?: string;
}
interface ObserveOptions {
  readonly attributes?: boolean;
  readonly attributeFilter?: readonly string[];
  readonly childList?: boolean;
  readonly characterData?: boolean;
  readonly subtree?: boolean;
}
interface FakeObserver {
  readonly callback: (records: Record_[], observer: unknown) => void;
  readonly targets: Array<{ node: FakeNode; options: ObserveOptions }>;
  queue: Record_[];
}

function makeEvent(type: string, init: Record<string, unknown> = {}): FakeEvent {
  return {
    ...init,
    type,
    stopped: false,
    defaultPrevented: false,
    stopPropagation() {
      this.stopped = true;
    },
    preventDefault() {
      this.defaultPrevented = true;
    },
  } as FakeEvent;
}

class FakeClassList {
  readonly names = new Set<string>();
  add(...names: string[]): void {
    for (const name of names) this.names.add(name);
  }
  remove(...names: string[]): void {
    for (const name of names) this.names.delete(name);
  }
  contains(name: string): boolean {
    return this.names.has(name);
  }
  toggle(name: string, force?: boolean): boolean {
    const on = force ?? !this.names.has(name);
    if (on) this.names.add(name);
    else this.names.delete(name);
    return on;
  }
}

class FakeNode {
  readonly listeners: Listener[] = [];
  readonly dataset: Record<string, string>;
  readonly children: FakeNode[] = [];
  readonly classList = new FakeClassList();
  parent: FakeNode | undefined;
  private shownHidden = false;
  private shownDisabled = false;
  private text = "";
  constructor(
    readonly name: string,
    private readonly page: FakePage,
  ) {
    const node = this;
    const kebab = (key: string) =>
      `data-${key.replace(/[A-Z]/gu, (letter) => `-${letter.toLowerCase()}`)}`;
    // Each dataset write and delete is an attribute change, as in a browser.
    this.dataset = new Proxy<Record<string, string>>(
      {},
      {
        set(target, key, value) {
          target[key as string] = String(value);
          page.mutate({ type: "attributes", target: node, attributeName: kebab(key as string) });
          return true;
        },
        deleteProperty(target, key) {
          const had = Object.hasOwn(target, key);
          delete target[key as string];
          if (had)
            page.mutate({ type: "attributes", target: node, attributeName: kebab(key as string) });
          return true;
        },
      },
    );
  }
  get hidden(): boolean {
    return this.shownHidden;
  }
  set hidden(value: boolean) {
    const was = this.shownHidden;
    this.shownHidden = Boolean(value);
    if (this.shownHidden || was)
      this.page.mutate({ type: "attributes", target: this, attributeName: "hidden" });
  }
  // A focused button that is disabled loses the focus to the body, as in a browser.
  get disabled(): boolean {
    return this.shownDisabled;
  }
  set disabled(value: boolean) {
    this.shownDisabled = Boolean(value);
    if (this.shownDisabled && this.page.active === this) this.page.active = this.page.body;
  }
  get textContent(): string {
    return this.text;
  }
  set textContent(value: string) {
    const was = this.text;
    this.text = String(value);
    // Every sentence the bar was given, in order.
    if (this.name === "status-text") this.page.statusSets.push(this.text);
    if (was !== "" || this.text !== "") this.page.mutate({ type: "childList", target: this });
  }
  addEventListener(
    type: string,
    fn: (event: FakeEvent) => void,
    options?: boolean | { capture?: boolean },
  ): void {
    this.listeners.push({
      type,
      fn,
      capture: options === true || (typeof options === "object" && options.capture === true),
    });
  }
  appendChild(child: FakeNode): void {
    child.parent = this;
    this.children.push(child);
  }
  remove(): void {
    /* the spinner and the meta tags */
  }
  focus(): void {
    if (!this.shownDisabled) this.page.active = this;
  }
  blur(): void {
    if (this.page.active === this) this.page.active = this.page.body;
  }
  dispatchEvent(event: FakeEvent): boolean {
    this.page.fire(this, event);
    return !event.defaultPrevented;
  }
}

type Answer = 204 | 409 | 503;

interface FakeRfbShape {
  viewOnly: boolean;
  focusOnClick: boolean;
  scaleViewport: boolean;
  emit(type: string): void;
}

/** A page with a fake document, a fake noVNC RFB, fake MutationObservers and a `fetch` that answers each report as `answer` says. */
class FakePage {
  /** The bodies of the control reports the page sent, in order. */
  readonly reports: string[] = [];
  /** Every text the page put in the bar's status sentence, in order. */
  readonly statusSets: string[] = [];
  answer: (body: string) => Answer | Promise<Answer> = () => 204;
  readonly window: FakeNode;
  readonly document: FakeNode;
  readonly body: FakeNode;
  readonly nodes = new Map<string, FakeNode>();
  readonly observers: FakeObserver[] = [];
  canvas!: FakeNode;
  rfb!: FakeRfbShape;
  active: FakeNode;
  private ready = false;

  constructor(served: string) {
    this.window = new FakeNode("window", this);
    this.document = new FakeNode("document", this);
    this.body = new FakeNode("body", this);
    this.document.appendChild(this.body);
    this.active = this.body;
    const tree: Array<[string, string]> = [
      ["status", "body"],
      ["spinner", "status"],
      ["status-text", "status"],
      ["control-note", "status"],
      ["take-over", "body"],
      ["hand-back", "body"],
      ["hints", "body"],
      ["hint", "hints"],
      ["hint-fallback", "hints"],
      ["screen", "body"],
    ];
    for (const [id, parent] of tree) {
      const node = new FakeNode(id, this);
      this.nodes.set(id, node);
      (parent === "body" ? this.body : this.nodes.get(parent)!).appendChild(node);
    }
    this.nodes.get("take-over")!.textContent = "Take over";
    this.nodes.get("hand-back")!.textContent = "Hand back";
    this.nodes.get("status-text")!.textContent = "Connecting to the desktop…";
    this.statusSets.length = 0;
    this.body.dataset.state = "connecting";
    for (const id of ["control-note", "take-over", "hand-back", "hint", "hint-fallback"])
      this.nodes.get(id)!.hidden = true;
    this.ready = true;
    const page = this;
    class FakeRfb {
      readonly listeners: Listener[] = [];
      viewOnly = false;
      scaleViewport = true;
      clipViewport = true;
      resizeSession = true;
      background = "";
      focusOnClick = true;
      constructor(target: FakeNode) {
        page.rfb = this;
        page.canvas = new FakeNode("canvas", page);
        target.appendChild(page.canvas);
      }
      addEventListener(type: string, fn: (event: FakeEvent) => void): void {
        this.listeners.push({ type, fn, capture: false });
      }
      emit(type: string): void {
        for (const entry of this.listeners) if (entry.type === type) entry.fn(makeEvent(type));
      }
      focus(): void {
        page.canvas.focus();
      }
      blur(): void {
        page.canvas.blur();
      }
      sendCredentials(): void {
        /* not used */
      }
    }
    class MutationObserver {
      private readonly entry: FakeObserver;
      constructor(callback: (records: Record_[], observer: unknown) => void) {
        this.entry = { callback, targets: [], queue: [] };
        page.observers.push(this.entry);
      }
      observe(node: FakeNode, options: ObserveOptions): void {
        this.entry.targets.push({ node, options });
      }
      disconnect(): void {
        this.entry.targets.length = 0;
        this.entry.queue = [];
      }
      takeRecords(): Record_[] {
        const taken = this.entry.queue;
        this.entry.queue = [];
        return taken;
      }
    }
    const document = Object.assign(this.document, {
      body: this.body,
      querySelector: (selector: string) => {
        if (selector.startsWith('meta[name="')) return { content: "value" };
        if (selector === "#screen canvas") return this.canvas ?? null;
        return null;
      },
      querySelectorAll: () => [],
      getElementById: (id: string) => this.nodes.get(id) ?? null,
    });
    Object.defineProperty(document, "activeElement", { get: () => this.active });
    class Event {
      constructor(readonly type: string) {
        return makeEvent(type);
      }
    }
    class MouseEvent {
      constructor(type: string, init: Record<string, unknown> = {}) {
        return makeEvent(type, init);
      }
    }
    const context = vm.createContext({
      document,
      window: this.window,
      Event,
      MouseEvent,
      FakeRfb,
      MutationObserver,
      history: { replaceState: () => undefined },
      fetch: async (url: string, init: { readonly body: string }) => {
        if (url !== "/control") throw new Error(`unexpected fetch of ${url}`);
        page.reports.push(init.body);
        const status = await page.answer(init.body);
        return { ok: status === 204, status };
      },
      location: { host: "127.0.0.1:1" },
      // Looked up at each call, so the page's waits run on the test's fake timers.
      setTimeout: (fn: () => void, ms?: number) => setTimeout(fn, ms),
      clearTimeout: (id: ReturnType<typeof setTimeout> | undefined) => clearTimeout(id),
      AbortController,
    });
    if (!served.startsWith(IMPORT_LINE))
      throw new Error("Expected the RFB import at the start of the viewer script");
    vm.runInContext(
      `"use strict";\nconst RFB = FakeRfb;\n${served.slice(IMPORT_LINE.length)}`,
      context,
    );
  }

  /** Queues a mutation record for every observer that watches it, and delivers each observer's queue in one microtask. */
  mutate(record: Record_): void {
    if (!this.ready) return;
    for (const observer of this.observers) {
      const watches = observer.targets.some(({ node, options }) => {
        let inScope = node === record.target;
        if (!inScope && options.subtree === true)
          for (let up = record.target.parent; up !== undefined; up = up.parent)
            if (up === node) inScope = true;
        if (!inScope) return false;
        if (record.type === "attributes") {
          const attributes = options.attributes ?? options.attributeFilter !== undefined;
          return (
            attributes &&
            (options.attributeFilter === undefined ||
              options.attributeFilter.includes(record.attributeName!))
          );
        }
        if (record.type === "childList") return options.childList === true;
        return options.characterData === true;
      });
      if (!watches) continue;
      observer.queue.push(record);
      if (observer.queue.length === 1) {
        void Promise.resolve().then(() => {
          const records = observer.queue;
          observer.queue = [];
          if (records.length > 0) observer.callback(records, observer);
        });
      }
    }
  }

  private path(target: FakeNode): FakeNode[] {
    const chain: FakeNode[] = [];
    for (let node: FakeNode | undefined = target; node !== undefined; node = node.parent)
      chain.unshift(node);
    return [this.window, ...chain];
  }

  fire(target: FakeNode, event: FakeEvent): void {
    event.target = target;
    const path = this.path(target);
    const run = (node: FakeNode, capture: boolean | undefined) => {
      for (const entry of [...node.listeners]) {
        if (event.stopped) return;
        if (entry.type !== event.type || (capture !== undefined && entry.capture !== capture))
          continue;
        entry.fn(event);
      }
    };
    for (const node of path.slice(0, -1)) {
      run(node, true);
      if (event.stopped) return;
    }
    run(target, undefined);
    if (event.bubbles === false) return;
    for (const node of path.slice(0, -1).reverse()) {
      if (event.stopped) return;
      run(node, false);
    }
  }

  click(id: string): void {
    this.fire(this.nodes.get(id)!, makeEvent("click"));
  }
  text(id: string): string {
    return this.nodes.get(id)!.textContent;
  }
  hint(): { hidden: boolean; text: string; error: boolean } {
    const node = this.nodes.get("hint")!;
    return {
      hidden: node.hidden,
      text: node.textContent,
      error: node.classList.contains("hint-error"),
    };
  }
  note(): { hidden: boolean; text: string } {
    const node = this.nodes.get("control-note")!;
    return { hidden: node.hidden, text: node.textContent };
  }
}

/** Lets the page's promise chains and the MutationObserver deliveries run. */
async function settle(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
  for (let turn = 0; turn < 30; turn += 1) await Promise.resolve();
}

/** Runs the fake clock `ms` forward, then lets everything that became due settle. */
async function advance(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
  await settle();
}
/** A connected page on fake timers with the agent in control. */
async function connectedPage(): Promise<FakePage> {
  const page = new FakePage(SERVED_SCRIPT);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  page.rfb.emit("connect");
  await settle();
  expect(page.body.dataset.control).toBe("agent");
  return page;
}

/** A connected page with the person in control after a Take over the bridge took. */
async function personInControl(): Promise<FakePage> {
  const page = await connectedPage();
  page.click("take-over");
  await settle();
  expect(page.body.dataset.control).toBe("you");
  expect(page.rfb.viewOnly).toBe(false);
  return page;
}

const PAUSED_TEXT = "The agent is paused. Select Hand back to let it continue.";
const CONTINUING_NOTE = { hidden: false, text: "The agent is continuing." };
const EMPTY_NOTE = { hidden: true, text: "" };
const BLOCKED_HINT =
  "The desktop's last input was not confirmed, so it can't be handed to you. Restart the desktop to take over.";
const HAND_BACK_RETRYING_TEXT =
  "Hand back did not reach the desktop; trying again. Closing this tab also hands the desktop back to the agent.";
const HAND_BACK_FAILED_TEXT = "Hand back did not reach the desktop. Select Hand back to try again.";
const AGENT_MAY_BE_PAUSED_TEXT =
  "The agent may still be paused. Select Hand back to let it continue.";
const YOU_TEXT =
  "You are in control. Select Hand back (or press Ctrl+Alt+Shift+H) when you are done.";

async function afterHandBack(): Promise<FakePage> {
  const page = await personInControl();
  page.click("hand-back");
  await settle();
  expect(page.body.dataset.control).toBe("agent");
  expect(page.note()).toEqual(CONTINUING_NOTE);
  return page;
}

async function expectHandBackRetry(page: FakePage, endStatus: string): Promise<void> {
  const reportsBefore = page.reports.length;
  let first!: (status: Answer) => void;
  let second!: (status: Answer) => void;
  const answers = [
    new Promise<Answer>((resolve) => {
      first = resolve;
    }),
    new Promise<Answer>((resolve) => {
      second = resolve;
    }),
  ];
  page.answer = (body) => (body === "agent" ? (answers.shift() ?? 503) : 204);
  page.click("hand-back");
  await settle();
  expect(page.text("status-text")).toBe("Handing back… the agent will continue.");
  const from = page.statusSets.length;
  first(503);
  await settle();
  expect.soft(page.text("status-text")).toBe(HAND_BACK_RETRYING_TEXT);
  await advance(250);
  expect(page.reports.slice(reportsBefore)).toEqual(["agent", "agent"]);
  expect.soft(page.text("status-text")).toBe(HAND_BACK_RETRYING_TEXT);
  expect.soft(page.text("status-text")).not.toContain("will continue");
  second(503);
  await settle();
  await advance(750);
  expect(page.reports.slice(reportsBefore)).toEqual(["agent", "agent", "agent"]);
  expect(page.text("status-text")).toBe(endStatus);
  expect(page.hint()).toEqual({ hidden: false, text: HAND_BACK_FAILED_TEXT, error: true });
  expect(page.statusSets.slice(from)).toContain(HAND_BACK_RETRYING_TEXT);
  expect(page.statusSets.slice(from).join("\n")).not.toContain("will continue");
}

describe("viewer control", () => {
  it("explains the pause without echoing the agent's refusal", async () => {
    const page = await personInControl();
    const { hidden, text } = page.note();
    expect(hidden).toBe(false);
    expect(text).toBe(PAUSED_TEXT);
    expect(text).not.toMatch(/wait|try again/iu);
    expect(text).toContain("paused");
    expect(text).toContain("Hand back");
  });

  for (const [status, hint] of [
    [503, "Take over did not reach the desktop. Select Take over to try again."],
    [409, BLOCKED_HINT],
  ] as const) {
    it(`clears the continuing note on selection and keeps it clear after a ${status} Take over`, async () => {
      const page = await afterHandBack();
      await advance(750);
      let answer!: (status: Answer) => void;
      page.answer = () =>
        new Promise<Answer>((resolve) => {
          answer = resolve;
        });
      page.click("take-over");
      await settle();
      expect(page.body.dataset.pending).toBe("take-over");
      expect.soft(page.note()).toEqual(EMPTY_NOTE);
      await advance(750);
      answer(status);
      await settle();
      expect(page.body.dataset.pending).toBeUndefined();
      expect(page.hint()).toEqual({ hidden: false, text: hint, error: true });
      expect(page.note()).toEqual(EMPTY_NOTE);
    });
  }

  it("clears the continuing note when a blocked hint appears on its own", async () => {
    const page = await afterHandBack();
    const hint = page.nodes.get("hint")!;
    hint.textContent = BLOCKED_HINT;
    hint.hidden = false;
    await settle();
    expect(page.hint().error).toBe(true);
    expect(page.note()).toEqual(EMPTY_NOTE);
  });

  it("clears the continuing note when the status changes away from an agent sentence", async () => {
    const page = await afterHandBack();
    const status = page.nodes.get("status-text")!;
    const agent = status.textContent;
    status.textContent = "The agent is in control.";
    await settle();
    expect(page.note()).toEqual(CONTINUING_NOTE);
    status.textContent = "The agent may still be paused. Select Hand back to let it continue.";
    await settle();
    expect.soft(page.note()).toEqual(EMPTY_NOTE);
    status.textContent = agent;
    await settle();
    expect(page.note()).toEqual(EMPTY_NOTE);
  });

  it("shows the continuing note at 2.9 s and clears it at 3 s without another step", async () => {
    const page = await afterHandBack();
    await advance(2_900);
    expect(page.note()).toEqual(CONTINUING_NOTE);
    await advance(100);
    expect(page.note()).toEqual(EMPTY_NOTE);
  });

  it("keeps the paused note after another taken Take over inside the 3 s window", async () => {
    const page = await afterHandBack();
    await advance(1_000);
    page.click("take-over");
    await settle();
    expect(page.note()).toEqual({ hidden: false, text: PAUSED_TEXT });
    await advance(2_500);
    expect(page.note()).toEqual({ hidden: false, text: PAUSED_TEXT });
  });

  it("replaces the first-try status during a refused hand-back", async () => {
    await expectHandBackRetry(await personInControl(), YOU_TEXT);
  });

  it("shows the retry status on a selected Hand back after automatic hand-back failed", async () => {
    const page = await connectedPage();
    page.answer = (body) => (body === "you" ? new Promise<Answer>(() => undefined) : 503);
    page.click("take-over");
    await settle();
    await advance(6_000);
    expect(page.reports).toEqual(["you", "agent", "agent", "agent"]);
    expect(page.text("status-text")).toBe(AGENT_MAY_BE_PAUSED_TEXT);
    expect(page.nodes.get("hand-back")!.hidden).toBe(false);
    await expectHandBackRetry(page, AGENT_MAY_BE_PAUSED_TEXT);
  });

  it("keeps the retry status during the second round after an unanswered hand-back", async () => {
    const page = await personInControl();
    page.answer = () => new Promise<Answer>(() => undefined);
    page.click("hand-back");
    await settle();
    const from = page.statusSets.length;
    await advance(5_000);
    expect.soft(page.text("status-text")).toBe(HAND_BACK_RETRYING_TEXT);
    await advance(11_000);
    expect(page.reports).toEqual(["you", "agent", "agent", "agent", "agent"]);
    expect.soft(page.text("status-text")).toBe(HAND_BACK_RETRYING_TEXT);
    await advance(16_000);
    expect(page.reports).toEqual(["you", "agent", "agent", "agent", "agent", "agent", "agent"]);
    expect(page.text("status-text")).toBe(AGENT_MAY_BE_PAUSED_TEXT);
    expect(page.hint()).toEqual({ hidden: false, text: HAND_BACK_FAILED_TEXT, error: true });
    expect(page.statusSets.slice(from).join("\n")).not.toContain("will continue");
  });
});
