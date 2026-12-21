// Stop or resume a deployment from the Stop sheet the workspace header's Stop opens (app/StopAction.tsx, app/StopSheet.tsx,
// over app/StopControls.tsx), through the existing App entry point and hook lifecycle harness. These cases came from
// deploy-stop.test.tsx, where they opened's served Deploy dialog; the Studio owner's ruling for next-core-10 keeps
// Studio's Deploy dialog (deploy-stop.test.tsx tests it), so the same assertions read the Stop sheet's controls here.
// These are unit interaction assertions against a mocked client, not browser or live-server evidence.
import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClientError } from "@omega/studio-protocol/client";
import { CALLER_REFUSED_REASON } from "../connection/caller-may.js";
import { forgetRefusals } from "../connection/refusals-seen.js";
import { ActionHost, deferred } from "../presets/actions.test-helpers.js";
import { App } from "./App.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => context, useOptionalConnection: () => context }));
vi.mock("../connection/ReconnectView.js", () => ({ ReconnectView: () => null }));
// The page-wide stop reader is deployment-stop-reader.test.tsx's; here only the Deploy panel reads the stop.
vi.mock("../deployment/DeploymentStopNotice.js", () => ({ DeploymentStopReader: () => null, DeploymentStopNotice: () => null }));
vi.mock("../add-model/useModelGate.js", async () => ({
  ModelGateContext: (await import("react")).createContext(null),
  useModelGate: () => ({ gate: { beforeSend: vi.fn() }, sheet: null })
}));
vi.mock("../changes/ProjectProvider.js", () => ({ useProject: () => ({ decisions: [], project: { threads: {} } }) }));
vi.mock("../changes/ChangesStatus.js", () => ({ ChangesStatus: () => null }));
vi.mock("../drift/DevStatus.js", () => ({ DevStatus: () => null }));
vi.mock("../home/first-inputs.js", () => ({ useFirstInputs: () => new Map() }));
vi.mock("../home/HomeScreen.js", () => ({ HomeScreen: () => null }));
vi.mock("../router/useRoute.js", () => ({ useRoute: () => [{ kind: "home" }, vi.fn()] }));
vi.mock("../router/useScreen.js", () => ({ useScreen: () => screen }));
vi.mock("../theme/theme.js", () => ({ useTheme: () => ({ choice: "system", resolved: "light", cycle: vi.fn() }) }));
vi.mock("./EntryScreen.js", () => ({ EntryScreen: () => null }));
vi.mock("./Header.js", () => ({ Header: ({ status }: { status: ReactNode }) => <header>{status}</header> }));
vi.mock("./useModalFocus.js", () => ({ useModalFocus: vi.fn() }));

type Props = { children?: ReactNode; onClick?: () => void; role?: string; disabled?: boolean };
type StopState = { stopped: null | { at: string; by: string; reason?: string; cancelInFlight: boolean }; version?: number };
const accepting: StopState = { stopped: null };
const halted = { stopped: { at: "2026-11-19T12:00:00.000Z", by: "operator", cancelInFlight: false } } satisfies StopState;
const emergency = { stopped: { ...halted.stopped, cancelInFlight: true } } satisfies StopState;
const idle = { attempt: 0, version: 0, state: "idle", logs: [], url: null };
const send = vi.fn(async () => idle);
const getDeploymentStop = vi.fn<() => Promise<StopState>>();
const stopDeployment = vi.fn<(input?: unknown) => Promise<StopState>>();
const resumeDeployment = vi.fn<(input?: unknown) => Promise<StopState>>();
function freshConnection() {
  const api = { send, getDeploymentStop, stopDeployment, resumeDeployment };
  return {
    api, epoch: 1, gate: { kind: "ready" },
    info: { project: { name: "whole-project", source: "manifest", entries: 1, loadErrors: 0 }, capabilities: ["deploy"],
      server: { name: "omega serve", version: "test" } } as { project: { name: string }; capabilities: string[]; server?: { name: string; version: string } },
    call: <T,>(request: (client: typeof api) => Promise<T>) => request(api),
    subscribe: () => () => undefined, subscribeIdentity: () => () => undefined
  };
}
let context: { connection: ReturnType<typeof freshConnection>; gate: { kind: string }; epoch: number };
let host: ActionHost | undefined;
function elements(node: ReactNode, match: (element: ReactElement<Props>) => boolean): ReactElement<Props>[] {
  const found: ReactElement<Props>[] = [];
  Children.forEach(node, (child) => {
    if (!isValidElement<Props>(child)) return;
    if (match(child)) found.push(child);
    found.push(...elements(child.props.children, match));
  });
  return found;
}
function text(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(text).join("");
  return isValidElement<Props>(node) ? text(node.props.children) : "";
}
const buttons = (label: string) => elements(host!.tree, (element) => element.type === "button" && text(element) === label);
async function click(label: string) {
  const found = buttons(label);
  expect(found, `one button named ${label}`).toHaveLength(1);
  found[0]!.props.onClick!();
  host!.render();
  await vi.dynamicImportSettled();
  await host!.settle();
}
/** The screen the mocked router reports: the header's Stop shows on the thread view (graph) only (app/App.tsx). */
const thread = { kind: "graph", route: { kind: "thread" }, entryId: "desk", thread: { id: "t1", name: "Is the report ready?", runs: [] } };
let screen: unknown = { kind: "home" };
async function openPanel() { screen = { kind: "home" }; host = new ActionHost(() => <App />); await host.settle(); await click("Deploy"); }
/** Opens the Stop sheet from the header's Stop on the thread view. */
async function openStop() { screen = thread; host = new ActionHost(() => <App />); await host.settle(); await click("Stop"); }
const alerts = () => elements(host!.tree, (element) => element.props.role === "alert").map(text);

// The panel is a separate chunk its first Deploy press imports; each click waits for that import to settle.
beforeAll(() => vi.dynamicImportSettled());

beforeEach(() => {
  vi.useFakeTimers();
  for (const mock of [getDeploymentStop, stopDeployment, resumeDeployment]) mock.mockReset();
  send.mockClear();
  const connection = freshConnection();
  context = { connection, gate: connection.gate, epoch: connection.epoch };
});
afterEach(() => { host?.unmount(); host = undefined; forgetRefusals(); send.mockImplementation(async () => idle); vi.clearAllTimers(); vi.useRealTimers(); });

describe("Stop sheet stop and resume", () => {
  it("offers Stop new work only for a running deployment and sends the stop request after confirmation", async () => {
    getDeploymentStop.mockResolvedValue(accepting);
    stopDeployment.mockResolvedValue(halted);
    await openStop();
    expect(getDeploymentStop).toHaveBeenCalledTimes(1);
    expect(buttons("Stop new work")).toHaveLength(1);
    expect(buttons("Resume deployment")).toHaveLength(0);
    await click("Stop new work");
    expect(stopDeployment).not.toHaveBeenCalled();
    expect(text(host!.tree)).toMatch(/Stop new work on the whole-project deployment\?/);
    expect(buttons("Stop new work")).toHaveLength(0);
    getDeploymentStop.mockResolvedValue(halted);
    await click("Stop whole-project");
    expect(stopDeployment).toHaveBeenCalledTimes(1);
    expect(buttons("Stop new work")).toHaveLength(0);
  });

  it("keeps the deployment running when the stop confirmation is dismissed", async () => {
    getDeploymentStop.mockResolvedValue(accepting);
    await openStop();
    await click("Stop new work");
    await click("Keep it running");
    expect(stopDeployment).not.toHaveBeenCalled();
    expect(buttons("Stop new work")).toHaveLength(1);
  });

  it("offers Resume deployment only for a stopped deployment and sends the resume request", async () => {
    getDeploymentStop.mockResolvedValue(halted);
    resumeDeployment.mockResolvedValue(accepting);
    await openStop();
    expect(buttons("Resume deployment")).toHaveLength(1);
    expect(buttons("Stop new work")).toHaveLength(0);
    expect(text(host!.tree)).toMatch(/stopped/i);
    getDeploymentStop.mockResolvedValue(accepting);
    await click("Resume deployment");
    expect(resumeDeployment).toHaveBeenCalledTimes(1);
    expect(resumeDeployment).toHaveBeenLastCalledWith({});
    expect(buttons("Resume deployment")).toHaveLength(0);
  });

  it("names the shared row version from the status read when resuming", async () => {
    getDeploymentStop.mockResolvedValue({ ...halted, version: 4 });
    resumeDeployment.mockResolvedValue(accepting);
    await openStop();
    getDeploymentStop.mockResolvedValue({ ...accepting, version: 5 });
    await click("Resume deployment");
    expect(resumeDeployment).toHaveBeenLastCalledWith({ version: 4 });
    expect(buttons("Stop new work")).toHaveLength(1);
  });

  it("keeps Resume deployment after a shared row lift and uses the refreshed version on the next resume", async () => {
    getDeploymentStop.mockResolvedValueOnce({ ...emergency, version: 4 }).mockResolvedValueOnce({ ...emergency, version: 5 });
    resumeDeployment.mockResolvedValueOnce(emergency).mockResolvedValueOnce(accepting);
    await openStop();
    await click("Resume deployment");
    expect(resumeDeployment).toHaveBeenLastCalledWith({ version: 4 });
    expect(buttons("Resume deployment")).toHaveLength(1);
    expect(text(host!.tree)).toContain("This server still reports an emergency stop. Resume again here.");
    expect(text(host!.tree)).not.toContain("The deployment accepts new runs again.");

    getDeploymentStop.mockResolvedValue({ ...accepting, version: 6 });
    await click("Resume deployment");
    expect(resumeDeployment).toHaveBeenLastCalledWith({ version: 5 });
    expect(buttons("Stop new work")).toHaveLength(1);
    expect(text(host!.tree)).toContain("Resumed. The deployment accepts new runs again.");
  });

  it("uses the emergency from the resume reply if the refresh fails", async () => {
    getDeploymentStop.mockResolvedValueOnce({ ...emergency, version: 4 }).mockRejectedValueOnce(new Error("offline"));
    resumeDeployment.mockResolvedValue(emergency);
    await openStop();
    await click("Resume deployment");
    expect(buttons("Resume deployment")).toHaveLength(1);
    expect(text(host!.tree)).toContain("This server still reports an emergency stop. Resume again here.");
    expect(text(host!.tree)).not.toContain("The deployment accepts new runs again.");
  });

  it("uses a running refresh over an emergency in the resume reply", async () => {
    getDeploymentStop.mockResolvedValueOnce({ ...emergency, version: 4 }).mockResolvedValueOnce({ ...accepting, version: 6 });
    resumeDeployment.mockResolvedValue(emergency);
    await openStop();
    await click("Resume deployment");
    expect(buttons("Stop new work")).toHaveLength(1);
    expect(text(host!.tree)).toContain("Resumed. The deployment accepts new runs again.");
    expect(text(host!.tree)).not.toContain("Resume again here.");
  });

  it("uses the refreshed plain stop rather than reporting an emergency or a running deployment", async () => {
    getDeploymentStop.mockResolvedValueOnce({ ...emergency, version: 4 }).mockResolvedValueOnce({ ...halted, version: 6 });
    resumeDeployment.mockResolvedValue(accepting);
    await openStop();
    await click("Resume deployment");
    expect(buttons("Resume deployment")).toHaveLength(1);
    expect(text(host!.tree)).toContain("The deployment is stopped. Resume again to accept new runs.");
    expect(text(host!.tree)).not.toContain("The deployment accepts new runs again.");
  });

  it("refreshes the deployment status after stopping and after resuming", async () => {
    getDeploymentStop.mockResolvedValueOnce(accepting).mockResolvedValueOnce(halted).mockResolvedValueOnce(accepting);
    stopDeployment.mockResolvedValue(halted);
    resumeDeployment.mockResolvedValue(accepting);
    await openStop();
    await click("Stop new work"); await click("Stop whole-project");
    expect(getDeploymentStop).toHaveBeenCalledTimes(2);
    expect(text(host!.tree)).toMatch(/Stopped\. Resume the deployment to accept new runs\./);
    expect(buttons("Resume deployment")).toHaveLength(1);
    await click("Resume deployment");
    expect(getDeploymentStop).toHaveBeenCalledTimes(3);
    expect(text(host!.tree)).toMatch(/Resumed\. The deployment accepts new runs again\./);
    expect(buttons("Stop new work")).toHaveLength(1);
  });

  it("shows the server's refusal message as an alert and keeps the control that can act", async () => {
    getDeploymentStop.mockResolvedValue(accepting);
    stopDeployment.mockRejectedValue(new StudioClientError(403, "forbidden", "Only an operator can stop this deployment."));
    await openStop();
    await click("Stop new work"); await click("Stop whole-project");
    expect(alerts().join(" ")).toContain("Only an operator can stop this deployment.");
    expect(buttons("Stop new work")).toHaveLength(1);
  });

  it("guards a double click so only one stop request is sent", async () => {
    getDeploymentStop.mockResolvedValue(accepting);
    const pending = deferred<StopState>(); stopDeployment.mockReturnValue(pending.promise);
    await openStop();
    await click("Stop new work");
    const confirm = buttons("Stop whole-project")[0]!.props.onClick!;
    confirm(); confirm(); host!.render(); await host!.settle();
    expect(stopDeployment).toHaveBeenCalledTimes(1);
    expect(buttons("Stop whole-project")).toHaveLength(0);
    getDeploymentStop.mockResolvedValue(halted);
    pending.resolve(halted); await host!.settle();
    expect(buttons("Resume deployment")).toHaveLength(1);
  });

  it("shows neither control when the server cannot report a deployment stop state", async () => {
    getDeploymentStop.mockRejectedValue(new StudioClientError(404, "not_found", "No route"));
    await openStop();
    expect(getDeploymentStop).toHaveBeenCalledTimes(1);
    expect(buttons("Stop new work")).toHaveLength(0);
    expect(buttons("Emergency stop")).toHaveLength(0);
    expect(buttons("Resume deployment")).toHaveLength(0);
    expect(text(host!.tree)).toContain("This server did not say whether the deployment is stopped.");
    expect(alerts()).toEqual([]);
  });

  it("offers neither control under omega dev, where a stop would halt the local server, and reads nothing", async () => {
    getDeploymentStop.mockResolvedValue(accepting);
    context.connection.info.server = { name: "omega dev", version: "test" };
    // The thread view's header has no Stop under omega dev, and the Deploy dialog shows no stop controls.
    screen = thread; host = new ActionHost(() => <App />); await host.settle();
    expect(buttons("Stop")).toHaveLength(0);
    host!.unmount(); await openPanel();
    expect(getDeploymentStop).not.toHaveBeenCalled();
    expect(buttons("Stop new work")).toHaveLength(0);
    expect(buttons("Emergency stop")).toHaveLength(0);
    delete context.connection.info.server;
    host!.unmount(); screen = thread; host = new ActionHost(() => <App />); await host.settle();
    expect(buttons("Stop")).toHaveLength(0);
    host!.unmount(); await openPanel();
    expect(getDeploymentStop).not.toHaveBeenCalled();
    expect(buttons("Stop new work")).toHaveLength(0);
    expect(buttons("Emergency stop")).toHaveLength(0);
  });

  it("keeps the state the stop returned when the refresh after it fails", async () => {
    getDeploymentStop.mockResolvedValueOnce(accepting).mockRejectedValue(new Error("offline"));
    stopDeployment.mockResolvedValue(halted);
    await openStop();
    await click("Stop new work"); await click("Stop whole-project");
    expect(text(host!.tree)).toMatch(/Stopped\. Resume the deployment to accept new runs\./);
    expect(buttons("Resume deployment")).toHaveLength(1);
  });

  it("re-reads the status after a failed stop, so a stop the server applied is shown", async () => {
    getDeploymentStop.mockResolvedValueOnce(accepting).mockResolvedValue(halted);
    stopDeployment.mockRejectedValue(new StudioClientError(500, "internal", "Receipt log unavailable."));
    await openStop();
    await click("Stop new work"); await click("Stop whole-project");
    expect(getDeploymentStop).toHaveBeenCalledTimes(2);
    expect(alerts().join(" ")).toContain("Receipt log unavailable.");
    expect(buttons("Resume deployment")).toHaveLength(1);
    expect(buttons("Stop new work")).toHaveLength(0);
  });

  it("shows a resume refusal as an alert, keeps Resume deployment, and sends an empty stop body", async () => {
    getDeploymentStop.mockResolvedValue(halted);
    resumeDeployment.mockRejectedValue(new StudioClientError(403, "forbidden", "Only an operator can resume this deployment."));
    await openStop();
    await click("Resume deployment");
    expect(alerts().join(" ")).toContain("Only an operator can resume this deployment.");
    expect(buttons("Resume deployment")).toHaveLength(1);
    getDeploymentStop.mockResolvedValue(accepting); stopDeployment.mockResolvedValue(halted);
    host!.unmount(); await openStop();
    await click("Stop new work"); await click("Stop whole-project");
    expect(stopDeployment.mock.calls).toEqual([[{}]]);
  });
});

describe("Stop and resume on their own gate", () => {
  // With Deploy refused, the header offers Stop or resume on its own button (the caller popover holds no deployment controls).
  it("gives a caller who may stop but not deploy a header Stop or resume that opens Stop and Resume alone", async () => {
    (context.connection.info as Record<string, unknown>).caller = { name: "Ada", kind: "user", may: ["deployment:stop"] };
    getDeploymentStop.mockResolvedValue(accepting);
    host = new ActionHost(() => <App />);
    await host.settle();
    expect(buttons("Deploy")[0]?.props.disabled).toBe(true);
    expect(buttons("Stop or resume")).toHaveLength(1);
    expect(buttons("Stop or resume")[0]?.props.disabled).toBe(false);
    expect(getDeploymentStop).not.toHaveBeenCalled();
    await click("Stop or resume");
    expect(getDeploymentStop).toHaveBeenCalledTimes(1);
    expect(buttons("Stop new work")).toHaveLength(1);
  });
});

describe("a 403 on Stop, Resume or Deploy reads in the role's voice", () => {
  const OPERATORS = "Only an operator can do this.";
  const statuses = () => elements(host!.tree, (element) => element.props.role === "status").map(text);
  beforeEach(() => {
    (context.connection.info as Record<string, unknown>).caller = { name: "Ada", kind: "user", may: ["deployment:deploy", "deployment:stop"] };
  });

  it("says a refused Stop and Resume as the role's line with the server's reason after it, not as could-not", async () => {
    getDeploymentStop.mockResolvedValue(accepting);
    stopDeployment.mockRejectedValue(new StudioClientError(403, "forbidden", OPERATORS));
    await openStop();
    await click("Stop new work"); await click("Stop whole-project");
    expect(alerts()).toEqual([`${CALLER_REFUSED_REASON["deployment:stop"]}. ${OPERATORS}`]);
    host!.unmount();
    getDeploymentStop.mockResolvedValue(halted);
    resumeDeployment.mockRejectedValue(new StudioClientError(403, "forbidden", OPERATORS));
    await openStop();
    await click("Resume deployment");
    expect(alerts()).toEqual([`${CALLER_REFUSED_REASON["deployment:stop"]}. ${OPERATORS}`]);
  });

  it("keeps a failure that is not a refusal in its own words", async () => {
    getDeploymentStop.mockResolvedValue(accepting);
    stopDeployment.mockRejectedValue(new StudioClientError(500, "internal", "Disk full."));
    await openStop();
    await click("Stop new work"); await click("Stop whole-project");
    expect(alerts()).toEqual(["Could not stop the deployment: Disk full."]);
  });

  it("says a refused Deploy as the role's line with the server's reason after it", async () => {
    getDeploymentStop.mockResolvedValue(accepting);
    send.mockImplementation(async (...args: unknown[]) => {
      if (args[0] === "POST") throw new StudioClientError(403, "forbidden", OPERATORS);
      return idle;
    });
    await openPanel();
    await click("Deploy whole-project");
    expect(statuses()).toContain(`${CALLER_REFUSED_REASON["deployment:deploy"]}. ${OPERATORS}`);
    expect(statuses().join(" ")).not.toContain("Could not confirm");
  });
});
