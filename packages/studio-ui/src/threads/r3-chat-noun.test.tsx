// r3: one noun, "chat", for the person-to-agent exchange on the rail, its count, search, footer switch,
// the deployment import launcher, Home, the workspace ⋯ menu and the chat column's name. Deterministic: the real
// rail with local dependencies mocked (as thread-prune.test.tsx), and the source text of the screens a node host
// cannot mount; not browser evidence.
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioInfo, StudioThread, StudioThreadList } from "@omega/studio-protocol/client";
import type { useConnection } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { EMPTY_PROJECT_STORE } from "../changes/project-store.js";
import { ActionHost } from "../presets/actions.test-helpers.js";
import { STATELESS_LABEL, STATELESS_NOTE, STATELESS_TITLE } from "../input/stateless-words.js";
import { ImportThreadFrame } from "./ImportThreadLauncher.js";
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

/** A source file's JSX text and string literals, for screens the node host does not mount. */
const source = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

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

describe("the chats rail says chat", () => {
  it("counts chats, searches chats and opens a deployment chat, with no other noun", async () => {
    await mount();
    const markup = html();
    expect(markup).toContain(">9 chats<");
    expect(markup).toContain('placeholder="Search chats"');
    expect(markup).toContain(">Search chats<");
    expect(markup).toContain(">Open a deployment chat…<");
    expect(markup).toContain(`title="${STATELESS_TITLE}"`);
    expect(readable(markup)).not.toMatch(OTHER_NOUN);
  });

  it("says 1 chat for one", async () => {
    count.mockResolvedValue({ count: 1 });
    await mount();
    expect(html()).toContain(">1 chat<");
  });

  it("names the closed rail's Show button with chats", async () => {
    vi.stubGlobal(
      "window",
      Object.assign(new EventTarget(), {
        localStorage: { getItem: () => "closed", setItem: vi.fn() },
      }),
    );
    await mount();
    const markup = html();
    expect(markup).toContain('aria-label="Show chats ( \\ )"');
    expect(readable(markup)).not.toMatch(OTHER_NOUN);
  });

  it("titles the deployment import sheet with chat", () => {
    const markup = renderToStaticMarkup(
      <ImportThreadFrame close={() => undefined}>
        <p>body</p>
      </ImportThreadFrame>,
    );
    expect(markup).toContain(">Open a deployment chat<");
    expect(readable(markup)).not.toMatch(OTHER_NOUN);
    const launcher = source("./ImportThreadLauncher.tsx");
    expect(launcher).toContain('label: "Open a deployment chat"');
    expect(launcher).toContain(">Open a deployment chat…</button>");
    // No JSX text and no "…" label names a thread (test ids and identifiers keep their names).
    expect(launcher).not.toMatch(/"[^"]*\bthread\b[^"]*…"|>[^<>{}=]*\b[Tt]hread\b[^<>{}]*</);
  });
});

describe("sending without a chat", () => {
  it("the switch, its tooltip and the composer's note say chat", () => {
    expect(STATELESS_LABEL).toBe("Send without a chat");
    expect(STATELESS_NOTE).toBe("This turn is sent without a chat.");
    expect(`${STATELESS_LABEL} ${STATELESS_TITLE} ${STATELESS_NOTE}`).not.toMatch(OTHER_NOUN);
    expect(source("../input/Composer.tsx")).not.toMatch(/title="[^"]*\bconversation\b[^"]*"/i);
  });
});

describe("Home, the workspace ⋯ menu and the chat column say chat", () => {
  it("Home lists Recent chats and offers Show chats", () => {
    expect(source("../home/HomeSections.tsx")).toContain(">Recent chats</h2>");
    const home = source("../home/HomeScreen.tsx");
    expect(home.match(/>Show chats<\/button>/g)).toHaveLength(2);
    expect(home).not.toContain("Show conversations");
  });

  it("the workspace ⋯ menu offers Show chats", () => {
    const actions = source("../app/workspace-actions.tsx");
    expect(actions).toContain('label: "Show chats"');
    expect(actions).not.toMatch(/label: "[^"]*\b[Cc]onversations?\b/);
  });

  it("the chat column and the chat list are named Chat", () => {
    for (const file of [
      "../story/StoryColumn.tsx",
      "../chat/Transcript.tsx",
      "../chat/BridgeChatScreen.tsx",
    ]) {
      const text = source(file);
      expect(text, file).toContain('aria-label="Chat"');
      expect(text, file).not.toContain('aria-label="Conversation"');
    }
  });
});
