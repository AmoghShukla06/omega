// @vitest-environment jsdom
// walk-lead's Agents QC on omega serve, steps 12 and 13. Step 13: "serve's Deploy dialog says 'A running deployment cannot
// deploy itself', while the real list of local deployments is under Deployments…". Step 12: "the run made against the local
// deployment shows only in the deployment's own Studio, not in serve's Studio for the same project". Under omega serve started
// for a project (its info names no deployment), the Deploy dialog shows the command that deploys it and the project's local
// deployments, each live one with a link to its own Studio's Runs page and its run count; the Deployments sheet's rows carry the
// same link. A deployment's own Studio (its info names the deployment and revision) keeps the self-deploy line and lists
// nothing. Deterministic component interactions in jsdom with a stand-in client; not browser evidence.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioClientError } from "@omega/studio-protocol/client";
import { DeployAction } from "./DeployAction.js";
import { StopPanel } from "./DeployPanels.js";

vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => context, useOptionalConnection: () => context }));
vi.mock("./useModalFocus.js", () => ({ useModalFocus: vi.fn() }));

const SELF_DEPLOY = "A running deployment cannot deploy itself";
const walk = { name: "walk", source: "local-docker", status: "live", url: "http://127.0.0.1:18761", currentRevision: 3,
  updatedAt: "2026-11-29T09:00:00.000Z", project: "support-desk", runCount: 2 };
const quiet = { ...walk, name: "quiet", url: "http://127.0.0.1:18762", currentRevision: 1 };
const broken = { ...walk, name: "broken", status: "failed", currentRevision: null, runCount: undefined };
const idle = { attempt: 0, version: 0, state: "idle", logs: [], url: null };
type StopState = { stopped: null | { at: string; by: string; cancelInFlight: boolean } };
const STOPPED = { at: "2026-11-29T12:00:00.000Z", by: "token", cancelInFlight: false };

function connectionFor(deployment: { name: string; revision: number } | null, items: readonly object[]) {
  const api = {
    send: vi.fn(async () => idle),
    getDeploymentStop: vi.fn(async (): Promise<StopState> => ({ stopped: null })),
    stopDeployment: vi.fn(), resumeDeployment: vi.fn(),
    listLocalDeployments: vi.fn(async () => items.map((item) => Object.fromEntries(Object.entries(item).filter(([, value]) => value !== undefined)))),
    getLocalDeployment: vi.fn(async () => walk),
    listLocalDeploymentEvents: vi.fn(async () => ({ events: [], total: 0, nextOffset: null }))
  };
  return {
    api, epoch: 1, gate: { kind: "ready" },
    info: { project: { name: "support-desk", source: "manifest", entries: 1, loadErrors: 0 }, capabilities: [] as string[],
      server: { name: "omega serve", version: "test" }, deployment },
    call: <T,>(request: (client: typeof api) => Promise<T>) => request(api),
    subscribe: () => () => undefined, subscribeIdentity: () => () => undefined
  };
}
let context: { connection: ReturnType<typeof connectionFor>; gate: { kind: string }; epoch: number };
const use = (deployment: { name: string; revision: number } | null, items: readonly object[] = [walk, { ...quiet, runCount: 1 }, broken]) => {
  const connection = connectionFor(deployment, items);
  context = { connection, gate: connection.gate, epoch: connection.epoch };
};

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined; });

const find = (selector: string) => document.querySelector<HTMLElement>(selector);
async function waitFor<T>(read: () => T | null | undefined, what: string): Promise<T> {
  for (let tries = 0; tries < 200; tries += 1) {
    const value = read();
    if (value !== null && value !== undefined) return value;
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
  }
  throw new Error(`Timed out waiting for ${what}`);
}
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 40)); });
const sheetText = () => find('[aria-labelledby="deploy-title"]')?.textContent ?? "";
type Scope = { querySelector<T extends Element = Element>(selector: string): T | null };
/** The Deploy sheet as it reads at each call (its chunk's loading frame gives way to the panel, so no element is held). */
const deploySheet = (): Scope => ({ querySelector: <T extends Element>(selector: string) => find('[aria-labelledby="deploy-title"]')?.querySelector<T>(selector) ?? null });
async function openDeploy(): Promise<Scope> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root!.render(<DeployAction />));
  act(() => find('[data-testid="header-deploy"]')!.click());
  await waitFor(() => find('[aria-labelledby="deploy-title"]'), "the Deploy sheet");
  return deploySheet();
}
const runsLink = (scope: Scope, name: string) => scope.querySelector<HTMLAnchorElement>(`[data-name="${name}"] [data-testid="deployment-runs"]`);
const DEPLOY_SHEET = '[aria-labelledby="deploy-title"]';
const STOP_SHEET = '[aria-labelledby="stop-title"]';
const buttonNamed = (selector: string, label: string) =>
  [...(find(selector)?.querySelectorAll<HTMLButtonElement>("button") ?? [])].find((button) => button.textContent === label);

describe("Agents step 13: serve's Deploy dialog", () => {
  it("under omega serve for a project, shows the deploy command and the project's local deployments, not the self-deploy line", async () => {
    use(null);
    const sheet = await openDeploy();
    const rows = await waitFor(() => sheet.querySelector('[data-testid="deploy-local-deployments"]'), "the dialog's local deployments");
    expect(sheetText()).not.toContain(SELF_DEPLOY);
    expect(sheet.querySelector('[data-testid="deploy-command"]')?.textContent).toBe("omega deploy --local-docker");
    expect([...rows.querySelectorAll('[data-testid="deploy-local-deployment-row"]')].map((row) => row.getAttribute("data-name"))).toEqual(["walk", "quiet", "broken"]);
    expect(rows.querySelector('[data-name="walk"] [data-testid="deployment-state"]')?.textContent).toBe("Live");
    expect(rows.querySelector('[data-name="walk"] [data-testid="deployment-revision"]')?.textContent).toBe("Revision 3");
    expect(context.connection.api.listLocalDeployments).toHaveBeenCalled();
    // The full list, with each deployment's events, stays one click away.
    expect(find('[data-testid="deploy-deployments"]')?.textContent).toBe("Deployments…");
  });

  it("under a deployment's own Studio, keeps the self-deploy line and lists no deployments", async () => {
    use({ name: "walk", revision: 3 });
    const sheet = await openDeploy();
    await waitFor(() => sheetText().includes(SELF_DEPLOY) ? true : null, "the self-deploy line");
    await settle();
    expect(sheet.querySelector('[data-testid="deploy-local-deployments"]')).toBeNull();
    expect(sheet.querySelector('[data-testid="deploy-command"]')).toBeNull();
    expect(context.connection.api.listLocalDeployments).not.toHaveBeenCalled();
  });

  it("says so when the project has no local deployments, with the command that makes one", async () => {
    use(null, []);
    const sheet = await openDeploy();
    const none = await waitFor(() => sheet.querySelector('[data-testid="deploy-local-deployments-none"]'), "the no deployments line");
    expect(none.textContent).toBe("This project has no local deployments.");
    expect(sheet.querySelector('[data-testid="deploy-command"]')?.textContent).toBe("omega deploy --local-docker");
    expect(sheetText()).not.toContain(SELF_DEPLOY);
  });
});

describe("Agents step 12: a deployment's runs from serve's Studio", () => {
  it("links each live deployment to its own Studio's Runs page with its run count, in the Deploy dialog", async () => {
    use(null);
    const sheet = await openDeploy();
    const link = await waitFor(() => runsLink(sheet, "walk"), "walk's runs link");
    expect(link.getAttribute("href")).toBe("http://127.0.0.1:18761/#/runs");
    expect(link.textContent).toBe("2 runs");
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
    expect(runsLink(sheet, "quiet")?.textContent).toBe("1 run");
    // A deployment nothing serves has no runs to open.
    expect(runsLink(sheet, "broken")).toBeNull();
  });

  it("links a live deployment whose count was not read with no number", async () => {
    use(null, [{ ...walk, runCount: undefined }]);
    const sheet = await openDeploy();
    const link = await waitFor(() => runsLink(sheet, "walk"), "walk's runs link");
    expect(link.getAttribute("href")).toBe("http://127.0.0.1:18761/#/runs");
    expect(link.textContent).toBe("Runs");
  });

  it("carries the same link on the Deployments sheet's rows", async () => {
    use(null);
    await openDeploy();
    act(() => find('[data-testid="deploy-deployments"]')!.click());
    const list = await waitFor(() => find('[data-testid="deployments-sheet"] [data-testid="deployments-list"]'), "the Deployments sheet's list");
    const link = await waitFor(() => runsLink(list, "walk"), "the sheet's runs link");
    expect(link.getAttribute("href")).toBe("http://127.0.0.1:18761/#/runs");
    expect(link.textContent).toBe("2 runs");
    expect(runsLink(list, "broken")).toBeNull();
  });
});

describe("project serve stop wording and stopped local deployment start hint", () => {
  it("names this omega serve server in the stop controls and shows the CLI start command on stopped rows only", async () => {
    use(null, [{ ...walk, status: "stopped", runCount: undefined }, { ...quiet, runCount: 1 }]);
    const sheet = await openDeploy();
    const rows = await waitFor(() => sheet.querySelector('[data-testid="deploy-local-deployments"]'), "the dialog's local deployments");
    const walkRow = rows.querySelector('[data-name="walk"]')!;
    expect(walkRow.querySelector('[data-testid="deployment-state"]')?.textContent).toBe("Stopped");
    const hint = walkRow.querySelector('[data-testid="deployment-start-hint"]');
    expect(hint?.textContent).toContain("omega deploy start --local-docker --name walk");
    expect(hint?.textContent).toBe("Studio does not start it: run omega deploy start --local-docker --name walk in the project folder.");
    expect(hint?.querySelector("code")?.textContent).toBe("omega deploy start --local-docker --name walk");
    // A live row carries no start hint.
    expect(rows.querySelector('[data-name="quiet"] [data-testid="deployment-start-hint"]')).toBeNull();

    const stopButton = await waitFor(() => buttonNamed(DEPLOY_SHEET, "Stop this server"), "Stop this server");
    expect(sheetText()).not.toContain("This deployment is accepting new runs.");
    expect(sheetText()).toContain("This omega serve server is accepting new runs. Stop and Resume here act on this server, not on the project's local deployments.");
    expect(buttonNamed(DEPLOY_SHEET, "Stop deployment")).toBeUndefined();

    act(() => stopButton.click());
    const confirmButton = await waitFor(() => buttonNamed(DEPLOY_SHEET, "Stop server"), "Stop server");
    expect(sheetText()).toContain("Stop this omega serve server? It refuses new runs while it is stopped. Runs already in progress keep going.");
    expect(buttonNamed(DEPLOY_SHEET, "Keep it running")).toBeDefined();

    context.connection.api.stopDeployment.mockResolvedValue({ stopped: STOPPED });
    context.connection.api.getDeploymentStop.mockResolvedValue({ stopped: STOPPED });
    act(() => confirmButton.click());
    const resumeButton = await waitFor(() => buttonNamed(DEPLOY_SHEET, "Resume this server"), "Resume this server");
    expect(sheetText()).toContain("This omega serve server is stopped. New runs are refused while it is stopped.");
    expect(sheetText()).toContain("Stopped. New runs are refused while this server is stopped.");
    expect(buttonNamed(DEPLOY_SHEET, "Resume deployment")).toBeUndefined();

    context.connection.api.resumeDeployment.mockResolvedValue({ stopped: null });
    context.connection.api.getDeploymentStop.mockResolvedValue({ stopped: null });
    act(() => resumeButton.click());
    await waitFor(() => buttonNamed(DEPLOY_SHEET, "Stop this server"), "Stop this server after resume");
    expect(sheetText()).toContain("Resumed. This server accepts new runs again.");
    expect(sheetText()).toContain("This omega serve server is accepting new runs.");
  });

  it("shows the start hint on a stopped row with stoppedBy and names this server on stop and resume failures", async () => {
    const runtimeStopped = {
      ...walk, status: "stopped", runCount: undefined,
      stoppedBy: { actor: "token", actorDisplayName: "the deployment token (Studio or the API)" }
    };
    use(null, [runtimeStopped]);
    const sheet = await openDeploy();
    const rows = await waitFor(() => sheet.querySelector('[data-testid="deploy-local-deployments"]'), "the dialog's local deployments");
    const walkRow = rows.querySelector('[data-name="walk"]')!;
    expect(runsLink(sheet, "walk")).not.toBeNull();
    expect(walkRow.querySelector('[data-testid="deployment-start-hint"]')?.textContent)
      .toBe("Resume it in its own Studio, or run omega deploy start --local-docker --name walk --yes in the project folder.");

    context.connection.api.stopDeployment.mockRejectedValueOnce(new StudioClientError(500, "internal", "Disk full."));
    const stopFirst = await waitFor(() => buttonNamed(DEPLOY_SHEET, "Stop this server"), "Stop this server");
    act(() => stopFirst.click());
    const confirmFirst = await waitFor(() => buttonNamed(DEPLOY_SHEET, "Stop server"), "Stop server");
    act(() => confirmFirst.click());
    await waitFor(() => sheet.querySelector('[role="alert"]')?.textContent === "Could not stop this server: Disk full." ? true : null, "stop client error");

    context.connection.api.stopDeployment.mockRejectedValueOnce(new Error("offline"));
    const stopRetry = await waitFor(() => buttonNamed(DEPLOY_SHEET, "Stop this server"), "Stop this server retry");
    act(() => stopRetry.click());
    const confirmRetry = await waitFor(() => buttonNamed(DEPLOY_SHEET, "Stop server"), "Stop server retry");
    act(() => confirmRetry.click());
    await waitFor(() => sheet.querySelector('[role="alert"]')?.textContent === "Could not stop this server. Check the connection and try again." ? true : null, "stop fallback error");

    act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined;
    use(null, [runtimeStopped]);
    context.connection.api.getDeploymentStop.mockResolvedValue({ stopped: STOPPED });
    const stoppedSheet = await openDeploy();
    context.connection.api.resumeDeployment.mockRejectedValueOnce(new StudioClientError(500, "internal", "Busy."));
    const resumeFirst = await waitFor(() => buttonNamed(DEPLOY_SHEET, "Resume this server"), "Resume this server");
    act(() => resumeFirst.click());
    await waitFor(() => stoppedSheet.querySelector('[role="alert"]')?.textContent === "Could not resume this server: Busy." ? true : null, "resume client error");

    context.connection.api.resumeDeployment.mockRejectedValueOnce(new Error("offline"));
    const resumeRetry = await waitFor(() => buttonNamed(DEPLOY_SHEET, "Resume this server"), "Resume this server retry");
    act(() => resumeRetry.click());
    await waitFor(() => stoppedSheet.querySelector('[role="alert"]')?.textContent === "Could not resume this server. Check the connection and try again." ? true : null, "resume fallback error");
  });

  it("titles StopPanel as Stop or resume this server under project serve and shows the serve stop controls", async () => {
    use(null);
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    act(() => root!.render(<StopPanel close={() => undefined} />));
    const dialog = await waitFor(() => find(STOP_SHEET), "the Stop sheet");
    const stopButton = await waitFor(() => buttonNamed(STOP_SHEET, "Stop this server"), "Stop this server");
    expect(dialog.querySelector("#stop-title")?.textContent).toBe("Stop or resume this server");
    expect(dialog.textContent).toContain("This omega serve server is accepting new runs. Stop and Resume here act on this server, not on the project's local deployments.");
    expect(dialog.textContent).not.toContain("This deployment is accepting new runs.");
    expect(stopButton.textContent).toBe("Stop this server");
    expect(buttonNamed(STOP_SHEET, "Stop deployment")).toBeUndefined();
  });
});
