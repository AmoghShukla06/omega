// @vitest-environment jsdom
// Thread state history by keyboard (U5, grade C S7 and grade B S1): the checkpoints are one roving list (one item
// in the Tab order; ArrowUp, ArrowDown, Home and End move through every item of every turn; Enter and Space open the
// focused one), each item is named by its turn and step, and every button in the panel has a name that says which
// checkpoint it acts on. Tab leaves the list instead of sticking on it: the buttons inside a closed checkpoint are not
// Tab stops (Chrome gives them boxes, so a Tab loop that counts them focuses nothing and stays put). On open, focus goes
// to Close; Esc and Close give it back to "More for this turn", even when the page moves focus elsewhere as the history
// closes (the Story choice at 390 px). A checkpoint's details show its time in house style and keep its run behind Copy reference.
import { act, useEffect, useRef, useState, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioCheckpointState, StudioHistoryPage, StudioRunView } from "@omega/studio-protocol/client";
import { ThreadHistoryDrawer } from "./ThreadHistoryDrawer.js";
import { threadHistoryDrawer } from "./thread-history-menu.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const h = vi.hoisted(() => {
  const state = { api: {} as Record<string, unknown> };
  return Object.assign(state, { value: { connection: { call: (work: (api: unknown) => unknown) => work(state.api) }, epoch: 1, gate: { kind: "ready" } } });
});
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => h.value, useLive: () => true }));
vi.mock("../changes/ProjectProvider.js", () => ({ useProject: () => ({ project: { threads: { "thread-one": { lastRunId: "run-b", lastRunStatus: "running" } }, runs: {} } }) }));

const TODAY = Date.now() - 5 * 60_000;
const OLDER = new Date(2025, 10, 20, 10, 0).getTime();
function saved(id: string, runId: string, at: number, superstep: number, completed: string[], next: string[], phase = "after_superstep"): StudioCheckpointState {
  return { runId, threadId: "thread-one", checkpoint: {
    id, createdAt: new Date(at).toISOString(), superstep, phase,
    state: { input: { topic: runId === "run-a" ? "alpha" : "beta" } },
    completedNodeIds: completed, scheduledNodeIds: next, nextNodeIds: next, matchedEdgeIds: []
  } } as StudioCheckpointState;
}
const turn = (runId: string, start: number) => [
  saved(`${runId}-done`, runId, start + 4_000, 2, ["input", "research", "final"], [], "finished"),
  saved(`${runId}-final`, runId, start + 3_000, 2, ["input", "research", "final"], []),
  saved(`${runId}-research`, runId, start + 2_000, 1, ["input", "research"], ["final"]),
  saved(`${runId}-input`, runId, start + 1_000, 0, ["input"], ["research"])
];
const page: StudioHistoryPage = { order: "newest_first", before: null, items: [...turn("run-b", TODAY), ...turn("run-a", OLDER)] };
const viewOf = (runId: string) => ({ id: runId, runId, checkpoints: page.items.filter((item) => item.runId === runId).map((item) => item.checkpoint).reverse() }) as unknown as StudioRunView;

let root: Root | undefined, container: HTMLElement | undefined;
const rects = Element.prototype.getClientRects;
beforeEach(() => {
  Element.prototype.scrollIntoView = () => undefined;
  h.api = { threadHistory: async () => page, getRun: async (runId: string) => viewOf(runId), getThread: async () => ({ id: "thread-one", runs: [] }) };
  window.location.hash = "#/t/thread-one?run=run-b";
  container = document.createElement("div"); document.body.append(container);
});
afterEach(() => { act(() => root?.unmount()); root = undefined; container?.remove(); Element.prototype.getClientRects = rects; });

async function settle() { for (let pass = 0; pass < 12; pass++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); }); }
const drawer = (props: Partial<Parameters<typeof ThreadHistoryDrawer>[0]> = {}) =>
  <ThreadHistoryDrawer close={() => undefined} entryId="nested" runId="run-b" run={viewOf("run-b") as never} threadId="thread-one" focus={undefined} {...props} />;
async function open(element: ReactElement = drawer()) {
  root = createRoot(container!);
  act(() => root!.render(element));
  await settle();
}
const items = () => [...container!.querySelectorAll<HTMLElement>('[data-testid="thread-history-checkpoint"] > summary')];
const press = (target: Element, key: string) => act(() => { target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })); });
const tabbable = () => items().filter((item) => item.getAttribute("tabindex") === "0");

describe("the checkpoints are one roving list", () => {
  it("puts exactly one checkpoint in the Tab order", async () => {
    await open();
    expect(items()).toHaveLength(8);
    expect(tabbable(), "one item is tabbable").toHaveLength(1);
    expect(items().filter((item) => item.getAttribute("tabindex") === "-1"), "the rest are reached by the arrow keys").toHaveLength(7);
  });

  it("moves through every item of every turn with ArrowDown, ArrowUp, Home and End", async () => {
    await open();
    const list = items();
    act(() => tabbable()[0]!.focus());
    expect(document.activeElement).toBe(list[0]);
    for (let index = 1; index < list.length; index += 1) {
      press(document.activeElement!, "ArrowDown");
      expect(document.activeElement, `ArrowDown reaches item ${index + 1}, across turns`).toBe(list[index]);
      expect(tabbable(), "the focused item is the one in the Tab order").toEqual([list[index]]);
    }
    press(document.activeElement!, "ArrowUp");
    expect(document.activeElement).toBe(list[list.length - 2]);
    press(document.activeElement!, "Home");
    expect(document.activeElement).toBe(list[0]);
    press(document.activeElement!, "End");
    expect(document.activeElement).toBe(list[list.length - 1]);
  });

  it("opens the focused checkpoint with Enter and with Space", async () => {
    await open();
    const [first, second] = items();
    act(() => first!.focus());
    press(first!, "Enter");
    expect((first!.parentElement as HTMLDetailsElement).open, "Enter opens it").toBe(true);
    press(first!, "ArrowDown");
    press(second!, " ");
    expect((second!.parentElement as HTMLDetailsElement).open, "Space opens it").toBe(true);
    press(second!, " ");
    expect((second!.parentElement as HTMLDetailsElement).open, "Space again closes it").toBe(false);
  });

  it("names each checkpoint by its turn and step", async () => {
    await open();
    const names = items().map((item) => item.getAttribute("aria-label") ?? "");
    expect(names[0]).toMatch(/^Turn 2, finished\b/);
    expect(names[1]).toMatch(/^Turn 2, step 3: After Final\b/);
    expect(names[2]).toMatch(/^Turn 2, step 2: After Research\b/);
    expect(names[3]).toMatch(/^Turn 2, step 1: After Input\b/);
    expect(names[6]).toMatch(/^Turn 1, step 2: After Research\b/);
  });

  it("gives every button in the panel a name, and a checkpoint's buttons name their checkpoint", async () => {
    await open();
    for (const button of container!.querySelectorAll("button")) {
      expect((button.getAttribute("aria-label") ?? button.textContent ?? "").trim(), button.outerHTML).not.toBe("");
    }
    for (const card of container!.querySelectorAll<HTMLElement>('[data-testid="thread-history-checkpoint"]')) {
      const name = card.querySelector("summary")!.getAttribute("aria-label") ?? "";
      const point = /^Turn \d+, (step \d+|finished)/.exec(name)?.[0];
      expect(point, "the checkpoint is named").toBeDefined();
      // Inside a closed checkpoint a button shows no text (Chrome does not render it), so its own label says what it is.
      for (const button of card.querySelectorAll("button")) expect(button.getAttribute("aria-label") ?? "", button.outerHTML).toContain(point!);
    }
  });

  it("leaves the list on Tab, past the buttons of closed checkpoints", async () => {
    // Chrome gives a closed checkpoint's content boxes: a Tab loop that counts them as stops focuses nothing and stays put.
    Element.prototype.getClientRects = function () { return [{}] as unknown as DOMRectList; };
    await open();
    const item = tabbable()[0] ?? items()[0]!;
    act(() => item.focus());
    press(item, "Tab");
    const active = document.activeElement as HTMLElement;
    expect(active, "focus moves off the item").not.toBe(item);
    expect(active.closest("details:not([open])") === null || active.tagName === "SUMMARY", `not into a closed checkpoint: ${active.outerHTML.slice(0, 120)}`).toBe(true);
    expect(active.tagName === "SUMMARY" && active.getAttribute("tabindex") === "-1", "not onto another item of the list").toBe(false);
  });
});

describe("focus as the history opens and closes", () => {
  /** A turn's ⋯ and the header's Story choice; as History closes, the page focuses Story (as the entry page does at 390 px). */
  function Page({ storyOnClose }: { readonly storyOnClose: boolean }): ReactElement {
    const [shown, setShown] = useState(false);
    const story = useRef<HTMLButtonElement>(null), was = useRef(false);
    useEffect(() => { if (was.current && !shown && storyOnClose) story.current?.focus(); was.current = shown; }, [shown]);
    const Drawer = threadHistoryDrawer.Drawer;
    return <>
      <button type="button" ref={story} data-testid="story">Story</button>
      <button type="button" aria-label="More for this turn" data-testid="opener" onClick={() => setShown(true)}>⋯</button>
      {shown && <Drawer close={() => setShown(false)} entryId="nested" runId="run-b" run={viewOf("run-b") as never} threadId="thread-one" focus={undefined} />}
    </>;
  }
  const opener = () => container!.querySelector<HTMLButtonElement>('[data-testid="opener"]')!;
  const closeButton = () => container!.querySelector<HTMLButtonElement>('[data-testid="thread-history-close"]');
  async function openFromMenu(storyOnClose: boolean) {
    await open(<Page storyOnClose={storyOnClose} />);
    act(() => { opener().focus(); opener().click(); });
    await settle();
  }

  for (const storyOnClose of [false, true]) {
    it(`moves focus to Close on open and gives it back to "More for this turn" on Esc${storyOnClose ? " (page focuses Story as it closes)" : ""}`, async () => {
      await openFromMenu(storyOnClose);
      expect(closeButton(), "History is open").not.toBeNull();
      expect(document.activeElement, "focus is on Close").toBe(closeButton());
      press(document.activeElement!, "Escape");
      await settle();
      expect(closeButton(), "History closed").toBeNull();
      expect(document.activeElement, "focus is back on More for this turn").toBe(opener());
    });

    it(`gives focus back to "More for this turn" on Close${storyOnClose ? " (page focuses Story as it closes)" : ""}`, async () => {
      await openFromMenu(storyOnClose);
      act(() => closeButton()!.click());
      await settle();
      expect(closeButton()).toBeNull();
      expect(document.activeElement).toBe(opener());
    });
  }
});

describe("a checkpoint's details", () => {
  const fields = (index: number) => container!.querySelectorAll<HTMLElement>(".history-fields")[index]!;
  it("keeps the run id behind Copy reference, not as content", async () => {
    await open();
    const details = fields(1);
    expect(details.textContent, "no raw run id").not.toContain("run-b");
    const copy = [...details.querySelectorAll("button")].find((button) => button.textContent === "Copy reference");
    expect(copy, "a Copy reference control in the details").toBeDefined();
    const writes: string[] = [];
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (text: string) => { writes.push(text); } } });
    await act(async () => { copy!.click(); await Promise.resolve(); });
    expect(writes).toEqual(["run-b"]);
  });

  it("says when it was saved in house style, in a <time> with the full timestamp as its title", async () => {
    await open();
    const today = fields(1).querySelector("time")!;
    expect(today, "a <time> element").not.toBeNull();
    expect(today.getAttribute("datetime")).toBe(new Date(TODAY + 3_000).toISOString());
    expect(today.textContent).toMatch(/^\d{1,2}:\d{2}\s?[AP]M$/);
    expect(today.getAttribute("title"), "the full timestamp on hover").toBeTruthy();
    expect(fields(1).textContent).toMatch(/Saved at\s*\d{1,2}:\d{2}\s?[AP]M/);
    const older = fields(5).querySelector("time")!;
    expect(older.textContent).toBe("Nov 20, 10:00 AM");
    for (const index of [1, 5]) expect(fields(index).textContent, "no ISO timestamp as content").not.toMatch(/\d{4}-\d{2}-\d{2}T/);
  });
});
