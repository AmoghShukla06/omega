// @vitest-environment jsdom
// (walk-lead re-walk gd06b of): Chat on a stopped deployment. A send refused with HTTP 503
// deployment_stopped says, in definite words, that nothing ran; under omega serve the same place offers Resume deployment
// (the stop controls' own Resume), and Chat says which stop is in force when it opens and after a stopped refusal, at
// desktop width and at 390 px. Under omega dev the words stay definite with no stop or resume control. Unit interaction
// assertions against a stubbed fetch in jsdom, not browser or live-server evidence.
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  StudioClientError,
  type StudioChatView,
  type StudioInfo,
  type StudioPresetCatalog,
  type StudioThread,
} from "@omega/studio-protocol/client";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { isGraphRoute, type GraphRoute } from "../router/routes.js";
import { sendRefusal } from "./bridge-send.js";
import { ChatView } from "./ChatView.js";

const entryId = "support";
const view: StudioChatView = {
  protocol: "studio-chat/1",
  threadId: "thread_existing",
  entryId,
  leaf: "run_1",
  transcript: [
    { role: "user", turn: "turn_1", text: "First question" },
    {
      role: "agent",
      turn: "turn_1",
      runId: "run_1",
      status: "succeeded",
      text: "First answer",
      error: null,
      toolCalls: [],
    },
  ],
  transcriptHash: "sha256:0",
  activeRunId: null,
  navigation: [
    { choices: [], index: 0 },
    { choices: [{ id: "run_1", leaf: "run_1" }], index: 0 },
  ],
};
const thread: StudioThread = {
  id: view.threadId,
  entryId,
  name: "Conversation 1",
  metadata: {},
  status: "idle",
  runs: [],
  runCount: 1,
  lastRunId: "run_1",
  lastRunStatus: "succeeded",
  createdAt: "2026-11-29T00:00:00Z",
  updatedAt: "2026-11-29T00:00:00Z",
};
const presets: StudioPresetCatalog = {
  protocol: "studio-presets/1",
  entryId,
  defaultPresetId: null,
  presets: [],
  options: { agents: [], nodes: [], contextSchema: null, problems: [] },
};
const infoOf = (server: StudioInfo["server"]["name"]): StudioInfo => ({
  protocol: "studio-protocol/1.0",
  supported: ["1.0"],
  server: { name: server, version: "test" },
  project: { name: "Slack loopback", source: "manifest", entries: 1, loadErrors: 0 },
  capabilities: [],
  store: { kind: "memory", location: null, deletesRuns: true },
  tracing: { futureAgi: "off" },
  docs: { openapi: null, html: null },
  limits: { maxBodyBytes: 1048576, outputTruncationBytes: 262144 },
});
type StopState = {
  stopped: null | { at: string; by: string; cancelInFlight: boolean };
  version?: number;
};
const running: StopState = { stopped: null };
const halted = (cancelInFlight: boolean, version: number): StopState => ({
  stopped: { at: "2026-11-29T12:00:00.000Z", by: "operator", cancelInFlight },
  version,
});
const SERVER_MESSAGE = "This deployment is stopped";
const stoppedReply = () =>
  Response.json(
    { error: { code: "deployment_stopped", message: SERVER_MESSAGE } },
    { status: 503 },
  );

const REFUSED = "Not sent: this deployment is stopped, so nothing ran.";
const REFUSED_SERVED = `${REFUSED} Resume it here to send again.`;
const PLAIN_IN_FORCE =
  "This omega serve server is stopped. New runs are refused while it is stopped.";
const EMERGENCY_IN_FORCE =
  "This omega serve server is stopped. New runs are refused while it is stopped, and running turns are stopped too.";

let host: HTMLElement;
let root: Root;
let stop: StopState;
let stopReads = 0;
let resumes: unknown[] = [];
let sends = 0;

function stubWidth(phone: boolean) {
  vi.stubGlobal(
    "matchMedia",
    vi.fn((query: string) => ({
      matches: phone ? query === "(max-width: 599px)" : query === "(min-width: 1100px)",
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })),
  );
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  stubWidth(false);
  stop = running;
  stopReads = 0;
  resumes = [];
  sends = 0;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const settle = async () => {
  for (let i = 0; i < 8; i++)
    await act(async () => {
      await vi.dynamicImportSettled();
      await new Promise((done) => setTimeout(done, 0));
    });
};

async function mount(server: StudioInfo["server"]["name"] = "omega serve") {
  const chatPath = `/studio/v1/threads/${view.threadId}/chat`;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string, init?: RequestInit): Promise<Response> => {
      const path = new URL(input).pathname;
      const method = init?.method ?? "GET";
      if (path === chatPath && method === "GET") return Response.json(view);
      if (path === `${chatPath}/messages` && method === "POST") {
        sends += 1;
        return stoppedReply();
      }
      if (path === "/studio/v1/deployment/stop" && method === "GET") {
        stopReads += 1;
        return Response.json(stop);
      }
      if (path === "/studio/v1/deployment/resume" && method === "POST") {
        resumes.push(JSON.parse(String(init?.body)) as unknown);
        stop = { stopped: null, version: (stop.version ?? 0) + 1 };
        return Response.json(stop);
      }
      if (path === "/studio/v1/info") return Response.json(infoOf(server));
      if (path === "/studio/v1/entries") return Response.json({ entries: [] });
      if (path === `/studio/v1/entries/${entryId}/presets`) return Response.json(presets);
      if (path === "/studio/v1/threads/count") return Response.json({ count: 1 });
      if (path === "/studio/v1/threads")
        return Response.json({ threads: [thread], total: 1, nextOffset: null });
      if (path === `/studio/v1/threads/${view.threadId}`) return Response.json(thread);
      if (path === "/studio/v1/runs/run_1")
        return Response.json({
          id: "run_1",
          entryId,
          threadId: view.threadId,
          status: "succeeded",
          steps: [],
          checkpoints: [],
        });
      throw new Error(`Unexpected Studio request: ${method} ${path}`);
    }),
  );
  const connection = new StudioConnection("http://127.0.0.1:4190", "test-key");
  function Page() {
    const [route, setRoute] = useState<GraphRoute>({
      kind: "thread",
      threadId: view.threadId,
      runId: undefined,
      xray: 0,
    });
    return (
      <ConnectionProvider connection={connection}>
        <ChatView
          route={route}
          entryId={entryId}
          navigate={(next) => {
            if (isGraphRoute(next)) setRoute(next);
          }}
          theme="light"
          onThreadChange={() => undefined}
          title="Support"
          runnable
          onGraph={() => undefined}
        />
      </ConnectionProvider>
    );
  }
  await act(async () => {
    root.render(<Page />);
  });
  await settle();
}

const composer = () => host.querySelector<HTMLElement>('[data-testid="chat-composer"]')!;
const words = (element: Element | null | undefined) =>
  (element?.textContent ?? "").replace(/\s+/g, " ").trim();
const alerts = () => [...composer().querySelectorAll('[role="alert"]')].map(words);
const statuses = () => [...composer().querySelectorAll('[role="status"]')].map(words);
const buttons = (label: string) =>
  [...composer().querySelectorAll("button")].filter((button) => words(button) === label);

async function send(message: string): Promise<void> {
  const field = host.querySelector<HTMLTextAreaElement>('[data-testid="chat-input"]')!;
  const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
  act(() => {
    setValue.call(field, message);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    host.querySelector<HTMLButtonElement>('[data-testid="chat-send"]')!.click();
  });
  await settle();
}

async function resume(): Promise<void> {
  const found = buttons("Resume this server");
  expect(found, "one Resume deployment in Chat").toHaveLength(1);
  found[0]!.focus();
  await act(async () => {
    found[0]!.click();
  });
  await settle();
}

describe("Chat on a stopped deployment offers Resume where it refuses a send", () => {
  it("says a refused send did not run and offers Resume deployment beside it (omega serve, desktop)", async () => {
    await mount();
    expect(stopReads, "Chat reads the stop when it opens").toBe(1);
    expect(buttons("Resume this server"), "nothing to resume while it runs").toHaveLength(0);
    stop = halted(false, 2);
    await send("Follow-up");
    expect(sends).toBe(1);
    expect(alerts(), "the refusal, after the reread of the conversation").toEqual([REFUSED_SERVED]);
    expect(words(composer())).not.toContain("Deploy panel");
    expect(words(composer())).not.toContain(SERVER_MESSAGE + ";");
    expect(stopReads, "a stopped refusal reads the stop again").toBe(2);
    expect(
      statuses().some((line) => line.includes(PLAIN_IN_FORCE)),
      "which stop is in force",
    ).toBe(true);
    expect(
      host.querySelector<HTMLTextAreaElement>('[data-testid="chat-input"]')!.value,
      "the refused message stays in the box",
    ).toBe("Follow-up");

    await resume();
    expect(resumes).toEqual([{ version: 2 }]);
    expect(alerts(), "the refusal clears after Resume").toEqual([]);
    expect(
      statuses().some((line) => line.includes(PLAIN_IN_FORCE)),
      "the stopped notice clears",
    ).toBe(false);
    expect(statuses()).toContain("Resumed. This server accepts new runs again.");
    expect(buttons("Resume this server")).toHaveLength(0);
    expect(document.activeElement, "focus returns to the message box").toBe(
      host.querySelector('[data-testid="chat-input"]'),
    );
  });

  it("says which stop is in force when Chat opens on an emergency stop, with Resume, at 390 px", async () => {
    stubWidth(true);
    stop = halted(true, 5);
    await mount();
    expect(stopReads).toBe(1);
    expect(
      statuses().some((line) => line.includes(EMERGENCY_IN_FORCE)),
      "the emergency stop notice",
    ).toBe(true);
    expect(alerts(), "no refusal before a send").toEqual([]);
    expect(buttons("Resume this server")).toHaveLength(1);
    expect(
      host.querySelector('[data-testid="chat-send"]'),
      "the message box keeps Send",
    ).not.toBeNull();

    await send("Is the report ready?");
    expect(alerts()).toEqual([REFUSED_SERVED]);
    expect(buttons("Resume this server"), "one Resume for the notice and the refusal").toHaveLength(
      1,
    );

    await resume();
    expect(resumes).toEqual([{ version: 5 }]);
    expect(alerts()).toEqual([]);
    expect(statuses().some((line) => line.includes(EMERGENCY_IN_FORCE))).toBe(false);
  });

  it("keeps the refusal definite under omega dev, with no stop or resume control and no stop read", async () => {
    await mount("omega dev");
    await send("Follow-up");
    expect(alerts()).toEqual([REFUSED]);
    expect(buttons("Resume this server")).toHaveLength(0);
    expect(buttons("Stop this server")).toHaveLength(0);
    expect(stopReads).toBe(0);
  });

  it("gives the LangGraph chat's refused send the same definite words", () => {
    const refused = new StudioClientError(503, "deployment_stopped", SERVER_MESSAGE, undefined);
    expect(sendRefusal(refused, false)).toBe(REFUSED);
  });

  it("loads the Chat stop UI as a separate chunk and lets its line wrap at 390 px", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const source = readFileSync(resolve(here, "Composer.tsx"), "utf8");
    expect(source).toMatch(/lazyChunk[^;]*import\("\.\/ChatStop\.js"\)/);
    expect(source).not.toMatch(
      /^import (?!type )[^;]*from "(?:\.\/ChatStop|\.\.\/app\/StopControls)\.js"/m,
    );
    const css = readFileSync(resolve(here, "chat.css"), "utf8").replace(/\s+/g, " ");
    expect(css).toMatch(/\.chat-stop \{[^}]*flex-wrap: wrap/);
    expect(css).toMatch(/\.chat-stop \.button \{[^}]*min-height: (?:2[4-9]|[3-9]\d)px/);
  });
});
