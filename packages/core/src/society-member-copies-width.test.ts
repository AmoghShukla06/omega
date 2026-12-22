/**
 * Member copies are made only for the members that can work at once: a wave of eight parts at a width of 2 runs in
 * slices of two, each with its own copies made just before it starts and merged back after it, so a node never holds
 * more copies of the work directory than its width, however many parts the plan has.
 */
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createMockDecompositionProvider,
  runSociety,
  type SocietyCandidate,
} from "./society-runtime.js";
import { createMockEmergenceProvider } from "./testing/mock-emergence.js";

const candidates: readonly SocietyCandidate[] = [
  { id: "a", name: "A", capabilities: "research gather information explore planning" },
  { id: "b", name: "B", capabilities: "implement write code build execute" },
];
const folders: string[] = [];
const folder = () => {
  const dir = mkdtempSync(join(tmpdir(), "omega-copies-width-"));
  folders.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of folders.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("member copies at a width", () => {
  it("eight independent parts at width 2 never hold more than two copies at once, and every part's file is merged", async () => {
    const root = folder();
    const copies = folder();
    writeFileSync(join(root, "README.md"), "project\n");
    let most = 0;
    const result = await runSociety(
      "write eight notes",
      candidates,
      { societyId: "copies-width" },
      {
        emergenceProvider: createMockEmergenceProvider(),
        decompositionProvider: createMockDecompositionProvider(
          Array.from({ length: 8 }, (_, i) => ({
            id: `note-${i + 1}`,
            objective: `Write note ${i + 1}`,
            role: "implement",
            dependsOn: [],
            successCriterion: "written",
          })),
        ),
        maxConcurrentSubtasks: 2,
        requireChainReason: false,
        workDirectory: root,
        memberWorkDirectories: { parentDirectory: copies },
        workerExecutor: async (input: {
          readonly subtaskId: string;
          readonly context: { readonly workDirectory?: string };
        }) => {
          most = Math.max(most, readdirSync(copies).length); // one folder per member copy
          writeFileSync(
            join(input.context.workDirectory!, `${input.subtaskId}.txt`),
            `${input.subtaskId}\n`,
          );
          await new Promise((resolve) => setTimeout(resolve, 2));
          return `wrote ${input.subtaskId}`;
        },
      },
    );
    expect(result.workDirectory?.conflicts ?? []).toEqual([]);
    expect(
      readdirSync(root)
        .filter((name) => name.startsWith("note-"))
        .sort(),
    ).toEqual(Array.from({ length: 8 }, (_, i) => `note-${i + 1}.txt`).sort());
    expect(most).toBeGreaterThan(0);
    expect(most).toBeLessThanOrEqual(2);
  }, 30_000);
});
