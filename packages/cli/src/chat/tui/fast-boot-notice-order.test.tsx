import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const order: string[] = [];

vi.mock("ink", async (importOriginal) => {
  const actual = await importOriginal<typeof import("ink")>();
  return {
    ...actual,
    render: vi.fn(() => {
      order.push("render");
      // "exit" marks the session's end, so a notice held until after the chat exits would land after it.
      return {
        waitUntilExit: async () => {
          order.push("exit");
        },
        unmount: () => {},
      };
    }),
  };
});

vi.mock("../../chat-command/update-notice.js", () => ({
  maybeShowChatUpdateNotice: vi.fn(async () => {
    order.push("default-notice");
  }),
}));

const { tryRunFastChatTui } = await import("./fast-boot.js");

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function isolatedEnv(): NodeJS.ProcessEnv {
  const home = makeTempDir("omega-fb-order-home-");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    OMEGA_HOME: path.join(home, ".omega"),
    OMEGA_NO_UPDATE_CHECK: "1",
  };
  delete env["OMEGA_MANAGED_SETTINGS_PATH"];
  delete env["OMEGA_MANAGED_POLICY_CACHE_PATH"];
  return env;
}

let savedExitCode: typeof process.exitCode;

beforeEach(() => {
  order.length = 0;
  savedExitCode = process.exitCode;
});

afterEach(() => {
  process.exitCode = savedExitCode;
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("fast-boot update notice timing", () => {
  it("starts the default update notice only after render() has painted Frame 0", async () => {
    const workspace = makeTempDir("omega-fb-order-ws-");
    const handled = await tryRunFastChatTui(["--workspace", workspace], {
      env: isolatedEnv(),
      stdinIsTty: true,
      markOwnsProcess: () => {},
    });
    expect(handled).toBe(true);
    expect(order).toEqual(["render", "default-notice", "exit"]);
  });

  it("runs a supplied startUpdateNotice hook before render() and never the default notice", async () => {
    const workspace = makeTempDir("omega-fb-order-ws-");
    const handled = await tryRunFastChatTui(["--workspace", workspace], {
      env: isolatedEnv(),
      stdinIsTty: true,
      markOwnsProcess: () => {},
      startUpdateNotice: () => {
        order.push("hook-notice");
      },
    });
    expect(handled).toBe(true);
    expect(order).toEqual(["hook-notice", "render", "exit"]);
  });
});
