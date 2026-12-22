// r4: one noun, "chat", for the rail's empty filtered list, its page steps, the name of a chat started without
// one and the list's too-many-to-check refusal. Deterministic: the real rail with local dependencies mocked (as
// r3-chat-noun.test.tsx), and the run target's create with a fake client; not browser evidence.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  StudioClientError,
  type StudioClient,
  type StudioInfo,
  type StudioThread,
  type StudioThreadList,
} from "@omega/studio-protocol/client";
import type { useConnection } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { EMPTY_PROJECT_STORE } from "../changes/project-store.js";
import { isMadeUpName, ownName } from "../home/conversation-title.js";
import { ActionHost, change } from "../presets/actions.test-helpers.js";
import { createNamedThread } from "./run-target.js";
import type { RailThread } from "./shown-thread.js";
import { ThreadsRail, type ThreadsRailProps } from "./ThreadsRail.js";

vi.mock("react", async (original) =>
  (await import("../presets/actions.test-helpers.js")).hookReact(
    await original<typeof import("react")>(),
  ),
);
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => context }));
vi.mock("../changes/ProjectProvider.js", () => ({
  useProject: () => ({ ...EMPTY_PROJECT_STORE, ready: true, setLeaving: vi.fn() }),
}));
vi.mock("../app/hooks.js", () => ({ useLoad: () => ({ state: "ready", value: [] }) }));
vi.mock("../drift/DevEvents.js", () => ({ useDevState: () => ({ generation: 0 }) }));
vi.mock("../run/shown-run.js", () => ({ useToolWaitingRuns: () => new Set<string>() }));
vi.mock("./ThreadRow.js", () => ({
  ThreadRow: ({ shown }: { shown: RailThread }) => <li>{shown.thread.name}</li>,
}));

/** A word for the exchange other than "chat". */
const OTHER_NOUN = /\b(conversations?|threads?)\b/i;

/** What a person reads or hears from markup: text between tags, and the aria-label, title, placeholder and alt values. */
function readable(html: string): string {
  const said = [...html.matchAll(/\s(?:aria-label|title|placeholder|alt)="([^"]*)"/g)].map(
    (match) => match[1],
  );
  const text = html.replace(/<[^>]*>/g, " ");
  return [text, ...said]
    .join(" ")
    .replace(/&amp;/g, "&")
    .replace(/&#x27;/g, "'")
    .replace(/\s+/g, " ");
}

const info: StudioInfo = {
  protocol: "studio-protocol/1.0",
  supported: ["1.0"],
  server: { name: "omega dev", version: "test" },
  project: { name: "chat-noun", source: "manifest", entries: 1, loadErrors: 0 },
  capabilities: [],
  store: { kind: "memory", location: null, deletesRuns: true },
  tracing: { futureAgi: "off" },
  docs: { openapi: null, html: null },
  limits: { maxBodyBytes: 1048576, outputTruncationBytes: 262144 },
};
const AT = "2026-11-28T10:00:00.000Z";
const thread = (id: string, name: string): StudioThread => ({
  id,
  name,
  entryId: "support",
  metadata: {},
  status: "idle",
  runs: [],
  runCount: 0,
  lastRunId: null,
  lastRunStatus: null,
  createdAt: AT,
  updatedAt: AT,
});
const page: StudioThreadList = {
  threads: [
    thread("t_a", "Release notes"),
    thread("t_b", "Package review"),
    thread("t_c", "Launch checks"),
  ],
  total: 3,
  nextOffset: null,
};

let context: ReturnType<typeof useConnection>;
let props: ThreadsRailProps;
let host: ActionHost | undefined;
let count: ReturnType<typeof vi.fn>;
const html = () => renderToStaticMarkup(host!.tree);
async function settle() {
  await vi.advanceTimersByTimeAsync(200);
  await host!.settle();
}
async function mount() {
  host = new ActionHost(() => <ThreadsRail {...props} />);
  await settle();
}
const listThreads = () => vi.mocked(context.connection.api.listThreads);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-11-28T12:00:00.000Z"));
  vi.stubGlobal(
    "window",
    Object.assign(new EventTarget(), { localStorage: { getItem: () => "open", setItem: vi.fn() } }),
  );
  const connection = new StudioConnection("http://127.0.0.1:4190", undefined);
  context = { connection, epoch: 1, gate: { kind: "ready", info } };
  // The deployment import launcher shows on a connected omega dev page.
  vi.spyOn(connection, "info", "get").mockReturnValue(info);
  vi.spyOn(connection.api, "listThreads").mockResolvedValue(page as never);
  count = vi.fn(async () => ({ count: 9 }));
  vi.spyOn(connection.api, "countThreads").mockImplementation(count as never);
  props = {
    entryId: "support",
    currentThreadId: undefined,
    currentRunId: undefined,
    refresh: "",
    stateless: false,
    navigate: vi.fn(),
    onChange: vi.fn(),
    newConversation: false,
    setStateless: vi.fn(),
  };
});
afterEach(() => {
  host?.unmount();
  host = undefined;
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("the chats rail's list says chat", () => {
  it("a search that matches nothing says No chats match.", async () => {
    listThreads().mockResolvedValue({ threads: [], total: 0, nextOffset: null } as never);
    await mount();
    change(host!, "thread-search", "no such words");
    await settle();
    const markup = html();
    expect(markup).toContain(">No chats match “no such words”.<");
    expect(readable(markup)).not.toMatch(OTHER_NOUN);
  });

  it("the page steps are named Chat pages", async () => {
    listThreads().mockResolvedValue({ ...page, total: 6, nextOffset: 3 } as never);
    await mount();
    const markup = html();
    expect(count).toHaveBeenCalled();
    expect(markup).toContain('aria-label="Chat pages"');
    expect(readable(markup)).not.toMatch(OTHER_NOUN);
  });

  it("a list too large to check by state says too many chats", async () => {
    listThreads().mockRejectedValue(
      new StudioClientError(
        400,
        "values_scan_too_large",
        "values reads the state of at most 1000 threads; narrow the list with another filter (entry, status, metadata, search or ids)",
      ),
    );
    await mount();
    const markup = html();
    expect(markup).toContain(
      "Too many chats to check their state (more than 1,000). Narrow the list with the agent, status, metadata or search filter first.",
    );
    expect(readable(markup)).not.toMatch(OTHER_NOUN);
  });
});

describe("a chat started without a name", () => {
  it("is named Chat N, N one more than the agent's chats, and Studio reads that name as made up", async () => {
    const calls: string[] = [];
    const api = {
      listThreads: async () => {
        calls.push("list");
        return { threads: [], total: 2, nextOffset: null };
      },
      createThread: async (body: { entryId: string; name: string }) => {
        calls.push(`create ${body.name}`);
        return thread("t_new", body.name);
      },
    } as unknown as StudioClient;
    const made = await createNamedThread(api, "support");
    expect(made.name).toBe("Chat 3");
    expect(calls).toEqual(["list", "create Chat 3"]);
    expect(isMadeUpName("Chat 12")).toBe(true);
    expect(ownName({ id: "t_new", name: "Chat 3" })).toEqual({ name: undefined, copy: false });
    expect(ownName({ id: "t_copy", name: "Chat 3 (copy)" })).toEqual({
      name: undefined,
      copy: true,
    });
    expect(isMadeUpName("Chat about refunds")).toBe(false);
  });
});
