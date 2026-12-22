// @vitest-environment jsdom
// JOURNEY-STUDIO step 2, build an agent: the control that makes one reads "New agent" wherever Studio offers it
// (the Assistants sheet, its empty state, the picker beside Run), it opens a form named "New agent", and that form says in
// one line what it builds. The map's agent card lists each of its tools by name. Deterministic component interactions
// with a mocked connection and static markup; not browser evidence.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioInfo, StudioPresetCatalog } from "@omega/studio-protocol/client";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { cardLook } from "../graph/card-look.js";
import { gnode, graphDoc } from "../graph/map-test-runs.js";
import { NodeCardBody } from "../graph/NodeCardBody.js";
import { PresetPicker } from "./PresetPicker.js";
import { PresetSheet } from "./PresetSheet.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const info: StudioInfo = {
  protocol: "studio-protocol/1.0", supported: ["1.0"], server: { name: "omega dev", version: "test" },
  project: { name: "support", source: "manifest", entries: 1, loadErrors: 0 }, capabilities: ["presets"],
  store: { kind: "memory", location: null, deletesRuns: true }, tracing: { futureAgi: "off" }, docs: { openapi: null, html: null }, limits: { maxBodyBytes: 1048576, outputTruncationBytes: false }
};
let sequence = 0;
let root: Root | undefined, host: HTMLElement | undefined;
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined; vi.restoreAllMocks(); localStorage.clear(); });
const settle = async () => { for (let i = 0; i < 6; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); }); };

async function mount(view: (entryId: string) => React.ReactElement): Promise<void> {
  const entryId = `support-new-agent-${++sequence}`;
  const catalog: StudioPresetCatalog = {
    protocol: "studio-presets/1", entryId, defaultPresetId: null, presets: [],
    options: { agents: [{ nodeId: "support", agentId: "support", model: "m", instructions: "Answer questions about orders.", tools: ["lookup_order"], inline: false }], contextSchema: null, bridgeConfigurable: false, nodes: [], problems: [] }
  };
  const connection = new StudioConnection("http://127.0.0.1:4190", "local-test-key");
  vi.spyOn(connection.api, "info").mockResolvedValue(info);
  vi.spyOn(connection.api, "presets").mockImplementation(async () => catalog);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  act(() => root!.render(<ConnectionProvider connection={connection}>{view(entryId)}</ConnectionProvider>));
  await settle();
}
const buttons = () => [...host!.querySelectorAll("button")].map((button) => (button.textContent ?? "").trim());
const button = (name: string) => [...host!.querySelectorAll<HTMLButtonElement>("button")].find((item) => (item.textContent ?? "").trim() === name);

describe("JOURNEY-STUDIO step 2: the create control reads New agent", () => {
  it("the Assistants sheet offers New agent, and its empty state points at it", async () => {
    await mount((entryId) => <PresetSheet entryId={entryId} entryName="Support" close={() => undefined} />);
    expect(buttons()).toContain("New agent");
    expect(buttons()).not.toContain("New assistant");
    expect(host!.textContent ?? "").toContain("New agent");
    expect(host!.textContent ?? "").not.toContain("New assistant");
  });

  it("New agent in the sheet opens a form named New agent that says what it builds", async () => {
    await mount((entryId) => <PresetSheet entryId={entryId} entryName="Support" close={() => undefined} />);
    await act(async () => { button("New agent")?.click(); });
    await settle();
    const form = host!.querySelector('[data-testid="preset-editor"]');
    expect(form, "the new form").not.toBeNull();
    expect(form!.getAttribute("aria-label")).toBe("New agent");
    expect(form!.querySelector("h3")?.textContent).toBe("New agent");
    expect(form!.querySelector('[data-testid="preset-new-about"]')?.textContent).toBe("Creates a named agent configuration of Support with its own model and instructions.");
  });

  it("the picker beside Run offers New agent and it opens the sheet on the New agent form", async () => {
    await mount((entryId) => <PresetPicker entryId={entryId} entryName="Support" />);
    expect(buttons()).toContain("New agent");
    expect(buttons()).not.toContain("New assistant");
    await act(async () => { button("New agent")?.click(); });
    await settle();
    expect(document.querySelector('[data-testid="preset-editor"]')?.getAttribute("aria-label")).toBe("New agent");
  });
});

describe("JOURNEY-STUDIO step 2: the map's agent card lists each tool by name", () => {
  const graph = graphDoc([
    gnode("reply", "agent", { label: "Write the reply", config: { agentId: "write-reply", model: "vertex:gemini-3.5-flash", tools: ["write_file", "issue_refund"] } })
  ], []);
  it("names write_file and issue_refund on the card, with no tool count", () => {
    const look = cardLook({ node: graph.nodes[0]!, graph, status: undefined });
    const markup = renderToStaticMarkup(<NodeCardBody card={look} />);
    expect(markup).toContain("write_file");
    expect(markup).toContain("issue_refund");
    expect(markup).not.toMatch(/\d+ tools?\b/);
    expect(look.line2?.full ?? "").toContain("write_file, issue_refund");
  });
});
