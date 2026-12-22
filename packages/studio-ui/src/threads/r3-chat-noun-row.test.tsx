// r3: a chat row's ⋯ menu and its copy-link fallback say "chat". The real row in the node host
// (as thread-link.test.tsx); not browser evidence.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioThread } from "@omega/studio-protocol/client";
import { ActionHost, click } from "../presets/actions.test-helpers.js";
import { railThread } from "./shown-thread.js";
import { ThreadRow, type ThreadRowProps } from "./ThreadRow.js";

vi.mock("react", async (original) =>
  (await import("../presets/actions.test-helpers.js")).hookReact(
    await original<typeof import("react")>(),
  ),
);

const OTHER_NOUN = /\b(conversations?|threads?)\b/i;
function readable(html: string): string {
  const said = [...html.matchAll(/\s(?:aria-label|title|placeholder|alt)="([^"]*)"/g)].map(
    (match) => match[1],
  );
  return [html.replace(/<[^>]*>/g, " "), ...said].join(" ").replace(/\s+/g, " ");
}

const thread = (): StudioThread => ({
  id: "t_release",
  entryId: "support",
  name: "Release notes",
  metadata: {},
  status: "idle",
  runs: [],
  runCount: 0,
  lastRunId: null,
  lastRunStatus: null,
  createdAt: "2026-11-28T00:00:00Z",
  updatedAt: "2026-11-28T00:00:00Z",
});
let host: ActionHost | undefined;
let props: ThreadRowProps;
const html = () => renderToStaticMarkup(host!.tree);

beforeEach(() => {
  vi.stubGlobal("document", new EventTarget());
  vi.stubGlobal("window", { location: new URL("https://studio.example.test/studio/") });
  vi.stubGlobal("navigator", {});
  props = {
    shown: railThread(thread(), new Set<string>()),
    current: false,
    currentRunId: undefined,
    showEntry: false,
    openThread: vi.fn(),
    openRun: vi.fn(),
    rename: vi.fn(),
    askDelete: vi.fn(),
    copy: vi.fn(),
    saveMetadata: () => Promise.resolve(),
  };
});
afterEach(() => {
  host?.unmount();
  host = undefined;
  vi.unstubAllGlobals();
});

describe("a chat row's ⋯ menu", () => {
  it("offers Copy link to this chat, and its fallback field is named Link to this chat", async () => {
    host = new ActionHost(() => <ThreadRow {...props} />);
    click(host, "thread-menu");
    expect(html()).toContain(">Copy link to this chat<");
    expect(readable(html())).not.toMatch(OTHER_NOUN);
    click(host, "thread-copy-link");
    await host.settle();
    expect(html()).toContain('aria-label="Link to this chat"');
    expect(readable(html())).not.toMatch(OTHER_NOUN);
  });
});
