import { afterEach, describe, expect, it, vi } from "vitest";
import type { LocalResetSettingsPreview } from "@omega/agent-server";
import { createDeployOutputRedactor } from "./deploy-connection-output.js";
import { resetSettingsRefusal } from "./deploy-local-reset-settings.js";

// the --reset-settings preview lists the settings set with env set that it would drop. A stored value is
// shown only as its name and length, never a byte of it, in a fresh process whose redactor remembers nothing; only a
// value under a named non-secret key is shown, masked whole (registered values included) before it is cut.

// Synthetic values built at run time (never real credentials).
const KEY_VALUE = ["Zq7W", "v3Kx", "9Jm2", "Pt5R", "b8Nc"].join("");
const TOKEN_VALUE = ["Hy4D", "Lm8Q", "Wt2X", "Rc6V", "Jn9B", "Fs1K"].join("");
const ARGS = ["--local-docker", "--name", "sample", "--reset-settings"];

function preview(settings: Record<string, string>): LocalResetSettingsPreview {
  return { kind: "settings", settings: Object.entries(settings), fromRevision: 18, keptLimits: "" };
}

function refusalText(settings: Record<string, string>): string {
  return resetSettingsRefusal(preview(settings), undefined, "sample", ARGS, createDeployOutputRedactor()).message;
}

/** No run of 4 characters of `value` appears in `text`: no byte of the value is shown, whole or cut. */
function expectNoValueBytes(text: string, value: string): void {
  for (let at = 0; at + 4 <= value.length; at += 1) expect(text).not.toContain(value.slice(at, at + 4));
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("--reset-settings preview of stored env set values", () => {
  it("a stored *_KEY or *_TOKEN value, with nothing remembered in this process, prints no byte of the value", () => {
    const text = refusalText({ SERVICE_API_KEY: KEY_VALUE, WEBHOOK_TOKEN: TOKEN_VALUE });
    expectNoValueBytes(text, KEY_VALUE);
    expectNoValueBytes(text, TOKEN_VALUE);
    expect(text.split("\n")[0]).toBe(
      "--reset-settings would drop SERVICE_API_KEY (set, 20 chars) and WEBHOOK_TOKEN (set, 24 chars) (set with env set on revision 18). Nothing was deployed."
    );
  });

  it("a stored value under any name off the non-secret list is shown only as its length", () => {
    const text = refusalText({ FEATURE: KEY_VALUE, A: "1" });
    expectNoValueBytes(text, KEY_VALUE);
    expect(text.split("\n")[0]).toBe(
      "--reset-settings would drop FEATURE (set, 20 chars) and A (set, 1 char) (set with env set on revision 18). Nothing was deployed."
    );
  });

  it("a named non-secret key shows its value, masked whole for registered values before the 40-character cut", () => {
    vi.stubEnv("OME589_SYNTHETIC_API_KEY", KEY_VALUE);
    const text = refusalText({ LOG_LEVEL: "info", NODE_ENV: KEY_VALUE, TZ: `${"z".repeat(36)}${KEY_VALUE}` });
    expectNoValueBytes(text, KEY_VALUE);
    expect(text.split("\n")[0]).toBe(
      `--reset-settings would drop LOG_LEVEL=info, NODE_ENV=[redacted] and TZ=${"z".repeat(36)}[red… (set with env set on revision 18). Nothing was deployed.`
    );
  });
});
