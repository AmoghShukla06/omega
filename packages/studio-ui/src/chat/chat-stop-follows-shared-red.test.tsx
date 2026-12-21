// @vitest-environment jsdom
// under omega serve Chat's only stop UI is ChatStop (Composer.tsx hides the stopped notice there), so its stop
// line and Resume follow the page's shared stop state (deployment/stop-state.ts) that the stop reader refreshes: a stop
// made outside this page shows the in-force line and Resume deployment, and a resume made outside hides them, with no
// refused send in between. Unit interaction assertions against a mocked client in jsdom, not browser or live-server evidence.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../connection/ConnectionProvider.js", () => ({
  useConnection: () => context,
  useOptionalConnection: () => context,
}));

const { ChatStop } = await import("./ChatStop.js");
const { publishDeploymentStop } = await import("../deployment/stop-state.js");

type StopState = {
  stopped: null | { at: string; by: string; cancelInFlight: boolean };
  version?: number;
};
const accepting = (version: number): StopState => ({ stopped: null, version });
const halted = (version: number): StopState => ({
  stopped: { at: "2026-11-29T12:00:00.000Z", by: "operator", cancelInFlight: false },
  version,
});
const getDeploymentStop = vi.fn<() => Promise<StopState>>();
const stopDeployment = vi.fn<(input?: unknown) => Promise<StopState>>();
const resumeDeployment = vi.fn<(input?: unknown) => Promise<StopState>>();
function freshConnection() {
  const api = { getDeploymentStop, stopDeployment, resumeDeployment };
  return {
    api,
    epoch: 1,
    gate: { kind: "ready" },
    info: {
      project: { name: "Slack loopback" },
      capabilities: [] as string[],
      server: { name: "omega serve", version: "test" },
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
};
let host: HTMLDivElement, root: Root;

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const settle = async () => {
  for (let i = 0; i < 6; i++)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
};
const PLAIN_IN_FORCE =
  "This omega serve server is stopped. New runs are refused while it is stopped.";
const resumeButtons = () =>
  [...host.querySelectorAll("button")].filter(
    (button) => button.textContent === "Resume this server",
  );

beforeEach(() => {
  for (const mock of [getDeploymentStop, stopDeployment, resumeDeployment]) mock.mockReset();
  publishDeploymentStop({ mode: null, served: false });
  const connection = freshConnection();
  context = { connection, gate: connection.gate, epoch: connection.epoch };
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  publishDeploymentStop({ mode: null, served: false });
});

describe("served Chat's stop line follows the page's shared stop state", () => {
  it("shows the in-force line and Resume after a stop made outside, and resumes with the version read then", async () => {
    getDeploymentStop.mockResolvedValue(accepting(3));
    await act(async () => {
      root.render(<ChatStop refusal={undefined} />);
    });
    await settle();
    expect(host.textContent).not.toContain(PLAIN_IN_FORCE);
    expect(resumeButtons()).toHaveLength(0);
    // Stopped from another tab or the CLI; the page's stop reader polls and publishes what it read.
    getDeploymentStop.mockResolvedValue(halted(4));
    await act(async () => {
      publishDeploymentStop({ mode: "plain", served: true });
    });
    await settle();
    expect(host.textContent).toContain(PLAIN_IN_FORCE);
    expect(resumeButtons()).toHaveLength(1);
    resumeDeployment.mockResolvedValue(accepting(5));
    getDeploymentStop.mockResolvedValue(accepting(5));
    await act(async () => {
      resumeButtons()[0]!.click();
    });
    await settle();
    expect(resumeDeployment).toHaveBeenCalledWith({ version: 4 });
  });

  it("hides the in-force line and Resume after a resume made outside", async () => {
    publishDeploymentStop({ mode: "plain", served: true });
    getDeploymentStop.mockResolvedValue(halted(2));
    await act(async () => {
      root.render(<ChatStop refusal={undefined} />);
    });
    await settle();
    expect(host.textContent).toContain(PLAIN_IN_FORCE);
    expect(resumeButtons()).toHaveLength(1);
    getDeploymentStop.mockResolvedValue(accepting(3));
    await act(async () => {
      publishDeploymentStop({ mode: "running", served: true });
    });
    await settle();
    expect(host.textContent).not.toContain(PLAIN_IN_FORCE);
    expect(resumeButtons()).toHaveLength(0);
  });
});
