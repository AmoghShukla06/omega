// @vitest-environment jsdom
// a deployment stopped through its running server (a Studio or token stop, POST /studio/v1/deployment/stop) reads as
// stopped on GET /studio/v1/deployments with who stopped it as `stoppedBy`; the record holds no stop event for it. Its row reads
// "Stopped by <who>" from that actor, not "Live" and not "an unrecorded operator". Deterministic component interactions in jsdom with
// a stand-in client; not browser evidence (e2e/deployments-sheet.spec.ts drives a real omega serve in Chromium).
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClientError } from "@omega/studio-protocol/client";
import { DeployAction } from "./DeployAction.js";

vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => context, useOptionalConnection: () => context }));
vi.mock("./useModalFocus.js", () => ({ useModalFocus: vi.fn() }));

const WALK = { name: "walk", source: "local-docker", status: "stopped", url: "http://127.0.0.1:18761", currentRevision: 1, updatedAt: "2026-11-29T09:00:00.000Z", project: "support-desk",
  stoppedBy: { actor: "token", actorDisplayName: "the deployment token (Studio or the API)" } };
const OTHER = { name: "other", source: "local-docker", status: "stopped", url: "http://127.0.0.1:18762", currentRevision: 3, updatedAt: "2026-11-29T09:30:00.000Z", project: "support-desk",
  stoppedBy: { actor: "other", actorDisplayName: null } };
const BETA = { name: "beta", source: "local-docker", status: "failed", url: null, currentRevision: null, updatedAt: "2026-11-28T12:00:00.000Z", project: "support-desk" };
// The record of a runtime stop holds no deployment.stopped event: the running server's stop state is not in it.
const WALK_EVENTS = {
  events: [{ at: "2026-11-29T09:00:00.000Z", kind: "deployment.revision_live", message: "Revision 1 went live." }],
  total: 1, nextOffset: null
};
const idle = { attempt: 0, version: 0, state: "idle", logs: [], url: null };

function connectionFor(server: "omega serve" | "omega dev") {
  const missing = () => new StudioClientError(404, "not_found", "Not found");
  const api = {
    send: vi.fn(async () => idle),
    getDeploymentStop: vi.fn(async () => ({ stopped: null })),
    stopDeployment: vi.fn(async () => ({ stopped: null })),
    resumeDeployment: vi.fn(async () => ({ stopped: null })),
    listLocalDeployments: vi.fn(async () => { if (server === "omega dev") throw missing(); return [WALK, OTHER, BETA]; }),
    getLocalDeployment: vi.fn(async () => { throw missing(); }),
    listLocalDeploymentEvents: vi.fn(async (name: string) => {
      if (server === "omega dev") throw missing();
      return name === "walk" ? WALK_EVENTS : { events: [], total: 0, nextOffset: null };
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

describe("the Deployments sheet with a runtime stop", () => {
  it("reads a Studio or token stop as Stopped, by the actor the list names", async () => {
    await openDeployments();
    const walk = await waitFor(() => find('[data-testid="deployment-row"][data-name="walk"]'), "walk's row");
    expect(walk.querySelector('[data-testid="deployment-state"]')?.textContent).toBe("Stopped");
    const stopped = await waitFor(() => walk.querySelector<HTMLElement>('[data-testid="deployment-stopped"]'), "walk's stop line");
    expect(stopped.textContent).toBe("Stopped by the deployment token (Studio or the API) · omega deploy status --local-docker shows the reason");
    expect(walk.textContent).not.toContain("Live");
  });

  it("reads free text a stop request sent as other, with no name", async () => {
    await openDeployments();
    const other = await waitFor(() => find('[data-testid="deployment-row"][data-name="other"]'), "other's row");
    expect(other.querySelector('[data-testid="deployment-state"]')?.textContent).toBe("Stopped");
    const stopped = await waitFor(() => other.querySelector<HTMLElement>('[data-testid="deployment-stopped"]'), "other's stop line");
    expect(stopped.textContent).toBe("Stopped by other · omega deploy status --local-docker shows the reason");
  });
});
