// @vitest-environment jsdom
// the Deploy sheet's "Deployments…" opens the Deployments sheet (its own lazy chunk, lazy-sheets.tsx), which lists this
// project's local deployments from GET /studio/v1/deployments through StudioClient's listLocalDeployments: each row's name, state,
// revision and loopback URL, and for a stopped one "Stopped by <who> · <reason>" from its newest deployment.stopped event. Opening a
// row lists its events newest first (kind, message, time and "by <actorDisplayName>" when the event names one). Under omega dev the
// routes are absent (404), and the sheet says in one line that omega serve lists deployments. Deterministic component interactions in
// jsdom with a stand-in client; not browser evidence (e2e/deployments-sheet.spec.ts drives a real omega serve in Chromium).
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClientError } from "@omega/studio-protocol/client";
import { DeployAction } from "./DeployAction.js";

vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => context, useOptionalConnection: () => context }));
vi.mock("./useModalFocus.js", () => ({ useModalFocus: vi.fn() }));

const ALPHA = { name: "alpha", source: "local-docker", status: "stopped", url: "http://127.0.0.1:18761", currentRevision: 2, updatedAt: "2026-11-29T11:00:00.000Z", project: "support-desk" };
const BETA = { name: "beta", source: "local-docker", status: "failed", url: null, currentRevision: null, updatedAt: "2026-11-28T12:00:00.000Z", project: "support-desk" };
const ALPHA_EVENTS = {
  events: [
    { at: "2026-11-29T11:00:00.000Z", kind: "deployment.stopped", message: "Deployment stopped at revision 2.", actor: "user:dana", actorDisplayName: "dana (signed in, via Studio or the API)" },
    { at: "2026-11-29T10:00:00.000Z", kind: "deployment.revision_live", message: "Revision 2 went live after revision 1." },
    { at: "2026-11-29T09:00:00.000Z", kind: "deployment.revision_live", message: "Revision 1 went live." }
  ],
  total: 3, nextOffset: null
};
const idle = { attempt: 0, version: 0, state: "idle", logs: [], url: null };

function connectionFor(server: "omega serve" | "omega dev") {
  const missing = () => new StudioClientError(404, "not_found", "Not found");
  const api = {
    send: vi.fn(async () => idle),
    getDeploymentStop: vi.fn(async () => ({ stopped: null })),
    stopDeployment: vi.fn(async () => ({ stopped: null })),
    resumeDeployment: vi.fn(async () => ({ stopped: null })),
    listLocalDeployments: vi.fn(async () => { if (server === "omega dev") throw missing(); return [ALPHA, BETA]; }),
    getLocalDeployment: vi.fn(async () => { throw missing(); }),
    listLocalDeploymentEvents: vi.fn(async (name: string) => {
      if (server === "omega dev") throw missing();
      return name === "alpha" ? ALPHA_EVENTS : { events: [], total: 0, nextOffset: null };
    })
  };
  return {
    api, epoch: 1, gate: { kind: "ready" },
    info: { project: { name: "support-desk", source: "manifest", entries: 1, loadErrors: 0 }, capabilities: ["deploy"], server: { name: server, version: "test" } },
    call: <T,>(request: (client: typeof api) => Promise<T>) => request(api),
    subscribe: () => () => undefined, subscribeIdentity: () => () => undefined
  };
}
let context: { connection: ReturnType<typeof connectionFor>; gate: { kind: string }; epoch: number };
const use = (server: "omega serve" | "omega dev") => {
  const connection = connectionFor(server);
  context = { connection, gate: connection.gate, epoch: connection.epoch };
};

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
let host: HTMLElement | undefined;
beforeEach(() => { use("omega serve"); });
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
async function openDeployments(): Promise<HTMLElement> {
  render();
  act(() => find('[data-testid="header-deploy"]')!.click());
  const entry = await waitFor(() => find('[data-testid="deploy-deployments"]'), "the Deploy sheet's Deployments… button");
  expect(entry.textContent).toBe("Deployments…");
  act(() => entry.click());
  return waitFor(() => find('[data-testid="deployments-sheet"]:not([aria-busy="true"])'), "the Deployments sheet");
}

describe("the Deployments sheet", () => {
  it("is registered with the other lazy sheets (lazy-sheets.tsx)", async () => {
    const sheets = await import("./lazy-sheets.js") as Record<string, unknown>;
    expect(typeof sheets.LazyDeploymentsSheet).toBe("function");
  });

  it("opens from the Deploy sheet as a dialog titled Deployments", async () => {
    const sheet = await openDeployments();
    expect(sheet.getAttribute("role")).toBe("dialog");
    expect(sheet.getAttribute("aria-labelledby")).toBe("deployments-title");
    expect(find("#deployments-title")?.textContent).toBe("Deployments");
  });

  it("lists each local deployment under omega serve: name, state, revision and URL, with the stop's actor on a stopped row", async () => {
    await openDeployments();
    const alpha = await waitFor(() => find('[data-testid="deployment-row"][data-name="alpha"]'), "alpha's row");
    expect(context.connection.api.listLocalDeployments).toHaveBeenCalled();
    expect(alpha.querySelector('[data-testid="deployment-name"]')?.textContent).toBe("alpha");
    expect(alpha.querySelector('[data-testid="deployment-state"]')?.textContent).toBe("Stopped");
    expect(alpha.querySelector('[data-testid="deployment-revision"]')?.textContent).toBe("Revision 2");
    const link = alpha.querySelector<HTMLAnchorElement>('[data-testid="deployment-url"]');
    expect(link?.tagName).toBe("A");
    expect(link?.textContent).toBe("http://127.0.0.1:18761");
    expect(link?.getAttribute("href")).toBe("http://127.0.0.1:18761");
    const stopped = await waitFor(() => alpha.querySelector<HTMLElement>('[data-testid="deployment-stopped"]'), "alpha's stop line");
    expect(stopped.textContent).toBe("Stopped by dana (signed in, via Studio or the API) · omega deploy status --local-docker shows the reason");
    const beta = find('[data-testid="deployment-row"][data-name="beta"]')!;
    expect(beta.querySelector('[data-testid="deployment-state"]')?.textContent).toBe("Failed");
    expect(beta.querySelector('[data-testid="deployment-revision"]')?.textContent).toBe("No current revision");
    expect(beta.querySelector('[data-testid="deployment-url"]')?.tagName).not.toBe("A");
    expect(beta.querySelector('[data-testid="deployment-stopped"]')).toBeNull();
  });

  it("opens one deployment to show its events newest first, with the actor's name when the event has one", async () => {
    await openDeployments();
    const alpha = await waitFor(() => find('[data-testid="deployment-row"][data-name="alpha"]'), "alpha's row");
    act(() => alpha.querySelector<HTMLElement>('[data-testid="deployment-open"]')!.click());
    const list = await waitFor(() => find('[data-testid="deployment-events"]'), "alpha's events");
    expect(context.connection.api.listLocalDeploymentEvents).toHaveBeenCalledWith("alpha", expect.anything());
    const items = [...list.querySelectorAll<HTMLElement>('[data-testid="deployment-event"]')];
    expect(items.map((item) => item.querySelector('[data-testid="deployment-event-kind"]')?.textContent))
      .toEqual(["deployment.stopped", "deployment.revision_live", "deployment.revision_live"]);
    expect(items.map((item) => item.querySelector('[data-testid="deployment-event-message"]')?.textContent))
      .toEqual(["Deployment stopped at revision 2.", "Revision 2 went live after revision 1.", "Revision 1 went live."]);
    expect(items[0]!.querySelector("time")?.getAttribute("datetime")).toBe("2026-11-29T11:00:00.000Z");
    expect(items[0]!.querySelector('[data-testid="deployment-event-by"]')?.textContent).toBe("by dana (signed in, via Studio or the API)");
    expect(items[1]!.querySelector('[data-testid="deployment-event-by"]')).toBeNull();
  });

  it("says in one line that omega serve lists deployments under omega dev, where the routes answer 404", async () => {
    use("omega dev");
    await openDeployments();
    const line = await waitFor(() => find('[data-testid="deployments-serve-only"]'), "the omega serve line");
    expect(line.textContent).toBe("Deployments are listed by omega serve.");
    expect(find('[data-testid="deployment-row"]')).toBeNull();
  });
});
