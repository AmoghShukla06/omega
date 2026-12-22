// @vitest-environment jsdom
// walk-lead's depui grade (deployment step 10): the Deploy panel under omega serve names WHICH deployment it stops (the
// deployment name and live revision omega serve answers in its info), its "Reading deployment target." line goes once the target is
// read or its read failed, and the Deployments sheet re-reads its rows (a Refresh action, each time it opens, and after a stop or
// resume made in the panel) so a row shows the live state. Deterministic component interactions in jsdom with a stand-in client;
// not browser evidence (e2e/deployments-sheet.spec.ts drives a real omega serve in Chromium).
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClientError } from "@omega/studio-protocol/client";
import { DeployAction } from "./DeployAction.js";

vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => context, useOptionalConnection: () => context }));
vi.mock("./useModalFocus.js", () => ({ useModalFocus: vi.fn() }));

const walk = (status: "live" | "stopped") => ({ name: "walk", source: "local-docker", status, url: "http://127.0.0.1:18761", currentRevision: 3,
  updatedAt: "2026-11-29T09:00:00.000Z", project: "support-desk", ...(status === "stopped" ? { stoppedBy: { actor: "token", actorDisplayName: "the deployment token (Studio or the API)" } } : {}) });
const idle = { attempt: 0, version: 0, state: "idle", logs: [], url: null };
const STOPPED = { at: "2026-11-29T12:00:00.000Z", by: "token", cancelInFlight: false };

/** A stand-in for omega serve: `deploy` gives the Deploy capability (and its status read), `failRead` fails that read. */
function connectionFor(options: { deploy?: boolean; failRead?: boolean; deployment?: { name: string; revision: number } | null } = {}) {
  const server = { stopped: false };
  const api = {
    send: vi.fn(async () => { if (options.failRead === true) throw new Error("unreachable"); return idle; }),
    getDeploymentStop: vi.fn(async () => ({ stopped: server.stopped ? STOPPED : null })),
    stopDeployment: vi.fn(async () => { server.stopped = true; return { stopped: STOPPED }; }),
    resumeDeployment: vi.fn(async () => { server.stopped = false; return { stopped: null }; }),
    listLocalDeployments: vi.fn(async () => [walk(server.stopped ? "stopped" : "live")]),
    getLocalDeployment: vi.fn(async () => walk(server.stopped ? "stopped" : "live")),
    listLocalDeploymentEvents: vi.fn(async () => ({ events: [], total: 0, nextOffset: null }))
  };
  return {
    api, server, epoch: 1, gate: { kind: "ready" },
    info: { project: { name: "support-desk", source: "manifest", entries: 1, loadErrors: 0 }, capabilities: options.deploy === true ? ["deploy"] : [],
      server: { name: "omega serve", version: "test" }, deployment: options.deployment === undefined ? { name: "walk", revision: 3 } : options.deployment },
    call: <T,>(request: (client: typeof api) => Promise<T>) => request(api),
    subscribe: () => () => undefined, subscribeIdentity: () => () => undefined
  };
}
let context: { connection: ReturnType<typeof connectionFor>; gate: { kind: string }; epoch: number };
const use = (options: Parameters<typeof connectionFor>[0] = {}) => {
  const connection = connectionFor(options);
  context = { connection, gate: connection.gate, epoch: connection.epoch };
};

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
let host: HTMLElement | undefined;
beforeEach(() => { use(); });
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined; });

function render(): HTMLElement {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root!.render(<DeployAction />));
  return host;
}
const find = (selector: string) => document.querySelector<HTMLElement>(selector);
async function waitFor<T>(read: () => T | null | undefined, what: string): Promise<T> {
  for (let tries = 0; tries < 200; tries += 1) {
    const value = read();
    if (value !== null && value !== undefined) return value;
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
  }
  throw new Error(`Timed out waiting for ${what}`);
}
/** The Deploy sheet as it reads at each call (its chunk's loading frame gives way to the panel, so no element is held). */
const deploySheet = () => ({ get textContent() { return find('[aria-labelledby="deploy-title"]')?.textContent ?? ""; },
  querySelector: <T extends Element>(selector: string) => find('[aria-labelledby="deploy-title"]')?.querySelector<T>(selector) ?? null });
async function openDeploy(): Promise<ReturnType<typeof deploySheet>> {
  render();
  act(() => find('[data-testid="header-deploy"]')!.click());
  await waitFor(() => document.querySelector<HTMLElement>('[aria-labelledby="deploy-title"]'), "the Deploy sheet");
  return deploySheet();
}
async function openDeployments(): Promise<HTMLElement> {
  if (find('[aria-labelledby="deploy-title"]') === null) await openDeploy();
  const entry = await waitFor(() => find('[data-testid="deploy-deployments"]'), "the Deploy sheet's Deployments… button");
  act(() => entry.click());
  return waitFor(() => find('[data-testid="deployments-sheet"]:not([aria-busy="true"])'), "the Deployments sheet");
}
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
const buttonNamed = (label: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === label);
const walkState = () => find('[data-testid="deployment-row"][data-name="walk"] [data-testid="deployment-state"]')?.textContent;

describe("the Deploy panel under omega serve names the deployment", () => {
  it("names the deployment and its live revision beside the served note and the stop control", async () => {
    const sheet = await openDeploy();
    const named = await waitFor(() => sheet.querySelector<HTMLElement>('[data-testid="served-deployment"]'), "the served deployment line");
    expect(named.textContent).toBe("This page is served by the walk deployment, revision 3.");
    await waitFor(() => buttonNamed("Stop deployment"), "Stop deployment");
    expect(sheet.textContent).toContain("A running deployment cannot deploy itself");
    expect(sheet.textContent).toContain("The walk deployment (revision 3) is accepting new runs.");
    expect(sheet.textContent).not.toContain("This deployment is accepting new runs.");
  });

  it("names it as stopped after a stop", async () => {
    const sheet = await openDeploy();
    { const control = await waitFor(() => buttonNamed("Stop deployment"), "Stop deployment"); act(() => control.click()); }
    { const control = await waitFor(() => buttonNamed("Stop walk"), "Stop walk"); act(() => control.click()); }
    await waitFor(() => buttonNamed("Resume deployment"), "Resume deployment");
    expect(sheet.textContent).toContain("The walk deployment (revision 3) is stopped.");
  });
});

describe("the Deploy panel's target line", () => {
  it("goes once omega serve answers, where nothing reads a deploy target", async () => {
    const sheet = await openDeploy();
    await waitFor(() => buttonNamed("Stop deployment"), "Stop deployment");
    await settle();
    expect(sheet.textContent).not.toContain("Reading deployment target.");
  });

  it("goes once the target read fails", async () => {
    use({ deploy: true, failRead: true });
    const sheet = await openDeploy();
    await waitFor(() => sheet.textContent?.includes("Could not read the deployment status.") ? true : null, "the failed read");
    expect(sheet.textContent).not.toContain("Reading deployment target.");
  });

  it("names the target once it is read", async () => {
    use({ deploy: true });
    const sheet = await openDeploy();
    await waitFor(() => sheet.textContent?.includes("Docker for this project.") ? true : null, "the target");
    expect(sheet.textContent).not.toContain("Reading deployment target.");
  });
});

describe("the Deployments sheet re-reads its rows", () => {
  it("has a Refresh action that reads the list again", async () => {
    await openDeployments();
    await waitFor(() => walkState() === "Live" ? true : null, "walk reading Live");
    const refresh = await waitFor(() => find('[data-testid="deployments-refresh"]'), "the Refresh action");
    expect(refresh.textContent).toBe("Refresh");
    const reads = context.connection.api.listLocalDeployments.mock.calls.length;
    context.connection.server.stopped = true;
    act(() => refresh.click());
    await waitFor(() => walkState() === "Stopped" ? true : null, "walk reading Stopped after Refresh");
    expect(context.connection.api.listLocalDeployments.mock.calls.length).toBe(reads + 1);
    expect(find('[data-testid="deployment-row"][data-name="walk"] [data-testid="deployment-stopped"]')?.textContent)
      .toBe("Stopped by the deployment token (Studio or the API) · omega deploy status --local-docker shows the reason");
  });

  it("reads the list again each time it opens", async () => {
    await openDeployments();
    await waitFor(() => walkState() === "Live" ? true : null, "walk reading Live");
    act(() => find('[data-testid="deployments-close"]')!.click());
    await waitFor(() => find('[data-testid="deployments-sheet"]') === null ? true : null, "the sheet closed");
    context.connection.server.stopped = true;
    await openDeployments();
    await waitFor(() => walkState() === "Stopped" ? true : null, "walk reading Stopped on reopening");
  });

  it("reads the list again after a stop or resume made in the Deploy panel", async () => {
    await openDeployments();
    await waitFor(() => walkState() === "Live" ? true : null, "walk reading Live");
    { const control = await waitFor(() => buttonNamed("Stop deployment"), "Stop deployment"); act(() => control.click()); }
    { const control = await waitFor(() => [...document.querySelectorAll<HTMLButtonElement>("button")].find((button) => /^Stop (?!deployment$)/.test(button.textContent ?? "")), "the stop confirmation"); act(() => control.click()); }
    await waitFor(() => walkState() === "Stopped" ? true : null, "walk reading Stopped after the stop");
    { const control = await waitFor(() => buttonNamed("Resume deployment"), "Resume deployment"); act(() => control.click()); }
    await waitFor(() => walkState() === "Live" ? true : null, "walk reading Live after the resume");
  });
});
