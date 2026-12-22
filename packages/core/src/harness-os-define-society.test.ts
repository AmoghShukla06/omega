// Omega Agent Harness OS - `defineSociety` across a durable reboot.
//
// With a `rootDir`, the society roster and ledger rehydrate on the next boot, and the only SDK path
// back to a handle is calling `defineSociety` again. These tests pin that re-definition REATTACHES
// the rehydrated roster (no duplicate members, processes, or admit events) and that generated work
// ids continue past the ones already on the ledger instead of restarting at `-work-1`.

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { defineHarness } from "./harness-os-sdk.js";
import type { SocietyDefinition } from "./harness-os-sdk.js";

const tmpDirs: string[] = [];
function scratchDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-define-society-"));
  tmpDirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of tmpDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const CREW: SocietyDefinition = {
  name: "crew",
  members: [{ name: "researcher" }, { name: "implementer" }, { name: "critic" }]
};

/** Boot 1: define the crew, complete `crew-work-1`, leave `crew-work-2` open, stop. */
async function bootOnce(rootDir: string): Promise<{ readonly memberIds: readonly string[] }> {
  const boot1 = await defineHarness({ name: "define-society", rootDir, sandbox: "local" }).start();
  const society = boot1.defineSociety(CREW);
  const done = society.assign({ description: "boot-1 task" });
  boot1.os.society("crew").startAssignment(done.workItemId);
  society.complete(done.workItemId, { evidenceRefs: ["e1"] });
  const open = society.assign({ description: "boot-1 open task" });
  expect([done.workItemId, open.workItemId]).toEqual(["crew-work-1", "crew-work-2"]);
  const memberIds = society.roster().map((member) => member.process.id);
  await boot1.stop();
  return { memberIds };
}

describe("defineSociety on a durable rootDir (reboot)", () => {
  it("reattaches the rehydrated roster instead of spawning and admitting every member again", async () => {
    const rootDir = scratchDir();
    const { memberIds } = await bootOnce(rootDir);

    const boot2 = await defineHarness({ name: "define-society", rootDir, sandbox: "local" }).start();
    const society = boot2.defineSociety(CREW);

    const roster = society.roster();
    expect(roster.map((member) => member.role)).toEqual(["researcher", "implementer", "critic"]);
    expect(roster.map((member) => member.process.id)).toEqual(memberIds);
    const admits = society.ledger().filter((event) => event.scheduleAction === "admit");
    expect(admits).toHaveLength(3);
    const processes = boot2.os.processes.listProcesses().filter((record) => record.ref.societyId === "crew");
    expect(processes).toHaveLength(3);
    await boot2.stop();
  });

  it("continues generated work ids past the rehydrated ones (no -work-1 restart)", async () => {
    const rootDir = scratchDir();
    await bootOnce(rootDir);

    const boot2 = await defineHarness({ name: "define-society", rootDir, sandbox: "local" }).start();
    const society = boot2.defineSociety(CREW);

    const next = society.assign({ description: "boot-2 task" });
    expect(next.workItemId).toBe("crew-work-3");
    expect(society.assign({ description: "boot-2 second task" }).workItemId).toBe("crew-work-4");
    await boot2.stop();
  });

  it("takes the capacities of the new definition when the society is defined again", async () => {
    const rootDir = scratchDir();
    await bootOnce(rootDir);

    const boot2 = await defineHarness({ name: "define-society", rootDir, sandbox: "local" }).start();
    const society = boot2.defineSociety({
      name: "crew",
      members: [{ name: "researcher", capacity: 3 }, { name: "implementer" }, { name: "critic", capacity: 2 }]
    });
    expect(society.roster().map((member) => member.capacity)).toEqual([3, 1, 2]);
    await boot2.stop();

    const boot3 = await defineHarness({ name: "define-society", rootDir, sandbox: "local" }).start();
    expect(boot3.defineSociety(CREW).roster().map((member) => member.capacity)).toEqual([1, 1, 1]);
    await boot3.stop();
  });

  it("still admits a member the rehydrated roster does not have", async () => {
    const rootDir = scratchDir();
    const { memberIds } = await bootOnce(rootDir);

    const boot2 = await defineHarness({ name: "define-society", rootDir, sandbox: "local" }).start();
    const society = boot2.defineSociety({ name: "crew", members: [...CREW.members, { name: "packager" }] });

    const roster = society.roster();
    expect(roster.map((member) => member.role)).toEqual(["researcher", "implementer", "critic", "packager"]);
    expect(roster.slice(0, 3).map((member) => member.process.id)).toEqual(memberIds);
    expect(roster.every((member) => member.status === "active")).toBe(true);
    await boot2.stop();
  });

  it("in one session, a second defineSociety reuses the roster and admits a member left in 'starting'", async () => {
    const harness = await defineHarness({ name: "define-society-memory", sandbox: "local" }).start();
    harness.os.society("crew").spawn({ process: { id: "half-admitted", societyId: "crew" }, role: "researcher" });

    const first = harness.defineSociety(CREW);
    const second = harness.defineSociety(CREW);

    expect(second.roster()).toHaveLength(3);
    expect(second.roster().find((member) => member.role === "researcher")).toMatchObject({
      process: { id: "half-admitted" },
      status: "active"
    });
    expect(first.assign({ description: "a" }).workItemId).toBe("crew-work-1");
    expect(second.assign({ description: "b" }).workItemId).toBe("crew-work-2");
    await harness.stop();
  });

  it("prunes completed work from the durable snapshot on disk while preserving work-id continuity across reboots", async () => {
    const rootDir = scratchDir();
    const { societyFiles } = await import("./harness-os/runtime/society-file-paths.js");
    const boot1 = await defineHarness({ name: "define-society-compact", rootDir, sandbox: "local" }).start();
    const crew1 = boot1.defineSociety(CREW);
    const first = crew1.assign({ description: "task-1" });
    const second = crew1.assign({ description: "task-2" });
    boot1.os.society("crew").startAssignment(first.workItemId);
    boot1.os.society("crew").startAssignment(second.workItemId);
    crew1.complete(first.workItemId);
    crew1.complete(second.workItemId);
    await boot1.stop();

    const { snapshotPath } = societyFiles(rootDir, "crew");
    const parsed = JSON.parse(readFileSync(snapshotPath, "utf8")) as {
      assignments?: unknown[];
      commitments?: unknown[];
    };
    expect(parsed.assignments).toEqual([]);
    expect(parsed.commitments).toEqual([]);

    const boot2 = await defineHarness({ name: "define-society-compact", rootDir, sandbox: "local" }).start();
    const crew2 = boot2.defineSociety(CREW);
    expect(crew2.assign({ description: "task-3" }).workItemId).toBe("crew-work-3");
    const scheduler = boot2.os.society("crew");
    expect(scheduler.listAssignments({ status: "completed" }).map((a) => a.workItem.id)).toEqual(["crew-work-1", "crew-work-2"]);
    expect(scheduler.listCommitments().filter((c) => c.status === "fulfilled")).toHaveLength(2);
    await boot2.stop();
  });
});
