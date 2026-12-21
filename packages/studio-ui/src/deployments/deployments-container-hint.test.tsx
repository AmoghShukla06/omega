// @vitest-environment jsdom
// walk depui3 step 8: a local deployment whose container Docker says is gone reads "Status unknown" (GET
// /studio/v1/deployments answers status unknown with container gone), and its row says the container is not running and that a
// redeploy starts it again, in the Deployments sheet and in serve's Deploy sheet. An unknown row whose Docker answer could not be
// read (no container key) reads "Status unknown" with no hint, and a live row has none. Deterministic component interactions in
// jsdom with a stand-in client; not browser evidence (e2e/deployments-container-hint.spec.ts drives a real omega serve).
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DeployAction } from "../app/DeployAction.js";
import { DeploymentsSheet } from "./DeploymentsSheet.js";
import * as deploymentsMenu from "./deployments-menu.js";

vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => context, useOptionalConnection: () => context }));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: vi.fn() }));

const HINT = "The container is not running; redeploy to start it again";
const BASE = { source: "local-docker", url: "http://127.0.0.1:18761", currentRevision: 2, updatedAt: "2026-11-29T09:00:00.000Z", project: "support-desk" };
const GONE = { ...BASE, name: "gone", status: "unknown", container: "gone" };
const DARK = { ...BASE, name: "dark", status: "unknown" };
const WALK = { ...BASE, name: "walk", status: "live", runCount: 1 };
const idle = { attempt: 0, version: 0, state: "idle", logs: [], url: null };

function connectionFor() {
  const api = {
    send: vi.fn(async () => idle),
    getDeploymentStop: vi.fn(async () => ({ stopped: null })),
    stopDeployment: vi.fn(), resumeDeployment: vi.fn(),
    listLocalDeployments: vi.fn(async () => [GONE, DARK, WALK]),
    getLocalDeployment: vi.fn(async () => GONE),
    listLocalDeploymentEvents: vi.fn(async () => ({ events: [], total: 0, nextOffset: null }))
  };
  return {
    api, epoch: 1, gate: { kind: "ready" },
    info: { project: { name: "support-desk", source: "manifest", entries: 1, loadErrors: 0 }, capabilities: [] as string[],
      server: { name: "omega serve", version: "test" }, deployment: null },
    call: <T,>(request: (client: typeof api) => Promise<T>) => request(api),
    subscribe: () => () => undefined, subscribeIdentity: () => () => undefined
  };
}
let context: { connection: ReturnType<typeof connectionFor>; gate: { kind: string }; epoch: number };

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
let host: HTMLElement | undefined;
beforeEach(() => { const connection = connectionFor(); context = { connection, gate: connection.gate, epoch: connection.epoch }; });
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
function render(element: ReactElement): void {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root!.render(element));
}

/** Each row's name, state words and hint (null when the row has none), in order. */
function rowsOf(list: HTMLElement, rowTestId: string): Array<[string | null, string | null, string | null]> {
  return [...list.querySelectorAll<HTMLElement>(`[data-testid="${rowTestId}"]`)].map((row) => [row.getAttribute("data-name"),
    row.querySelector('[data-testid="deployment-state"]')?.textContent ?? null,
    row.querySelector('[data-testid="deployment-container-hint"]')?.textContent ?? null]);
}

const EXPECTED: Array<[string, string, string | null]> = [["gone", "Status unknown", HINT], ["dark", "Status unknown", null], ["walk", "Live", null]];

describe("a deployment whose container is gone", () => {
  it("exports the hint words and tells a gone row from the others", () => {
    expect(deploymentsMenu.DEPLOYMENT_CONTAINER_HINT).toBe(HINT);
    const gone = (deploymentsMenu as unknown as { deploymentContainerGone: (item: object) => boolean }).deploymentContainerGone;
    expect([GONE, DARK, WALK, { ...WALK, container: "gone" }].map((item) => gone(item))).toEqual([true, false, false, false]);
  });

  it("the Deployments sheet shows the hint on the gone row only; both unknown rows read Status unknown", async () => {
    render(<DeploymentsSheet close={() => undefined} />);
    const list = await waitFor(() => find('[data-testid="deployments-list"]'), "the deployments list");
    expect(rowsOf(list, "deployment-row")).toEqual(EXPECTED);
    expect(list.querySelectorAll('[data-testid="deployment-container-hint"]')).toHaveLength(1);
  });

  it("serve's Deploy sheet shows the hint on the gone row only; both unknown rows read Status unknown", async () => {
    render(<DeployAction />);
    act(() => find('[data-testid="header-deploy"]')!.click());
    const list = await waitFor(() => find('[aria-labelledby="deploy-title"] [data-testid="deploy-local-deployments"]'), "the Deploy sheet's local deployments");
    expect(rowsOf(list, "deploy-local-deployment-row")).toEqual(EXPECTED);
    const detail = list.querySelector('[data-name="gone"] .preset-row-detail')!;
    expect(detail.textContent).toBe(`Revision 2 · ${HINT}`);
  });
});
