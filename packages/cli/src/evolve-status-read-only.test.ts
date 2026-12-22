// `omega evolve status` only reads. It runs no cycle and writes nothing, with or without a state file.
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { evolveCommand } from "./memory-living-command.js";

function snapshot(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        out[`${relative(root, full)}/`] = "dir";
        walk(full);
      } else {
        const st = statSync(full);
        out[relative(root, full)] = `${st.mtimeMs}:${st.mode}:${readFileSync(full, "utf8")}`;
      }
    }
  };
  walk(root);
  return out;
}

function capture(): { io: { stdout: { write(chunk: string): boolean } }; text: () => string } {
  const chunks: string[] = [];
  return { io: { stdout: { write: (c: string) => { chunks.push(c); return true; } } }, text: () => chunks.join("") };
}

const dirs: string[] = [];
const startCwd = process.cwd();
afterEach(() => {
  process.chdir(startCwd);
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function project(): string {
  const dir = mkdtempSync(join(tmpdir(), "omega-evolve-status-"));
  dirs.push(dir);
  return dir;
}

describe("omega evolve status is read-only", () => {
  it("in a fresh project it reports no state and leaves the project directory unchanged", async () => {
    const dir = project();
    writeFileSync(join(dir, "omega.agent.json"), JSON.stringify({ id: "triage", instructions: "x", tools: [] }));
    const before = snapshot(dir);
    process.chdir(dir);
    const { io, text } = capture();
    expect(await evolveCommand(["status"], io)).toBe(0);
    expect(snapshot(dir)).toEqual(before);
    expect(text()).toContain("(none yet)");
    expect(text()).toContain("Cycles:       0");
    expect(text()).not.toContain("persisted");
  });

  it("with a persisted state it reports the last cycle and does not touch the file", async () => {
    const dir = project();
    mkdirSync(join(dir, ".omega"));
    const statePath = join(dir, ".omega", "evolution-state.json");
    writeFileSync(
      statePath,
      JSON.stringify({
        schemaVersion: 1,
        updatedAt: "2026-12-01T00:00:00.000Z",
        activeSpec: { id: "triage" },
        cycles: [{ cycleId: "evolve_abc", ranAt: "2026-12-01T00:00:00.000Z", dryRun: false, applied: false, agentId: "triage", proposalFingerprint: "abc", decision: "no_op", changesCount: 0, distilledPlaybooksCount: 0, briefEstimatedTokens: 0 }]
      })
    );
    const before = snapshot(dir);
    process.chdir(dir);
    const text = capture();
    expect(await evolveCommand(["status"], text.io)).toBe(0);
    expect(text.text()).toContain("Cycles:       1");
    expect(text.text()).toContain("evolve_abc");
    const json = capture();
    expect(await evolveCommand(["status", "--state", statePath, "--json"], json.io)).toBe(0);
    expect(JSON.parse(json.text())).toMatchObject({ protocol: "omega-evolve-status/v1", exists: true, cycles: 1, activeAgentId: "triage" });
    expect(snapshot(dir)).toEqual(before);
  });

  it("status after a flag is still the read-only report", async () => {
    const dir = project();
    const before = snapshot(dir);
    process.chdir(dir);
    const out = capture();
    expect(await evolveCommand(["--json", "status"], out.io)).toBe(0);
    expect(JSON.parse(out.text())).toMatchObject({ protocol: "omega-evolve-status/v1", exists: false });
    const other = capture();
    expect(await evolveCommand(["--state", join(dir, "s.json"), "status"], other.io)).toBe(0);
    expect(other.text()).toContain("(none yet)");
    expect(snapshot(dir)).toEqual(before);
  });

  it("a state file that is JSON but not an object is refused", async () => {
    const dir = project();
    const statePath = join(dir, "s.json");
    writeFileSync(statePath, "null");
    await expect(evolveCommand(["status", "--state", statePath], capture().io)).rejects.toThrow(/expected a JSON object/);
  });

  it("an unknown word does not run a cycle, wherever it is", async () => {
    const dir = project();
    const before = snapshot(dir);
    process.chdir(dir);
    await expect(evolveCommand(["--dry-run", "foo"], capture().io)).rejects.toThrow(/Unknown evolve command: foo/);
    expect(snapshot(dir)).toEqual(before);
  });

  it("an unknown word does not run a cycle", async () => {
    const dir = project();
    const before = snapshot(dir);
    process.chdir(dir);
    await expect(evolveCommand(["stauts"], capture().io)).rejects.toThrow(/Unknown evolve command: stauts/);
    expect(snapshot(dir)).toEqual(before);
  });
});
