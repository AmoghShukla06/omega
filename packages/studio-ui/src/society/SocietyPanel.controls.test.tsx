// @vitest-environment jsdom
// The member buttons of the Society panel: each sends the member's task id (the id the run's controls take), never
// its member id, and a member with no task yet has them disabled, with the reason beside them.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { STUDIO_SOCIETY_PROTOCOL, type StudioSocietyFrame } from "@omega/studio-protocol/client";
import { SocietyScreenModel } from "./society-model.js";
const api = vi.hoisted(() => ({
  societyMemberControl: vi.fn(async () => ({ status: "delivered" })),
  societyControl: vi.fn(async () => ({ status: "delivered" })),
}));
vi.mock("../connection/ConnectionProvider.js", () => ({
  useOptionalConnection: () => ({ connection: { api } }),
}));
const { SocietyPanel } = await import("./SocietyPanel.js");
window.matchMedia = ((query: string) => ({
  matches: false,
  media: query,
  addEventListener: () => undefined,
  removeEventListener: () => undefined,
})) as unknown as typeof window.matchMedia;
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const base = { protocol: STUDIO_SOCIETY_PROTOCOL, society: "s1" } as const;
const FRAMES: StudioSocietyFrame[] = [
  {
    ...base,
    frame: 1,
    after: -1,
    type: "start",
    goal: "Pick a vendor",
    rootNodeId: "root",
    candidates: [
      { id: "cy", name: "Cy" },
      { id: "dee", name: "Dee" },
    ],
  },
  {
    ...base,
    frame: 2,
    after: -1,
    type: "event",
    runId: "tree",
    sequence: 0,
    timestamp: "2026-12-20T00:00:00.000Z",
    kind: "agent.task.delegated",
    nodeId: "root",
    metadata: {
      memberId: "cy",
      subtaskId: "part-1",
      taskId: "root:member-task:1",
      objective: "Compare the quotes",
    },
  },
];

let root: Root;
let host: HTMLElement;
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  vi.clearAllMocks();
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

async function show(memberId: string): Promise<void> {
  const state = new SocietyScreenModel().setItems(FRAMES).at(FRAMES.length);
  await act(async () =>
    root.render(
      <SocietyPanel
        memberId={memberId}
        fold={state.fold}
        board={state.board}
        boardMembers={state.boardMembers}
        position={FRAMES.length}
        tab={undefined}
        selectTab={() => undefined}
        close={() => undefined}
        runId="run-1"
      />,
    ),
  );
}
const button = (id: string) =>
  host.querySelector<HTMLButtonElement>(`[data-testid="society-${id}"]`)!;
const click = (id: string) =>
  act(async () => {
    button(id).click();
  });
async function writeNote(text: string): Promise<void> {
  const input = host.querySelector("input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("the Society panel's member controls", () => {
  it("sends the member's task id for Pause, Resume, Stop and Steer", async () => {
    await show("cy");
    expect(host.querySelector('[data-testid="society-control-reason"]')).toBeNull();
    for (const action of ["pause", "resume", "stop"]) await click(action);
    await writeNote("Read the terms");
    await click("steer");
    expect(api.societyMemberControl.mock.calls).toEqual([
      ["run-1", "root:member-task:1", { action: "pause" }],
      ["run-1", "root:member-task:1", { action: "resume" }],
      ["run-1", "root:member-task:1", { action: "stop" }],
      ["run-1", "root:member-task:1", { action: "steer", note: "Read the terms" }],
    ]);
  });

  it("disables them, with the reason, for a member with no task yet; the swarm buttons still work", async () => {
    await show("dee");
    await writeNote("Read the terms");
    for (const id of ["pause", "resume", "stop", "steer"]) {
      expect(button(id).disabled).toBe(true);
      await click(id);
    }
    expect(host.querySelector('[data-testid="society-control-reason"]')?.textContent).toContain(
      "no task yet",
    );
    expect(api.societyMemberControl).not.toHaveBeenCalled();
    await click("hold");
    expect(api.societyControl.mock.calls).toEqual([
      ["run-1", { action: "hold", note: "Read the terms" }],
    ]);
  });
});
