import { existsSync, readdirSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryMemoryStore } from "@omega/core";
import { ChatApp } from "./App.js";
import { createLiveTuiController } from "./live-controller.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import {
  createGitTestWorkspace,
  registerSettleCleanup,
  runSettleCleanups,
} from "./settle-fixture.test-helper.js";
import { resolveSessionStorePath } from "../session-controls.js";
import { ChatSessionStoreV2, chatSessionStoreV2Root } from "../session-store-v2.js";
import type { TuiStatus } from "./types.js";

const { render, cleanup } = createTrackedInkRenderer();
afterEach(async () => {
  cleanup();
  await runSettleCleanups();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
const STATUS: TuiStatus = {
  model: "echo",
  branch: "main",
  sandbox: true,
  turn: 0,
  inputTokens: 0,
  outputTokens: 0,
  costUsd: 0,
  costPriced: false,
  bgTasks: 0,
  busy: false,
  statusLabel: "ready",
};

describe("a TUI session that ends before its first turn", () => {
  it("leaves no session record on disk after /exit", async () => {
    const root = await createGitTestWorkspace("omega-zero-turn-");
    const home = await mkdtemp(path.join(tmpdir(), "omega-zero-turn-home-"));
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("Unexpected fixture network request");
      }),
    );
    const writes: string[] = [];
    const update = ChatSessionStoreV2.prototype.update;
    vi.spyOn(ChatSessionStoreV2.prototype, "update").mockImplementation(async function (
      this: ChatSessionStoreV2,
      ...args: Parameters<ChatSessionStoreV2["update"]>
    ) {
      writes.push(`update ${Object.keys(args[1].metadata ?? {}).join(",") || "(no metadata)"}`);
      return update.apply(this, args);
    });
    const create = ChatSessionStoreV2.prototype.create;
    vi.spyOn(ChatSessionStoreV2.prototype, "create").mockImplementation(async function (
      this: ChatSessionStoreV2,
      ...args: Parameters<ChatSessionStoreV2["create"]>
    ) {
      writes.push("create");
      return create.apply(this, args);
    });
    const controller = createLiveTuiController({
      io: {
        env: {
          HOME: home,
          OMEGA_HOME: home,
          OMEGA_BRAIN_DIR: path.join(home, "brain"),
          OMEGA_MODELS_DEV_REFRESH: "0",
          OMEGA_NO_UPDATE_CHECK: "1",
        },
        memory: new InMemoryMemoryStore(),
        workspace: root,
      },
      args: [
        "--backend",
        "echo",
        "--model",
        "echo",
        "--session",
        "chat-zero-turn",
        "--no-society-auto",
        "--max-retries",
        "0",
      ],
      workspaceRoot: root,
    });
    registerSettleCleanup(async () => {
      await controller.shutdown?.();
      await rm(root, { recursive: true, force: true });
      await rm(home, { recursive: true, force: true });
    });
    const originalStart = controller.start.bind(controller);
    let resolveReady!: () => void;
    let rejectReady!: (error: unknown) => void;
    const ready = new Promise<void>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    controller.start = (handlers) => {
      const started = Promise.resolve().then(() => originalStart(handlers));
      void started.then(resolveReady, rejectReady);
      return started;
    };
    const exited = new Promise<void>((resolve) => {
      const stop = controller.stop.bind(controller);
      controller.stop = () => {
        stop();
        resolve();
      };
    });
    const ui = render(
      <ChatApp
        controller={controller}
        initialStatus={STATUS}
        columns={80}
        detectReusableLogins={() => []}
      />,
    );
    await ready;
    for (const c of "/exit") ui.stdin.write(c);
    ui.stdin.write("\r");
    await exited;
    await controller.shutdown?.();

    const recordsDir = path.join(
      chatSessionStoreV2Root(resolveSessionStorePath([], root)),
      "records",
    );
    const files = existsSync(recordsDir)
      ? readdirSync(recordsDir).filter((name) => name.endsWith(".json"))
      : [];
    expect({ files, writes }).toEqual({ files: [], writes: [] });
  }, 45_000);
});
