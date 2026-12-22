// The full-screen chat ends its background shell jobs through their own tables when it closes. The sweep over the chat's
// child processes cannot do that for a job in a container, which is no child process of the chat.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryDurableRunStore, InMemoryMemoryStore } from "@omega/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createLiveTuiController } from "./live-controller.js";
import type { ChatShellJobs } from "./session-shell-jobs.js";
import { collector, createGitTestWorkspace } from "./settle-fixture.test-helper.js";

const closing = vi.hoisted(() => ({ calls: 0, finish: () => {} }));
vi.mock("./session-shell-jobs.js", async (load) => {
  const real = await load<{ createChatShellJobs(): ChatShellJobs }>();
  return {
    ...real,
    createChatShellJobs: (): ChatShellJobs => ({
      ...real.createChatShellJobs(),
      close: () => {
        closing.calls += 1;
        return new Promise<void>((resolve) => {
          closing.finish = resolve;
        });
      },
    }),
  };
});

let workspace = "",
  home = "";
beforeEach(async () => {
  closing.calls = 0;
  workspace = await createGitTestWorkspace("omega-chat-jobs-close-");
  home = await mkdtemp(path.join(tmpdir(), "omega-chat-jobs-close-home-"));
  vi.stubEnv("OMEGA_HOME", home);
  vi.stubEnv("OMEGA_BRAIN_DIR", path.join(home, "brain"));
});
afterEach(async () => {
  closing.finish();
  vi.unstubAllEnvs();
  for (const dir of [workspace, home])
    await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
});

it("stop closes the tables, and shutdown waits for them", async () => {
  const controller = createLiveTuiController({
    io: {
      provider: { id: "jobs-close", supports: ["text"], generate: async () => ({ content: "ok" }) },
      memory: new InMemoryMemoryStore(),
      sessionStore: new InMemoryDurableRunStore(),
      workspace,
    },
    args: ["--model", "fixture", "--no-society-auto"],
    workspaceRoot: workspace,
  });
  await controller.start(collector().handlers);
  controller.stop();
  expect(closing.calls).toBe(1);
  let done = false;
  const shutdown = controller.shutdown!().then(() => {
    done = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  expect(done).toBe(false);
  closing.finish();
  await shutdown;
}, 60_000);
