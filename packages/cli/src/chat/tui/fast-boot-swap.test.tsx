import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { render as renderToTest } from "ink-testing-library";
import type { ReactElement, ReactNode } from "react";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

/** What the app is given when it replaces the first screen. */
interface AppProps {
  readonly initialDraft?: string;
  readonly initialSubmits?: readonly { readonly text: string }[];
  readonly keysWereTaken?: boolean;
}

const seen = vi.hoisted(() => ({
  screen: undefined as unknown,
  app: undefined as unknown,
  load: () => {},
  atSessionReady: () => {},
}));

vi.mock("ink", async (original) => ({
  ...(await original<typeof import("ink")>()),
  render: (screen: unknown) => {
    seen.screen = screen;
    return { waitUntilExit: async () => {}, unmount: () => {} };
  },
}));
vi.mock("../../chat-command/update-notice.js", () => ({
  maybeShowChatUpdateNotice: async () => {},
}));
vi.mock("./load-app.js", async (original) => ({
  ...(await original<typeof import("./load-app.js")>()),
  loadChatApp: async () => {
    await new Promise<void>((resolve) => {
      seen.load = resolve;
    });
    return {
      prepareChatTuiLaunch: async () => {
        seen.atSessionReady();
        return {
          appProps: {},
          ChatAppComponent: (props: unknown) => {
            seen.app = props;
            return null;
          },
          CrashBoundaryComponent: ({ children }: { readonly children: ReactNode }) => children,
          exitOnCrash: () => {},
          bindUnmount: () => {},
          openTerminalTitle: () => {},
          disposeRejectionHandler: () => {},
          lifecycle: { exitProcess: () => {} },
        };
      },
    };
  },
}));

const { tryRunFastChatTui } = await import("./fast-boot.js");

const settle = (ms = 50) => new Promise((resolve) => setTimeout(resolve, ms));
const home = mkdtempSync(path.join(os.tmpdir(), "omega-fb-swap-"));
const exitCode = process.exitCode;

afterEach(() => {
  process.exitCode = exitCode;
  seen.app = undefined;
  seen.atSessionReady = () => {};
});
afterAll(() => rmSync(home, { recursive: true, force: true }));

async function firstScreen() {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    OMEGA_HOME: path.join(home, ".omega"),
  };
  delete env["OMEGA_MANAGED_SETTINGS_PATH"];
  delete env["OMEGA_MANAGED_POLICY_CACHE_PATH"];
  await tryRunFastChatTui(["--workspace", home], {
    env,
    stdinIsTty: true,
    markOwnsProcess: () => {},
  });
  const screen = renderToTest(seen.screen as ReactElement);
  await settle();
  return screen;
}

describe("what was typed at the first chat screen when the app replaces it", () => {
  it("reaches the app once and in order, and the app is told that keys were taken", async () => {
    const { stdin, unmount } = await firstScreen();
    for (const keys of ["first", "\r", "second", "\r", "not sent yet"]) {
      stdin.write(keys);
      await settle(300); // a key right behind an Enter would make it a line break of a paste
    }
    expect(seen.app).toBeUndefined();
    seen.load();
    await settle();
    const app = seen.app as AppProps;
    expect(app.initialSubmits?.map(({ text }) => text)).toEqual(["first", "second"]);
    expect(app.initialDraft).toBe("not sent yet");
    expect(app.keysWereTaken).toBe(true);
    unmount();
  });

  it("includes a letter that arrived while the session was starting", async () => {
    const { stdin, unmount } = await firstScreen();
    stdin.write("hell");
    // Two rounds of the event loop later, as a key press that waited behind the start is.
    seen.atSessionReady = () => void setImmediate(() => setImmediate(() => stdin.write("o")));
    seen.load();
    await settle();
    expect((seen.app as AppProps).initialDraft).toBe("hello");
    unmount();
  });
});
