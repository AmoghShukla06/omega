import { afterEach, describe, expect, it } from "vitest";
import { PendingLoginLine } from "./components/PendingLoginLine.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import {
  oauthLoginCanWait,
  oauthLoginWaitInfo,
  OAUTH_BROWSER_LOGIN_TIMEOUT_MS,
} from "./oauth-login-wait.js";
import {
  NO_PENDING_LOGIN_LINE,
  formatLoginCancelledLine,
  formatLoginClock,
  formatLoginTimedOutLine,
  formatPendingLoginStatus,
  isLoginCancelRequest,
  type PendingLoginView,
} from "./pending-login.js";
import { defaultTuiTheme } from "./theme.js";

const { render, cleanup } = createTrackedInkRenderer();
afterEach(cleanup);

const CHATGPT: PendingLoginView = {
  id: 1,
  vendor: "openai",
  label: "ChatGPT (OpenAI)",
  flow: "browser",
  startedAtMs: 1_000,
};
const COPILOT: PendingLoginView = {
  id: 2,
  vendor: "github-copilot",
  label: "GitHub Copilot",
  flow: "device",
  startedAtMs: 1_000,
};

describe("the waiting-login status line", () => {
  it("says what is waiting, for how long, and the key that stops it", () => {
    expect(formatPendingLoginStatus(CHATGPT, 43_000, true)).toBe(
      "waiting for ChatGPT (OpenAI) browser login · 0:42 · esc cancel",
    );
    expect(formatPendingLoginStatus(COPILOT, 1_000 + 61_000, true)).toBe(
      "waiting for GitHub Copilot device sign-in · 1:01 · esc cancel",
    );
  });

  it("names /login cancel when Esc does not reach it (vim mode keeps idle Esc for the composer)", () => {
    expect(formatPendingLoginStatus(CHATGPT, 1_000, false)).toBe(
      "waiting for ChatGPT (OpenAI) browser login · 0:00 · /login cancel",
    );
  });

  it("the clock is m:ss and never negative", () => {
    expect(formatLoginClock(0)).toBe("0:00");
    expect(formatLoginClock(-5)).toBe("0:00");
    expect(formatLoginClock(Number.NaN)).toBe("0:00");
    expect(formatLoginClock(59_999)).toBe("0:59");
    expect(formatLoginClock(300_000)).toBe("5:00");
    expect(formatLoginClock(61 * 60_000)).toBe("61:00");
  });

  it("renders as one line above the status bar, and its clock moves", async () => {
    let now = 1_000;
    const { lastFrame, rerender } = render(
      <PendingLoginLine theme={defaultTuiTheme} view={CHATGPT} escCancels now={() => now} />,
    );
    expect(lastFrame()).toContain(
      "◌ waiting for ChatGPT (OpenAI) browser login · 0:00 · esc cancel",
    );
    now = 43_000;
    rerender(
      <PendingLoginLine
        theme={defaultTuiTheme}
        view={{ ...CHATGPT }}
        escCancels
        now={() => now}
        motion="full"
      />,
    );
    await expect
      .poll(() => lastFrame(), { timeout: 3_000 })
      .toContain("◌ waiting for ChatGPT (OpenAI) browser login · 0:42 · esc cancel");
  });
});

describe("the lines a stopped login leaves", () => {
  it("a cancel says what stopped and that nothing was stored", () => {
    expect(formatLoginCancelledLine(CHATGPT)).toBe(
      "ChatGPT (OpenAI) browser login cancelled — closed the sign-in listener; nothing was stored.",
    );
    expect(formatLoginCancelledLine(COPILOT)).toBe(
      "GitHub Copilot device sign-in cancelled — stopped waiting for the code; nothing was stored.",
    );
  });

  it("a timeout says how long it waited and why it gave up", () => {
    expect(formatLoginTimedOutLine(CHATGPT, OAUTH_BROWSER_LOGIN_TIMEOUT_MS)).toBe(
      "ChatGPT (OpenAI) browser login timed out after 5:00 — the browser never called back; nothing was stored.",
    );
    expect(formatLoginTimedOutLine(COPILOT)).toBe(
      "GitHub Copilot device sign-in timed out — the device code was not approved in time; nothing was stored.",
    );
  });
});

describe("/login cancel", () => {
  it("cancel, stop and abort stop a waiting login; anything else is a provider name", () => {
    for (const word of ["cancel", " Cancel ", "stop", "abort"])
      expect(isLoginCancelRequest(word), word).toBe(true);
    for (const word of [undefined, "", "openai", "cancel openai", "canceled"])
      expect(isLoginCancelRequest(word), String(word)).toBe(false);
    expect(NO_PENDING_LOGIN_LINE).toBe("no browser login is waiting — nothing to cancel.");
  });
});

describe("which kind of wait a vendor's login is", () => {
  const desktop = { HOME: "/home/dev" } as NodeJS.ProcessEnv;
  it("ChatGPT and OpenRouter wait for a browser callback on a desktop; Copilot and xAI for a device code", () => {
    expect(oauthLoginWaitInfo("openai", desktop)).toEqual({
      vendor: "openai",
      label: "ChatGPT (OpenAI)",
      flow: "browser",
    });
    expect(oauthLoginWaitInfo("openrouter", desktop)).toEqual({
      vendor: "openrouter",
      label: "OpenRouter",
      flow: "browser",
    });
    expect(oauthLoginWaitInfo("github-copilot", desktop)).toMatchObject({
      label: "GitHub Copilot",
      flow: "device",
    });
    expect(oauthLoginWaitInfo("xai", desktop)).toMatchObject({ flow: "device" });
  });

  it("over SSH, ChatGPT falls back to the device flow, as `loginViaOAuth` does", () => {
    expect(
      oauthLoginWaitInfo("openai", { ...desktop, SSH_CONNECTION: "10.0.0.1 22 10.0.0.2 22" }),
    ).toMatchObject({ flow: "device" });
  });

  it("Claude Pro/Max native OAuth is a browser login labelled with the subscription", () => {
    expect(oauthLoginWaitInfo("anthropic", desktop)).toEqual({
      vendor: "anthropic",
      label: "Anthropic Claude Pro/Max",
      flow: "browser",
    });
    expect(oauthLoginCanWait("anthropic", desktop)).toBe(true);
  });

  it("only a browser or device login can wait: never a pasted-code login or an API-key-only provider", () => {
    const ssh = { ...desktop, SSH_CONNECTION: "10.0.0.1 22 10.0.0.2 22" } as NodeJS.ProcessEnv;
    for (const vendor of ["openai", "openrouter", "github-copilot", "xai"] as const)
      expect(oauthLoginCanWait(vendor, desktop), vendor).toBe(true);
    // Over SSH ChatGPT and Copilot still wait (device flow). Claude Pro/Max has no OAuth login at all
    // (it runs through the local Claude Code CLI), so it is refused at once and shows no waiting status.
    expect(oauthLoginCanWait("openai", ssh)).toBe(true);
    expect(oauthLoginCanWait("github-copilot", ssh)).toBe(true);
    expect(oauthLoginCanWait("anthropic", ssh)).toBe(false);
    expect(oauthLoginCanWait("deepseek", desktop)).toBe(false);
  });
});
