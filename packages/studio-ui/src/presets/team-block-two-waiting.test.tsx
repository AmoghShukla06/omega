// @vitest-environment jsdom
// an entry that carries two agents waiting for the team. Each add keeps its row on the team, and the CLI line names the
// agent that still waits (none once both are on). Component test with the connection faked: not browser evidence.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioPresetCatalog } from "@omega/studio-protocol/client";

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
          { id: "auditor", name: "Auditor", team: false },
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
const button = (name: string) =>
  [...host.querySelectorAll<HTMLButtonElement>("button")].find(
    (b) => b.textContent === `Add ${name} to the team`,
  );
const added = (id: string, name: string) => ({
  entryId: "desk",
  agent: { id, name },
  added: true,
  receipt: `Added ${name} to the Desk team. Desk's agents can ask ${name}.`,
});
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

describe("the Team block with two agents waiting", () => {
  it("keeps the first add on the team after the second, and the CLI line follows the agent that still waits", async () => {
    held.add.mockImplementation(async (_entry: string, id: string) =>
      id === "reviewer" ? added("reviewer", "Reviewer") : added("auditor", "Auditor"),
    );
    await show();
    expect(team()!.querySelector("code")!.textContent).toBe("omega team add reviewer --entry desk");
    await act(async () => {
      button("Reviewer")!.click();
    });
    await settle();
    expect(team()!.textContent).toContain("Reviewer · on the team");
    expect(team()!.querySelector("code")!.textContent).toBe("omega team add auditor --entry desk");
    await act(async () => {
      button("Auditor")!.click();
    });
    await settle();
    expect(button("Reviewer")).toBeUndefined();
    expect(button("Auditor")).toBeUndefined();
    expect(team()!.textContent).toContain("Reviewer · on the team");
    expect(team()!.textContent).toContain("Auditor · on the team");
    expect(team()!.querySelector("code")).toBeNull();
  });
});
