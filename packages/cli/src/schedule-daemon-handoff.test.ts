import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { memorySessionHandoffStore } from "./chat/session-handoff.js";
import { InMemoryScheduledTaskStore } from "./chat/scheduler.js";
import {
  createScheduleDaemon,
  readScheduleDaemonHeartbeat,
  resolveScheduleDaemonHeartbeatPath,
} from "./schedule-daemon.js";

const T0 = 1_750_000_000_000;
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("schedule daemon hosted handoffs", () => {
  it("claims and settles a hosted handoff through the daemon queue seam", async () => {
    const workspaceRoot = mkdtempSync(path.join(tmpdir(), "omega-schedule-hosted-handoff-"));
    roots.push(workspaceRoot);
    const env = {
      ...process.env,
      OMEGA_HOME: mkdtempSync(path.join(tmpdir(), "omega-schedule-home-")),
    };
    roots.push(env.OMEGA_HOME);
    const handoffStore = memorySessionHandoffStore({ env });
    const record = handoffStore.append({
      sessionId: "session-1",
      projectId: "project-1",
      instruction: "fix the parser",
      target: "hosted",
      turns: 1,
      transcriptDigest: "user: fix the parser",
    }).record;
    const fired: string[] = [];
    const daemon = createScheduleDaemon({
      workspaceRoot,
      now: () => T0,
      store: new InMemoryScheduledTaskStore(),
      surfaceAlive: () => false,
      runScheduledPrompt: async () => ({ status: "completed" }),
      handoffStore,
      fireHandoff: async (handoff) => {
        fired.push(handoff.id);
        return {
          status: "completed",
          runId: "hosted-run-1",
          artifact: { runId: "hosted-run-1", patchPath: ".omega/handoff-artifacts/one.patch" },
        };
      },
    });

    const receipt = await daemon.tick();

    expect(fired).toEqual([record.id]);
    expect(receipt.handoff).toMatchObject({ chainOk: true, drained: 1, completed: 1, failed: 0 });
    expect(handoffStore.load().records[0]).toMatchObject({
      status: "completed",
      runId: "hosted-run-1",
    });
  });

  it("leaves daemon-target handoffs pending when only hosted handoffs can run", async () => {
    const workspaceRoot = mkdtempSync(path.join(tmpdir(), "omega-schedule-hosted-handoff-"));
    roots.push(workspaceRoot);
    const env = {
      ...process.env,
      OMEGA_HOME: mkdtempSync(path.join(tmpdir(), "omega-schedule-home-")),
    };
    roots.push(env.OMEGA_HOME);
    const handoffStore = memorySessionHandoffStore({ env });
    handoffStore.append({
      sessionId: "session-1",
      projectId: "project-1",
      instruction: "fix the parser",
      target: "daemon",
      turns: 1,
      transcriptDigest: "user: fix the parser",
    });
    const daemon = createScheduleDaemon({
      workspaceRoot,
      now: () => T0,
      store: new InMemoryScheduledTaskStore(),
      surfaceAlive: () => false,
      runScheduledPrompt: async () => ({ status: "completed" }),
      handoffStore,
    });

    const receipt = await daemon.tick();

    expect(receipt.handoff).toMatchObject({ chainOk: true, drained: 0, failed: 0 });
    expect(handoffStore.load().records[0]).toMatchObject({ status: "pending" });
    expect(
      readScheduleDaemonHeartbeat(resolveScheduleDaemonHeartbeatPath(workspaceRoot))
        ?.handoffTargets,
    ).toEqual(["hosted"]);
  });

  it("keeps draining scheduled prompts while a slow hosted handoff runs", async () => {
    const workspaceRoot = mkdtempSync(path.join(tmpdir(), "omega-schedule-hosted-handoff-"));
    roots.push(workspaceRoot);
    const env = {
      ...process.env,
      OMEGA_HOME: mkdtempSync(path.join(tmpdir(), "omega-schedule-home-")),
    };
    roots.push(env.OMEGA_HOME);
    const handoffStore = memorySessionHandoffStore({ env });
    handoffStore.append({
      sessionId: "session-1",
      projectId: "project-1",
      instruction: "fix the parser",
      target: "hosted",
      turns: 1,
      transcriptDigest: "user: fix the parser",
    });
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let handoffStarted = false;
    let now = T0;
    const store = new InMemoryScheduledTaskStore();
    const daemon = createScheduleDaemon({
      workspaceRoot,
      now: () => now,
      store,
      surfaceAlive: () => false,
      runScheduledPrompt: async () => ({ status: "completed", runId: "scheduled-run" }),
      handoffStore,
      fireHandoff: async () => {
        handoffStarted = true;
        await gate; // a hosted sandbox run can take an hour
        return { status: "completed", runId: "hosted-run-1" };
      },
    });

    const first = daemon.tick();
    await vi.waitFor(() => expect(handoffStarted).toBe(true));
    store.save([
      {
        id: "due",
        prompt: "summarize the inbox",
        trigger: { kind: "once", at: T0 },
        status: "pending",
        createdAt: T0 - 60_000,
        fireCount: 0,
      },
    ]);
    now = T0 + 15_000;
    const second = await daemon.tick();

    expect(second.skippedInFlight).toBe(false);
    expect(second.fired.map((fired) => fired.taskId)).toEqual(["due"]);
    expect(second.handoff).toBeUndefined();
    release!();
    expect((await first).handoff).toMatchObject({ drained: 1, completed: 1 });
  });
});
