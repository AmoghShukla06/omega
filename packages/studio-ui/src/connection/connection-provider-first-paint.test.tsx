// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioInfo } from "@omega/studio-protocol/client";
import { ConnectionProvider } from "./ConnectionProvider.js";
import { StudioConnection } from "./connection.js";
import { ReconnectView } from "./ReconnectView.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const VALID_KEY = "A".repeat(20) + "_-" + "b".repeat(21);
const OK_INFO: StudioInfo = {
  protocol: "studio-protocol/1.0",
  supported: ["1.0"],
  server: { name: "omega dev", version: "1.5.0" },
  project: { name: "demo", source: "manifest", entries: 1, loadErrors: 0 },
  capabilities: ["runs"],
  store: { kind: "memory", location: null, deletesRuns: true },
  tracing: { futureAgi: "off" },
  docs: { openapi: null, html: null },
  limits: { maxBodyBytes: 1024 },
  caller: null,
} as unknown as StudioInfo;

let root: Root | undefined;
let host: HTMLElement | undefined;
let meta: HTMLMetaElement | undefined;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  meta?.remove();
  root = undefined;
  host = undefined;
  meta = undefined;
  vi.unstubAllGlobals();
});

const settle = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

describe("ConnectionProvider first-paint 401 guard", () => {
  it("does not fire an unauthenticated GET /studio/v1/info (401) on first paint when no token is held", async () => {
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL) =>
        new Response(JSON.stringify({ error: { code: "unauthorized", message: "no token" } }), {
          status: 401,
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const connection = new StudioConnection("http://127.0.0.1:4190", undefined);
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);

    await act(async () => {
      root!.render(
        <ConnectionProvider connection={connection}>
          <ReconnectView overlay={false} />
        </ConnectionProvider>,
      );
    });
    await settle();

    const urls = fetchMock.mock.calls.map(([input]) => String(input));
    expect(urls).toEqual(["http://127.0.0.1:4190/health"]);
    expect(urls.some((url) => url.includes("/studio/v1/info"))).toBe(false);
    expect(connection.gate).toEqual({ kind: "no-token", server: "dev" });
    expect(host.querySelector('[data-testid="gate"]')?.getAttribute("data-gate")).toBe("no-token");
    expect(host.querySelector('[data-testid="gate"]')?.getAttribute("data-server")).toBe("dev");
  });

  it("reads serve server kind from public GET /health when studio-serve-token meta is empty and no token is held", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.endsWith("/health")) {
        return new Response(
          JSON.stringify({ status: "ok", worker: "ready", deployment: null, stopped: null }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({ error: { code: "unauthorized", message: "no token" } }),
        {
          status: 401,
        },
      );
    });
    vi.stubGlobal("fetch", fetchMock);
    meta = document.createElement("meta");
    meta.name = "studio-serve-token";
    meta.content = "";
    document.head.append(meta);

    const connection = new StudioConnection("http://127.0.0.1:8080", undefined);
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);

    await act(async () => {
      root!.render(
        <ConnectionProvider connection={connection}>
          <ReconnectView overlay={false} />
        </ConnectionProvider>,
      );
    });
    await settle();

    const urls = fetchMock.mock.calls.map(([input]) => String(input));
    expect(urls).toEqual(["http://127.0.0.1:8080/health"]);
    expect(urls.some((url) => url.includes("/studio/v1/info"))).toBe(false);
    expect(connection.gate).toEqual({ kind: "no-token", server: "serve" });
    expect(host.querySelector('[data-testid="gate"]')?.getAttribute("data-gate")).toBe("no-token");
    expect(host.querySelector('[data-testid="gate"]')?.getAttribute("data-server")).toBe("serve");
    expect(host.querySelector("#gate-title")?.textContent).toBe("Studio needs the server token.");
    expect(host.querySelector<HTMLInputElement>('[data-testid="gate-key"]')?.placeholder).toBe(
      "Paste the access token",
    );
  });

  it("sets serve token gate without a first-paint 401 when studio-serve-token meta is present", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: { code: "unauthorized", message: "no token" } }), {
          status: 401,
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    meta = document.createElement("meta");
    meta.name = "studio-serve-token";
    meta.content = "env";
    document.head.append(meta);

    const connection = new StudioConnection("http://127.0.0.1:8080", undefined);
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);

    await act(async () => {
      root!.render(
        <ConnectionProvider connection={connection}>
          <ReconnectView overlay={false} />
        </ConnectionProvider>,
      );
    });
    await settle();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(connection.gate).toEqual({ kind: "no-token", via: "serve" });
  });

  it("probes GET /studio/v1/info immediately when the connection holds a key and reaches ready", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(OK_INFO), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const connection = new StudioConnection("http://127.0.0.1:4190", VALID_KEY);
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);

    await act(async () => {
      root!.render(
        <ConnectionProvider connection={connection}>
          <ReconnectView overlay={false} />
        </ConnectionProvider>,
      );
    });
    await settle();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(connection.gate.kind).toBe("ready");
  });
});
