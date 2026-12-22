// @vitest-environment jsdom
// the assistants sheet holds a Team block. An agent the entry carries that is not on the team gets a button; the click
// posts StudioClient.addTeamMember and the server's receipt stays on the row, with the CLI line for the same add. A caller the list
// refuses team:add finds the button off, with the reason. Component test with the connection faked: not browser evidence.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioPresetCatalog } from "@omega/studio-protocol/client";

const RECEIPT = "Added Reviewer to the Desk team. Desk's agents can ask Reviewer.";
const held = vi.hoisted(() => ({ add: vi.fn(), may: undefined as string[] | undefined }));
const api = {
  entries: async () => ({
    entries: [
      {
        id: "desk",
        label: "Desk",
        agents: [
          { id: "planner", name: "Planner", team: true },
          { id: "reviewer", name: "Reviewer", team: false },
        ],
      },
    ],
  }),
  addTeamMember: (...args: unknown[]) => held.add(...args),
};
const connection = {
  call: (work: (client: unknown) => Promise<unknown>) => work(api),
  get info() {
    return {
      server: { name: "omega serve" },
      capabilities: [],
      caller: held.may === undefined ? undefined : { may: held.may },
    };
  },
};
vi.mock("../connection/ConnectionProvider.js", () => ({
  useConnection: () => ({ connection, epoch: 0, gate: { kind: "ready", info: connection.info } }),
  useOptionalConnection: () => ({
    connection,
    epoch: 0,
    gate: { kind: "ready", info: connection.info },
  }),
}));
vi.mock("./PresetSearch.js", () => ({ PresetSearch: () => null }));
vi.mock("../add-model/ModelCreditsNote.js", () => ({ ModelCreditsNote: () => null }));
const catalog: StudioPresetCatalog = {
  protocol: "studio-presets/1",
  entryId: "desk",
  defaultPresetId: null,
  presets: [],
  options: { agents: [], contextSchema: null, bridgeConfigurable: true, nodes: [], problems: [] },
};
vi.mock("./usePresets.js", () => ({
  usePresets: () => ({
    catalog,
    hidden: [],
    problem: undefined,
    refused: {},
    refuse: vi.fn(),
    chosen: null,
    choose: vi.fn(),
    version: null,
    versionGone: undefined,
    chooseVersion: vi.fn(),
    ref: null,
    write: vi.fn(),
  }),
}));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const { PresetSheet } = await import("./PresetSheet.js");

let root: Root | undefined;
let host: HTMLElement;
const settle = async () => {
  for (let i = 0; i < 6; i += 1)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
};
const show = async () => {
  root = createRoot(host);
  await act(async () => {
    root!.render(<PresetSheet entryId="desk" close={() => undefined} />);
  });
  await settle();
  await act(async () => {
    team()!.querySelector("button")!.click();
  });
  await settle();
};
const team = () => host.querySelector<HTMLElement>('[data-testid="preset-team"]');
const button = () =>
  [...host.querySelectorAll<HTMLButtonElement>("button")].find(
    (b) => b.textContent === "Add Reviewer to the team",
  );
beforeEach(() => {
  held.add.mockReset();
  held.may = undefined;
  host = document.createElement("div");
  document.body.append(host);
});
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  host.remove();
});

describe("the assistants sheet's Team block", () => {
  it("shows a team member as a row, an agent off the team as a button, and the CLI line for the add", async () => {
    await show();
    expect(team()!.textContent).toContain("Planner · on the team");
    expect(button()).toBeDefined();
    expect(team()!.querySelector("code")!.textContent).toBe("omega team add reviewer --entry desk");
  });

  it("posts the add and keeps the server's receipt", async () => {
    held.add.mockResolvedValue({
      entryId: "desk",
      agent: { id: "reviewer", name: "Reviewer" },
      added: true,
      receipt: RECEIPT,
    });
    await show();
    await act(async () => {
      button()!.click();
    });
    await settle();
    expect(held.add).toHaveBeenCalledWith("desk", "reviewer");
    expect(team()!.textContent).toContain(RECEIPT);
    expect(button()).toBeUndefined();
  });

  it("turns the button off, with the reason, for a caller the list refuses", async () => {
    held.may = ["run"];
    await show();
    expect(button()!.disabled).toBe(true);
    expect(team()!.textContent).toContain("Only the server operator can add an agent to the team");
  });
});
