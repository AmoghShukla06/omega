import { mkdtempSync, rmSync } from "node:fs";
import { connect } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OmegaConnectStore } from "../../connect/store.js";
import type { PendingLoginInfo } from "./pending-login.js";
import type { TuiEventHandlers, TuiMessage } from "./types.js";

/**
 * The owner's report: a browser login (ChatGPT, Copilot, xAI, …) held the TUI's login slot for up to five
 * minutes with no status and no way out, and a second /login was refused with "already waiting".
 *
 * These drive the live controller's REAL browser flow (`loginViaOAuth` → `runOAuthLogin`, a real loopback
 * listener) for OpenRouter, whose callback port the OS assigns. Only the browser is replaced: the stand-in
 * records the address and opens nothing, and no callback ever arrives, so no request leaves the machine.
 */

const opened: string[] = [];
let callbackTimeoutMs: number | undefined;
vi.mock("../../auth-command.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../auth-command.js")>();
  return {
    ...actual,
    loginViaOAuth: (
      store: Parameters<typeof actual.loginViaOAuth>[0],
      vendor: Parameters<typeof actual.loginViaOAuth>[1],
      io: Parameters<typeof actual.loginViaOAuth>[2],
      options: Parameters<typeof actual.loginViaOAuth>[3],
    ) =>
      actual.loginViaOAuth(
        store,
        vendor,
        {
          ...io,
          openBrowser: (url: string) => {
            opened.push(url);
          },
        },
        {
          ...options,
          ...(callbackTimeoutMs !== undefined ? { timeoutMs: callbackTimeoutMs } : {}),
        },
      ),
  };
});

const { createLiveTuiController } = await import("./live-controller.js");

function handlers(messages: TuiMessage[]): TuiEventHandlers {
  return {
    onMessage: (m) => messages.push(m),
    onStreamDelta: () => {},
    onStreamEnd: () => {},
    onTool: () => {},
    onThinking: () => {},
    onStatus: () => {},
    onApproval: () => {},
    onModelOptions: () => {},
    onSocietyTree: () => {},
    onExit: () => {},
  };
}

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

/** The loopback port OpenRouter's authorize address calls back to. */
function callbackPort(authorizeUrl: string): number {
  const callback = new URL(new URL(authorizeUrl).searchParams.get("callback_url")!);
  expect(callback.hostname).toBe("127.0.0.1");
  return Number(callback.port);
}

const roots: string[] = [];
afterEach(() => {
  opened.length = 0;
  callbackTimeoutMs = undefined;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function startController(extraEnv: NodeJS.ProcessEnv = {}) {
  const workspaceRoot = mkdtempSync(path.join(os.tmpdir(), "omega-tui-oauth-cancel-"));
  roots.push(workspaceRoot);
  // A desktop environment (no SSH, CI or container markers): the browser flow, not the device flow.
  const env = { OMEGA_HOME: path.join(workspaceRoot, ".home"), ...extraEnv } as NodeJS.ProcessEnv;
  const controller = createLiveTuiController({
    args: ["--model", "echo"],
    workspaceRoot,
    io: { env },
  });
  const messages: TuiMessage[] = [];
  await controller.start(handlers(messages));
  return { controller, messages, env };
}

describe("live TUI browser login: visible, cancellable, and honest about a timeout", () => {
  it("reports the waiting step, and cancel closes the callback listener, frees the slot and stores nothing", async () => {
    const { controller, messages } = await startController();
    const waiting: PendingLoginInfo[] = [];
    const first = controller.loginOAuth!("openrouter", {
      confirmTerms: async () => true,
      onWaiting: (info) => {
        waiting.push(info);
      },
    });
    await vi.waitFor(() => expect(opened).toHaveLength(1));
    expect(waiting).toEqual([{ vendor: "openrouter", label: "OpenRouter", flow: "browser" }]);
    const port = callbackPort(opened[0]!);
    expect(await listening(port)).toBe(true);

    // While it waits, a second login is refused with the way out named.
    const second = await controller.loginOAuth!("openrouter");
    expect(second).toMatchObject({ ok: false, reason: expect.stringContaining("/login cancel") });

    expect(controller.cancelOAuthLogin!()).toEqual({ cancelled: true, vendor: "openrouter" });
    const result = await first;
    expect(result).toEqual({
      ok: false,
      cancelled: true,
      reason:
        "OpenRouter browser login cancelled — closed the sign-in listener; nothing was stored.",
    });
    await vi.waitFor(async () => expect(await listening(port)).toBe(false));
    // The flow's own "Login cancelled" / "OAuth login failed" lines are not relayed: the TUI says it once.
    expect(messages.map((m) => m.text).join("\n")).not.toMatch(
      /Login cancelled; nothing was stored|OAuth login failed/,
    );
    // Nothing is waiting any more, and the slot is free for the next login.
    expect(controller.cancelOAuthLogin!()).toEqual({ cancelled: false });
    const third = controller.loginOAuth!("openrouter", { confirmTerms: async () => true });
    await vi.waitFor(() => expect(opened).toHaveLength(2));
    controller.cancelOAuthLogin!();
    expect(await third).toMatchObject({ ok: false, cancelled: true });
    controller.stop();
  }, 30_000);

  it("a callback that never comes ends as timedOut with one line saying so; the slot is freed", async () => {
    callbackTimeoutMs = 60;
    const { controller, messages } = await startController();
    const result = await controller.loginOAuth!("openrouter", { confirmTerms: async () => true });
    expect(result).toMatchObject({ ok: false, timedOut: true });
    expect(result.reason).toMatch(
      /^OpenRouter browser login timed out after 5:00 — the browser never called back; nothing was stored\.$/,
    );
    expect(messages.map((m) => m.text).join("\n")).not.toContain("OAuth login failed");
    expect(controller.cancelOAuthLogin!()).toEqual({ cancelled: false });
    controller.stop();
  }, 30_000);

  it("a Claude Pro/Max login on a desktop is the native browser OAuth login: it shows its waiting step and cancels cleanly", async () => {
    const { controller, env } = await startController();
    const waiting: PendingLoginInfo[] = [];
    const pending = controller.loginOAuth!("anthropic", {
      confirmTerms: async () => true,
      onWaiting: (info) => {
        waiting.push(info);
      },
    });
    await vi.waitFor(() => expect(opened).toHaveLength(1));
    expect(new URL(opened[0]!).hostname).toBe("claude.ai");
    expect(waiting).toEqual([expect.objectContaining({ vendor: "anthropic", flow: "browser" })]);
    expect(controller.cancelOAuthLogin!()).toMatchObject({ cancelled: true, vendor: "anthropic" });
    expect(await pending).toMatchObject({ ok: false, cancelled: true });
    expect((await new OmegaConnectStore({ env }).load()).credentials.anthropic).toBeUndefined();
    controller.stop();
  }, 30_000);

  it("over SSH a Claude Pro/Max login is refused at once too: no waiting status", async () => {
    const { controller } = await startController({ SSH_CONNECTION: "10.0.0.1 22 10.0.0.2 22" });
    const waiting: PendingLoginInfo[] = [];
    const result = await controller.loginOAuth!("anthropic", {
      confirmTerms: async () => true,
      onWaiting: (info) => {
        waiting.push(info);
      },
    });
    expect(result.ok).toBe(false);
    expect(result.cancelled).toBeUndefined();
    expect(result.timedOut).toBeUndefined();
    expect(waiting).toEqual([]);
    expect(opened).toEqual([]);
    expect(controller.cancelOAuthLogin!()).toEqual({ cancelled: false });
    controller.stop();
  }, 30_000);

  it("never shows a waiting status for a vendor with no browser login (an API-key-only provider), even with terms on file", async () => {
    const { controller, env } = await startController();
    // An acknowledgement left on file makes the controller proceed before the flow refuses the vendor.
    await new OmegaConnectStore({ env }).acknowledgeTos(new Date(0).toISOString(), "deepseek");
    const waiting: PendingLoginInfo[] = [];
    const result = await controller.loginOAuth!("deepseek", {
      confirmTerms: async () => true,
      onWaiting: (info) => {
        waiting.push(info);
      },
    });
    expect(result.ok).toBe(false);
    expect(waiting).toEqual([]);
    expect(opened).toEqual([]);
    expect(controller.cancelOAuthLogin!()).toEqual({ cancelled: false });
    controller.stop();
  }, 30_000);
});
