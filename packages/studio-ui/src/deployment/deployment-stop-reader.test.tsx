// The page-wide stop reader (S6): under omega serve it reads GET /studio/v1/deployment/stop, the same state the
// Deploy panel reads, and publishes it for the stopped notice where runs start; under omega dev it reads on connect and
// again after a stop refusal; a failed read keeps what is known, and a read older than a newer stop or resume is dropped. Real hooks on the Node lifecycle host; a mocked client.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActionHost } from "../presets/actions.test-helpers.js";
import { DeploymentStopReader } from "./DeploymentStopNotice.js";
import { deploymentStopView, noteDeploymentStopRefusal, publishDeploymentStop } from "./stop-state.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
const h = vi.hoisted(() => ({ name: "omega serve", getDeploymentStop: vi.fn<() => Promise<unknown>>() }));
vi.mock("../connection/ConnectionProvider.js", () => {
  const api = { getDeploymentStop: () => h.getDeploymentStop() };
  const connection = { get info() { return { server: { name: h.name, version: "1" } }; }, call: <T,>(read: (client: typeof api) => Promise<T>) => read(api) };
  return { useConnection: () => ({ connection, gate: { kind: "ready" }, epoch: 1 }) };
});

let host: ActionHost | undefined;
// Re-renders whenever the shared stop state changed (the subscription marks the host dirty), between microtasks.
const settle = async () => { await host?.settle(); };
beforeEach(() => { publishDeploymentStop({ mode: null, served: false }); h.getDeploymentStop.mockReset(); });
afterEach(() => { host?.unmount(); host = undefined; });

describe("the page's deployment stop reader", () => {
  it("publishes an emergency stop read under omega serve", async () => {
    h.name = "omega serve";
    h.getDeploymentStop.mockResolvedValue({ stopped: { at: "2026-11-28T10:00:00.000Z", by: "token", cancelInFlight: true }, version: 4 });
    host = new ActionHost(() => <DeploymentStopReader />);
    await settle();
    expect(h.getDeploymentStop).toHaveBeenCalled();
    // The stand-in info names no deployment and no deploy capability: omega serve for a project (serveOwnStop).
    expect(deploymentStopView()).toEqual({ mode: "emergency", served: true, serveOwn: true });
  });

  it("keeps the known stop when a read fails", async () => {
    h.name = "omega serve";
    publishDeploymentStop({ mode: "plain", served: true });
    h.getDeploymentStop.mockRejectedValue(new Error("offline"));
    host = new ActionHost(() => <DeploymentStopReader />);
    await settle();
    expect(deploymentStopView().mode).toBe("plain");
  });

  it("reads the stop when an omega dev page connects, so an existing emergency shows before the first send", async () => {
    h.name = "omega dev";
    h.getDeploymentStop.mockResolvedValue({ stopped: { at: "2026-11-28T10:00:00.000Z", by: "token", cancelInFlight: true } });
    host = new ActionHost(() => <DeploymentStopReader />);
    await settle();
    expect(h.getDeploymentStop).toHaveBeenCalled();
    expect(deploymentStopView()).toEqual({ mode: "emergency", served: false });
  });

  it("under omega dev reads again after a stop refusal, and clears the notice once the stop reads lifted", async () => {
    h.name = "omega dev";
    h.getDeploymentStop.mockResolvedValue({ stopped: null });
    host = new ActionHost(() => <DeploymentStopReader />);
    await settle();
    const onConnect = h.getDeploymentStop.mock.calls.length;
    noteDeploymentStopRefusal(false, "stopped");
    await settle();
    expect(h.getDeploymentStop.mock.calls.length).toBeGreaterThan(onConnect);
    expect(deploymentStopView()).toEqual({ mode: "running", served: false });
  });

  it("does not let a read from before the Deploy panel's confirmed resume put the stop back", async () => {
    h.name = "omega serve";
    publishDeploymentStop({ mode: "emergency", served: true });
    let release: (value: unknown) => void = () => undefined;
    h.getDeploymentStop.mockReturnValueOnce(new Promise((resolve) => { release = resolve; }));
    h.getDeploymentStop.mockResolvedValue({ stopped: null });
    host = new ActionHost(() => <DeploymentStopReader />);
    await settle();
    expect(h.getDeploymentStop).toHaveBeenCalledTimes(1);
    // The Deploy panel's resume confirmed running (DeployAction publishes what it read), then the older read arrives.
    publishDeploymentStop({ mode: "running", served: true });
    release({ stopped: { at: "2026-11-28T10:00:00.000Z", by: "token", cancelInFlight: true }, version: 4 });
    await settle();
    expect(deploymentStopView().mode).toBe("running");
  });

  it("keeps a confirmed running state when a control row regression refuses a run and the stop read fails", async () => {
    h.name = "omega serve";
    h.getDeploymentStop.mockResolvedValueOnce({ stopped: null, version: 7 });
    h.getDeploymentStop.mockRejectedValue(new Error("Deployment control row version regressed to 3 (highest observed version 7)"));
    host = new ActionHost(() => <DeploymentStopReader />);
    await settle();
    noteDeploymentStopRefusal(true, "regressed");
    await settle();
    expect(deploymentStopView().mode).toBe("running");
  });
});
