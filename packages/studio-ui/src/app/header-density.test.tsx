// @vitest-environment jsdom
// The entry header and the map's head counted as e2e/density.ts counts calm rule 14, in the states p14-density and u4
// measure: every visible link, button, field, summary, role=button/tab/link/switch/checkbox and tabindex >= 0, a control
// inside a counted button or link being one. jsdom has no layout or stylesheet, so "visible" here is [hidden], inert,
// aria-hidden, and the header's own rules read from studio.css (Deploy and Schedules out of a conversation's row, the one Deploy
// menu in their place from 900 px, the theme
// too from 600 px, the places' menu button only below 900 px, the places in its closed list there, and no Studio mark in a
// conversation there: Home is the menu's first item). The browser count of the whole page stays the e2e spec's; this pins what the header and the map's head add.
import { act, useState, type ReactElement } from "react";
import { readFileSync } from "node:fs";
import path from "node:path";
import { createPortal } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Header } from "./Header.js";
import { MapHead } from "./MapHead.js";
import { ViewToggle } from "./ViewToggle.js";
import { SchedulesAction } from "../schedules/SchedulesAction.js";
import { DeployMenu } from "./DeployMenu.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("../connection/embed.js", () => ({ isEmbedded: () => false }));
vi.mock("../interrupts/WaitingBadge.js", () => ({
  WaitingBadge: () => <div className="waiting"><button type="button" className="waiting-badge" data-testid="waiting-badge">1 waiting</button></div>
}));

const studioCss = readFileSync(path.join(process.cwd(), "src/theme/studio.css"), "utf8");
const callsCss = readFileSync(path.join(process.cwd(), "src/calls/calls.css"), "utf8");

// density.ts's selector, unchanged.
const SELECTOR = "a[href], button, input:not([type=hidden]), select, textarea, summary, [role=button], [role=tab], [role=link], [role=switch], " +
  "[role=checkbox], [tabindex]:not([tabindex='-1']), [contenteditable=true]";
const QUIET = '.header[data-workspace="true"] .header-deploy, .header[data-workspace="true"] .header-schedules';
const PHONE_GONE = '.header[data-workspace="true"] .header-deploy, .header[data-workspace="true"] .header-schedules, .header[data-workspace="true"] a.brand, ' +
  '.header[data-workspace="true"] .header-deploy-menu, ' +
  '.crumb-project[data-deeper="true"], .crumb-entry[data-deeper="true"]';

type Width = 1440 | 1024 | 390;

function counted(root: HTMLElement): string[] {
  const visible = (element: Element) => element.closest("[hidden], [inert], [aria-hidden='true']") === null && element.closest(QUIET) === null;
  const all = [...root.querySelectorAll(SELECTOR)].filter(visible)
    .filter((element, _, list) => !list.some((other) => other !== element && other.contains(element) && other.matches("button, a[href], [role=button]")));
  return all.map((element) => `${element.getAttribute("data-testid") ?? element.tagName.toLowerCase()}:${(element.getAttribute("aria-label") ?? element.textContent ?? "").trim()}`);
}

/** At 390 the phone block hides more (the far crumbs, Deploy and Schedules in a conversation). */
function countedAt(root: HTMLElement, width: Width): string[] {
  // From 900 px (1440 and 1024 here) the places' menu button is not drawn, and in a conversation the theme is Home's.
  if (width !== 390) return counted(root).filter((name) => !/^(header-menu|header-menu-home|theme-toggle):/.test(name));
  const kept = [...root.querySelectorAll(SELECTOR)].filter((element) => element.closest(PHONE_GONE) === null && element.closest(".header-places-list") === null);
  return counted(root).filter((name) => kept.some((element) => name.startsWith(`${element.getAttribute("data-testid") ?? element.tagName.toLowerCase()}:`)));
}

interface PageProps { readonly width: Width; readonly waiting: number; readonly mapOpen: boolean; readonly timingShown?: boolean; readonly historyShown?: boolean }

/** The header as App draws it in a conversation, the view's slot filled as EntryView fills it, and the map's head. */
function Page({ width, waiting, mapOpen, timingShown = false, historyShown = false }: PageProps): ReactElement {
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  const wide = width >= 1280;
  const segmented = width >= 1024;
  const history = { shown: historyShown, toggle: () => undefined };
  const showMap = wide || mapOpen;
  return (
    <div className="studio">
      <Header project="studio-fixture" entry={{ id: "router", label: "Router" }} thread="Where is my order A-1001?" waiting={waiting} live
        theme="system" onTheme={() => undefined} slot={setSlot}
        status={<><button type="button" className="button header-deploy" data-variant="secondary">Deploy</button><DeployMenu /><SchedulesAction /></>} />
      {!wide && slot !== null && createPortal(
        <ViewToggle mapOpen={mapOpen} setMapOpen={() => undefined} segmented={segmented} mapButton={{ current: null }} history={history} />, slot)}
      <div className="map-pane" data-testid="map-pane" hidden={!showMap}>
        <MapHead back={undefined} where="Turn 2 · step 4 of 4" preview={false} headerViews={!wide && slot !== null}
          timing={{ shown: timingShown, toggle: () => undefined }} history={history} mode={undefined} closeSheet={undefined} side={null} />
      </div>
    </div>
  );
}

let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined; });

function draw(props: PageProps): string[] {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root!.render(<Page {...props} />));
  return countedAt(host, props.width);
}

describe("what the header and the map's head add to the count", () => {
  it("relies on the quiet rules it reads from the stylesheets", () => {
    expect(studioCss).toMatch(/\.header-places \.header-menu \{ display: none; \}/);
    expect(studioCss).toMatch(/\.header-places-list \{ display: none; \}/);
    expect(studioCss).toMatch(/\.header\[data-workspace="true"\] \.header-deploy, \.header\[data-workspace="true"\] \.header-schedules \{ display: none; \}/);
    expect(callsCss).toContain('.workspace:has(.rail[data-open="true"]) .map-timing-toggle[data-shown="map"] { display: none; }');
  });

  it.each([
    { width: 1440, waiting: 0, want: ["brand:Studio", "header-entry:Router", "header-deploy-menu:Deploy", "projects-link:Projects", "runs-open:Runs", "review-open:Review", "map-view-map:Map"] },
    { width: 1440, waiting: 1, want: ["brand:Studio", "header-entry:Router", "header-deploy-menu:Deploy", "projects-link:Projects", "runs-open:Runs", "review-open:Review", "waiting-badge:1 waiting", "map-view-map:Map"] },
    { width: 1024, waiting: 0, want: ["brand:Studio", "header-entry:Router", "header-deploy-menu:Deploy", "projects-link:Projects", "runs-open:Runs", "review-open:Review", "view-story:Story"] },
    { width: 1024, waiting: 1, want: ["brand:Studio", "header-entry:Router", "header-deploy-menu:Deploy", "projects-link:Projects", "runs-open:Runs", "review-open:Review", "waiting-badge:1 waiting", "view-story:Story"] },
    { width: 390, waiting: 0, want: ["header-menu:Projects, Runs, Review and Deployment", "view-story:Story", "theme-toggle:Theme: System. Change theme"] },
    { width: 390, waiting: 1, want: ["header-menu:Projects, Runs, Review and Deployment", "waiting-badge:1 waiting", "view-story:Story", "theme-toggle:Theme: System. Change theme"] }
  ] as const)("at $width with $waiting waiting, the story shown: $want.length controls", ({ width, waiting, want }) => {
    expect(draw({ width, waiting, mapOpen: false })).toEqual(want);
  });

  it("Map, Timing and History are one control whichever is shown (one Tab stop)", () => {
    for (const shown of [{}, { timingShown: true }, { historyShown: true }]) {
      const names = draw({ width: 1440, waiting: 0, mapOpen: false, ...shown });
      expect(names.filter((name) => /^(map-view-map|map-timing-toggle|map-history-tab):/.test(name))).toHaveLength(1);
      act(() => root?.unmount()); host?.remove();
    }
  });

  it("at 390 with the map shown: one header group (its Story the way back) and Timing alone in the map's head", () => {
    expect(draw({ width: 390, waiting: 0, mapOpen: true })).toEqual(
      ["header-menu:Projects, Runs, Review and Deployment", "map-open:Map", "theme-toggle:Theme: System. Change theme", "map-timing-toggle:Timing"]);
  });

  it("Schedules and Deploy stay mounted in the conversation (the caller chip's popover opens them), out of the header's row", () => {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    act(() => root!.render(<Page width={1440} waiting={0} mapOpen={false} />));
    const schedules = [...host.querySelectorAll("button")].find((button) => button.textContent === "Schedules");
    expect(schedules?.className).toContain("header-schedules");
    expect(studioCss).toContain('.header[data-workspace="true"] .header-deploy, .header[data-workspace="true"] .header-schedules { display: none; }');
    expect(studioCss).not.toMatch(/\.header[^{}]*(?:deploy|schedules)[^{}]*\{[^}]*opacity:\s*0;/);
  });
});
