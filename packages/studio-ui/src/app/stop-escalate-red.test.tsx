// @vitest-environment jsdom
// (review): after Stop new work, an operator can still escalate to Emergency stop from the same sheet, behind
// its own confirm, and the sheet then says which stop is in force; Resume stays offered. Unit interaction assertions
// against a mocked client in jsdom, not browser or live-server evidence.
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
  const api = { send, getDeploymentStop, stopDeployment, resumeDeployment };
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

describe("escalate a stop of new work to an emergency stop", () => {
  it("offers Emergency stop while new work is stopped, confirms it, and sends cancelInFlight", async () => {
    getDeploymentStop.mockResolvedValue({ ...halted, version: 2 });
    stopDeployment.mockResolvedValue(emergency);
    await mount();
    await click("Stop");
    expect(words()).toContain(
      "This omega serve server is stopped. New runs are refused while it is stopped.",
    );
    expect(buttons("Resume this server")).toHaveLength(1);
    expect(buttons("Stop this server")).toHaveLength(0);
    await click("Emergency stop this server");
    expect(stopDeployment).not.toHaveBeenCalled();
    expect(document.activeElement?.textContent).toBe("Keep it running");
    getDeploymentStop.mockResolvedValue({ ...emergency, version: 3 });
    await click("Stop this server and running turns");
    expect(stopDeployment.mock.calls).toEqual([[{ cancelInFlight: true }]]);
    expect(words()).toContain(
      "This omega serve server is stopped. New runs are refused while it is stopped, and running turns are stopped too.",
    );
    expect(buttons("Emergency stop this server")).toHaveLength(0);
    expect(buttons("Resume this server")).toHaveLength(1);
  });
});
