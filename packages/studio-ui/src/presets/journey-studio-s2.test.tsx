// @vitest-environment jsdom
// JOURNEY-STUDIO step 2, build an agent: the new-assistant form says in one line that it creates a named agent
// configuration of the entry with its own model and instructions; once saved, the agent picker lists it by its name; and
// the map's agent card shows the instructions that agent runs with (its first lines, with Show all to open the whole of
// them) next to its tools. Deterministic component interactions with a mocked connection; not browser evidence.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioInfo, StudioPreset, StudioPresetCatalog, StudioPresetConfig } from "@omega/studio-protocol/client";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { NodeAssistant } from "../graph/NodeAssistant.js";
import { gnode } from "../graph/map-test-runs.js";
import { PresetPicker } from "./PresetPicker.js";
import { PresetSheet } from "./PresetSheet.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const info: StudioInfo = {
  protocol: "studio-protocol/1.0", supported: ["1.0"], server: { name: "omega dev", version: "test" },
  project: { name: "support", source: "manifest", entries: 1, loadErrors: 0 }, capabilities: ["presets"],
  store: { kind: "memory", location: null, deletesRuns: true }, tracing: { futureAgi: "off" }, docs: { openapi: null, html: null }, limits: { maxBodyBytes: 1048576, outputTruncationBytes: false }
};
const WRITTEN = "Answer questions about orders.\nKeep each reply short.\nName the order number you looked up.\nOffer a refund only once.";
let sequence = 0;
let root: Root | undefined, host: HTMLElement | undefined;
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined; vi.restoreAllMocks(); localStorage.clear(); });

function preset(entryId: string, id: string, name: string, config: StudioPresetConfig): StudioPreset {
  return {
    id, entryId, name, description: null, incarnation: `${id}-i`, activeVersion: 1, latestVersion: 1, default: false,
    createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
    versions: [{ version: 1, config, createdAt: "2026-01-01T00:00:00Z", note: null, name, description: null, entryId }]
  };
}

const settle = async () => { for (let i = 0; i < 6; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); }); };

async function mount(view: (entryId: string) => React.ReactElement, presets: (entryId: string) => StudioPreset[] = () => [], instructions = WRITTEN, choose?: string) {
  const entryId = `support-${++sequence}`;
  if (choose !== undefined) localStorage.setItem(`omega-studio-preset:${entryId}`, choose);
  let catalog: StudioPresetCatalog = {
    protocol: "studio-presets/1", entryId, defaultPresetId: null, presets: presets(entryId),
    options: { agents: [{ nodeId: "support", agentId: "support", model: "m", instructions, tools: ["lookup_order"], inline: false }], contextSchema: null, bridgeConfigurable: false, nodes: [], problems: [] }
  };
  const connection = new StudioConnection("http://127.0.0.1:4190", "local-test-key");
  vi.spyOn(connection.api, "info").mockResolvedValue(info);
  vi.spyOn(connection.api, "presets").mockImplementation(async () => catalog);
  vi.spyOn(connection.api, "createPreset").mockImplementation((async (_entry: string, body: { name: string; config: StudioPresetConfig }) => {
    const made = preset(entryId, "order-desk", body.name, body.config);
    catalog = { ...catalog, presets: [...catalog.presets, made] };
    return made;
  }) as never);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  act(() => root!.render(<ConnectionProvider connection={connection}>{view(entryId)}</ConnectionProvider>));
  await settle();
  return { entryId };
}
const $ = <T extends Element = HTMLElement>(selector: string) => host!.querySelector<T>(selector);
const typeInto = (input: HTMLInputElement, value: string) => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
};

describe("JOURNEY-STUDIO step 2: the new-assistant form says what it builds", () => {
  it("says in one line that it creates a named agent configuration of the entry with its own model and instructions", async () => {
    await mount((entryId) => <PresetSheet entryId={entryId} entryName="Support" startNew close={() => undefined} />);
    const about = $('[data-testid="preset-new-about"]');
    expect(about, "a one-line note on the new form").not.toBeNull();
    expect(about!.textContent).toBe("Creates a named agent configuration of Support with its own model and instructions.");
    expect(about!.closest('[data-testid="preset-editor"]'), "inside the new form").not.toBeNull();
  });

  it("the note is on the new form only, not on an edit of a saved assistant", async () => {
    await mount((entryId) => <PresetSheet entryId={entryId} entryName="Support" close={() => undefined} />,
      (entryId) => [preset(entryId, "ada", "Ada", { instructions: "Be kind." })]);
    expect($('[data-testid="preset-new-about"]')).toBeNull();
  });
});

describe("JOURNEY-STUDIO step 2: the saved agent configuration is listed in the agent picker by its name", () => {
  it("saving the new form lists Order desk in the picker beside Run", async () => {
    const { entryId } = await mount((entry) => (
      <><PresetPicker entryId={entry} entryName="Support" /><PresetSheet entryId={entry} entryName="Support" startNew close={() => undefined} /></>
    ));
    typeInto($<HTMLInputElement>('[data-testid="preset-name"]')!, "Order desk");
    await act(async () => { $<HTMLFormElement>('[data-testid="preset-editor"]')!.requestSubmit(); });
    await settle();
    const options = [...host!.querySelectorAll<HTMLOptionElement>('[data-testid="preset-picker"] option')].map((option) => option.textContent ?? "");
    expect(options.some((text) => text.startsWith("Order desk")), `${entryId} picker options: ${options.join(" | ")}`).toBe(true);
  });
});

describe("JOURNEY-STUDIO step 2: the map's agent card shows its instructions next to its tools", () => {
  const card = (entryId: string) => <NodeAssistant entryId={entryId} node={gnode("support", "agent")} />;

  it("shows the first lines of the instructions the agent runs with, as written", async () => {
    await mount(card);
    const row = $('[data-testid="node-instructions"]');
    expect(row, "an instructions row on the agent card").not.toBeNull();
    expect(row!.textContent).toContain("Instructions:");
    expect(row!.textContent).toContain("Answer questions about orders.");
    expect(row!.textContent).toContain("Keep each reply short.");
    expect(row!.textContent).not.toContain("Offer a refund only once.");
    expect(row!.getAttribute("title")).toBe(WRITTEN);
  });

  it("opens the whole instructions with Show all and closes them with Show less", async () => {
    await mount(card);
    const more = $<HTMLButtonElement>('[data-testid="node-instructions-more"]');
    expect(more, "an expand control on the row").not.toBeNull();
    expect(more!.getAttribute("aria-expanded")).toBe("false");
    expect(more!.textContent).toBe("Show all");
    await act(async () => { more!.click(); });
    expect($('[data-testid="node-instructions"]')!.textContent).toContain("Offer a refund only once.");
    expect(more!.getAttribute("aria-expanded")).toBe("true");
    expect(more!.textContent).toBe("Show less");
    await act(async () => { more!.click(); });
    expect($('[data-testid="node-instructions"]')!.textContent).not.toContain("Offer a refund only once.");
  });

  it("follows the chosen assistant's instructions", async () => {
    await mount(card, (entryId) => [preset(entryId, "order-desk", "Order desk", { instructions: "Reply as the order desk." })], WRITTEN, "order-desk");
    expect($('[data-testid="node-assistant"]')!.textContent).toBe("Agent: Order desk (v1)");
    expect($('[data-testid="node-instructions"]')!.textContent).toContain("Reply as the order desk.");
    expect($('[data-testid="node-instructions-more"]'), "short instructions need no expand control").toBeNull();
  });

  it("reads an emptied instructions box of the chosen assistant as the code's own instructions", async () => {
    await mount(card, (entryId) => [preset(entryId, "order-desk", "Order desk", { instructions: "  " })], "Answer questions about orders.", "order-desk");
    expect($('[data-testid="node-instructions"]')!.textContent).toBe("Instructions: Answer questions about orders.");
  });

  it("cuts a long single line at rest and offers Show all for the rest of it", async () => {
    const long = "Answer every question about an order with its number, its status and the date it ships to the customer.";
    await mount(card, () => [], long);
    const row = $('[data-testid="node-instructions"]')!;
    expect(row.textContent).not.toContain("ships to the customer.");
    expect(row.textContent).toMatch(/…$/);
    expect(row.getAttribute("title")).toBe(long);
    await act(async () => { $<HTMLButtonElement>('[data-testid="node-instructions-more"]')!.click(); });
    expect($('[data-testid="node-instructions"]')!.textContent).toBe(`Instructions: ${long}`);
  });

  it("says so when the agent has no instructions", async () => {
    await mount(card, () => [], "");
    expect($('[data-testid="node-instructions"]')!.textContent).toBe("Instructions: none");
  });
});
