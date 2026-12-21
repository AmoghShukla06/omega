// @vitest-environment jsdom
// serve's Deploy dialog list (ServeDeployments) re-reads GET /studio/v1/deployments every DEPLOYMENTS_REREAD_MS
// while the page is visible, so a CLI deploy, stop or resume shows with no click and no loading flash. A failed re-read
// keeps the last rows on screen; a hidden page pauses re-reads and reads once on becoming visible again. Deterministic
// component interactions in jsdom with a stand-in client and fake timers.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioLocalDeployment } from "@omega/studio-protocol/client";
import { DeployPanel } from "./DeployPanels.js";
import * as deploymentsMenu from "../deployments/deployments-menu.js";

vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => context, useOptionalConnection: () => context }));
vi.mock("./useModalFocus.js", () => ({ useModalFocus: vi.fn() }));

const LIVE_WALK: StudioLocalDeployment = {
  name: "walk", source: "local-docker", status: "live", url: "http://127.0.0.1:18761",
  currentRevision: 3, updatedAt: "2026-11-29T09:00:00.000Z", project: "support-desk", runCount: 2
};
const STOPPED_WALK: StudioLocalDeployment = {
  name: "walk", source: "local-docker", status: "stopped", url: "http://127.0.0.1:18761",
  currentRevision: 3, updatedAt: "2026-11-29T09:05:00.000Z", project: "support-desk"
};
const idle = { attempt: 0, version: 0, state: "idle", logs: [], url: null };
const SERVE_LOADING = "Reading this project's local deployments…";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function connectionFor(listImpl: () => Promise<readonly StudioLocalDeployment[]>) {
  const api = {
    send: vi.fn(async () => idle),
    getDeploymentStop: vi.fn(async () => ({ stopped: null })),
    stopDeployment: vi.fn(), resumeDeployment: vi.fn(),
    listLocalDeployments: vi.fn(listImpl),
    getLocalDeployment: vi.fn(async () => LIVE_WALK),
    listLocalDeploymentEvents: vi.fn(async () => ({ events: [], total: 0, nextOffset: null }))
  };
  return {
    api, epoch: 1, gate: { kind: "ready" },
    info: {
      project: { name: "support-desk", source: "manifest", entries: 1, loadErrors: 0 },
      capabilities: [] as string[],
      server: { name: "omega serve", version: "test" },
      deployment: null
    },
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
async function mountDeploy(): Promise<HTMLElement> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => { root!.render(<DeployPanel close={() => undefined} writes={new Set()} />); });
  await flush();
  return host;
}
const sheetText = () => document.querySelector<HTMLElement>('[aria-labelledby="deploy-title"]')?.textContent ?? "";
const walkState = () => document.querySelector<HTMLElement>('[data-testid="deploy-local-deployment-row"][data-name="walk"] [data-testid="deployment-state"]')?.textContent;

describe("ServeDeployments periodic re-read", () => {
  it("re-reads after DEPLOYMENTS_REREAD_MS and shows a stopped row with no click and no loading line", async () => {
    const second = deferred<readonly StudioLocalDeployment[]>();
    let reads = 0;
    use(() => {
      reads += 1;
      return reads === 1 ? Promise.resolve([LIVE_WALK]) : second.promise;
    });
    await mountDeploy();
    expect(context.connection.api.listLocalDeployments).toHaveBeenCalledTimes(1);
    expect(walkState()).toBe("Live");

    await advance(rereadMs());
    expect(context.connection.api.listLocalDeployments).toHaveBeenCalledTimes(2);
    // Rows stay on screen with no loading line while the re-read is in flight.
    expect(walkState()).toBe("Live");
    expect(sheetText()).not.toContain(SERVE_LOADING);

    await act(async () => { second.resolve([STOPPED_WALK]); });
    await flush();
    expect(walkState()).toBe("Stopped");
  });

  it("keeps the last rows when a re-read fails, while a failed first read shows the failed line", async () => {
    let reads = 0;
    use(() => {
      reads += 1;
      return reads === 1 ? Promise.resolve([LIVE_WALK]) : Promise.reject(new Error("offline"));
    });
    await mountDeploy();
    expect(walkState()).toBe("Live");

    await advance(rereadMs());
    expect(context.connection.api.listLocalDeployments).toHaveBeenCalledTimes(2);
    expect(walkState()).toBe("Live");
    expect(sheetText()).not.toContain("The local deployments did not load");

    await act(async () => { root!.unmount(); });
    host?.remove(); root = undefined; host = undefined;
    use(() => Promise.reject(new Error("offline")));
    await mountDeploy();
    expect(sheetText()).toContain("The local deployments did not load. Deployments… reads them again.");
  });

  it("pauses re-reads while hidden and re-reads once when the page becomes visible", async () => {
    let current: readonly StudioLocalDeployment[] = [LIVE_WALK];
    setVisibility("hidden");
    use(async () => current);
    await mountDeploy();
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
      await mountDeploy();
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
    await mountDeploy();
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
});
