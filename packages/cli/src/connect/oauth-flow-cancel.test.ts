import { type AddressInfo, connect, createServer } from "node:net";
import { describe, expect, it } from "vitest";
import {
  OAuthLoginCancelledError,
  isOAuthLoginCancelled,
  runDeviceCodeLogin,
  runOAuthLogin,
} from "./oauth-flow.js";
import type { ConnectOAuthProviderConfig } from "./providers.js";

// A neutral provider for the generic PKCE flow: a dynamic loopback port, no pinned redirect, no request sent.
const TEST_PROVIDER: ConnectOAuthProviderConfig = {
  vendor: "openrouter",
  clientId: "omega-test-client",
  authorizeUrl: "https://auth.example.test/oauth/authorize",
  tokenUrl: "https://auth.example.test/oauth/token",
  deviceAuthorizationUrl: "https://auth.example.test/oauth/device/code",
  verificationUri: "https://auth.example.test/device",
  scopes: ["test:read"],
  confidence: "high",
};

/** Whether something accepts a TCP connection on 127.0.0.1:`port` right now. */
function listening(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: "127.0.0.1", port });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}

/** A loopback port nothing listens on right now, to pin a redirect to (as ChatGPT pins localhost:1455). */
async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

/** The loopback port the authorize URL's redirect names. */
function redirectPort(authorizeUrl: string): number {
  const redirect = new URL(authorizeUrl).searchParams.get("redirect_uri");
  expect(redirect).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);
  return Number(new URL(redirect!).port);
}

describe("cancelling a waiting browser login (the chat TUI's Esc and /login cancel)", () => {
  it("rejects as cancelled and closes the loopback callback listener; nothing is exchanged", async () => {
    const controller = new AbortController();
    let opened: string | undefined;
    let tokenRequests = 0;
    const login = runOAuthLogin({
      provider: TEST_PROVIDER,
      signal: controller.signal,
      openBrowser: (url) => {
        opened = url;
      },
      fetch: (async () => {
        tokenRequests += 1;
        throw new Error("no token request is expected");
      }) as unknown as typeof fetch,
    });
    const settled = login.then(
      () => "resolved",
      (error: unknown) => error,
    );
    await expect.poll(() => opened).toBeDefined();
    const port = redirectPort(opened!);
    expect(await listening(port)).toBe(true);

    controller.abort();
    const outcome = await settled;
    expect(outcome).toBeInstanceOf(OAuthLoginCancelledError);
    expect(isOAuthLoginCancelled(outcome)).toBe(true);
    expect((outcome as Error).message).toBe("login cancelled; nothing was stored.");
    await expect.poll(() => listening(port)).toBe(false);
    expect(tokenRequests).toBe(0);
  });

  it("a pinned callback port is free again at once: a login started right after a cancel binds it", async () => {
    const port = await freePort();
    const pinned: ConnectOAuthProviderConfig = {
      ...TEST_PROVIDER,
      redirectUri: `http://localhost:${port}/auth/callback`,
    };
    for (const attempt of [1, 2]) {
      const controller = new AbortController();
      let opened: string | undefined;
      const settled = runOAuthLogin({
        provider: pinned,
        signal: controller.signal,
        openBrowser: (url) => {
          opened = url;
        },
      }).then(
        () => "resolved",
        (error: unknown) => error,
      );
      await expect
        .poll(() => opened, { message: `login ${attempt} opened the browser` })
        .toBeDefined();
      expect(await listening(port)).toBe(true);
      controller.abort();
      expect(await settled).toBeInstanceOf(OAuthLoginCancelledError);
    }
    await expect.poll(() => listening(port)).toBe(false);
  });

  it("an already-cancelled signal refuses before any listener is bound or browser opened", async () => {
    const controller = new AbortController();
    controller.abort();
    let opened = 0;
    await expect(
      runOAuthLogin({
        provider: TEST_PROVIDER,
        signal: controller.signal,
        openBrowser: () => {
          opened += 1;
        },
      }),
    ).rejects.toBeInstanceOf(OAuthLoginCancelledError);
    expect(opened).toBe(0);
  });

  it("a callback that never comes still times out with status 408 (the TUI's timeout line keys on it)", async () => {
    await expect(
      runOAuthLogin({ provider: TEST_PROVIDER, timeoutMs: 40, openBrowser: () => {} }),
    ).rejects.toMatchObject({
      status: 408,
      message: expect.stringContaining("timed out waiting for the browser callback"),
    });
  });
});

describe("cancelling a waiting device login", () => {
  it("stops polling at once: the wait between polls ends and no further poll is sent", async () => {
    const controller = new AbortController();
    const requests: string[] = [];
    let releaseSleep: (() => void) | undefined;
    const fetchStub = (async (url: string | URL) => {
      requests.push(String(url));
      if (String(url).endsWith("/device/code")) {
        return new Response(
          JSON.stringify({
            device_code: "dev-1",
            user_code: "ABCD-EFGH",
            verification_uri: "https://auth.example.test/device",
            interval: 5,
            expires_in: 900,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ error: "authorization_pending" }), {
        status: 400,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;
    const login = runDeviceCodeLogin({
      provider: TEST_PROVIDER,
      signal: controller.signal,
      fetch: fetchStub,
      // A pause that only ends when the test says so: the cancel must not wait for it.
      sleep: () =>
        new Promise<void>((resolve) => {
          releaseSleep = resolve;
        }),
    });
    const settled = login.then(
      () => "resolved",
      (error: unknown) => error,
    );
    await expect.poll(() => releaseSleep).toBeDefined();
    const pollsBeforeCancel = requests.filter((url) => url.endsWith("/token")).length;
    expect(pollsBeforeCancel).toBe(1);

    controller.abort();
    expect(await settled).toBeInstanceOf(OAuthLoginCancelledError);
    releaseSleep?.();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(requests.filter((url) => url.endsWith("/token")).length).toBe(pollsBeforeCancel);
  });
});
