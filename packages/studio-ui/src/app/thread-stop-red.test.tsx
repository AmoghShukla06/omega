// @vitest-environment jsdom
// the deployment's stop controls from the thread view. On a conversation of a served deployment (omega serve)
// the header carries a Stop control that opens a small sheet: Stop new work (an admission stop) and Emergency stop (it
// cancels running turns), each behind its own confirm, then the stopped notice and Resume. Unit interaction assertions
// against a mocked client in jsdom, not browser or live-server evidence.
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../connection/ConnectionProvider.js", () => ({
  useConnection: () => context,
  useOptionalConnection: () => context,
}));
vi.mock("../connection/ReconnectView.js", () => ({ ReconnectView: () => null }));
vi.mock("../add-model/useModelGate.js", async () => ({
  ModelGateContext: (await import("react")).createContext(null),
  useModelGate: () => ({ gate: { beforeSend: vi.fn() }, sheet: null }),
}));
vi.mock("../changes/ProjectProvider.js", () => ({
  useProject: () => ({ decisions: [], project: { threads: {} } }),
}));
vi.mock("../changes/ChangesStatus.js", () => ({ ChangesStatus: () => null }));
vi.mock("../drift/DevStatus.js", () => ({ DevStatus: () => null }));
vi.mock("../home/first-inputs.js", () => ({ useFirstInputs: () => new Map() }));
vi.mock("../home/HomeScreen.js", () => ({ HomeScreen: () => null }));
vi.mock("../router/useRoute.js", () => ({ useRoute: () => [{ kind: "home" }, vi.fn()] }));
vi.mock("../router/useScreen.js", () => ({ useScreen: () => screen }));
vi.mock("../theme/theme.js", () => ({
  useTheme: () => ({ choice: "system", resolved: "light", cycle: vi.fn() }),
}));
vi.mock("./EntryScreen.js", () => ({ EntryScreen: () => null }));
vi.mock("./Header.js", () => ({
  Header: ({ status }: { status: ReactNode }) => <header>{status}</header>,
}));
// The page-wide stop reader (deployment/DeploymentStopNotice.tsx, S6) reads the stop when the page connects, for
// the stopped notice where runs start (its own tests: deployment-stop-reader.test.tsx). These reads are the Stop control's
// and the dialog's own.
vi.mock("../deployment/DeploymentStopNotice.js", () => ({
  DeploymentStopReader: () => null,
  DeploymentStopNotice: () => null,
}));

const { App } = await import("./App.js");

type StopState = {
  stopped: null | { at: string; by: string; reason?: string; cancelInFlight: boolean };
  version?: number;
};
const accepting: StopState = { stopped: null };
const halted = {
  stopped: { at: "2026-11-19T12:00:00.000Z", by: "operator", cancelInFlight: false },
} satisfies StopState;
const emergency = { stopped: { ...halted.stopped, cancelInFlight: true } } satisfies StopState;
const idle = { attempt: 0, version: 0, state: "idle", logs: [], url: null };
const thread = {
  kind: "graph",
  route: { kind: "thread" },
  entryId: "desk",
  thread: { id: "t1", name: "Is the report ready?", runs: [] },
};
let screen: unknown = thread;
const send = vi.fn(async () => idle);
const getDeploymentStop = vi.fn<() => Promise<StopState>>();
const stopDeployment = vi.fn<(input?: unknown) => Promise<StopState>>();
const resumeDeployment = vi.fn<(input?: unknown) => Promise<StopState>>();
function freshConnection() {
  const api = {
    send,
    getDeploymentStop,
    stopDeployment,
    resumeDeployment,
    listLocalDeployments: vi.fn(async () => []),
  };
  return {
    api,
    epoch: 1,
    gate: { kind: "ready" },
    info: {
      project: { name: "Slack loopback", source: "manifest", entries: 1, loadErrors: 0 },
      capabilities: [] as string[],
      server: { name: "omega serve", version: "test" },
    } as {
      project: { name: string };
      capabilities: string[];
      server?: { name: string; version: string };
    },
    call: <T,>(request: (client: typeof api) => Promise<T>) => request(api),
    subscribe: () => () => undefined,
    subscribeIdentity: () => () => undefined,
  };
}
let context: {
  connection: ReturnType<typeof freshConnection>;
  gate: { kind: string };
  epoch: number;
  offerRefused: undefined;
};
let host: HTMLDivElement, root: Root;

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const settle = async () => {
  for (let i = 0; i < 6; i++)
    await act(async () => {
      await vi.dynamicImportSettled();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
};
const buttons = (label: string) =>
  [...host.querySelectorAll("button")].filter((button) => button.textContent === label);
async function click(label: string) {
  const found = buttons(label);
  expect(
    found.map((button) => button.textContent),
    `one button named ${label}`,
  ).toEqual([label]);
  await act(async () => {
    found[0]!.click();
  });
  await settle();
}
async function mount() {
  await act(async () => {
    root.render(<App />);
  });
  await settle();
}
const sheet = () =>
  host.querySelector<HTMLElement>('.sheet-backdrop .sheet[role="dialog"][aria-modal="true"]');
const here = dirname(fileURLToPath(import.meta.url));
const words = () => (host.textContent ?? "").replace(/\s+/g, " ");

beforeEach(() => {
  for (const mock of [getDeploymentStop, stopDeployment, resumeDeployment]) mock.mockReset();
  send.mockClear();
  screen = thread;
  const connection = freshConnection();
  context = { connection, gate: connection.gate, epoch: connection.epoch, offerRefused: undefined };
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe("stop controls from the thread view", () => {
  it("shows a Stop control on a served deployment's thread view that opens the stop controls in a sheet", async () => {
    getDeploymentStop.mockResolvedValue(accepting);
    await mount();
    expect(getDeploymentStop).not.toHaveBeenCalled();
    await click("Stop");
    expect(sheet(), "stop sheet").not.toBeNull();
    expect(sheet()!.querySelector("h2")?.textContent).toBe("Stop or resume this server");
    expect(getDeploymentStop).toHaveBeenCalledTimes(1);
    expect(words()).toContain(
      "This omega serve server is accepting new runs. Stop and Resume here act on this server, not on the project's local deployments.",
    );
    expect(buttons("Stop this server")).toHaveLength(1);
    expect(buttons("Emergency stop this server")).toHaveLength(1);
  });

  it("Stop new work confirms first, focuses Keep it running, and sends an admission stop", async () => {
    getDeploymentStop.mockResolvedValue(accepting);
    stopDeployment.mockResolvedValue(halted);
    await mount();
    await click("Stop");
    await click("Stop this server");
    expect(stopDeployment).not.toHaveBeenCalled();
    expect(words()).toContain(
      "Stop this omega serve server? It refuses new runs while it is stopped. Runs already in progress keep going.",
    );
    expect(document.activeElement?.textContent).toBe("Keep it running");
    getDeploymentStop.mockResolvedValue({ ...halted, version: 2 });
    await click("Stop server");
    expect(stopDeployment.mock.calls).toEqual([[{}]]);
    expect(words()).toContain(
      "This omega serve server is stopped. New runs are refused while it is stopped.",
    );
    expect(buttons("Resume this server")).toHaveLength(1);
  });

  it("Emergency stop confirms first, sends cancelInFlight, says which stop is in force, and resumes from the sheet", async () => {
    getDeploymentStop.mockResolvedValue(accepting);
    stopDeployment.mockResolvedValue(emergency);
    resumeDeployment.mockResolvedValue(accepting);
    await mount();
    await click("Stop");
    await click("Emergency stop this server");
    expect(stopDeployment).not.toHaveBeenCalled();
    expect(words()).toContain(
      "Emergency stop this omega serve server? It refuses new runs and stops the turns running on it: " +
        "each shows Stopped before it finished, and a channel reply says the same.",
    );
    expect(document.activeElement?.textContent).toBe("Keep it running");
    await click("Keep it running");
    expect(stopDeployment).not.toHaveBeenCalled();
    expect(buttons("Emergency stop this server")).toHaveLength(1);

    await click("Emergency stop this server");
    getDeploymentStop.mockResolvedValue({ ...emergency, version: 3 });
    await click("Stop this server and running turns");
    expect(stopDeployment.mock.calls).toEqual([[{ cancelInFlight: true }]]);
    expect(words()).toContain(
      "This omega serve server is stopped. New runs are refused while it is stopped, and running turns are stopped too.",
    );
    expect(words()).toContain(
      "Stopped. New runs are refused while this server is stopped, and each running turn shows Stopped before it finished.",
    );
    expect(buttons("Stop this server")).toHaveLength(0);
    expect(buttons("Emergency stop this server")).toHaveLength(0);

    getDeploymentStop.mockResolvedValue({ ...accepting, version: 4 });
    await click("Resume this server");
    expect(resumeDeployment).toHaveBeenLastCalledWith({ version: 3 });
    expect(words()).toContain("Resumed. This server accepts new runs again.");
  });

  it("closes the sheet with Close and returns focus to the Stop control", async () => {
    getDeploymentStop.mockResolvedValue(accepting);
    await mount();
    const [opener] = buttons("Stop");
    expect(opener, "the Stop control").toBeDefined();
    opener!.focus();
    await click("Stop");
    const closes = sheet()!.querySelectorAll<HTMLButtonElement>('button[aria-label="Close"]');
    expect(closes, "one Close cross, the one every sheet has").toHaveLength(1);
    await act(async () => {
      closes[0]!.click();
    });
    await settle();
    expect(sheet()).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it("keeps Studio's Deploy dialog and its own stop controls on Home, with the two stops in the thread view's Stop sheet only", async () => {
    // The Studio owner's ruling for next-core-10: the Deploy dialog stays Studio's (DeployPanels.tsx), with its own stop
    // controls in this server's words under omega serve for a project;'s two stops live in the Stop sheet.
    getDeploymentStop.mockResolvedValue(accepting);
    screen = { kind: "home" };
    await mount();
    expect(buttons("Stop"), "Home keeps Deploy as it is").toHaveLength(0);
    await click("Deploy");
    expect(buttons("Stop this server")).toHaveLength(1);
    expect(buttons("Stop new work")).toHaveLength(0);
    expect(buttons("Emergency stop")).toHaveLength(0);
  });

  it("shows no Stop control under omega dev and reads nothing", async () => {
    getDeploymentStop.mockResolvedValue(accepting);
    context.connection.info.server = { name: "omega dev", version: "test" };
    await mount();
    expect(buttons("Stop")).toHaveLength(0);
    expect(getDeploymentStop).not.toHaveBeenCalled();
  });

  it("keeps the sheet out of the initial load and the Stop control visible in the workspace at every width", () => {
    const action = readFileSync(resolve(here, "StopAction.tsx"), "utf8");
    expect(action).toMatch(/lazyChunk[^;]*import\("\.\/StopSheet\.js"\)/);
    expect(action).not.toMatch(/^import (?!type )[^;]*from "\.\/(?:StopSheet|StopControls)\.js"/m);
    const css = readFileSync(resolve(here, "../theme/studio.css"), "utf8").replace(/\s+/g, " ");
    expect(css).not.toMatch(/\.header-stop \{[^}]*(?:opacity: 0|display: none)/);
  });
});
