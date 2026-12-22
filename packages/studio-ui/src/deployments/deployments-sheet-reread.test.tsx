// @vitest-environment jsdom
// the open Deployments sheet re-reads GET /studio/v1/deployments every DEPLOYMENTS_REREAD_MS while the page is
// visible, so a CLI deploy, stop or resume shows with no Refresh click and no loading flash. A failed re-read keeps the
// last rows on screen; a hidden page pauses re-reads and reads once on becoming visible again. Deterministic component
// interactions in jsdom with a stand-in client and fake timers.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClientError, type StudioLocalDeployment, type StudioLocalDeploymentEventPage } from "@omega/studio-protocol/client";
import { DeploymentsSheet } from "./DeploymentsSheet.js";
import * as deploymentsMenu from "./deployments-menu.js";

vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => context, useOptionalConnection: () => context }));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: vi.fn() }));

const LIVE_WALK: StudioLocalDeployment = {
  name: "walk", source: "local-docker", status: "live", url: "http://127.0.0.1:18761",
  currentRevision: 3, updatedAt: "2026-11-29T09:00:00.000Z", project: "support-desk"
};
const STOPPED_WALK: StudioLocalDeployment = {
  ...LIVE_WALK, status: "stopped", updatedAt: "2026-11-29T09:05:00.000Z"
};
const STOPPED_EVENTS: StudioLocalDeploymentEventPage = {
  events: [{
    at: "2026-11-29T09:05:00.000Z", kind: "deployment.stopped",
    message: "Deployment stopped at revision 3.", actor: "cli", actorDisplayName: "this CLI"
  }],
  total: 1, nextOffset: null
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function connectionFor(listImpl: () => Promise<readonly StudioLocalDeployment[]>) {
  const api = {
    listLocalDeployments: vi.fn(listImpl),
    listLocalDeploymentEvents: vi.fn(async () => STOPPED_EVENTS)
  };
  return {
    api, epoch: 1, gate: { kind: "ready" },
    info: { project: { name: "support-desk", source: "manifest", entries: 1, loadErrors: 0 }, capabilities: [] as string[], server: { name: "omega serve", version: "test" } },
    call: <T,>(request: (client: typeof api) => Promise<T>) => request(api),
    subscribe: () => () => undefined, subscribeIdentity: () => () => undefined
  };
}
let context: { connection: ReturnType<typeof connectionFor>; gate: { kind: string }; epoch: number };
const use = (listImpl: () => Promise<readonly StudioLocalDeployment[]>) => {
  const connection = connectionFor(listImpl);
  context = { connection, gate: connection.gate, epoch: connection.epoch };
};

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
let host: HTMLElement | undefined;

function setVisibility(state: "visible" | "hidden"): void {
  Object.defineProperty(document, "visibilityState", { configurable: true, value: state });
}
const rereadMs = (): number => ("DEPLOYMENTS_REREAD_MS" in deploymentsMenu ? deploymentsMenu.DEPLOYMENTS_REREAD_MS : 5_000);

beforeEach(() => {
  setVisibility("visible");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
});
afterEach(async () => {
  if (root !== undefined) await act(async () => { root!.unmount(); });
  host?.remove(); root = undefined; host = undefined;
  setVisibility("visible");
  vi.useRealTimers();
});

async function flush(): Promise<void> {
  for (let tick = 0; tick < 6; tick += 1) await act(async () => { await Promise.resolve(); });
}
async function advance(ms: number): Promise<void> {
  await act(async () => { vi.advanceTimersByTime(ms); });
  await flush();
}
async function mountSheet(): Promise<HTMLElement> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => { root!.render(<DeploymentsSheet close={() => undefined} />); });
  await flush();
  return host;
}
const sheet = () => document.querySelector<HTMLElement>('[data-testid="deployments-sheet"]');
const walkState = () => document.querySelector<HTMLElement>('[data-testid="deployment-row"][data-name="walk"] [data-testid="deployment-state"]')?.textContent;
const walkStopped = () => document.querySelector<HTMLElement>('[data-testid="deployment-row"][data-name="walk"] [data-testid="deployment-stopped"]')?.textContent;

describe("DeploymentsSheet periodic re-read", () => {
  it("exports DEPLOYMENTS_REREAD_MS as 5_000 from deployments-menu", () => {
    expect(deploymentsMenu.DEPLOYMENTS_REREAD_MS).toBe(5_000);
  });

  it("re-reads after DEPLOYMENTS_REREAD_MS and shows a stopped row with no click and no loading line", async () => {
    const second = deferred<readonly StudioLocalDeployment[]>();
    let reads = 0;
    use(() => {
      reads += 1;
      return reads === 1 ? Promise.resolve([LIVE_WALK]) : second.promise;
    });
    await mountSheet();
    expect(context.connection.api.listLocalDeployments).toHaveBeenCalledTimes(1);
    expect(walkState()).toBe("Live");

    await advance(rereadMs());
    expect(context.connection.api.listLocalDeployments).toHaveBeenCalledTimes(2);
    // Rows stay on screen with no loading line while the re-read is in flight.
    expect(walkState()).toBe("Live");
    expect(sheet()?.textContent).not.toContain(deploymentsMenu.DEPLOYMENTS_LOADING);
    expect(sheet()?.getAttribute("aria-busy")).toBe("false");

    await act(async () => { second.resolve([STOPPED_WALK]); });
    await flush();
    expect(walkState()).toBe("Stopped");
    expect(walkStopped()).toBe("Stopped by this CLI · omega deploy status --local-docker shows the reason");
  });

  it("keeps the last rows when a re-read fails, while a failed first read shows the failed line", async () => {
    let reads = 0;
    use(() => {
      reads += 1;
      return reads === 1 ? Promise.resolve([LIVE_WALK]) : Promise.reject(new Error("offline"));
    });
    await mountSheet();
    expect(walkState()).toBe("Live");

    await advance(rereadMs());
    expect(context.connection.api.listLocalDeployments).toHaveBeenCalledTimes(2);
    expect(walkState()).toBe("Live");
    expect(sheet()?.textContent).not.toContain("The deployments did not load");

    await act(async () => { root!.unmount(); });
    host?.remove(); root = undefined; host = undefined;
    use(() => Promise.reject(new Error("offline")));
    await mountSheet();
    expect(sheet()?.textContent).toContain("The deployments did not load: offline");
  });

  it("pauses re-reads while hidden and re-reads once when the page becomes visible", async () => {
    let current: readonly StudioLocalDeployment[] = [LIVE_WALK];
    setVisibility("hidden");
    use(async () => current);
    await mountSheet();
    expect(context.connection.api.listLocalDeployments).toHaveBeenCalledTimes(1);
    expect(walkState()).toBe("Live");

    current = [STOPPED_WALK];
    await advance(rereadMs() * 2);
    expect(context.connection.api.listLocalDeployments).toHaveBeenCalledTimes(1);
    expect(walkState()).toBe("Live");

    setVisibility("visible");
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    await flush();
    expect(context.connection.api.listLocalDeployments).toHaveBeenCalledTimes(2);
    expect(walkState()).toBe("Stopped");

    setVisibility("hidden");
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    await advance(rereadMs() * 2);
    expect(context.connection.api.listLocalDeployments).toHaveBeenCalledTimes(2);

    setVisibility("visible");
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    await flush();
    expect(context.connection.api.listLocalDeployments).toHaveBeenCalledTimes(3);

    await advance(rereadMs());
    expect(context.connection.api.listLocalDeployments).toHaveBeenCalledTimes(4);
  });

  it("clears its interval and visibility listener on unmount", async () => {
    const intervals = vi.spyOn(globalThis, "setInterval");
    const clears = vi.spyOn(globalThis, "clearInterval");
    const added = vi.spyOn(document, "addEventListener");
    const removed = vi.spyOn(document, "removeEventListener");
    try {
      use(async () => [LIVE_WALK]);
      await mountSheet();
      const index = intervals.mock.calls.findIndex((call) => call[1] === rereadMs());
      expect(index).toBeGreaterThanOrEqual(0);
      const timerId: unknown = intervals.mock.results[index]?.value;
      expect(timerId).toBeDefined();
      const listener = added.mock.calls.find(([type]) => type === "visibilitychange")?.[1];
      expect(listener).toBeTypeOf("function");
      expect(clears.mock.calls.map((call) => call[0] as unknown)).not.toContain(timerId);
      expect(removed.mock.calls.some(([type, fn]) => type === "visibilitychange" && fn === listener)).toBe(false);

      await act(async () => { root!.unmount(); });
      host?.remove(); root = undefined; host = undefined;
      expect(clears.mock.calls.map((call) => call[0] as unknown)).toContain(timerId);
      expect(removed.mock.calls.some(([type, fn]) => type === "visibilitychange" && fn === listener)).toBe(true);
    } finally {
      intervals.mockRestore();
      clears.mockRestore();
      added.mockRestore();
      removed.mockRestore();
    }
  });

  it("waits for a slow read across two ticks with no cancellation and no overlapping request", async () => {
    const slow = deferred<readonly StudioLocalDeployment[]>();
    let reads = 0;
    use(() => {
      reads += 1;
      return reads === 1 ? slow.promise : Promise.resolve([STOPPED_WALK]);
    });
    await mountSheet();
    expect(context.connection.api.listLocalDeployments).toHaveBeenCalledTimes(1);

    await advance(rereadMs());
    expect(context.connection.api.listLocalDeployments).toHaveBeenCalledTimes(1);
    await advance(rereadMs());
    expect(context.connection.api.listLocalDeployments).toHaveBeenCalledTimes(1);

    await act(async () => { slow.resolve([LIVE_WALK]); });
    await flush();
    expect(walkState()).toBe("Live");

    await advance(rereadMs());
    expect(context.connection.api.listLocalDeployments).toHaveBeenCalledTimes(2);
    expect(walkState()).toBe("Stopped");
  });

  it("keeps the failed line and Try again button steady on a tick, and shows rows when a tick succeeds", async () => {
    const tickRead = deferred<readonly StudioLocalDeployment[]>();
    const manualRead = deferred<readonly StudioLocalDeployment[]>();
    let reads = 0;
    use(() => {
      reads += 1;
      if (reads === 1) return Promise.reject(new Error("offline"));
      if (reads === 2) return tickRead.promise;
      if (reads === 3) return manualRead.promise;
      return Promise.resolve([LIVE_WALK]);
    });
    await mountSheet();
    expect(context.connection.api.listLocalDeployments).toHaveBeenCalledTimes(1);
    expect(sheet()?.textContent).toContain("The deployments did not load: offline");
    const tryAgain = () => [...(sheet()?.querySelectorAll<HTMLButtonElement>("button") ?? [])].find((button) => button.textContent === "Try again") ?? null;
    const button = tryAgain();
    expect(button).not.toBeNull();

    await advance(rereadMs());
    expect(context.connection.api.listLocalDeployments).toHaveBeenCalledTimes(2);
    expect(sheet()?.textContent).toContain("The deployments did not load: offline");
    expect(sheet()?.textContent).not.toContain(deploymentsMenu.DEPLOYMENTS_LOADING);
    expect(sheet()?.getAttribute("aria-busy")).toBe("false");
    expect(tryAgain()).toBe(button);

    await act(async () => { tickRead.reject(new Error("offline")); });
    await flush();
    expect(sheet()?.textContent).toContain("The deployments did not load: offline");
    expect(tryAgain()).toBe(button);

    await act(async () => { button!.click(); });
    await flush();
    expect(context.connection.api.listLocalDeployments).toHaveBeenCalledTimes(3);
    expect(sheet()?.textContent).toContain(deploymentsMenu.DEPLOYMENTS_LOADING);
    expect(sheet()?.getAttribute("aria-busy")).toBe("true");

    await act(async () => { manualRead.reject(new Error("offline")); });
    await flush();
    expect(sheet()?.textContent).toContain("The deployments did not load: offline");

    await advance(rereadMs());
    expect(context.connection.api.listLocalDeployments).toHaveBeenCalledTimes(4);
    expect(walkState()).toBe("Live");
    expect(sheet()?.textContent).not.toContain("The deployments did not load");
  });

  it("keeps the stop lookups in flight across ticks, so a slow stop reason shows", async () => {
    const events = deferred<StudioLocalDeploymentEventPage>();
    use(() => Promise.resolve([STOPPED_WALK]));
    context.connection.api.listLocalDeploymentEvents.mockImplementation(() => events.promise);
    await mountSheet();
    expect(context.connection.api.listLocalDeployments).toHaveBeenCalledTimes(1);
    expect(context.connection.api.listLocalDeploymentEvents).toHaveBeenCalledTimes(1);

    await advance(rereadMs());
    await advance(rereadMs());
    expect(context.connection.api.listLocalDeployments).toHaveBeenCalledTimes(1);
    expect(context.connection.api.listLocalDeploymentEvents).toHaveBeenCalledTimes(1);

    await act(async () => { events.resolve(STOPPED_EVENTS); });
    await flush();
    expect(walkStopped()).toContain("this CLI");
  });

  it("shows the failed line when a Refresh fails, while a failed tick keeps the rows", async () => {
    let reads = 0;
    use(() => {
      reads += 1;
      if (reads === 1) return Promise.resolve([LIVE_WALK]);
      return Promise.reject(new Error("offline"));
    });
    await mountSheet();
    expect(walkState()).toBe("Live");

    await advance(rereadMs());
    expect(context.connection.api.listLocalDeployments).toHaveBeenCalledTimes(2);
    expect(walkState()).toBe("Live");

    const refresh = document.querySelector<HTMLButtonElement>('[data-testid="deployments-refresh"]');
    expect(refresh).not.toBeNull();
    await act(async () => { refresh!.click(); });
    await flush();
    expect(context.connection.api.listLocalDeployments).toHaveBeenCalledTimes(3);
    expect(sheet()?.textContent).toContain("The deployments did not load: offline");
  });

  it("makes no requests on ticks in the serve-only state", async () => {
    use(() => Promise.reject(new StudioClientError(404, "not_found", "Not found")));
    await mountSheet();
    expect(context.connection.api.listLocalDeployments).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[data-testid="deployments-serve-only"]')?.textContent).toBe(deploymentsMenu.DEPLOYMENTS_SERVE_ONLY);

    await advance(rereadMs());
    await advance(rereadMs());
    expect(context.connection.api.listLocalDeployments).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[data-testid="deployments-serve-only"]')?.textContent).toBe(deploymentsMenu.DEPLOYMENTS_SERVE_ONLY);
  });
});
