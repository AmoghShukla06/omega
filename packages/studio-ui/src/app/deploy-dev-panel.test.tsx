// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DeployAction } from "./DeployAction.js";

vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => context, useOptionalConnection: () => context }));
vi.mock("./useModalFocus.js", () => ({ useModalFocus: vi.fn() }));

type DepStatus = "live" | "stopped";
const makeDeployment = (status: DepStatus) => ({
  name: "order-support",
  source: "local-docker" as const,
  status,
  url: "http://127.0.0.1:34973",
  currentRevision: 1,
  updatedAt: "2026-12-10T10:00:00.000Z",
  project: "order-support"
});

function createDevConnection(initialStatus: DepStatus = "live") {
  const state = { status: initialStatus };
  const api = {
    send: vi.fn(async (method: string, route: string) => {
      if (method === "GET" && route === "/studio/v1/deploy") {
        return { attempt: 1, attemptId: "att-1", version: 1, state: "succeeded", logs: [], url: "http://127.0.0.1:34973", target: "local-docker" };
      }
      if (method === "POST" && route === "/studio/v1/deployments/order-support/stop") {
        state.status = "stopped";
        return makeDeployment("stopped");
      }
      if (method === "POST" && route === "/studio/v1/deployments/order-support/resume") {
        state.status = "live";
        return makeDeployment("live");
      }
      throw new Error(`Unexpected request: ${method} ${route}`);
    }),
    listLocalDeployments: vi.fn(async () => [makeDeployment(state.status)]),
    getLocalDeployment: vi.fn(async () => makeDeployment(state.status)),
    listLocalDeploymentEvents: vi.fn(async () => ({ events: [], total: 0, nextOffset: null }))
  };
  return {
    api,
    state,
    epoch: 1,
    gate: { kind: "ready" },
    info: {
      project: { name: "order-support", source: "manifest", entries: 1, loadErrors: 0 },
      capabilities: ["deploy"],
      server: { name: "omega dev", version: "test" }
    },
    call: <T,>(fn: (client: typeof api) => Promise<T>) => fn(api),
    subscribe: () => () => undefined,
    subscribeIdentity: () => () => undefined
  };
}

let context: { connection: ReturnType<typeof createDevConnection>; gate: { kind: string }; epoch: number };
let root: Root | undefined;
let host: HTMLElement | undefined;

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

beforeEach(() => {
  const connection = createDevConnection("live");
  context = { connection, gate: connection.gate, epoch: connection.epoch };
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = undefined;
  host = undefined;
});

function render(): void {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root!.render(<DeployAction />));
}

async function waitFor<T>(read: () => T | null | undefined, label: string): Promise<T> {
  for (let i = 0; i < 200; i += 1) {
    const value = read();
    if (value !== null && value !== undefined) return value;
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
  }
  throw new Error(`Timed out waiting for ${label}`);
}

describe("Studio Deploy panel & Deployments sheet under omega dev (v1.0.1)", () => {
  it("shows local deployment status, stops and resumes from the Deploy panel, and updates Deploy status when stopped", async () => {
    render();
    act(() => document.querySelector<HTMLButtonElement>('[data-testid="header-deploy"]')!.click());
    await waitFor(() => document.querySelector('[data-testid="dev-local-deployment-row"]'), "local deployment row in Deploy panel");

    expect(document.querySelector('[data-testid="dev-local-deployment-row"] [data-testid="deployment-state"]')?.textContent).toBe("Live");
    const stopBtn = await waitFor(() => document.querySelector<HTMLButtonElement>('[data-testid="dev-deployment-stop"]'), "Stop button");

    act(() => stopBtn.click());
    await waitFor(() => document.querySelector<HTMLButtonElement>('[data-testid="dev-deployment-resume"]'), "Resume button after stop");
    expect(context.connection.api.send).toHaveBeenCalledWith("POST", "/studio/v1/deployments/order-support/stop", {});
    expect(document.querySelector('[data-testid="dev-local-deployment-row"] [data-testid="deployment-state"]')?.textContent).toBe("Stopped");
    expect(document.querySelector('[aria-labelledby="deploy-title"]')?.textContent).toContain("Stopped. New runs are refused until you resume it.");

    const resumeBtn = document.querySelector<HTMLButtonElement>('[data-testid="dev-deployment-resume"]')!;
    act(() => resumeBtn.click());
    await waitFor(() => document.querySelector<HTMLButtonElement>('[data-testid="dev-deployment-stop"]'), "Stop button after resume");
    expect(context.connection.api.send).toHaveBeenCalledWith("POST", "/studio/v1/deployments/order-support/resume", {});
    expect(document.querySelector('[data-testid="dev-local-deployment-row"] [data-testid="deployment-state"]')?.textContent).toBe("Live");
  });

  it("lists local deployments and supports Stop/Resume inside the Deployments sheet under omega dev", async () => {
    const connection = createDevConnection("stopped");
    context = { connection, gate: connection.gate, epoch: connection.epoch };

    render();
    act(() => document.querySelector<HTMLButtonElement>('[data-testid="header-deploy"]')!.click());
    const deploymentsBtn = await waitFor(() => document.querySelector<HTMLButtonElement>('[data-testid="deploy-deployments"]'), "Deployments… button");
    act(() => deploymentsBtn.click());

    const sheet = await waitFor(() => document.querySelector('[data-testid="deployments-sheet"]:not([aria-busy="true"])'), "Deployments sheet");
    expect(sheet.textContent).not.toContain("Deployments are listed by omega serve.");
    expect(sheet.querySelector('[data-testid="deployment-row"][data-name="order-support"] [data-testid="deployment-state"]')?.textContent).toBe("Stopped");

    const resumeBtn = await waitFor(() => sheet.querySelector<HTMLButtonElement>('[data-testid="deployment-resume"]'), "Resume button in sheet");
    act(() => resumeBtn.click());
    await waitFor(() => sheet.querySelector<HTMLButtonElement>('[data-testid="deployment-stop"]'), "Stop button in sheet after resume");
    expect(context.connection.api.send).toHaveBeenCalledWith("POST", "/studio/v1/deployments/order-support/resume", {});
  });

  it("reflects stopped/gone state even when the local deployment URL is null, and shows the local Docker secrets notice (/ C1283)", async () => {
    const connection = createDevConnection("stopped");
    connection.api.listLocalDeployments = vi.fn(async () => [{
      ...makeDeployment("stopped"),
      url: null
    } as never]);
    context = { connection, gate: connection.gate, epoch: connection.epoch };

    render();
    act(() => document.querySelector<HTMLButtonElement>('[data-testid="header-deploy"]')!.click());
    await waitFor(() => document.querySelector('[data-testid="dev-local-deployment-row"]'), "local deployment row");

    const dialog = document.querySelector('[aria-labelledby="deploy-title"]')!;
    expect(dialog.textContent).toContain("Stopped. New runs are refused until you resume it.");
    expect(dialog.querySelector('[data-testid="deploy-secrets-note"]')?.textContent).toContain("omega deploy --local-docker --secret");

    // When Docker reports the container is gone (status: "unknown", container: "gone"), do not stick on "Deployed."
    act(() => root?.unmount());
    host?.remove();
    const goneConnection = createDevConnection("live");
    goneConnection.api.listLocalDeployments = vi.fn(async () => [{
      ...makeDeployment("live"),
      status: "unknown",
      url: null,
      container: "gone"
    } as never]);
    context = { connection: goneConnection, gate: goneConnection.gate, epoch: goneConnection.epoch };

    render();
    act(() => document.querySelector<HTMLButtonElement>('[data-testid="header-deploy"]')!.click());
    await waitFor(() => document.querySelector('[data-testid="dev-local-deployment-row"]'), "gone deployment row");
    const goneDialog = document.querySelector('[aria-labelledby="deploy-title"]')!;
    expect(goneDialog.textContent).toContain("Deployment container is not running. Deploy again to start it.");
    expect(goneDialog.textContent).not.toContain(">Deployed.<");
  });

  it("names the project's actual required model key in the pre-deploy secret notice when model-need reports an unrecorded key (AC2/AC3)", async () => {
    const connection = createDevConnection("live");
    const origSend = connection.api.send;
    connection.api.send = vi.fn(async (method: string, route: string) => {
      if (method === "GET" && route === "/studio/v1/entries/agent/model-need") {
        return {
          entryId: "agent",
          model: "openrouter:openai/gpt-4o-mini",
          ready: false,
          provider: { id: "openrouter", name: "OpenRouter", keyLabel: "OpenRouter API key" },
          alternatives: [],
          setupCommand: null
        };
      }
      return origSend(method, route);
    });
    (connection.api as unknown as { listEntries: () => Promise<Array<{ id: string }>> }).listEntries = vi.fn(async () => [{ id: "agent" }]);
    context = { connection, gate: connection.gate, epoch: connection.epoch };

    render();
    act(() => document.querySelector<HTMLButtonElement>('[data-testid="header-deploy"]')!.click());
    await waitFor(
      () => {
        const text = document.querySelector('[data-testid="deploy-secrets-note"]')?.textContent ?? "";
        return text.includes("OPENROUTER_API_KEY") ? text : null;
      },
      "deploy secrets notice naming OPENROUTER_API_KEY"
    );
    const note = document.querySelector('[data-testid="deploy-secrets-note"]')?.textContent ?? "";
    expect(note).toContain("OPENROUTER_API_KEY");
    expect(note).toContain("omega deploy --local-docker --secret OPENROUTER_API_KEY");
    expect(note).not.toContain("VAR_NAME");
  });

  it("shows the structured refusal cause naming the dependency and registry fix when a deploy fails", async () => {
    const connection = createDevConnection("live");
    const origSend = connection.api.send;
    const reason = "Cannot deploy: local-lib is a local-path dependency. Publish local-lib to a reachable registry, update package.json and your lockfile, then deploy again.";
    connection.api.send = vi.fn(async (method: string, route: string) => {
      if (method === "GET" && route === "/studio/v1/deploy") {
        return { attempt: 1, attemptId: "att-1", version: 2, state: "failed", logs: [], url: null, failureReason: reason };
      }
      return origSend(method, route);
    });
    context = { connection, gate: connection.gate, epoch: connection.epoch };

    render();
    act(() => document.querySelector<HTMLButtonElement>('[data-testid="header-deploy"]')!.click());
    const statusText = await waitFor(
      () => {
        const el = document.querySelector('[aria-labelledby="deploy-title"] [role="status"]');
        return el?.textContent?.includes("local-lib") ? el.textContent : null;
      },
      "deploy failure reason naming local-lib"
    );
    expect(statusText).toContain("local-lib");
    expect(statusText).toMatch(/reachable registry/i);
    expect(statusText).not.toContain("The omega dev terminal says why");
  });
});
