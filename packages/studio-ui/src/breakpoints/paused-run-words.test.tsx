// Studio step 4 (walk-lead gdstl4hr GRADE.md line 29): the paused run reads as the lenses ask. A paused run whose own
// pause points match the saved ones says they are set on this run (not only "Saved for next run"); the map's pause line and
// "Stop at a step" sit in one padded bar above the map, clear of its first card; with no pause point set, the map says where
// the ring is; the ring and its words are drawn large enough to find.
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClient, type StudioGraphDocument } from "@omega/studio-protocol/client";
import { ActionHost } from "../presets/actions.test-helpers.js";
import { BreakpointDots, BreakpointsScope, useEntryBreakpoints, type BreakpointsValue } from "./Breakpoints.js";
import { breakpointRules, type BreakpointSet } from "./breakpoint-rules.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
const connectionState = vi.hoisted(() => ({ connection: { call: vi.fn() } }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => connectionState }));
const graph: StudioGraphDocument = {
  protocol: "studio-graph/1", entryId: "entry", kind: "workflow", static: true, workflowId: null, name: "Example", fingerprint: "fixture",
  entryNodeIds: ["input"], outputNodeId: "final", xray: { requested: 0, available: 0 }, issues: [],
  nodes: ["input", "route", "final"].map((id) => ({ id, localId: id, parentId: null, depth: 0, kind: "tool", label: id,
    description: null, config: null, fingerprint: id, subgraph: null })),
  edges: ["input", "route"].map((source, i) => ({ id: source, localId: source, parentId: null, source, target: i === 0 ? "route" : "final",
    kind: null, label: null, condition: null, config: null }))
};
const KEY = "omega-studio-breakpoints:entry";
const HINT = "Top-right ring of a card: pause before that step. Bottom-right ring: pause after it.";
const css = readFileSync(new URL("./breakpoints.css", import.meta.url), "utf8");
const rule = (selector: string) => {
  const at = css.indexOf(`\n${selector} {`);
  return at < 0 ? "" : css.slice(at, css.indexOf("}", at));
};
const px = (block: string, property: string) => Number(new RegExp(`(?:^|[;{\\s])${property}:\\s*(\\d+(?:\\.\\d+)?)px`).exec(block)?.[1] ?? NaN);
const hosts: ActionHost[] = [];
let saved: Map<string, string>;
let read: () => Promise<Response>;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
beforeEach(() => {
  saved = new Map([[KEY, JSON.stringify({ before: ["final"], after: [] })]]);
  read = () => new Promise(() => undefined);
  vi.stubGlobal("window", { localStorage: { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => saved.set(key, value) } });
  vi.stubGlobal("document", { addEventListener: vi.fn(), removeEventListener: vi.fn() });
  const api = new StudioClient({ baseUrl: "http://127.0.0.1", token: "fixture", fetch: async (_url, init) =>
    init?.method === "GET" ? read() : json({ runId: "one", breakpoints: JSON.parse(String(init?.body)), live: false }) });
  connectionState.connection.call.mockImplementation((callback: (client: StudioClient) => Promise<unknown>) => callback(api));
});
afterEach(() => { for (const host of hosts.splice(0)) host.unmount(); vi.unstubAllGlobals(); vi.clearAllMocks(); });
function mount(runId: string | undefined) {
  let value: BreakpointsValue;
  function View() {
    value = useEntryBreakpoints({ entryId: "entry", liveRunId: runId, graph, selectedNodeId: "final" });
    return <BreakpointsScope value={value}><BreakpointDots nodeId="final" name="Output" /></BreakpointsScope>;
  }
  const host = new ActionHost(() => <View />); hosts.push(host);
  return { host, html: () => renderToStaticMarkup(<>{host.tree}</>), value: () => value };
}
const status = (html: string) => /<div role="status"[^>]*>(.*?)<\/div>/.exec(html)?.[1] ?? "";
const scope = (set: BreakpointSet) => renderToStaticMarkup(
  <BreakpointsScope value={{ set, rules: breakpointRules(graph), toggle: () => undefined, sendable: () => undefined,
    stepThrough: { pauseAfterEveryStep: () => undefined, clearAll: () => undefined } }}>
    <BreakpointDots nodeId="final" name="Output" />
  </BreakpointsScope>);

describe("step 4: the paused run's pause line", () => {
  it("a paused run whose own pause points match the saved ones says they are set on this run, not only saved for the next run", async () => {
    read = () => Promise.resolve(json({ runId: "one", breakpoints: { before: ["final"], after: [] }, live: false }));
    const view = mount("one"); await view.host.settle();
    expect(status(view.html())).toBe("Set on this run and saved for the next run");
    expect(view.html()).not.toMatch(/role="status"[^>]*>Saved for next run</);
  });

  it("with no run, a saved pause point still says it is saved for the next run", async () => {
    const view = mount(undefined); await view.host.settle();
    expect(status(view.html())).toBe("Saved for next run");
  });
});

describe("step 4: the map's pause bar", () => {
  it("puts Stop at a step and the pause line in one bar above the map", () => {
    const html = scope({ before: ["final"], after: [] });
    expect(html).toMatch(/^<div class="bp-bar"><details data-testid="pause-points">.*?<\/details><div role="status"[^>]*>Saved for next run<\/div><\/div>/);
  });

  it("the bar is padded, takes its own row, and is drawn on the surface so it does not sit on a card", () => {
    const bar = rule(".bp-bar");
    expect(px(bar, "padding-left") || px(bar, "padding")).toBeGreaterThanOrEqual(12);
    expect(bar).toMatch(/flex:\s*none/);
    expect(bar).toMatch(/background:\s*var\(--surface\)/);
    expect(bar).toMatch(/z-index:\s*3/);
  });

  it("with no pause point set, says where the ring is; with one set, says the pause line instead", () => {
    expect(scope({ before: [], after: [] })).toContain(HINT);
    expect(scope({ before: ["final"], after: [] })).not.toContain(HINT);
  });

  it("on a focused child graph (hint off) the bar says nothing about a ring", () => {
    const html = renderToStaticMarkup(
      <BreakpointsScope hint={false} value={{ set: { before: [], after: [] }, rules: breakpointRules(graph), toggle: () => undefined, sendable: () => undefined,
        stepThrough: { pauseAfterEveryStep: () => undefined, clearAll: () => undefined } }}>
        <BreakpointDots nodeId="final" name="Output" />
      </BreakpointsScope>);
    expect(html).not.toContain(HINT);
  });
});

describe("step 4: the ring and its words are large enough to find", () => {
  it("draws the ring at rest at 12 px or more and the set ring at 16 px or more", () => {
    expect(px(rule(".bp-dot::before"), "width")).toBeGreaterThanOrEqual(12);
    expect(px(rule('.bp-dot[data-on="true"]::before'), "width")).toBeGreaterThanOrEqual(16);
  });

  it("sets the card's pause words at 13 px or more, in bold", () => {
    const word = rule(".bp-word");
    expect(px(word, "font-size")).toBeGreaterThanOrEqual(13);
    expect(word).toMatch(/font-weight:\s*600/);
  });
});
