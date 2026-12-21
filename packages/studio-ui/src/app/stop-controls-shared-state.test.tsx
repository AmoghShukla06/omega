// @vitest-environment jsdom
// The stop controls (app/StopControls.tsx) in the Stop sheet and in Chat (chat/ChatStop.tsx) tell the page's shared stop
// state (deployment/stop-state.ts) what each read, stop and resume reported, as the Deploy panel's inline controls did
// (S6): a Resume pressed in Chat or the Stop sheet clears the stopped notice and the stop refusals that wait for
// a confirmed return to running (useChat, the LangGraph composer, a message edit), and a stop there shows the notice.
// A read that started before a newer stop or resume does not put the older mode back. Unit interaction assertions
// against a mocked client in jsdom, not browser or live-server evidence.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => context, useOptionalConnection: () => context }));

const { StopControls } = await import("./StopControls.js");
const { ChatStop } = await import("../chat/ChatStop.js");
const { deploymentStopView, publishDeploymentStop } = await import("../deployment/stop-state.js");

type StopState = { stopped: null | { at: string; by: string; cancelInFlight: boolean }; version?: number };
const accepting: StopState = { stopped: null, version: 3 };
const halted = (cancelInFlight: boolean): StopState => ({ stopped: { at: "2026-11-29T12:00:00.000Z", by: "operator", cancelInFlight }, version: 2 });
const getDeploymentStop = vi.fn<() => Promise<StopState>>();
const stopDeployment = vi.fn<(input?: unknown) => Promise<StopState>>();
const resumeDeployment = vi.fn<(input?: unknown) => Promise<StopState>>();
function freshConnection() {
  const api = { getDeploymentStop, stopDeployment, resumeDeployment };
  return {
    api, epoch: 1, gate: { kind: "ready" },
    info: { project: { name: "Slack loopback" }, capabilities: [] as string[], server: { name: "omega serve", version: "test" } },
    call: <T,>(request: (client: typeof api) => Promise<T>) => request(api),
    subscribe: () => () => undefined, subscribeIdentity: () => () => undefined
  };
}
let context: { connection: ReturnType<typeof freshConnection>; gate: { kind: string }; epoch: number };
let host: HTMLDivElement, root: Root;

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const settle = async () => { for (let i = 0; i < 6; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); }); };
const buttons = (label: string) => [...host.querySelectorAll("button")].filter((button) => button.textContent === label);
async function click(label: string) {
  const found = buttons(label);
  expect(found.map((button) => button.textContent), `one button named ${label}`).toEqual([label]);
  await act(async () => { found[0]!.click(); });
  await settle();
}

beforeEach(() => {
  for (const mock of [getDeploymentStop, stopDeployment, resumeDeployment]) mock.mockReset();
  publishDeploymentStop({ mode: null, served: false });
  const connection = freshConnection();
  context = { connection, gate: connection.gate, epoch: connection.epoch };
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); publishDeploymentStop({ mode: null, served: false }); });

describe("the stop controls and the page's shared stop state", () => {
  it("publish what the Stop sheet read, and an emergency stop made there", async () => {
    getDeploymentStop.mockResolvedValue(accepting);
    await act(async () => { root.render(<StopControls project="Slack loopback" standalone />); });
    await settle();
    expect(deploymentStopView()).toEqual({ mode: "running", served: true });
    stopDeployment.mockResolvedValue(halted(true));
    getDeploymentStop.mockResolvedValue(halted(true));
    await click("Emergency stop this server");
    await click("Stop this server and running turns");
    expect(deploymentStopView()).toEqual({ mode: "emergency", served: true });
  });

  it("clear the stopped notice when Resume deployment in Chat confirms running", async () => {
    publishDeploymentStop({ mode: "plain", served: true });
    getDeploymentStop.mockResolvedValue(halted(false));
    await act(async () => { root.render(<ChatStop refusal="Not sent: this deployment is stopped, so nothing ran." />); });
    await settle();
    expect(deploymentStopView().mode).toBe("plain");
    resumeDeployment.mockResolvedValue(accepting);
    getDeploymentStop.mockResolvedValue(accepting);
    await click("Resume this server");
    expect(resumeDeployment).toHaveBeenCalledWith({ version: 2 });
    expect(deploymentStopView()).toEqual({ mode: "running", served: true });
  });

  it("drop a read that a newer resume overtook", async () => {
    publishDeploymentStop({ mode: "plain", served: true });
    let release: (state: StopState) => void = () => undefined;
    getDeploymentStop.mockReturnValueOnce(new Promise((resolve) => { release = resolve; }));
    await act(async () => { root.render(<StopControls project="Slack loopback" standalone />); });
    await settle();
    // A resume confirmed elsewhere on the page (the Deploy panel, Chat) is published, then the older read arrives.
    publishDeploymentStop({ mode: "running", served: true });
    await act(async () => { release(halted(false)); });
    await settle();
    expect(deploymentStopView().mode).toBe("running");
  });
});
