import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { InMemoryDurableRunStore, type AgentSpec, type DurableRunStore } from "@omega/core";
import { chatFullscreenIgnoredNotice, chatLaunchError } from "../chat-command/tui-routing.js";
import { resolveLearningEnabled } from "./learning-workflow.js";
import { chatSessionResumeCommand } from "./session-resume-command.js";
import {
  createForkedSession,
  openChatSessionStore,
  persistSessionTitle,
  resolveSessionRecord,
  resolveSessionStorePath,
  restoreSessionTitle,
} from "./session-controls.js";
import { chatSessionStoreV2Root } from "./session-store-v2.js";
import { chatSessionNotSavedNotice, createChatSessionRuntime } from "./session-runtime.js";

const agent: AgentSpec = {
  id: "omega-chat",
  name: "Omega",
  instructions: "chat",
  model: "fixture",
};

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "omega-session-startup-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("chat launch values", () => {
  it("refuses a --workspace that does not exist instead of creating it", () => {
    const missing = path.join(dir, "does-not-exist", "deep");
    const refusal = chatLaunchError(["--workspace", missing], {});
    expect(refusal?.exitCode).toBe(1);
    expect(refusal?.message).toBe(
      `omega chat did not start: --workspace ${missing} does not exist. Create the folder first, or pick an existing one.\n`,
    );
    expect(readdirSync(dir)).toEqual([]);
  });

  it("refuses a --workspace that is a file, and accepts an existing folder", () => {
    const file = path.join(dir, "notes.txt");
    writeFileSync(file, "x");
    expect(chatLaunchError(["--workspace", file], {})?.message).toBe(
      `omega chat did not start: --workspace ${file} is not a folder.\n`,
    );
    expect(chatLaunchError(["--workspace", dir], {})).toBeUndefined();
  });

  it("refuses --learning values other than on or off", () => {
    expect(chatLaunchError(["--learning", "bogus"], {})?.message).toBe(
      'omega chat did not start: --learning takes on or off, not "bogus".\n',
    );
    expect(chatLaunchError(["--learning", "off"], {})).toBeUndefined();
    expect(chatLaunchError(["--learning", "ON"], {})).toBeUndefined();
    expect(resolveLearningEnabled(["--learning", "off"])).toBe(false);
    expect(resolveLearningEnabled(["--learning", "on"])).toBe(true);
  });

  it("says --fullscreen is ignored when chat runs in line mode", () => {
    expect(chatFullscreenIgnoredNotice(["--no-tui", "--fullscreen"])).toContain(
      "--fullscreen is ignored in line mode",
    );
    expect(chatFullscreenIgnoredNotice(["--no-tui"])).toBeUndefined();
  });
});

describe("the exit line's resume command", () => {
  it("names this session and keeps the store location flags", () => {
    expect(chatSessionResumeCommand([], "chat-1")).toBe("omega chat --session chat-1");
    expect(
      chatSessionResumeCommand(
        [
          "--session-store",
          "X/store.json",
          "--memory-store",
          "/m/mem.json",
          "--workspace",
          "my ws",
        ],
        "chat-1",
      ),
    ).toBe(
      "omega chat --session chat-1 --workspace 'my ws' --session-store X/store.json --memory-store /m/mem.json",
    );
  });
});

describe("session records", () => {
  it("writes no record for a session that ends before its first write", async () => {
    const store = openChatSessionStore([], dir, { notify: () => undefined });
    const record = await resolveSessionRecord(store, agent, "chat-empty", "proj");
    expect(record.id).not.toMatch(/^chat-ephemeral-/);
    const recordsDir = path.join(
      chatSessionStoreV2Root(resolveSessionStorePath([], dir)),
      "records",
    );
    expect(readdirSync(recordsDir)).toEqual([]);
    expect(await store.list()).toEqual([]);
    expect((await store.get(record.id))?.id).toBe(record.id);
  });

  it("says upfront when the session store cannot be written", async () => {
    const failing: DurableRunStore = Object.assign(new InMemoryDurableRunStore(), {
      create: async () => {
        throw new Error("EACCES: permission denied, mkdir '.omega'");
      },
    });
    const record = await resolveSessionRecord(failing, agent, "chat-ro", "proj");
    expect(chatSessionNotSavedNotice(record.id)).toBe(
      "▲ This session will not be saved: the session store could not be written (is the folder read-only?).",
    );
    expect(chatSessionNotSavedNotice("durable_run_1")).toBeUndefined();
  });

  it("hands the store's quarantine notice to the caller instead of stderr", async () => {
    const recordsDir = path.join(
      chatSessionStoreV2Root(resolveSessionStorePath([], dir)),
      "records",
    );
    mkdirSync(recordsDir, { recursive: true });
    writeFileSync(
      path.join(recordsDir, "durable_run_broken.json"),
      '{"id": "durable_run_broken", "meta',
    );
    const notices: string[] = [];
    await createChatSessionRuntime({
      args: ["--session", "chat-broken"],
      workspaceRoot: dir,
      io: {},
      agent,
      rsiEnabled: false,
      storeNotify: (line) => notices.push(line),
    });
    expect(notices.join("\n")).toContain("quarantined to durable_run_broken.json.corrupt-");
  });

  it("keeps the session title on /fork", async () => {
    const store = new InMemoryDurableRunStore();
    const base = await resolveSessionRecord(store, agent, "chat-base", "proj");
    await persistSessionTitle(store, base.id, "release notes");
    const fork = await createForkedSession(store, agent, "chat-base", "proj", [], "chat-fork");
    expect(fork.ok).toBe(true);
    expect(restoreSessionTitle((await store.get(fork.durableRunId!))!)).toBe("release notes");
  });
});
