import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildTrustCeremony, directoryTrustStorePath } from "../directory-trust.js";
import { ChatApp } from "./App.js";
import { CONSENT_SHORTCUT_ARM_MS } from "./consent-gesture.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import type { ChatTuiController, TuiEventHandlers, TuiStatus } from "./types.js";

// When the chat is busy for a moment, a Ctrl-C and the key next to it arrive in one read.
const CTRL_C = "\u0003";
const UP = "\u001b[A";
const DOWN = "\u001b[B";

const READS_WITH_ENTER = [`\r${CTRL_C}`, `${CTRL_C}\r`, `abc\r${CTRL_C}`, `${CTRL_C}abc\r`];

const { render, cleanup } = createTrackedInkRenderer();
const scratch: string[] = [];
afterEach(() => {
  cleanup();
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function openApp(options: { readonly busy?: boolean; readonly askTrust?: boolean } = {}) {
  const busy = options.busy === true;
  const root = mkdtempSync(path.join(tmpdir(), "omega-one-read-"));
  scratch.push(root);
  const env = { OMEGA_HOME: path.join(root, "omega-home") } as NodeJS.ProcessEnv;
  const status: TuiStatus = {
    model: "fixture",
    sandbox: true,
    turn: 0,
    inputTokens: 0,
    outputTokens: 0,
    costUsd: 0,
    costPriced: false,
    bgTasks: 0,
    busy,
    statusLabel: busy ? "working" : "ready",
  };
  let handlers!: TuiEventHandlers;
  const spies = {
    resolveApproval: vi.fn(async () => {}),
    applyDirectoryTrust: vi.fn((): readonly string[] => []),
    switchModel: vi.fn(async () => ({ ok: true })),
    submit: vi.fn(),
    stop: vi.fn(),
  };
  const controller = {
    start(started: TuiEventHandlers) {
      handlers = started;
      started.onStatus(status);
    },
    interrupt: vi.fn(),
    stop: spies.stop,
    listModelOptions: () => [
      { vendor: "openai", label: "OpenAI", defaultModel: "gpt-4o", configured: true, via: "env" },
    ],
    resolveApproval: spies.resolveApproval,
    applyDirectoryTrust: spies.applyDirectoryTrust,
    switchModel: spies.switchModel,
    submit: spies.submit,
  } as unknown as ChatTuiController;
  const { lastFrame, stdin } = render(
    <ChatApp
      controller={controller}
      initialStatus={status}
      columns={110}
      rows={40}
      env={env}
      workspaceRoot={root}
      detectReusableLogins={() => []}
      {...(options.askTrust === true
        ? { trustCeremony: buildTrustCeremony({ workspaceRoot: root, homeDir: "/home/dev" }) }
        : {})}
    />,
  );
  const shows = (text: string) => vi.waitFor(() => expect(lastFrame() ?? "").toContain(text));
  const press = async (keys: string) => {
    stdin.write(keys);
    await wait(60);
  };
  await wait(100);
  return { env, handlers: () => handlers, spies, shows, press, frame: () => lastFrame() ?? "" };
}

const typeLine = async (app: Awaited<ReturnType<typeof openApp>>, line: string) => {
  await app.press(line);
  await app.shows(line);
  await app.press("\r");
};

describe("a key read together with a Ctrl-C", () => {
  it.each(READS_WITH_ENTER)("does not approve a command (%j)", async (read) => {
    const app = await openApp();
    app.handlers().onApproval({
      id: "ap-1",
      command: "make deploy",
      risk: "high",
      detail: "Deploys.",
      kind: "command",
      requestedAt: new Date().toISOString(),
      allowedDecisions: ["once", "deny"],
    });
    await app.shows("make deploy");
    await wait(CONSENT_SHORTCUT_ARM_MS);
    await app.press(DOWN);
    await app.press(read);
    expect(app.spies.resolveApproval).not.toHaveBeenCalledWith("ap-1", "once");
  });

  it.each(READS_WITH_ENTER)("does not trust a folder (%j)", async (read) => {
    const app = await openApp({ askTrust: true });
    await vi.waitFor(() => expect(app.frame()).toMatch(/trust check/i));
    await wait(CONSENT_SHORTCUT_ARM_MS);
    await app.press(" ");
    await app.press(UP);
    await app.press(read);
    expect(app.spies.applyDirectoryTrust).not.toHaveBeenCalled();
    expect(existsSync(directoryTrustStorePath(app.env))).toBe(false);
  });

  it.each(["\r", "s", "d"].flatMap((key) => [`${key}${CTRL_C}`, `${CTRL_C}${key}`]))(
    "does nothing in the provider list (%j)",
    async (read) => {
      const app = await openApp();
      const keyring = path.join(app.env.OMEGA_HOME!, "auth.json");
      const saved = (provider: string) => ({
        provider,
        label: provider,
        authMethod: "api_key",
        accessToken: `test-token-${provider}`,
        connectedAt: "2026-12-18T00:00:00.000Z",
        updatedAt: "2026-12-18T00:00:00.000Z",
      });
      mkdirSync(app.env.OMEGA_HOME!, { recursive: true });
      writeFileSync(
        keyring,
        JSON.stringify({
          schemaVersion: 2,
          activeProvider: "future-agi",
          providers: { "future-agi": saved("future-agi"), openai: saved("openai") },
        }),
      );
      const before = readFileSync(keyring, "utf8");
      await typeLine(app, "/auth");
      await app.shows("2/7 connected");
      await app.press("j");
      await app.press(read);
      expect(app.spies.switchModel).not.toHaveBeenCalled();
      expect(readFileSync(keyring, "utf8")).toBe(before);
    },
  );

  it.each([false, true])("sends no message (busy: %s)", async (busy) => {
    for (const read of READS_WITH_ENTER) {
      const app = await openApp({ busy });
      await app.press("hello");
      await app.press(read);
      expect(app.spies.submit, JSON.stringify(read)).not.toHaveBeenCalled();
      cleanup();
    }
  });

  it("goes to the draft at the message line, and the Ctrl-C still counts", async () => {
    const app = await openApp({ busy: true });
    await app.press(`hello${CTRL_C}`);
    await app.shows("hello");
    expect(app.spies.stop).not.toHaveBeenCalled();
    await app.press(CTRL_C);
    await vi.waitFor(() => expect(app.spies.stop).toHaveBeenCalled());
  });
});
