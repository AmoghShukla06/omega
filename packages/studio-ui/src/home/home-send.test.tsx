import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClientError, type StudioEntry } from "@omega/studio-protocol/client";
import { AgentCard, type AgentCardProps } from "./AgentCard.js";

// Drive only HomeScreen's hooks; descendants remain React elements, so events can be tested without a DOM.
const h = vi.hoisted(() => ({
  cursor: 0, values: [] as unknown[], live: true, entriesState: "ready" as "ready" | "loading" | "failed",
  createThread: vi.fn(), runOnThread: vi.fn(), navigate: vi.fn(),
  entry: { id: "support", label: "Support", kind: "workflow", runnable: true, loadError: null },
  last: new Map<string, { at: string; status: string }>(),
  history: vi.fn(), railOpen: vi.fn(), connection: { call: vi.fn(), api: {} as unknown, epoch: 1, gate: { kind: "ready" },
    info: { project: { name: "Support", source: "manifest" }, server: { name: "omega dev", version: "1" }, store: { kind: "sqlite", location: null } } }
}));
vi.mock("react", async (importOriginal) => ({
  ...await importOriginal<typeof import("react")>(),
  useEffect: () => undefined,
  useState: (initial: unknown) => {
    const index = h.cursor++;
    if (!(index in h.values)) h.values[index] = typeof initial === "function" ? initial() : initial;
    return [h.values[index], (value: unknown) => { h.values[index] = typeof value === "function" ? value(h.values[index]) : value; }];
  },
  useRef: (initial: unknown) => {
    const index = h.cursor++;
    if (!(index in h.values)) h.values[index] = { current: initial };
    return h.values[index];
  }
}));
vi.mock("./useHome.js", () => ({ useHome: () => ({
  entries: h.entriesState === "ready" ? { state: "ready", value: [h.entry] } : { state: h.entriesState, message: "Fixture read failed" },
  lists: { agents: h.entriesState === "ready" ? [h.entry] : [], attention: [] },
  schemas: new Map([[h.entry.id, { input: { schema: { type: "string" } } }]]),
  schemaStates: new Map([[h.entry.id, { state: "ready" }]]), last: h.last, titles: new Map(), recent: [], known: true, now: 0
}) }));
vi.mock("./useHomeKeys.js", () => ({ useHomeKeys: () => undefined }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useOptionalConnection: () => undefined,
  useConnection: () => ({ connection: h.connection }),
  useLive: () => h.live
}));
vi.mock("../changes/ProjectProvider.js", () => ({ useProject: () => ({ decisions: [] }) }));
vi.mock("../drift/DevEvents.js", () => ({ useDevState: () => ({}) }));
vi.mock("../threads/rail-open.js", () => ({ requestRailOpen: h.railOpen }));
vi.mock("../threads/ThreadsRail.js", () => ({ requestRailOpen: h.railOpen }));
vi.mock("./HomeHistory.js", () => ({ HomeHistory: h.history }));
const { HomeScreen } = await import("./HomeScreen.js");
const { DeploymentStopNotice } = await import("../deployment/DeploymentStopNotice.js");
const { deploymentStopView, publishDeploymentStop } = await import("../deployment/stop-state.js");
const { RESUME_DEV, RESUME_SERVE_OWN, STOP_REFUSED, STOP_REFUSED_SERVER } = await import("../deployment/stop-words.js");

function nodes(node: ReactNode): ReactElement<Record<string, unknown>>[] {
  if (!isValidElement<Record<string, unknown>>(node)) return [];
  return [node, ...Children.toArray(node.props.children as ReactNode).flatMap(nodes)];
}
const render = () => { h.cursor = 0; return nodes(HomeScreen({ navigate: h.navigate })); };
const ask = (input: string) => {
  const card = render().find((node) => node.type === AgentCard)!;
  (card.props.onAsk as AgentCardProps["onAsk"])(input, input);
};
const settle = async () => { for (let i = 0; i < 15; i += 1) await Promise.resolve(); };
const words = (tree: ReturnType<typeof render>) => tree.flatMap((node) => Children.toArray(node.props.children as ReactNode).filter((child) => typeof child === "string")).join(" ");

beforeEach(() => {
  h.values = []; h.cursor = 0; h.live = true; h.entriesState = "ready"; h.last = new Map();
  h.entry = { id: "support", label: "Support", kind: "workflow", runnable: true, loadError: null };
  h.connection = { ...h.connection, epoch: 1, gate: { kind: "ready" },
    info: { project: { name: "Support", source: "manifest" }, server: { name: "omega dev", version: "1" }, store: { kind: "sqlite", location: null } } };
  const api = { createThread: h.createThread, runOnThread: h.runOnThread };
  h.connection = { ...h.connection, api, call: vi.fn((read: (api: unknown) => unknown) => read(api)) };
  h.createThread.mockReset().mockResolvedValue({ id: "thread_home", entryId: "support" });
  h.runOnThread.mockReset(); h.navigate.mockReset(); h.railOpen.mockReset();
});

// Deterministic state/ownership controls only. Mounted event ordering is covered by home-recovery.spec.ts.
const editDraft = (text: string) => {
  const card = render().find((node) => node.type === AgentCard)!;
  expect(card.props.draft).toBeDefined();
  (card.props.draft as { onChange: (text: string) => void }).onChange(text);
};
const draftText = () => (render().find((node) => node.type === AgentCard)!.props.draft as { text: string }).text;

describe("Home unsent draft ownership", () => {
  it.each(["epoch", "client", "project", "entry"])("retains exact text for explicit review across %s replacement, without forwarding it", (boundary) => {
    const text = "  Never submitted  ";
    editDraft(text);
    expect(draftText()).toBe(text);
    if (boundary === "epoch") h.connection.epoch += 1;
    if (boundary === "client") h.connection.api = {};
    if (boundary === "project" || boundary === "entry") h.connection.info.project.name = "Replacement";
    if (boundary === "entry") h.entry = { ...h.entry, id: "checkout", label: "Checkout" };
    h.values = []; // Retention must not depend on the old card remaining mounted.
    expect(draftText()).toBe("");
    const tree = render();
    const recovery = tree.find((node) => node.props["data-testid"] === "home-draft-review")!;
    expect(recovery).toBeDefined();
    expect(words(nodes(recovery))).toContain("Support");
    const saved = nodes(recovery).find((node) => node.type === "textarea")!;
    expect(saved.props.value).toBe(text);
    expect(saved.props.readOnly).toBe(true);
    expect(nodes(recovery).some((node) => node.type === "button")).toBe(false);
    editDraft("A new draft");
    expect(draftText()).toBe("A new draft");
    expect(render().find((node) => node.type === "textarea")!.props.value).toBe(text);
    expect(h.createThread).not.toHaveBeenCalled();
    expect(h.runOnThread).not.toHaveBeenCalled();
    expect(h.navigate).not.toHaveBeenCalled();
  });

  it("forgets only the confirmed submitted draft, not another card's unsent text", async () => {
    editDraft("Original question");
    h.entry = { ...h.entry, id: "checkout", label: "Checkout" };
    editDraft("Other card's unsent text");
    h.entry = { ...h.entry, id: "support", label: "Support" };
    h.runOnThread.mockResolvedValue({ id: "run_home" });
    ask("Original question");
    await settle();
    h.values = [];
    expect(draftText()).toBe("");
    h.connection.epoch += 1;
    const saved = render().filter((node) => node.type === "textarea");
    expect(saved.map((node) => node.props.value)).toEqual(["Other card's unsent text"]);
    expect(h.runOnThread).toHaveBeenCalledTimes(1);
  });

  it("keeps an uncertain submitted draft under the existing send review rather than presenting it twice", async () => {
    editDraft("Original question");
    h.runOnThread.mockRejectedValue(new Error("response lost"));
    ask("Original question");
    await settle();
    h.connection.epoch += 1;
    const tree = render();
    expect(tree.some((node) => node.props["data-testid"] === "home-send-review")).toBe(true);
    expect(tree.some((node) => node.props["data-testid"] === "home-draft-review")).toBe(false);
    expect(words(tree)).toContain("Original question");
    expect(h.runOnThread).toHaveBeenCalledTimes(1);
  });
});

describe("Home site-pending review regressions", () => {
  const qualifier = "Saved input is kept only while this page stays open. Copy it to keep it: reloading or closing the page clears it.";
  const changed = "This send could not continue here. Review it in its original project before trying again.";

  it.each(["epoch", "client", "project"])("labels a confirmed POST after %s change as confirmed, not uncertain or retryable", async (boundary) => {
    let resolve: (value: { id: string }) => void = () => undefined;
    h.runOnThread.mockImplementation(() => new Promise<{ id: string }>((done) => { resolve = done; }));
    ask("Original question");
    await settle();
    expect(h.runOnThread).toHaveBeenCalledTimes(1);
    if (boundary === "epoch") h.connection.epoch += 1;
    if (boundary === "client") h.connection.api = {};
    if (boundary === "project") h.connection.info.project.name = "Replacement";
    resolve({ id: "run_confirmed" });
    await settle();
    const tree = render();
    const review = tree.find((node) => node.props["data-testid"] === "home-send-review")!;
    expect(review.props["aria-label"]).toBe("Send review");
    expect(words(nodes(review))).toContain("Send confirmed in its original project.");
    expect(words(nodes(review))).not.toContain("Send not confirmed");
    expect(words(nodes(review))).not.toContain("Its delivery is not confirmed.");
    expect(tree.filter((node) => node.type === "p" && node.props.children === qualifier)).toHaveLength(1);
    expect(nodes(review).some((node) => node.type === "button")).toBe(false);
    expect(h.createThread).toHaveBeenCalledTimes(1);
    expect(h.runOnThread).toHaveBeenCalledTimes(1);
    expect(h.navigate).not.toHaveBeenCalled();
  });

  for (const state of ["ready", "loading", "failed"] as const) for (const live of [false, true]) {
    it(`keeps every busy pending and exact draft review visible for ${state}, live=${live}`, async () => {
      const unsent = "  sibling draft\n\tkeep exact whitespace  ";
      editDraft("Pending input");
      h.entry = { ...h.entry, id: "checkout", label: "Checkout" };
      editDraft(unsent);
      h.entry = { ...h.entry, id: "support", label: "Support" };
      let resolve: (value: { id: string }) => void = () => undefined;
      h.runOnThread.mockImplementation(() => new Promise<{ id: string }>((done) => { resolve = done; }));
      ask("Pending input");
      await settle();
      h.connection.epoch += 1;
      h.live = live; h.entriesState = state;
      const tree = render();
      const review = tree.find((node) => node.props["data-testid"] === "home-send-review")!;
      const draft = tree.find((node) => node.props["data-testid"] === "home-draft-review")!;
      expect(review).toBeDefined(); expect(draft).toBeDefined();
      const group = tree.find((node) => node.props["data-testid"] === "home-recovery")!;
      expect(group).toBeDefined();
      expect(nodes(group).filter((node) => node.type === "p" && node.props.children === qualifier)).toHaveLength(1);
      for (const section of [review, draft]) {
        const contents = nodes(section);
        // The single group notice stays outside closed disclosures in every state.
        for (const detail of contents.filter((node) => node.type === "details")) expect(words(nodes(detail))).not.toContain(qualifier);
        expect(contents.some((node) => node.type === "button" || node.type === "a" || node.type === "input")).toBe(false);
      }
      expect(words(nodes(review))).toContain("Pending input");
      expect(words(nodes(review))).toContain(changed);
      expect(words(nodes(draft))).not.toContain("Pending input");
      if (live) {
        const saved = nodes(draft).find((node) => node.type === "textarea")!;
        expect(saved.props.value).toBe(unsent); expect(saved.props.readOnly).toBe(true);
      } else {
        expect(nodes(draft).find((node) => node.type === "pre")!.props.children).toBe(unsent);
        expect(nodes(review).some((node) => node.type === "details")).toBe(false);
        expect(nodes(draft).some((node) => node.type === "details")).toBe(false);
      }
      expect(h.createThread).toHaveBeenCalledTimes(1); expect(h.runOnThread).toHaveBeenCalledTimes(1);
      expect(h.navigate).not.toHaveBeenCalled();
      resolve({ id: "run_confirmed" }); await settle();
      h.live = true; h.entriesState = "ready";
      expect(draftText()).toBe("");
      expect(render().find((node) => node.type === "textarea")!.props.value).toBe(unsent);
      expect(h.navigate).not.toHaveBeenCalled();
    });
  }

  it("asks for review rather than retry when an expired held send blocks different input", async () => {
    h.runOnThread.mockRejectedValue(new Error("response lost"));
    ask("Original question"); await settle();
    expect(render().some((node) => node.type === "button" && node.props.children === "Retry this send")).toBe(true);
    const expiredAt = Date.now() + 24 * 60 * 60 * 1000 + 1;
    const clock = vi.spyOn(Date, "now").mockReturnValue(expiredAt);
    try {
      ask("A different question"); await settle();
      const tree = render();
      expect(words(tree)).toContain("Review the original send before starting another.");
      expect(words(tree)).not.toContain("Retry the original send before starting another.");
      expect(tree.some((node) => node.type === "button" && node.props.children === "Retry this send")).toBe(false);
      expect(h.createThread).toHaveBeenCalledTimes(1);
      expect(h.runOnThread).toHaveBeenCalledTimes(1);
      expect(h.navigate).not.toHaveBeenCalled();
    } finally { clock.mockRestore(); }
  });

  it("retains truthful separate-send wording without changing the review-only action", async () => {
    h.runOnThread.mockRejectedValue(new Error("response lost"));
    ask("Original question"); await settle();
    const tree = render();
    expect(words(tree)).toContain("A separate send may repeat work from the original send. Keep the saved input for review, then send separately from an agent's card.");
    const keep = tree.find((node) => node.type === "button" && node.props.children === "Keep saved input for review")!;
    expect(keep).toBeDefined();
    (keep.props.onClick as () => void)();
    await settle();
    expect(words(render())).toContain("Original question");
    expect(words(render())).toContain(qualifier);
    expect(words(render())).not.toContain("Retry this send");
    expect(h.createThread).toHaveBeenCalledTimes(1); expect(h.runOnThread).toHaveBeenCalledTimes(1);
    expect(h.navigate).not.toHaveBeenCalled();
  });
});

describe("Home send events", () => {
  it("UX:home-getting-in-1 retains the original intent and input through repeated uncertain retries", async () => {
    h.runOnThread.mockRejectedValueOnce(new Error("response lost")).mockRejectedValueOnce(new Error("response lost again"))
      .mockResolvedValueOnce({ id: "run_home" });
    ask("Original question");
    await settle();
    expect(words(render())).toContain("Send not confirmed:");
    expect(words(render())).not.toContain("Not sent:");
    ask("Changed question");
    await settle();
    expect(h.createThread).toHaveBeenCalledTimes(1);
    expect(h.runOnThread).toHaveBeenCalledTimes(1);
    expect(words(render())).toContain("Review the original send before starting another.");
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const retry = render().find((node) => node.type === "button" && node.props.children === "Retry this send")!;
      (retry.props.onClick as () => void)();
      await settle();
    }
    expect(h.createThread).toHaveBeenCalledTimes(1);
    expect(h.runOnThread).toHaveBeenCalledTimes(3);
    expect(new Set(h.runOnThread.mock.calls.map((call) => call[2].idempotencyKey)).size).toBe(1);
    expect(h.runOnThread.mock.calls.every((call) => call[1].input === "Original question")).toBe(true);
    expect(h.navigate).toHaveBeenCalledWith({ kind: "thread", threadId: "thread_home", runId: "run_home", xray: 0 });
  });

  it("UX:home-getting-in-1 preserves uncertain delivery and the same keys when Home is mounted again", async () => {
    h.runOnThread.mockRejectedValueOnce(new Error("response lost")).mockResolvedValueOnce({ id: "run_home" });
    ask("Original question");
    await settle();
    h.values = []; // The connection remains the same; the component's hook state does not.
    expect(words(render())).toContain("Send not confirmed:");
    ask("Original question");
    await settle();
    expect(h.createThread).toHaveBeenCalledTimes(1);
    expect(h.runOnThread).toHaveBeenCalledTimes(2);
    expect(h.runOnThread.mock.calls[0]![2].idempotencyKey).toBe(h.runOnThread.mock.calls[1]![2].idempotencyKey);
  });

  it("UX:home-getting-in-1 distinguishes a confirmed refusal and allows a corrected new send", async () => {
    h.runOnThread.mockRejectedValueOnce(new StudioClientError(422, "invalid_input", "Invalid input")).mockResolvedValueOnce({ id: "run_corrected" });
    ask("Rejected question");
    await settle();
    expect(words(render())).toContain("Send rejected:");
    ask("Corrected question");
    await settle();
    expect(h.runOnThread).toHaveBeenCalledTimes(2);
    expect(h.runOnThread.mock.calls[0]![2].idempotencyKey).not.toBe(h.runOnThread.mock.calls[1]![2].idempotencyKey);
  });

  it("UX:home-getting-in-1 does not call a later refusal proof that an earlier uncertain write was rejected", async () => {
    h.runOnThread.mockRejectedValueOnce(new Error("response lost"))
      .mockRejectedValueOnce(new StudioClientError(404, "not_found", "Thread missing"));
    ask("Original question");
    await settle();
    ask("Original question");
    await settle();
    expect(words(render())).toContain("Send not confirmed:");
    expect(words(render())).not.toContain("Send rejected:");
  });

  it("UX:home-getting-in-7 opens the selected agent's existing history rail without sending a run", () => {
    h.last = new Map([[(h.entry as StudioEntry).id, { at: "2026-11-11T06:47:00.000Z", status: "succeeded" }]]);
    const button = render().find((node) => node.type === "button" && node.props["data-testid"] === "home-history")!;
    (button.props.onClick as () => void)();
    const rail = render().find((node) => node.type === h.history)!;
    expect(rail.props.entryId).toBe((h.entry as StudioEntry).id);
    expect(h.railOpen).toHaveBeenCalledTimes(1);
    expect(h.createThread).not.toHaveBeenCalled();
    expect(h.runOnThread).not.toHaveBeenCalled();
  });

  // An agent that has never run has no conversations to show, so its card offers only the ask box and Open; the
  // button arrives with its first run. Home at rest stays within the calm budget however many agents a project has.
  it("Show conversations appears under an agent's card only once the agent has run", () => {
    const history = () => render().filter((node) => node.type === "button" && node.props["data-testid"] === "home-history");
    expect(history()).toEqual([]);
    h.last = new Map([[(h.entry as StudioEntry).id, { at: "2026-11-11T06:47:00.000Z", status: "succeeded" }]]);
    expect(history()).toHaveLength(1);
  });
});

describe("Home Open keeps what was typed", () => {
  it("carries the typed question into the agent's conversation and clears the card's draft", async () => {
    const { takeCarried } = await import("../input/carried-text.js");
    editDraft("Where is order A-1042?");
    const card = render().find((node) => node.type === AgentCard)!;
    (card.props.onOpen as () => void)();
    expect(h.navigate).toHaveBeenCalledWith({ kind: "entry", entryId: "support", runId: undefined, xray: 0 });
    expect(takeCarried("support")).toBe("Where is order A-1042?");
    expect(draftText()).toBe("");
  });
});

// S6: a run the server refused because the deployment is stopped (HTTP 503 deployment_stopped) is a definite
// refusal: nothing ran. Home says so with the resume path and who can take it, never "not confirmed" or "may repeat work".
describe("Home send refused by a stopped deployment", () => {
  const stopped = () => new StudioClientError(503, "deployment_stopped", "This deployment is stopped; new work is refused until it is resumed");
  beforeEach(() => { publishDeploymentStop({ mode: null, served: false }); });

  it("says the deployment is stopped and nothing ran, with the omega dev resume request", async () => {
    h.runOnThread.mockRejectedValueOnce(stopped());
    ask("Stopped question");
    await settle();
    const said = words(render());
    expect(said).toContain(STOP_REFUSED);
    expect(said).toContain(RESUME_DEV);
    for (const unsure of ["Send not confirmed", "may repeat work", "Its delivery is not confirmed.", "Send rejected:"]) expect(said).not.toContain(unsure);
    expect(render().some((node) => node.props["data-testid"] === "home-send-review")).toBe(false);
  });

  it("under omega serve names the Deploy panel's Resume deployment and who may resume", async () => {
    h.connection = { ...h.connection, info: { ...h.connection.info, server: { name: "omega serve", version: "1" } } };
    h.runOnThread.mockRejectedValueOnce(stopped());
    ask("Stopped question");
    await settle();
    // The stand-in info names no deployment and no deploy capability: omega serve for a project (serveOwnStop), whose
    // refusal and resume path name this server and its Resume this server (the Studio owner's ruling for next-core-10).
    expect(words(render())).toContain(RESUME_SERVE_OWN);
    expect(words(render())).toContain(STOP_REFUSED_SERVER);
  });

  it("marks the shared stop state, so Home shows the stopped notice above the agents", async () => {
    h.runOnThread.mockRejectedValueOnce(stopped());
    ask("Stopped question");
    await settle();
    expect(deploymentStopView().mode).toBe("plain");
    expect(render().some((node) => node.type === DeploymentStopNotice)).toBe(true);
  });

  it("keeps the unknown-outcome wording when an earlier attempt of the same send is not confirmed", async () => {
    h.runOnThread.mockRejectedValueOnce(new Error("response lost")).mockRejectedValueOnce(stopped());
    ask("Original question");
    await settle();
    ask("Original question");
    await settle();
    expect(words(render())).toContain("Send not confirmed:");
  });
});
