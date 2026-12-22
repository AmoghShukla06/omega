// @vitest-environment jsdom
// a conversation row's ⋯ menu in a short phone viewport opens above its trigger, caps its height to the room
// above the trigger (clearing the rail footer), keeps right-edge alignment when scrolling adds a scrollbar, and scrolls
// inside itself without altering the 1440×900, 390×844 or room-below layouts. Deterministic jsdom geometry + CSS text.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioThread } from "@omega/studio-protocol/client";
import { ThreadRow } from "./ThreadRow.js";
import { railThread } from "./shown-thread.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const info = { store: { deletesRuns: true } };
const connection = {
  call: () => Promise.reject(new Error("not in this fixture")),
  get info() {
    return info;
  },
};
vi.mock("../connection/ConnectionProvider.js", () => ({
  useConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } }),
  useOptionalConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } }),
}));

const thread: StudioThread = {
  id: "thread_30",
  entryId: "tree",
  name: "Release check 30",
  metadata: {},
  status: "idle",
  runs: [],
  runCount: 0,
  lastRunId: null,
  lastRunStatus: null,
  createdAt: "2026-11-16T00:00:00Z",
  updatedAt: "2026-11-16T00:00:00Z",
};

const box = (left: number, top: number, width: number, height: number) =>
  ({
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    x: left,
    y: top,
    toJSON: () => ({}),
  }) as DOMRect;

let root: Root | undefined;
let host: HTMLElement | undefined;

afterEach(async () => {
  if (root !== undefined)
    await act(async () => {
      root!.unmount();
    });
  host?.remove();
  root = undefined;
  host = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

interface LayoutCase {
  readonly view: { readonly width: number; readonly height: number };
  readonly trigger: DOMRect;
  readonly footer: DOMRect;
  readonly menu: {
    readonly width: number;
    readonly scrollbarWidth?: number | undefined;
    readonly height: number;
  };
}

async function openRowMenu(
  layout: LayoutCase,
): Promise<{ readonly menu: HTMLElement; readonly trigger: HTMLButtonElement }> {
  vi.stubGlobal("innerWidth", layout.view.width);
  vi.stubGlobal("innerHeight", layout.view.height);
  const border = 2;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
    this: HTMLElement,
  ) {
    if (this.dataset.testid === "thread-menu") return layout.trigger;
    if (this.classList.contains("rail-foot")) return layout.footer;
    return box(0, 0, layout.menu.width, layout.menu.height);
  });
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (
    this: HTMLElement,
  ) {
    if (this.getAttribute("role") === "menu") {
      const capped =
        this.style.maxHeight !== "" && parseFloat(this.style.maxHeight) < layout.menu.height;
      return layout.menu.width + (capped ? (layout.menu.scrollbarWidth ?? 0) : 0);
    }
    return 0;
  });
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (
    this: HTMLElement,
  ) {
    if (this.getAttribute("role") === "menu") {
      const cap =
        this.style.maxHeight === "" ? layout.menu.height : parseFloat(this.style.maxHeight);
      return Math.min(layout.menu.height, cap);
    }
    return 0;
  });
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (
    this: HTMLElement,
  ) {
    if (this.getAttribute("role") === "menu") {
      const cap =
        this.style.maxHeight === "" ? layout.menu.height : parseFloat(this.style.maxHeight);
      return Math.max(0, Math.min(layout.menu.height, cap) - border);
    }
    return 0;
  });
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (
    this: HTMLElement,
  ) {
    return this.getAttribute("role") === "menu" ? layout.menu.height - border : 0;
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(
      <aside className="rail">
        <div className="rail-body">
          <ul className="thread-list">
            <ThreadRow
              shown={railThread(thread, new Set<string>())}
              current={false}
              currentRunId={undefined}
              showEntry={false}
              openThread={() => undefined}
              openRun={() => undefined}
              rename={() => undefined}
              askDelete={() => undefined}
              copy={() => undefined}
              saveMetadata={() => Promise.resolve()}
            />
          </ul>
        </div>
        <footer className="rail-foot" />
      </aside>,
    );
  });
  const trigger = host.querySelector<HTMLButtonElement>('[data-testid="thread-menu"]')!;
  await act(async () => {
    trigger.click();
  });
  return { menu: host.querySelector<HTMLElement>('[role="menu"]')!, trigger };
}

describe("a conversation row's ⋯ menu in a short phone viewport", () => {
  it("opens above the last row's trigger, caps height to trigger.top - 2, clears the rail footer, and stays right-aligned with a scrollbar at 390 × 260", async () => {
    const { menu, trigger } = await openRowMenu({
      view: { width: 390, height: 260 },
      trigger: box(176, 168, 44, 44),
      footer: box(0, 214, 240, 46),
      menu: { width: 172, scrollbarWidth: 15, height: 230 },
    });
    expect(menu.style.top).toBe("0px");
    expect(menu.style.maxHeight).toBe("166px");
    expect(parseFloat(menu.style.top) + parseFloat(menu.style.maxHeight)).toBeLessThanOrEqual(168);
    expect(parseFloat(menu.style.top) + parseFloat(menu.style.maxHeight)).toBeLessThanOrEqual(214);
    expect(menu.style.left).toBe("33px");
    expect(Math.abs(parseFloat(menu.style.left) + menu.offsetWidth - 220)).toBeLessThanOrEqual(1);
    const rectSpy = vi.spyOn(trigger, "getBoundingClientRect");
    rectSpy.mockClear();
    await act(async () => {
      menu.dispatchEvent(new Event("scroll"));
    });
    expect(rectSpy).not.toHaveBeenCalled();
    await act(async () => {
      host!.querySelector(".rail-body")!.dispatchEvent(new Event("scroll"));
    });
    expect(rectSpy).toHaveBeenCalled();
  });

  it("caps above the trigger even when the menu is taller than the viewport height", async () => {
    const { menu } = await openRowMenu({
      view: { width: 390, height: 260 },
      trigger: box(176, 168, 44, 44),
      footer: box(0, 214, 240, 46),
      menu: { width: 172, height: 280 },
    });
    expect({ top: menu.style.top, maxHeight: menu.style.maxHeight }).toEqual({
      top: "0px",
      maxHeight: "166px",
    });
  });

  it("caps at the rail footer's top edge when the trigger sits below it", async () => {
    const { menu } = await openRowMenu({
      view: { width: 390, height: 260 },
      trigger: box(176, 220, 44, 44),
      footer: box(0, 214, 240, 46),
      menu: { width: 172, height: 230 },
    });
    expect({ top: menu.style.top, maxHeight: menu.style.maxHeight }).toEqual({
      top: "0px",
      maxHeight: "214px",
    });
  });

  it("keeps the 1440 × 900 last-row menu uncapped above its trigger", async () => {
    const { menu } = await openRowMenu({
      view: { width: 1440, height: 900 },
      trigger: box(192, 775, 28, 28),
      footer: box(0, 818, 240, 82),
      menu: { width: 170, height: 175 },
    });
    expect({ top: menu.style.top, left: menu.style.left, maxHeight: menu.style.maxHeight }).toEqual(
      {
        top: "598px",
        left: "50px",
        maxHeight: "",
      },
    );
  });

  it("keeps the 390 × 844 last-row menu uncapped above its trigger", async () => {
    const { menu } = await openRowMenu({
      view: { width: 390, height: 844 },
      trigger: box(176, 680, 44, 44),
      footer: box(0, 727, 240, 117),
      menu: { width: 170, height: 230 },
    });
    expect({ top: menu.style.top, left: menu.style.left, maxHeight: menu.style.maxHeight }).toEqual(
      {
        top: "448px",
        left: "50px",
        maxHeight: "",
      },
    );
  });

  it("keeps opening whole below the trigger when the viewport has room below", async () => {
    const { menu } = await openRowMenu({
      view: { width: 390, height: 844 },
      trigger: box(306, 270, 44, 44),
      footer: box(0, 420, 358, 61),
      menu: { width: 220, height: 280 },
    });
    expect({ top: menu.style.top, left: menu.style.left, maxHeight: menu.style.maxHeight }).toEqual(
      {
        top: "316px",
        left: "130px",
        maxHeight: "",
      },
    );
  });

  it("scrolls overflow inside the row menu and keeps items from shrinking", () => {
    const css = readFileSync(
      path.join(path.dirname(fileURLToPath(import.meta.url)), "threads.css"),
      "utf8",
    );
    const rowMenu = /\.thread-menu-wrap > \.menu \{([^}]*)\}/.exec(css)?.[1] ?? "";
    const baseMenu = /\n\.menu \{([^}]*)\}/.exec(css)?.[1] ?? "";
    const item = /\n\.menu-item \{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(rowMenu).toMatch(/overflow(?:-y)?:\s*auto;/);
    expect(rowMenu).toMatch(/overscroll-behavior:\s*contain;/);
    expect(baseMenu).toMatch(/overflow-y:\s*auto;/);
    expect(item).toMatch(/flex-shrink:\s*0;/);
  });
});
