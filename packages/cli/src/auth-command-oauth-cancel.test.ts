import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loginViaOAuth, type AuthCommandIo, type OAuthLoginFailure } from "./auth-command.js";
import { OmegaConnectStore } from "./connect/store.js";

/**
 * `loginViaOAuth` with the chat TUI's seams: a cancel signal, a callback deadline, and `onFailure`, which says
 * why a login ended without a credential BEFORE the failure line is written (the TUI shows its own line for a
 * cancel or a timeout). The browser is a stub that records the address; no request leaves the machine: the
 * provider's token endpoint is only reached after a callback, and these callbacks never carry a code.
 */

let home: string;
let store: OmegaConnectStore;

beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "omega-oauth-cancel-"));
  store = new OmegaConnectStore({ dir: home });
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

function io(
  events: string[],
  openBrowser: (url: string) => void | Promise<void> = () => {},
): AuthCommandIo {
  return {
    stdout: {
      write: (text: string) => {
        events.push(`out:${text.trimEnd()}`);
        return true;
      },
    },
    stderr: {
      write: (text: string) => {
        events.push(`err:${text.trimEnd()}`);
        return true;
      },
    },
    // A desktop environment: the browser (PKCE loopback) flow, not the headless one.
    env: { OMEGA_HOME: home } as NodeJS.ProcessEnv,
    openBrowser,
  };
}

describe("loginViaOAuth: cancel, timeout and denial are reported, never stored", () => {
  it("a cancel while the browser login waits returns 1, reports `cancelled`, says nothing was stored, and stores nothing", async () => {
    const events: string[] = [];
    const failures: OAuthLoginFailure[] = [];
    const controller = new AbortController();
    let opened: string | undefined;
    const code = loginViaOAuth(
      store,
      "openrouter",
      io(events, (url) => {
        opened = url;
      }),
      {
        acceptSubscriptionTerms: true,
        signal: controller.signal,
        onFailure: (failure) => {
          failures.push(failure);
          events.push(`failure:${failure.kind}`);
        },
      },
    );
    await expect.poll(() => opened).toBeDefined();
    controller.abort();
    expect(await code).toBe(1);
    expect(failures).toEqual([{ kind: "cancelled" }]);
    expect(events).toContain("out:Login cancelled; nothing was stored.");
    expect(events.join("\n")).not.toContain("OAuth login failed");
    expect((await store.load()).credentials.openrouter).toBeUndefined();
  });

  it("a callback that never comes returns 1 and reports `timeout` before the failure line", async () => {
    const events: string[] = [];
    const code = await loginViaOAuth(store, "openrouter", io(events), {
      acceptSubscriptionTerms: true,
      timeoutMs: 40,
      onFailure: (failure) => {
        events.push(`failure:${failure.kind}`);
      },
    });
    expect(code).toBe(1);
    const failureAt = events.indexOf("failure:timeout");
    const lineAt = events.findIndex((event) =>
      event.startsWith("err:OAuth login failed: timed out waiting for the browser callback"),
    );
    expect(failureAt).toBeGreaterThanOrEqual(0);
    expect(lineAt).toBeGreaterThan(failureAt);
    expect((await store.load()).credentials.openrouter).toBeUndefined();
  });

  it("an `error` callback from the provider is reported as `denied`", async () => {
    const events: string[] = [];
    const code = await loginViaOAuth(
      store,
      "openrouter",
      io(events, async (url) => {
        // OpenRouter names its loopback callback in `callback_url` (state included); answer it with a refusal.
        const callback = new URL(new URL(url).searchParams.get("callback_url")!);
        callback.searchParams.set("error", "access_denied");
        await fetch(callback);
      }),
      {
        acceptSubscriptionTerms: true,
        onFailure: (failure) => {
          events.push(`failure:${failure.kind}`);
        },
      },
    );
    expect(code).toBe(1);
    expect(events).toContain("failure:denied");
  });

  it("an onFailure that throws never changes the outcome", async () => {
    const events: string[] = [];
    const controller = new AbortController();
    controller.abort();
    const code = await loginViaOAuth(store, "openrouter", io(events), {
      acceptSubscriptionTerms: true,
      signal: controller.signal,
      onFailure: () => {
        throw new Error("render failed");
      },
    });
    expect(code).toBe(1);
    expect(events).toContain("out:Login cancelled; nothing was stored.");
  });
});
