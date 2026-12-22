import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { request } from "node:http";
import type { Socket } from "node:net";
import vm from "node:vm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { openBrowserViewer, type BrowserViewer, type ViewerControl } from "./viewer-bridge.js";
import { get, readPage, webSocket } from "./viewer.test-support.js";
import { InputReleaseUnconfirmedError, PersonControl } from "./xdotool-input.js";

/**
 * A desktop whose input is unknown can't be handed to the person: an input command of the agent's ended without confirmed termination, so a
 * key or button may be down, and the desktop refuses input for good. Trying Take over again does not help, and neither does a new viewer
 * link, so the bridge answers this refusal with its own status, 409, and keeps 503 for a Take over that did not go through for any other
 * reason (a release not confirmed, no answer in time). On a 409 the page says the desktop's last input was not confirmed and that a restart
 * of the desktop is the way to take over, offers no retry and no new link, and does not offer Take over again. The bridge half goes through
 * the bridge's own `POST /control`; the page half runs the served /app.js against a fake document, a fake noVNC RFB, a fake
 * MutationObserver and a `fetch` that answers each report with a status, on vitest's fake timers.
 */
const UNKNOWN_TEXT = "The desktop's last input was not confirmed, so it can't be handed to you. Restart the desktop to take over.";
const TAKE_OVER_FAILED_TEXT = "Take over did not reach the desktop. Select Take over to try again.";
const FALLBACK_TEXT = "If it keeps failing, close this tab and ask your code or the agent for a new viewer link.";
const HINT_TEXT = "Select Take over (top right) to use the desktop yourself.";
const AGENT_TEXT = "The agent is in control. Select Take over to use the desktop.";
const AGENT_BLOCKED_TEXT = "The agent is in control.";

type ControlOptions = ConstructorParameters<typeof PersonControl>[0];

const viewers: BrowserViewer[] = [];
const sockets: Socket[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const socket of sockets.splice(0)) socket.destroy();
  for (const viewer of viewers.splice(0)) await viewer.close();
});

/** Opens a viewer with `onControl`, loads its page and opens the page's WebSocket; resolves to the viewer's port and the page's control secret. */
async function livePage(onControl: (who: ViewerControl) => void | PromiseLike<void>): Promise<{ port: number; secret: string }> {
  const viewer = await openBrowserViewer({ password: "Abcd2345", spawnTunnel: () => spawn("cat", [], { stdio: ["pipe", "pipe", "ignore"] }), onControl });
  viewers.push(viewer);
  const body = (await get(viewer.url)).body;
  const secret = /<meta name="omega-control" content="([^"]+)">/u.exec(body)?.[1];
  if (secret === undefined) throw new Error("the page holds no control secret");
  const { status, socket } = await webSocket(viewer.port, { origin: `http://127.0.0.1:${viewer.port}`, protocol: `omega.${readPage(body).session}` });
  sockets.push(socket);
  socket.on("error", () => undefined);
  expect(status).toBe(101);
  return { port: viewer.port, secret };
}

/** The page's own control report; resolves to the answer's status and body. */
function report(port: number, secret: string, who: ViewerControl): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const outgoing = request({
      host: "127.0.0.1", port, method: "POST", path: "/control", agent: false,
      headers: { host: `127.0.0.1:${port}`, origin: `http://127.0.0.1:${port}`, "x-omega-control": secret, "content-length": String(who.length) }
    }, (incoming) => {
      const chunks: Buffer[] = [];
      incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
      incoming.on("end", () => resolve({ status: incoming.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
    });
    outgoing.on("error", reject);
    outgoing.end(who);
  });
}

describe("PersonControl's refusal of a desktop whose input is unknown", () => {
  it("rejects Take over with an error marked as a desktop that can't be handed over at all, still an unconfirmed-release error", async () => {
    const control = new PersonControl({ inputUnknown: () => true } as ControlOptions);
    const error: unknown = await control.onControl("you")!.catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(InputReleaseUnconfirmedError);
    expect((error as { cannotHandOver?: unknown }).cannotHandOver).toBe(true);
  });

  it("does not mark the refusal of a release that is not confirmed: Take over may go through once the release does", async () => {
    let running!: () => void;
    const control = new PersonControl({ inputUnknown: () => false } as ControlOptions);
    void control.run(undefined, () => new Promise<void>((_resolve, reject) => { running = () => reject(new InputReleaseUnconfirmedError("Shift_L release failed twice")); })).catch(() => undefined);
    const taking = control.onControl("you")!;
    running();
    const error: unknown = await taking.catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(InputReleaseUnconfirmedError);
    expect((error as { cannotHandOver?: unknown }).cannotHandOver).not.toBe(true);
  });
});

describe("the bridge's answer to a Take over the desktop refuses", () => {
  it("is 409 with no body when the desktop's input is unknown, and the bridge goes back to the agent", async () => {
    const control = new PersonControl({ inputUnknown: () => true } as ControlOptions);
    const calls: ViewerControl[] = [];
    const { port, secret } = await livePage((who) => { calls.push(who); return control.onControl(who); });
    const answer = await report(port, secret, "you");
    expect(answer).toEqual({ status: 409, body: "" });
    expect(calls).toEqual(["you", "agent"]);
    expect(control.personInControl).toBe(false);
    // A second Take over gets the same answer: the desktop's input is still unknown.
    expect((await report(port, secret, "you")).status).toBe(409);
  });

  it("is 409 for any rejection whose error is marked cannotHandOver, without the bridge knowing the desktop's error classes", async () => {
    const { port, secret } = await livePage((who) => (who === "you" ? Promise.reject(Object.assign(new Error("no hand-over"), { cannotHandOver: true })) : undefined));
    expect((await report(port, secret, "you")).status).toBe(409);
  });

  it("stays 503 when a release is not confirmed, for a plain rejection and for a marker that is not exactly true", async () => {
    for (const error of [new InputReleaseUnconfirmedError("Shift_L release failed twice"), new Error("failed"), Object.assign(new Error("x"), { cannotHandOver: "yes" })]) {
      const { port, secret } = await livePage((who) => (who === "you" ? Promise.reject(error) : undefined));
      expect((await report(port, secret, "you")).status).toBe(503);
    }
  });

  it("stays 503 for a Take over whose promise has not settled after 3 s", async () => {
    const { port, secret } = await livePage((who) => (who === "you" ? new Promise<void>(() => undefined) : undefined));
    expect((await report(port, secret, "you")).status).toBe(503);
  }, 10_000);
});

describe("the page after a Take over the bridge answers with 409", () => {
  it("shows the terminal line with the error style, offers no retry and no new link, and does not offer Take over again", async () => {
    const page = await connectedPage();
    page.answers.push(409);
    page.click("take-over");
    await flush();
    expect(page.hint()).toEqual({ hidden: false, text: UNKNOWN_TEXT, error: true });
    expect(page.fallback()).toEqual({ hidden: true, text: "" });
    expect(page.nodes.get("take-over")!.hidden).toBe(true);
    expect(page.body.dataset.control).toBe("agent");
    expect(page.rfb!.viewOnly).toBe(true);
    // The bar still says the agent is in control, without pointing at the Take over the page no longer offers, and Hand back stays hidden.
    expect(page.nodes.get("status-text")!.textContent).toBe(AGENT_BLOCKED_TEXT);
    expect(AGENT_TEXT.startsWith(AGENT_BLOCKED_TEXT)).toBe(true);
    expect(page.nodes.get("hand-back")!.hidden).toBe(true);
    expect(page.reports).toEqual(["you"]);
  });

  it("keeps the line with no fallback after an earlier failed Take over, so a run of failures adds no new-link advice", async () => {
    const page = await connectedPage();
    page.answers.push(503);
    page.click("take-over");
    await flush();
    expect(page.hint()).toEqual({ hidden: false, text: TAKE_OVER_FAILED_TEXT, error: true });
    page.answers.push(409);
    page.click("take-over");
    await flush();
    expect(page.hint()).toEqual({ hidden: false, text: UNKNOWN_TEXT, error: true });
    expect(page.fallback()).toEqual({ hidden: true, text: "" });
    expect(page.fallback().text).not.toBe(FALLBACK_TEXT);
  });

  it("keeps the line past 60 s and after a press on the desktop, which shows no click hint, and a Take over click sends nothing", async () => {
    const page = await connectedPage();
    page.answers.push(409);
    page.click("take-over");
    await flush();
    await vi.advanceTimersByTimeAsync(60_000);
    page.pointerOnScreen();
    await flush();
    expect(page.hint()).toEqual({ hidden: false, text: UNKNOWN_TEXT, error: true });
    expect(page.hint().text).not.toBe(HINT_TEXT);
    page.click("take-over");
    await flush();
    expect(page.reports).toEqual(["you"]);
    expect(page.nodes.get("take-over")!.hidden).toBe(true);
  });

  it("a 503 still offers the retry and keeps Take over", async () => {
    const page = await connectedPage();
    page.answers.push(503);
    page.click("take-over");
    await flush();
    expect(page.hint()).toEqual({ hidden: false, text: TAKE_OVER_FAILED_TEXT, error: true });
    expect(page.nodes.get("take-over")!.hidden).toBe(false);
  });

  it("the page script carries the line, and no retry sentence is part of it", async () => {
    expect(SERVED_SCRIPT).toContain(`"${UNKNOWN_TEXT}"`);
    expect(UNKNOWN_TEXT).not.toMatch(/try again|new viewer link/u);
  });
});

describe("the take-over docs", () => {
  it("say in one sentence that a desktop whose last input was not confirmed can't be taken over and needs a restart", async () => {
    const docs = await readFile(new URL("../../../docs/public-docs/integrations/tools/computer-use-options.md", import.meta.url), "utf8");
    const section = docs.slice(docs.indexOf("#### Watch or take over in a browser"));
    const sentence = /[^.]*last input[^.]*was not confirmed[^.]*restart[^.]*\./iu.exec(section.split("\n").slice(0, 4).join("\n"))?.[0] ?? "";
    expect(sentence).not.toBe("");
    expect(sentence).not.toMatch(/\b(never|until|yet|always|hosted)\b|coming soon|https?:/iu);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------
// The page harness: modelled on the FakePage of desktop-ux-r13f.test.ts, with a `fetch` that answers each report with a status.

let SERVED_SCRIPT = "";
let scriptViewer: BrowserViewer | undefined;
beforeAll(async () => {
  scriptViewer = await openBrowserViewer({ password: "Abcd2345", spawnTunnel: () => spawn("cat", [], { stdio: ["pipe", "pipe", "ignore"] }), onControl: () => undefined });
  await get(scriptViewer.url);
  SERVED_SCRIPT = (await get(`http://127.0.0.1:${scriptViewer.port}/app.js`)).body;
});
afterAll(async () => { await scriptViewer?.close(); });

/** Lets every pending promise and MutationObserver delivery run. */
async function flush(): Promise<void> {
  for (let turn = 0; turn < 30; turn += 1) await Promise.resolve();
}

const IMPORT_LINE = 'import RFB from "/novnc/core/rfb.js";';

interface Listener { readonly type: string; readonly fn: (event: FakeEvent) => void; readonly capture: boolean }
interface FakeEvent { readonly type: string; target?: FakeNode; stopped: boolean; stopPropagation(): void; preventDefault(): void; readonly [key: string]: unknown }
interface Mutation { readonly type: "attributes" | "childList"; readonly target: FakeNode; readonly attributeName?: string }
interface ObserveOptions { readonly attributeFilter?: readonly string[]; readonly childList?: boolean; readonly subtree?: boolean }
interface FakeObserver { readonly callback: (records: Mutation[]) => void; readonly targets: Array<{ node: FakeNode; options: ObserveOptions }>; queue: Mutation[] }

function makeEvent(type: string, init: Record<string, unknown> = {}): FakeEvent {
  return { ...init, type, stopped: false, stopPropagation() { this.stopped = true; }, preventDefault() { /* nothing to prevent here */ } } as FakeEvent;
}

/** A node whose `hidden`, `textContent` and dataset writes queue mutation records, as in a browser. */
class FakeNode {
  readonly listeners: Listener[] = [];
  readonly dataset: Record<string, string>;
  readonly classList = { names: new Set<string>(), toggle(name: string, on: boolean) { if (on) this.names.add(name); else this.names.delete(name); return on; }, contains(name: string) { return this.names.has(name); } };
  parent: FakeNode | undefined;
  disabled = false;
  private shownHidden = false;
  private text = "";
  constructor(readonly name: string, private readonly page: FakePage) {
    const node = this;
    this.dataset = new Proxy<Record<string, string>>({}, {
      set(target, key, value) { target[key as string] = String(value); page.mutate({ type: "attributes", target: node, attributeName: `data-${String(key)}` }); return true; },
      deleteProperty(target, key) { delete target[key as string]; page.mutate({ type: "attributes", target: node, attributeName: `data-${String(key)}` }); return true; }
    });
  }
  get hidden(): boolean { return this.shownHidden; }
  set hidden(value: boolean) {
    const was = this.shownHidden;
    this.shownHidden = Boolean(value);
    if (this.shownHidden || was) this.page.mutate({ type: "attributes", target: this, attributeName: "hidden" });
  }
  get textContent(): string { return this.text; }
  set textContent(value: string) {
    const was = this.text;
    this.text = String(value);
    if (was !== "" || this.text !== "") this.page.mutate({ type: "childList", target: this });
  }
  addEventListener(type: string, fn: (event: FakeEvent) => void, options?: boolean | { capture?: boolean }): void {
    this.listeners.push({ type, fn, capture: options === true || (typeof options === "object" && options.capture === true) });
  }
  remove(): void { /* the spinner and the meta tags */ }
  focus(): void { this.page.active = this; }
  blur(): void { if (this.page.active === this) this.page.active = undefined; }
  dispatchEvent(event: FakeEvent): boolean { this.page.fire(this, event); return true; }
}

/** A page with a fake document, a fake noVNC RFB, a fake MutationObserver and a `fetch` that answers each report with the next of `answers` (204 when none is left). */
class FakePage {
  readonly reports: string[] = [];
  readonly answers: number[] = [];
  readonly window = new FakeNode("window", this);
  readonly document = new FakeNode("document", this);
  readonly body = new FakeNode("body", this);
  readonly nodes = new Map<string, FakeNode>();
  readonly observers: FakeObserver[] = [];
  readonly canvas = new FakeNode("canvas", this);
  active: FakeNode | undefined;
  rfb: { viewOnly: boolean; emit(type: string): void } | undefined;
  private ready = false;

  constructor(served: string) {
    const tree: Array<[string, string]> = [
      ["status", "body"], ["spinner", "status"], ["status-text", "status"], ["control-note", "status"],
      ["take-over", "body"], ["hand-back", "body"], ["hints", "body"], ["hint", "hints"], ["hint-fallback", "hints"], ["screen", "body"]
    ];
    for (const [id, parent] of tree) {
      const node = new FakeNode(id, this);
      node.parent = parent === "body" ? this.body : this.nodes.get(parent);
      this.nodes.set(id, node);
    }
    this.canvas.parent = this.nodes.get("screen");
    this.body.dataset.state = "connecting";
    for (const id of ["control-note", "take-over", "hand-back", "hint", "hint-fallback"]) this.nodes.get(id)!.hidden = true;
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
      constructor() { page.rfb = this; }
      addEventListener(type: string, fn: (event: FakeEvent) => void): void { this.listeners.push({ type, fn, capture: false }); }
      emit(type: string): void { for (const entry of this.listeners) if (entry.type === type) entry.fn(makeEvent(type)); }
      focus(): void { page.active = page.canvas; }
      blur(): void { if (page.active === page.canvas) page.active = undefined; }
      sendCredentials(): void { /* not used */ }
    }
    class MutationObserver {
      private readonly entry: FakeObserver;
      constructor(callback: (records: Mutation[]) => void) {
        this.entry = { callback, targets: [], queue: [] };
        page.observers.push(this.entry);
      }
      observe(node: FakeNode, options: ObserveOptions): void { this.entry.targets.push({ node, options }); }
      disconnect(): void { this.entry.targets.length = 0; }
      takeRecords(): Mutation[] { const taken = this.entry.queue; this.entry.queue = []; return taken; }
    }
    const document = Object.assign(this.document, {
      body: this.body,
      querySelector: (selector: string) => {
        if (selector.startsWith('meta[name="')) return { content: "value" };
        if (selector === "#screen canvas") return this.canvas;
        return null;
      },
      querySelectorAll: () => [],
      getElementById: (id: string) => this.nodes.get(id) ?? null
    });
    Object.defineProperty(document, "activeElement", { get: () => this.active });
    class Event { constructor(readonly type: string) { return makeEvent(type); } }
    class MouseEvent { constructor(type: string, init: Record<string, unknown> = {}) { return makeEvent(type, init); } }
    const context = vm.createContext({
      document, window: this.window, Event, MouseEvent, FakeRfb, MutationObserver,
      history: { replaceState: () => undefined },
      fetch: (url: string, init: { readonly body: string }) => {
        if (url !== "/control") return Promise.reject(new Error(`unexpected fetch of ${url}`));
        page.reports.push(init.body);
        const status = page.answers.shift() ?? 204;
        return Promise.resolve({ ok: status >= 200 && status < 300, status });
      },
      location: { host: "127.0.0.1:1" },
      setTimeout: (fn: () => void, ms?: number) => setTimeout(fn, ms),
      clearTimeout: (id: ReturnType<typeof setTimeout> | undefined) => clearTimeout(id),
      AbortController
    });
    if (!served.startsWith(IMPORT_LINE)) throw new Error("the page script no longer starts with the RFB import");
    vm.runInContext(`"use strict";\nconst RFB = FakeRfb;\n${served.slice(IMPORT_LINE.length)}`, context);
  }

  /** Queues a record for every observer that watches it, and delivers each observer's queue in one microtask. */
  mutate(record: Mutation): void {
    if (!this.ready) return;
    for (const observer of this.observers) {
      const watches = observer.targets.some(({ node, options }) => {
        let inScope = node === record.target;
        if (!inScope && options.subtree === true) for (let up = record.target.parent; up !== undefined; up = up.parent) if (up === node) inScope = true;
        if (!inScope) return false;
        if (record.type === "attributes") return options.attributeFilter?.includes(record.attributeName!) === true;
        return options.childList === true;
      });
      if (!watches) continue;
      observer.queue.push(record);
      if (observer.queue.length === 1) {
        void Promise.resolve().then(() => {
          const records = observer.queue;
          observer.queue = [];
          if (records.length > 0) observer.callback(records);
        });
      }
    }
  }

  /** Fires `event` at `target`: the window and document capture listeners, the target's ancestors' capture listeners, then the target's own. */
  fire(target: FakeNode, event: FakeEvent): void {
    event.target = target;
    const ancestors: FakeNode[] = [];
    for (let up = target.parent; up !== undefined; up = up.parent) ancestors.unshift(up);
    for (const node of [this.window, this.document, ...ancestors]) for (const entry of [...node.listeners]) if (!event.stopped && entry.type === event.type && entry.capture) entry.fn(event);
    for (const entry of [...target.listeners]) if (!event.stopped && entry.type === event.type) entry.fn(event);
  }

  click(id: string): void { this.fire(this.nodes.get(id)!, makeEvent("click")); }
  pointerOnScreen(): void { this.fire(this.canvas, makeEvent("pointerdown", { clientX: 40, clientY: 60, buttons: 1, button: 0 })); }
  hint(): { hidden: boolean; text: string; error: boolean } {
    const node = this.nodes.get("hint")!;
    return { hidden: node.hidden, text: node.textContent, error: node.classList.contains("hint-error") };
  }
  fallback(): { hidden: boolean; text: string } {
    const node = this.nodes.get("hint-fallback")!;
    return { hidden: node.hidden, text: node.textContent };
  }
}

/** A connected page with the agent in control, on vitest's fake timers. */
async function connectedPage(): Promise<FakePage> {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const page = new FakePage(SERVED_SCRIPT);
  page.rfb!.emit("connect");
  await flush();
  expect(page.body.dataset.control).toBe("agent");
  return page;
}
