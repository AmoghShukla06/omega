// @vitest-environment jsdom
// every user-visible string on Studio's create path and surrounding surfaces uses "agent",
// with no word "assistant" (case-insensitive, whole word), across the PresetSheet empty state
// (omega dev and omega serve), the new form (heading, aria-label, about line, save button,
// empty-name validation), PresetPicker, AssistantChoice, Make default status confirmation,
// the configurable note, workspace menu item, map node prefix, CallerPopover and refusal reasons,
// ExperimentForm and PresetVersionPicker, Transcript failed-reply cause, and Try this call status.
// Deterministic component rendering with a mocked connection; not browser evidence.
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioChatAgentMessage, StudioInfo, StudioPreset, StudioPresetCatalog, StudioPresetOptions } from "@omega/studio-protocol/client";
import { useWorkspaceActions } from "../app/workspace-actions.js";
import { Transcript } from "../chat/Transcript.js";
import { CALLER_REFUSED_REASON } from "../connection/caller-may.js";
import { CallerPopover } from "../connection/CallerPopover.js";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { forgetRefusals, recordRefusal } from "../connection/refusals-seen.js";
import { ExperimentForm } from "../experiments/ExperimentForm.js";
import { gnode } from "../graph/map-test-runs.js";
import { NodeAssistant } from "../graph/NodeAssistant.js";
import { DEFAULT_RUN_OPTIONS } from "../run-options/run-options.js";
import type { RunModel } from "../run/run-model.js";
import { useTrySettings } from "../try-call/useTrySettings.js";
import { AssistantChoice } from "./AssistantChoice.js";
import { PresetPicker } from "./PresetPicker.js";
import { PresetSheet } from "./PresetSheet.js";
import { usePresets } from "./usePresets.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ASSISTANT_WORD = /\bassistants?\b/i;
const AGENT_WORD = /\bagents?\b/i;

const infoOf = (serverName: "omega dev" | "omega serve"): StudioInfo => ({
  protocol: "studio-protocol/1.0", supported: ["1.0"], server: { name: serverName, version: "test" },
  project: { name: "support", source: "manifest", entries: 1, loadErrors: 0 }, capabilities: ["presets"],
  store: { kind: "memory", location: null, deletesRuns: true }, tracing: { futureAgi: "off" },
  docs: { openapi: null, html: null }, limits: { maxBodyBytes: 1048576, outputTruncationBytes: false }
});

const savedPreset = (entryId: string, id: string, name: string, isDefault: boolean): StudioPreset => ({
  id, entryId, name, description: null, incarnation: `${id}-i`, activeVersion: 1, latestVersion: 1, default: isDefault,
  createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
  versions: [{ version: 1, config: { instructions: "Answer briefly." }, createdAt: "2026-01-01T00:00:00Z", note: null, name, description: null, entryId }]
});

const baseOptions = (bridgeConfigurable = false): StudioPresetOptions => ({
  agents: [{ nodeId: "support", agentId: "support", model: "m", instructions: "Answer questions about orders.", tools: ["lookup_order"], inline: false }],
  contextSchema: null, bridgeConfigurable, nodes: [], problems: []
});

let sequence = 0;
let root: Root | undefined;
let host: HTMLElement | undefined;

const unmount = () => {
  act(() => root?.unmount());
  host?.remove();
  root = undefined;
  host = undefined;
};

afterEach(() => {
  unmount();
  forgetRefusals();
  vi.restoreAllMocks();
  localStorage.clear();
});

const settle = async () => {
  for (let i = 0; i < 6; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
};

/** Collects visible text together with aria-label, title, and aria-description attributes inside `container`. */
function spokenText(container: Element): string {
  const parts: string[] = [container.textContent ?? ""];
  for (const element of [container, ...container.querySelectorAll("[aria-label], [title], [aria-description]")]) {
    for (const attr of ["aria-label", "title", "aria-description"]) {
      const value = element.getAttribute(attr);
      if (value !== null && value !== "") parts.push(value);
    }
  }
  return parts.join("\n");
}

function expectAgentOnly(text: string, label: string): void {
  expect(text, `${label} includes "agent"`).toMatch(AGENT_WORD);
  expect(text, `${label} has no "assistant"`).not.toMatch(ASSISTANT_WORD);
}

interface MountOptions {
  readonly server?: "omega dev" | "omega serve";
  readonly bridgeConfigurable?: boolean;
  readonly defaultPresetId?: string | null;
  readonly presets?: (entryId: string) => readonly StudioPreset[];
  readonly presetFetch?: (presetId: string) => Promise<StudioPreset>;
}

async function mount(view: (entryId: string) => ReactElement, opts: MountOptions = {}): Promise<{ readonly entryId: string }> {
  const entryId = `support-agent-word-${++sequence}`;
  let catalog: StudioPresetCatalog = {
    protocol: "studio-presets/1", entryId, defaultPresetId: opts.defaultPresetId ?? null,
    presets: opts.presets === undefined ? [] : [...opts.presets(entryId)],
    options: baseOptions(opts.bridgeConfigurable ?? false)
  };
  const connection = new StudioConnection("http://127.0.0.1:4190", "local-test-key");
  vi.spyOn(connection.api, "info").mockResolvedValue(infoOf(opts.server ?? "omega dev"));
  vi.spyOn(connection.api, "presets").mockImplementation(async () => catalog);
  vi.spyOn(connection.api, "datasets").mockResolvedValue({ protocol: "studio-datasets/1", location: null, datasets: [] });
  vi.spyOn(connection.api.evaluators, "list").mockResolvedValue({ evaluators: [], total: 0 });
  if (opts.presetFetch !== undefined) vi.spyOn(connection.api, "preset").mockImplementation(opts.presetFetch);
  vi.spyOn(connection.api, "createPreset").mockImplementation(async (id, request) => {
    const made = savedPreset(id, "order-desk", request.name ?? "Order desk", request.default ?? false);
    catalog = { ...catalog, presets: [...catalog.presets, made] };
    return made;
  });
  vi.spyOn(connection.api, "setDefaultPreset").mockImplementation(async (id, presetId) => {
    catalog = { ...catalog, defaultPresetId: presetId, presets: catalog.presets.map((item) => ({ ...item, default: item.id === presetId })) };
    return { entryId: id, presetId, version: presetId === null ? null : 1 };
  });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  act(() => root!.render(<ConnectionProvider connection={connection}>{view(entryId)}</ConnectionProvider>));
  await settle();
  return { entryId };
}

describe("Studio create path uses agent, one word everywhere", () => {
  it("PresetSheet empty state on omega dev says agent and no assistant", async () => {
    await mount((entryId) => <PresetSheet entryId={entryId} entryName="Support" close={() => undefined} />);
    const sheet = host!.querySelector('[data-testid="preset-sheet"]');
    expect(sheet, "preset-sheet").not.toBeNull();
    expect(host!.querySelector("#preset-sheet-title")?.textContent).toBe("Agents");
    expectAgentOnly(host!.querySelector('[data-testid="preset-none"]')?.textContent ?? "", "omega dev empty state");
    expectAgentOnly(host!.querySelector('[data-testid="preset-row"]')?.textContent ?? "", "own list row");
    expectAgentOnly(host!.querySelector('[data-testid="preset-implicit-note"]')?.textContent ?? "", "implicit note");
    expectAgentOnly(spokenText(sheet!), "PresetSheet empty state");
  });

  it("PresetSheet empty state on omega serve says agent and no assistant", async () => {
    await mount((entryId) => <PresetSheet entryId={entryId} entryName="Support" close={() => undefined} />, { server: "omega serve" });
    const sheet = host!.querySelector('[data-testid="preset-sheet"]');
    expect(sheet, "preset-sheet").not.toBeNull();
    expectAgentOnly(host!.querySelector('[data-testid="preset-none-visible"]')?.textContent ?? "", "omega serve empty state");
    expectAgentOnly(spokenText(sheet!), "PresetSheet omega serve empty state");
  });

  it("the new form heading, aria-label, about line, save button and empty-name error say agent and no assistant", async () => {
    await mount((entryId) => <PresetSheet entryId={entryId} entryName="Support" startNew close={() => undefined} />);
    const form = host!.querySelector<HTMLFormElement>('[data-testid="preset-editor"]');
    expect(form, "new form").not.toBeNull();
    const ariaLabel = form!.getAttribute("aria-label") ?? "";
    const heading = form!.querySelector("h3")?.textContent ?? "";
    const about = form!.querySelector('[data-testid="preset-new-about"]')?.textContent ?? "";
    const save = form!.querySelector('[data-testid="preset-save"]')?.textContent ?? "";
    expect(ariaLabel).toBe("New agent");
    expect(heading).toBe("New agent");
    expect(save).toBe("Save agent");
    expectAgentOnly(ariaLabel, "form aria-label");
    expectAgentOnly(heading, "form heading");
    expectAgentOnly(about, "form about line");
    expectAgentOnly(save, "save button");
    expectAgentOnly(spokenText(form!), "new form");

    await act(async () => { form!.querySelector<HTMLButtonElement>('[data-testid="preset-save"]')?.click(); });
    await settle();
    const nameProblem = form!.querySelector('[data-testid="preset-name-problem"]')?.textContent ?? "";
    expectAgentOnly(nameProblem, "empty-name validation");
  });

  it("saving a new agent lists it in PresetSheet with agent wording and no assistant", async () => {
    await mount((entryId) => <PresetSheet entryId={entryId} entryName="Support" startNew close={() => undefined} />);
    const input = host!.querySelector<HTMLInputElement>('[data-testid="preset-name"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Order desk");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => { host!.querySelector<HTMLFormElement>('[data-testid="preset-editor"]')!.requestSubmit(); });
    await settle();
    const sheet = host!.querySelector('[data-testid="preset-sheet"]')!;
    expect(host!.querySelector('[data-testid="preset-detail"] h3')?.textContent).toBe("Order desk");
    expectAgentOnly(spokenText(sheet), "PresetSheet after save");
  });

  it("PresetPicker, Make default confirmation, and AssistantChoice beside Run say agent and no assistant", async () => {
    await mount((entryId) => <PresetPicker entryId={entryId} entryName="Support" />);
    const emptyWrap = host!.querySelector('[data-testid="preset-picker-wrap"]');
    expect(emptyWrap, "empty PresetPicker").not.toBeNull();
    expect(host!.querySelector('[data-testid="preset-label"]')?.textContent).toBe("Agent");
    expect(host!.querySelector('[data-testid="presets-open"]')?.textContent).toBe("Agents");
    expect(host!.querySelector('[data-testid="preset-new-open"]')?.textContent).toBe("New agent");
    expectAgentOnly(spokenText(emptyWrap!), "empty PresetPicker");

    unmount();

    await mount(
      (entryId) => <><PresetPicker entryId={entryId} entryName="Support" /><AssistantChoice entryId={entryId} entryName="Support" /></>,
      { presets: (entryId) => [savedPreset(entryId, "ada", "Ada", false)] }
    );
    const picker = host!.querySelector<HTMLSelectElement>('[data-testid="preset-picker"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(picker, "ada");
      picker.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await settle();
    await act(async () => { host!.querySelector<HTMLButtonElement>('[data-testid="preset-make-default"]')?.click(); });
    await settle();
    const toast = host!.querySelector('[data-testid="preset-default-done"]')?.textContent ?? "";
    expectAgentOnly(toast, "Make default confirmation");
    expectAgentOnly(spokenText(host!.querySelector('[data-testid="preset-picker-wrap"]')!), "populated PresetPicker");
    expectAgentOnly(spokenText(host!.querySelector('[data-testid="assistant-choice"]')!), "AssistantChoice beside Run");
  });

  it("the configurable note says agent and no assistant", async () => {
    await mount((entryId) => <PresetSheet entryId={entryId} entryName="Support" close={() => undefined} />, { bridgeConfigurable: true });
    const note = host!.querySelector('[data-testid="preset-configurable-note"]');
    expect(note, "configurable note").not.toBeNull();
    expectAgentOnly(note!.textContent ?? "", "configurable note");
  });
});

function WorkspaceMenu({ entryId }: { readonly entryId: string }): ReactElement {
  const workspace = useWorkspaceActions({
    entryId, agent: "Support", graph: undefined, readOnly: false, canOpenRecord: false,
    openDrawer: () => undefined, runAgain: () => undefined, canListConversations: false, newConversation: undefined,
    runOptions: DEFAULT_RUN_OPTIONS, setRunOptions: () => undefined, stateless: false, setStateless: () => undefined
  });
  return (
    <nav data-testid="workspace-menu">
      {workspace.actions.map((action) => (
        <button key={action.id} type="button" data-testid={`workspace-action-${action.id}`}>{action.label}</button>
      ))}
    </nav>
  );
}

function TrySettingsProbe({ entryId }: { readonly entryId: string }): ReactElement {
  const presets = usePresets(entryId);
  const trySettings = useTrySettings({
    run: { runId: "r1", checkpoints: [] } as unknown as RunModel,
    entryId, nodeId: "support", stepName: "Draft reply", agent: "Support", presets,
    basis: { preset: null, config: {}, rebuilt: false }, openRun: undefined
  });
  return (
    <div>
      <button type="button" data-testid="try-use" onClick={() => trySettings.useForNewTurns({ instructions: "Be brief." })}>Use for new turns</button>
      {trySettings.done !== undefined && <p data-testid="try-done">{trySettings.done}</p>}
    </div>
  );
}

describe("Studio surfaces outside presets use agent, with no assistant", () => {
  it("the workspace menu item says Agents… and no assistant", async () => {
    await mount((entryId) => <WorkspaceMenu entryId={entryId} />);
    const item = host!.querySelector('[data-testid="workspace-action-settings"]');
    expect(item, "settings workspace action").not.toBeNull();
    expect(item!.textContent).toBe("Agents…");
    // Each item's own words, joined with spaces: the menu's textContent runs labels together ("againAgents…").
    const menuItems = [...host!.querySelectorAll('[data-testid="workspace-menu"] [data-testid^="workspace-action-"]')].map((element) => element.textContent ?? "");
    expect(menuItems.length, "workspace menu items").toBeGreaterThan(0);
    expectAgentOnly(menuItems.join(" "), "workspace menu");
  });

  it("the map node's prefix says Agent: and no assistant for the graph's own agent and a saved agent", async () => {
    const { entryId } = await mount((id) => <NodeAssistant entryId={id} node={gnode("support", "agent")} />);
    const ownLine = host!.querySelector('[data-testid="node-assistant"]');
    expect(ownLine, "own agent map line").not.toBeNull();
    expect(ownLine!.textContent).toBe(`Agent: ${entryId}'s own agent`);
    expect(ownLine!.getAttribute("title")).toBe(`Agent: ${entryId}'s own agent`);
    expectAgentOnly(spokenText(ownLine!), "map node own agent line");

    unmount();

    await mount(
      (id) => <NodeAssistant entryId={id} node={gnode("support", "agent")} />,
      { presets: (id) => [savedPreset(id, "ada", "Ada", true)], defaultPresetId: "ada" }
    );
    const savedLine = host!.querySelector('[data-testid="node-assistant"]');
    expect(savedLine, "saved agent map line").not.toBeNull();
    expect(savedLine!.textContent).toBe("Agent: Ada (v1)");
    expect(savedLine!.getAttribute("title")).toBe("Agent: Ada (v1)");
    expectAgentOnly(spokenText(savedLine!), "map node saved agent line");
  });

  it("the caller popover and caller refusal reasons say agent and no assistant", () => {
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    act(() => root!.render(
      <CallerPopover caller={{ name: "Ada Lovelace", kind: "user", may: ["assistants:create", "assistants:edit", "assistants:delete"] }}
        capabilities={["runs", "threads", "presets", "prices"]} close={() => undefined} signOut={() => undefined} />
    ));
    const allowedPopover = host.querySelector('[data-testid="caller-popover"]');
    expect(allowedPopover, "allowed CallerPopover").not.toBeNull();
    const mayText = spokenText(allowedPopover!.querySelector('[data-testid="caller-may"]')!);
    expect(mayText).toContain("Agents");
    expect(mayText).toContain("Create agents");
    expect(mayText).toContain("Edit agents and switch their versions");
    expect(mayText).toContain("Delete agents");
    expect(mayText).toContain("Read the agents you are shown");
    expectAgentOnly(spokenText(allowedPopover!), "CallerPopover with agent abilities");

    unmount();

    recordRefusal("assistants:default", "");
    recordRefusal("assistants:versions", "");
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    act(() => root!.render(
      <CallerPopover caller={{ name: "Vera Viewer", kind: "user", may: [] }}
        capabilities={["runs", "threads", "presets", "prices"]} close={() => undefined} signOut={() => undefined} />
    ));
    const refusedPopover = host.querySelector('[data-testid="caller-popover"]');
    expect(refusedPopover, "refused CallerPopover").not.toBeNull();
    const refusedText = spokenText(refusedPopover!.querySelector('[data-testid="caller-refused"]')!);
    expect(refusedText).toContain("Agents");
    expect(refusedText).toContain("Create agents");
    expect(refusedText).toContain("Edit agents or switch their versions");
    expect(refusedText).toContain("Delete agents");
    expect(refusedText).toContain("Make an agent the default");
    expect(refusedText).toContain("Switch an agent's version");
    expectAgentOnly(spokenText(refusedPopover!), "CallerPopover with refused agent abilities");

    expect(CALLER_REFUSED_REASON["assistants:create"]).toBe("Your role can't create agents");
    expect(CALLER_REFUSED_REASON["assistants:edit"]).toBe("Your role can't edit agents");
    expect(CALLER_REFUSED_REASON["assistants:delete"]).toBe("Your role can't delete agents");
    for (const ability of ["assistants:create", "assistants:edit", "assistants:delete"] as const) {
      expectAgentOnly(CALLER_REFUSED_REASON[ability], `CALLER_REFUSED_REASON[${ability}]`);
    }
  });

  it("ExperimentForm and PresetVersionPicker say agent and no assistant", async () => {
    await mount(
      (entryId) => <ExperimentForm entryId={entryId} dataset="orders" rows={2} onStarted={() => undefined} />,
      { presets: (entryId) => [savedPreset(entryId, "ada", "Ada", true)], defaultPresetId: "ada", presetFetch: () => new Promise<StudioPreset>(() => undefined) }
    );
    const loadingForm = host!.querySelector('[data-testid="experiment-form"]');
    expect(loadingForm, "ExperimentForm loading").not.toBeNull();
    expect(loadingForm!.querySelector('[data-testid="experiment-preset"]')?.previousElementSibling?.textContent).toBe("Agent");
    const loadingText = spokenText(loadingForm!);
    expect(loadingText).toContain("Agent version");
    expect(loadingText).toContain("The active agent is not changed.");
    expect(loadingText).toContain("Loading agent versions…");
    expect(loadingText).toContain("Refresh agent versions");
    expectAgentOnly(loadingText, "ExperimentForm loading versions");

    unmount();

    await mount(
      (entryId) => <ExperimentForm entryId={entryId} dataset="orders" rows={2} onStarted={() => undefined} />,
      { presets: (entryId) => [savedPreset(entryId, "ada", "Ada", true)], defaultPresetId: "ada", presetFetch: async () => { throw new Error("offline"); } }
    );
    const failedForm = host!.querySelector('[data-testid="experiment-form"]');
    expect(failedForm, "ExperimentForm failed").not.toBeNull();
    const failedText = spokenText(failedForm!);
    expect(failedText).toContain("Could not load agent versions.");
    expectAgentOnly(failedText, "ExperimentForm failed versions");
  });

  it("Transcript failed reply and Try this call status say agent and no assistant", async () => {
    const failedMessage: StudioChatAgentMessage = {
      role: "agent", turn: "t1", runId: "r1", status: "failed", text: "", error: "model_unknown", toolCalls: [],
      preset: { id: "ada", name: "Ada", version: 1 }
    };
    const markup = renderToStaticMarkup(
      <Transcript entryId="support" messages={[failedMessage]} navigation={[]} title="Support" loading={false} showTools={false} actions={false}
        onChoose={() => undefined} onEdit={() => undefined} onRetry={() => undefined} />
    );
    const box = document.createElement("div");
    box.innerHTML = markup;
    const cause = box.querySelector('[data-testid="chat-error-cause"]');
    expect(cause, "failed reply cause").not.toBeNull();
    expect(cause!.textContent).toBe("Ada (v1) could not run: its settings may not work here. Pick another agent or edit this one.");
    expectAgentOnly(spokenText(box), "Transcript failed reply");

    await mount((entryId) => <TrySettingsProbe entryId={entryId} />);
    await act(async () => { host!.querySelector<HTMLButtonElement>('[data-testid="try-use"]')?.click(); });
    await settle();
    const done = host!.querySelector('[data-testid="try-done"]')?.textContent ?? "";
    expect(done).toBe('New turns of Support run with the agent "Draft reply as tried" (v1). The composer says so; the agent picker goes back to the graph\'s own agent.');
    expectAgentOnly(done, "Try this call status");
  });
});
