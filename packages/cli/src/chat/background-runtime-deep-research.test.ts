import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createLaneFixture,
  reply,
  ScriptedProvider,
  settle,
} from "./lane-runtime-fixture.test-helper.js";

const cleanups: string[] = [];
afterEach(() => {
  for (const dir of cleanups.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const QUESTION = "Which cache is faster?";
const BRIEF = path.join("research", "which-cache-is-faster.md");
const RECEIPT = "Deep research file receipt: ";

function workspace(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-deep-research-lane-"));
  cleanups.push(dir);
  return dir;
}

describe("/deep-research lane", () => {
  it("is done only with its brief on disk and a receipt, and a follow-up writes no second file", async () => {
    const workspaceRoot = workspace();
    const fixture = await createLaneFixture({
      provider: new ScriptedProvider([reply("## Summary\nFirst answer."), reply("Shorter.")]),
      workspaceRoot,
    });
    await fixture.runtime.startDeepResearchTask!(QUESTION, false);
    await settle(fixture.runtime);
    expect(fixture.runtime.tasks[0]).toMatchObject({
      status: "done",
      result: expect.stringContaining(RECEIPT),
    });
    expect(readFileSync(path.join(workspaceRoot, BRIEF), "utf8")).toContain("First answer.");

    await fixture.runtime.continueBackgroundTask({
      id: "bg-1",
      message: "make it shorter",
      source: "operator",
    });
    await settle(fixture.runtime);
    expect(fixture.runtime.tasks[0]).toMatchObject({ status: "done", result: "Shorter." });
    expect(existsSync(path.join(workspaceRoot, "research", "which-cache-is-faster-2.md"))).toBe(
      false,
    );
  });

  it.each(["resume", "resume in a later session", "continue"] as const)(
    "writes the brief after a failed write and a %s",
    async (how) => {
      const workspaceRoot = workspace();
      const blocker = path.join(workspaceRoot, "research");
      writeFileSync(blocker, "a file where the folder should be\n");
      const first = await createLaneFixture({
        provider: new ScriptedProvider([
          reply("## Summary\nFirst answer."),
          reply("## Summary\nSecond answer."),
        ]),
        workspaceRoot,
      });
      await first.runtime.startDeepResearchTask!(QUESTION, false);
      await settle(first.runtime);
      expect(first.runtime.tasks[0]).toMatchObject({ status: "failed" });
      rmSync(blocker);

      let fixture = first;
      if (how === "resume in a later session") {
        const sessionRecord = (await first.sessionStore.list()).find(
          (record) => record.id === first.sessionRecord.id,
        )!;
        fixture = await createLaneFixture({
          provider: new ScriptedProvider([reply("## Summary\nSecond answer.")]),
          workspaceRoot,
          sessionStore: first.sessionStore,
          sessionRecord,
        });
      }
      if (how === "continue")
        await fixture.runtime.continueBackgroundTask({
          id: "bg-1",
          message: "try again",
          source: "operator",
        });
      else await fixture.runtime.resumeBackgroundTask("bg-1", false);
      await settle(fixture.runtime);

      expect(fixture.runtime.tasks[0]).toMatchObject({
        status: "done",
        result: expect.stringContaining(RECEIPT),
      });
      expect(readFileSync(path.join(workspaceRoot, BRIEF), "utf8")).toContain("Second answer.");
    },
  );

  it("fails again, and never says done, while the brief still cannot be written", async () => {
    const workspaceRoot = workspace();
    writeFileSync(path.join(workspaceRoot, "research"), "a file where the folder should be\n");
    const fixture = await createLaneFixture({
      provider: new ScriptedProvider([reply("First answer."), reply("Second answer.")]),
      workspaceRoot,
    });
    await fixture.runtime.startDeepResearchTask!(QUESTION, false);
    await settle(fixture.runtime);
    await fixture.runtime.resumeBackgroundTask("bg-1", false);
    await settle(fixture.runtime);
    expect(fixture.runtime.tasks[0]).toMatchObject({ status: "failed" });
  });
});
