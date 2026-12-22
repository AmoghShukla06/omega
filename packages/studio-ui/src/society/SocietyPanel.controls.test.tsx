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

async function show(
  memberId: string,
  frames: StudioSocietyFrame[] = FRAMES,
  position = frames.length,
): Promise<void> {
  const state = new SocietyScreenModel().setItems(frames).at(position);
  await act(async () =>
    root.render(
      <SocietyPanel
        memberId={memberId}
        fold={state.fold}
        board={state.board}
        boardMembers={state.boardMembers}
        position={position}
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
  it("sends the member's task id and its society for Pause, Resume, Stop and Steer", async () => {
    await show("cy");
    expect(host.querySelector('[data-testid="society-control-reason"]')).toBeNull();
    for (const action of ["pause", "resume", "stop"]) await click(action);
    await writeNote("Read the terms");
    await click("steer");
    expect(api.societyMemberControl.mock.calls).toEqual([
      ["run-1", "root:member-task:1", { action: "pause", society: "s1" }],
      ["run-1", "root:member-task:1", { action: "resume", society: "s1" }],
      ["run-1", "root:member-task:1", { action: "stop", society: "s1" }],
      ["run-1", "root:member-task:1", { action: "steer", note: "Read the terms", society: "s1" }],
    ]);
  });

  it("names the society on screen when two societies of the run share the task id", async () => {
    const both = [...FRAMES, ...FRAMES.map((frame) => ({ ...frame, society: "s2" }))];
    await show("cy", both);
    await click("stop");
    // Scrubbed back to the first society, the same button names that one.
    await show("cy", both, FRAMES.length);
    await click("stop");
    expect(api.societyMemberControl.mock.calls).toEqual([
      ["run-1", "root:member-task:1", { action: "stop", society: "s2" }],
      ["run-1", "root:member-task:1", { action: "stop", society: "s1" }],
    ]);
  });

  it("clears a half-typed steer note when the screen moves to another society or member, and keeps it otherwise", async () => {
    const both = [...FRAMES, ...FRAMES.map((frame) => ({ ...frame, society: "s2" }))];
    const note = () => host.querySelector("input")!.value;
    await show("cy", both, FRAMES.length);
    await writeNote("only for s1");
    await show("cy", FRAMES);
    expect(note()).toBe("only for s1");
    await show("cy", both);
    expect(note()).toBe("");
    await writeNote("only for cy");
    await show("dee", both);
    expect(note()).toBe("");
    expect(api.societyMemberControl).not.toHaveBeenCalled();
  });

  it("keeps the society and the task id of one society while the frames of two interleave", async () => {
    const task = (society: string, frame: number, taskId: string): StudioSocietyFrame =>
      ({
        ...FRAMES[1]!,
        society,
        frame,
        sequence: frame,
        metadata: { memberId: "cy", subtaskId: taskId, taskId, objective: taskId },
      }) as StudioSocietyFrame;
    const mixed = [
      FRAMES[0]!,
      { ...FRAMES[0]!, society: "s2" },
      task("s1", 2, "root:member-task:1"),
      task("s2", 2, "root:member-task:2"),
      task("s1", 3, "root:member-task:3"),
    ];
    for (const position of [3, 4, 5]) {
      await show("cy", mixed, position);
      await click("stop");
    }
    expect(api.societyMemberControl.mock.calls).toEqual([
      ["run-1", "root:member-task:1", { action: "stop", society: "s1" }],
      ["run-1", "root:member-task:2", { action: "stop", society: "s2" }],
      ["run-1", "root:member-task:3", { action: "stop", society: "s1" }],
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
