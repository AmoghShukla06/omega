// @vitest-environment jsdom
// The view switch and run/thread parity (U5 grades B S8 and C S1/S3/S5): a run with no chat says so instead of
// naming a History it does not offer; the History choice stays in the Graph view's map head at 1440 while the
// conversations list is open; "Back to original" sits in the map's head too, so a phone has it on every view; and the
// checkpoint History opens from the chat's ⋯ menu and from a Runs row's menu, on the chat the run belongs to.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MapTimingToggle } from "../calls/MapTimingToggle.js";
import { ChatMenu } from "../chat/ChatMenu.js";
import type { Turn, TurnVersion } from "../story/turn-model.js";
import { MapHead } from "./MapHead.js";

// Loaded by name, so one missing piece fails its own test, not the file.
const load = (path: string): Promise<any> => import(/* @vite-ignore */ path); // eslint-disable-line @typescript-eslint/no-explicit-any
let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(async () => {
  if (root !== undefined) await act(async () => { root!.unmount(); });
  host?.remove(); root = undefined; host = undefined;
});
async function mount(element: React.ReactElement): Promise<HTMLElement> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => { root!.render(element); });
  return host;
}
const view = { shown: false, toggle: () => undefined };
const head = (extra: Record<string, unknown>) => (
  <MapHead back={undefined} where="Turn 1" preview={false} timing={view} mode={undefined} closeSheet={undefined} side={null} {...extra} />
);

describe("a run with no chat", () => {
  it("names only the map and its timing, and says in one line why there is no History", async () => {
    const html = renderToStaticMarkup(<MapTimingToggle timing={view} />);
    expect(html).toContain('aria-label="Show the map or its timing"');
    expect(html).not.toContain("its history");
    const shown = await mount(head({ noHistory: true }));
    const line = shown.querySelector('[data-testid="map-no-history"]');
    expect(line?.textContent).toBe("No History: this run has no chat.");
  });

  it("keeps the three-way name where History is offered, and no such line", async () => {
    expect(renderToStaticMarkup(<MapTimingToggle timing={view} history={view} />)).toContain('aria-label="Show the map, its timing or its history"');
    const shown = await mount(head({ history: view }));
    expect(shown.querySelector('[data-testid="map-no-history"]')).toBeNull();
  });
});

describe("History in the Graph view's map head at 1440", () => {
  it("stays on screen while the conversations list is open: the rail rule hides only a toggle without History", () => {
    expect(renderToStaticMarkup(<MapTimingToggle timing={view} history={view} />)).toContain('data-history="true"');
    expect(renderToStaticMarkup(<MapTimingToggle timing={view} />)).not.toContain("data-history");
    const css = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "../calls/calls.css"), "utf8");
    // The rule that hides the toggle with the list open is answered, later and more specific, for a toggle with History.
    const rules = css.split("\n").filter((line) => line.startsWith('.workspace:has(.rail[data-open="true"]) .map-timing-toggle'));
    expect(rules.at(-1)).toBe('.workspace:has(.rail[data-open="true"]) .map-timing-toggle[data-shown="map"][data-history] { display: inline-flex; }');
  });
});

describe("Back to original on every view", () => {
  const version = (runId: string, number: number, relation: TurnVersion["relation"]): TurnVersion =>
    ({ runId, number, createdMs: number, relation, parentNumber: number === 1 ? undefined : 1 });
  const turn: Turn = { number: 1, versions: [version("run-a", 1, "as-written"), version("run-b", 2, "fork"), version("run-c", 3, "replay")] };

  it("names the turn as asked for a fork shown, and nothing for the original or a replay", async () => {
    const { originalRunOf } = await load("../story/original-run.js");
    expect(originalRunOf(turn, turn.versions[1]!)).toBe("run-a");
    expect(originalRunOf(turn, turn.versions[0]!)).toBeUndefined();
    expect(originalRunOf(turn, turn.versions[2]!)).toBeUndefined();
  });

  it("is a named button in the map's head that opens the original", async () => {
    const back = vi.fn();
    const shown = await mount(head({ original: back }));
    const button = shown.querySelector<HTMLButtonElement>('[data-testid="map-version-back"]');
    expect(button?.tagName).toBe("BUTTON");
    expect(button?.textContent).toBe("Back to original");
    await act(async () => { button!.click(); });
    expect(back).toHaveBeenCalledTimes(1);
  });
});

describe("History from the chat and from the Runs page", () => {
  it("is an item of the chat's ⋯ menu, when the chat has turns", async () => {
    const open = vi.fn();
    const shown = await mount(<ChatMenu showTools={false} toggleTools={() => undefined} onHistory={open} />);
    await act(async () => { shown.querySelector<HTMLButtonElement>('[data-testid="chat-menu"]')!.click(); });
    const item = shown.querySelector<HTMLButtonElement>('[data-testid="chat-history"]');
    expect(item?.getAttribute("role")).toBe("menuitem");
    expect(item?.textContent).toBe("History");
    await act(async () => { item!.click(); });
    expect(open).toHaveBeenCalledTimes(1);
  });

  it("is a Runs row item for a run on a chat, and none for a run with no chat", async () => {
    const { historyRowAction } = await load("../runs/history-row-action.js");
    const onChat = { id: "run-1", threadId: "thread-1", entryId: "support" };
    const action = historyRowAction(onChat, () => undefined);
    expect([action?.id, action?.label, action?.testId]).toEqual(["history", "History", "runs-history"]);
    expect(historyRowAction({ id: "run-2", threadId: null, entryId: "workflow" }, () => undefined)).toBeUndefined();
  });

  it("asks the chat's page to open History once, on that chat", async () => {
    const { askHistory, takeHistoryAsk } = await load("./history-ask.js");
    askHistory("thread-1");
    expect(takeHistoryAsk("thread-2")).toBe(false);
    expect(takeHistoryAsk("thread-1")).toBe(true);
    expect(takeHistoryAsk("thread-1")).toBe(false);
  });
});
