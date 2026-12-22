// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioDeploySnapshot } from "@omega/studio-protocol/client";
import { DeployAction } from "./DeployAction.js";
import { deployFailureCategory } from "./DeployPanels.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let context: {
  readonly connection: unknown;
  readonly gate: { readonly kind: "ready" };
  readonly epoch: number;
};
vi.mock("../connection/ConnectionProvider.js", () => ({
  useConnection: () => context,
  useOptionalConnection: () => context,
}));

let root: Root | undefined;
let host: HTMLElement | undefined;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = undefined;
  host = undefined;
});

async function mountWithSnapshot(snapshot: StudioDeploySnapshot): Promise<HTMLElement> {
  const api = {
    send: vi.fn(async (method: string, route: string) => {
      if (method === "GET" && route === "/studio/v1/deploy") return snapshot;
      return {};
    }),
    listLocalDeployments: vi.fn(async () => []),
    entries: vi.fn(async () => ({ entries: [] })),
  };
  const connection = {
    info: {
      server: { name: "omega dev", version: "1.5.0" },
      project: { name: "demo" },
      capabilities: ["deploy"],
      caller: null,
    },
    api,
    gate: { kind: "ready" as const },
    epoch: 1,
    call: <T,>(fn: (client: typeof api) => Promise<T>) => fn(api),
    subscribeIdentity: () => () => undefined,
  };
  context = { connection, gate: { kind: "ready" }, epoch: 1 };
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<DeployAction />));
  await act(async () => {
    host!.querySelector<HTMLButtonElement>('[data-testid="header-deploy"]')!.click();
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  return host;
}

describe("DeployPanels structured fixed failure categories", () => {
  it.each([
    [
      ["Bundling project"],
      "bundle_failed",
      "The deployment did not finish. Failure category: bundle failure.",
    ],
    [
      ["Bundling project", "Building image"],
      "image_build_failed",
      "The deployment did not finish. Failure category: image build failure.",
    ],
    [
      ["Bundling project", "Building image", "Starting deployment"],
      "start_failed",
      "The deployment did not finish. Failure category: startup failure.",
    ],
    [
      ["Bundling project", "Building image", "Starting deployment", "Checking health"],
      "health_check_failed",
      "The deployment did not finish. Failure category: health check failure.",
    ],
    [[], "deploy_failed", "The deployment did not finish. Failure category: deployment failure."],
  ] as const)(
    "maps phase logs %j to category %s without mentioning the omega dev terminal",
    async (logs, expectedCategory, expectedMessage) => {
      expect(deployFailureCategory({ logs })).toMatchObject({
        category: expectedCategory,
        message: expectedMessage,
      });

      const page = await mountWithSnapshot({
        attempt: 1,
        attemptId: "att-fail",
        version: 2,
        state: "failed",
        logs: [...logs],
        url: null,
      });
      const status = page.querySelector('[aria-labelledby="deploy-title"] [role="status"]');
      expect(status).not.toBeNull();
      expect(status!.getAttribute("data-failure-category")).toBe(expectedCategory);
      expect(status!.textContent).toBe(expectedMessage);
      expect(page.textContent).not.toContain("The omega dev terminal says why.");
    },
  );

  it("prefers snapshot.failureReason over the phase fallback when the server reports a structured refusal", async () => {
    const reason = "Cannot deploy: missing lockfile.";
    const page = await mountWithSnapshot({
      attempt: 1,
      attemptId: "att-refused",
      version: 2,
      state: "failed",
      logs: ["Bundling project"],
      url: null,
      failureReason: reason,
    });
    const status = page.querySelector('[aria-labelledby="deploy-title"] [role="status"]');
    expect(status!.textContent).toBe(reason);
    expect(page.textContent).not.toContain("The omega dev terminal says why.");
  });
});
