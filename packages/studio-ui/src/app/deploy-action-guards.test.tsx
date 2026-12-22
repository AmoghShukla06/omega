// Additional r2 guards, authored after the initial RED freeze; existing App import, no Docker or browser.
// These are unit interaction assertions, not browser, focus, width or Docker acceptance evidence.
import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ActionHost, deferred } from "../presets/actions.test-helpers.js";
import { App } from "./App.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => context, useOptionalConnection: () => context }));
vi.mock("../connection/ReconnectView.js", () => ({ ReconnectView: () => null }));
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
vi.mock("../router/useScreen.js", () => ({ useScreen: () => ({ kind: "home" }) }));
vi.mock("../theme/theme.js", () => ({ useTheme: () => ({ choice: "system", resolved: "light", cycle: vi.fn() }) }));
vi.mock("./EntryScreen.js", () => ({ EntryScreen: () => null }));
vi.mock("./Header.js", () => ({ Header: ({ status }: { status: ReactNode }) => <header>{status}</header> }));
vi.mock("./useModalFocus.js", () => ({ useModalFocus: vi.fn() }));

type Snapshot = { attempt: number; version: number; state: string; logs: string[]; url: string | null };
type Props = { children?: ReactNode; onClick?: () => void; href?: string; role?: string; disabled?: boolean; "aria-live"?: string };
const idle: Snapshot = { attempt: 0, version: 0, state: "idle", logs: [], url: null };
const running: Snapshot = { attempt: 1, version: 1, state: "running", logs: ["Building image"], url: null };
const done: Snapshot = { ...running, version: 2, state: "succeeded", url: "http://127.0.0.1:4231" };
const send = vi.fn<(method: string, path: string, body?: unknown) => Promise<Snapshot>>();
function freshConnection(clientSend = send) {
  const api = { send: clientSend };
  return {
    api, epoch: 1, gate: { kind: "ready" },
    info: { project: { name: "whole-project", source: "manifest", entries: 1, loadErrors: 0 }, capabilities: ["deploy"] },
    call<T>(request: (client: typeof api) => Promise<T>) { return request(this.api); },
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
function button(label: string) {
  const found = elements(host!.tree, (element) => element.type === "button" && text(element) === label);
  expect(found, `one button named ${label}`).toHaveLength(1);
  return found[0]!;
}
async function click(label: string) {
  button(label).props.onClick!();
  host!.render();
  await vi.dynamicImportSettled();
  await host!.settle();
}
/** The sheet's close (app/chunk-frame.tsx SheetClose): a cross icon button, named by its aria-label. */
async function clickClose() {
  const found = elements(host!.tree, (element) => element.type === "button" && (element.props as { "aria-label"?: string })["aria-label"] === "Close");
  expect(found, "one Close control").toHaveLength(1);
  found[0]!.props.onClick!();
  host!.render();
  await host!.settle();
}
async function mount() { host = new ActionHost(() => <App />); await host.settle(); }
const gets = () => send.mock.calls.filter(([method]) => method === "GET");
const posts = () => send.mock.calls.filter(([method]) => method === "POST");

// The panel is a separate chunk its first Deploy press imports; each click waits for that import to settle.
beforeAll(() => vi.dynamicImportSettled());

beforeEach(() => {
  vi.useFakeTimers(); send.mockReset(); send.mockResolvedValue(idle);
  const connection = freshConnection();
  context = { connection, gate: connection.gate, epoch: connection.epoch };
});
afterEach(() => { host?.unmount(); host = undefined; vi.clearAllTimers(); vi.useRealTimers(); });

describe("App Deploy custody guards", () => {
  it("keeps unavailable Deploy visible with a calm explanation and no request or start control", async () => {
    context.connection.info.capabilities = [];
    await mount(); await click("Deploy");
    expect(text(host!.tree)).toContain("not set up for this project here");
    expect(elements(host!.tree, (element) => element.type === "button").map((element) => text(element) || String((element.props as { "aria-label"?: string })["aria-label"]))).toEqual(["Deploy", "Close"]);
    expect(send).not.toHaveBeenCalled();
  });

  it("on a running deployment (omega serve) says what deploying needs, in one calm line, with no request or start control", async () => {
    context.connection.info.capabilities = [];
    (context.connection.info as Record<string, unknown>).server = { name: "omega serve", version: "0" };
    // A running deployment's omega serve names its deployment (OMEGA_DEPLOY_NAME and OMEGA_DEPLOY_REVISION). walk-lead's Agents QC,
    // step 13: "serve's Deploy dialog says 'A running deployment cannot deploy itself', while the real list of local deployments
    // is under Deployments…": omega serve started for a project names none, and its Deploy sheet lists the project's deployments
    // (deploy-serve-deployments.test.tsx is the paired case).
    (context.connection.info as Record<string, unknown>).deployment = { name: "walk", revision: 3 };
    await mount(); await click("Deploy");
    expect(text(host!.tree)).toContain("A running deployment cannot deploy itself: it has no Docker or control-plane credentials. Run omega deploy from your project.");
    expect(text(host!.tree)).not.toContain("not set up for this project here");
    expect(elements(host!.tree, (element) => element.type === "button").map((element) => text(element) || String((element.props as { "aria-label"?: string })["aria-label"]))).toContain("Close");
    expect(elements(host!.tree, (element) => element.type === "button").map(text)).not.toContain("Deploy whole-project");
    expect(send).not.toHaveBeenCalled();
  });

  it("cannot act before authentication and retires an open panel when the gate goes away", async () => {
    context.gate = { kind: "checking" };
    await mount();
    expect(elements(host!.tree, (element) => element.type === "button")).toEqual([]);
    context.gate = { kind: "ready" }; host!.render(); await host!.settle();
    await click("Deploy");
    const staleStart = button("Deploy whole-project").props.onClick!;
    context.connection.gate = { kind: "unreachable" }; context.gate = context.connection.gate;
    host!.render(); await host!.settle(); staleStart();
    expect(elements(host!.tree, (element) => element.props.role === "dialog")).toEqual([]);
    expect(posts()).toEqual([]);
  });

  it.each(["api", "epoch", "gate"])("refuses a stale start callback immediately after %s custody changes", async (change) => {
    await mount(); await click("Deploy");
    const staleStart = button("Deploy whole-project").props.onClick!;
    const replacement = vi.fn<typeof send>().mockResolvedValue(done);
    if (change === "api") context.connection.api = { send: replacement };
    else if (change === "epoch") context.connection.epoch++;
    else context.connection.gate = { kind: "unreachable" };
    staleStart();
    expect(posts()).toEqual([]);
    expect(replacement).not.toHaveBeenCalled();
    context.epoch = context.connection.epoch; context.gate = context.connection.gate;
    host!.render(); await host!.settle();
    if (change === "api") {
      expect(replacement.mock.calls).toEqual([["GET", "/studio/v1/deploy"]]);
      expect(send.mock.calls).toEqual([["GET", "/studio/v1/deploy"]]);
      expect(elements(host!.tree, (element) => element.type === "a").map((element) => element.props.href)).toContain(done.url);
    }
  });

  it("retains write admission across close and reopen while POST is still pending", async () => {
    const accepted = deferred<Snapshot>();
    send.mockImplementation((method) => method === "POST" ? accepted.promise : Promise.resolve(idle));
    await mount(); await click("Deploy"); await click("Deploy whole-project"); await clickClose(); await click("Deploy");
    expect(posts()).toHaveLength(1);
    expect(elements(host!.tree, (element) => element.type === "button" && text(element) === "Deploy whole-project")).toEqual([]);
    send.mockResolvedValue(done); accepted.resolve(running); await host!.settle();
    await vi.advanceTimersByTimeAsync(1000); await host!.settle();
    expect(posts()).toHaveLength(1);
    expect(elements(host!.tree, (element) => element.type === "a").map((element) => element.props.href)).toContain(done.url);
  });

  it("reports a fixed failure category when a deployment fails without a structured refusal reason", async () => {
    send.mockImplementation((method) => Promise.resolve(method === "GET" ? { ...running, state: "failed" } : running));
    await mount(); await click("Deploy");
    expect(text(host!.tree)).toContain("The deployment did not finish. Failure category: image build failure.");
    expect(text(host!.tree)).not.toContain("The omega dev terminal says why.");
  });

  it("only retries a failed deployment on an explicit click", async () => {
    send.mockImplementation((method) => Promise.resolve(method === "GET" ? { ...running, state: "failed" } : running));
    await mount(); await click("Deploy");
    expect(text(host!.tree)).toContain("The deployment did not finish.");
    await vi.advanceTimersByTimeAsync(10_000); await host!.settle(); expect(posts()).toEqual([]);
    await click("Try again"); expect(posts()).toEqual([["POST", "/studio/v1/deploy", {}]]);
  });

  it("bounds rendered log count and line length without a live log region", async () => {
    send.mockResolvedValue({ ...running, logs: Array.from({ length: 350 }, (_, i) => `${i} ` + "x".repeat(150)) });
    await mount(); await click("Deploy");
    const logs = elements(host!.tree, (element) => element.type === "pre");
    expect(logs).toHaveLength(1);
    expect(text(logs[0]).split("\n")).toHaveLength(200);
    expect(text(logs[0]).split("\n").every((line) => line.length <= 80)).toBe(true);
    expect(logs[0]!.props["aria-live"]).toBeUndefined();
    expect(logs[0]!.props.role).toBeUndefined();
  });

  it("retries a status read on click, never starts work as recovery from a failed read", async () => {
    send.mockRejectedValueOnce(new Error("synthetic-private diagnostics")).mockResolvedValue(idle);
    await mount(); await click("Deploy");
    expect(text(host!.tree)).toContain("Could not read the deployment status.");
    expect(text(host!.tree)).not.toContain("synthetic-private");
    await vi.advanceTimersByTimeAsync(10_000); await host!.settle(); expect(gets()).toHaveLength(1);
    await click("Try again"); expect(gets()).toHaveLength(2); expect(posts()).toEqual([]);
  });
});
