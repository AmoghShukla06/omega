import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { recordDirectoryTrustDecision } from "./directory-trust.js";

// F4: the saved-workflow loader stats each candidate with lstat before reading it. A symlink, a FIFO or
// any other non-regular file is refused with a note, and a file whose lstat size is over the cap is refused
// without being read.
const load = () => import("./saved-workflows.js");

const roots: string[] = [];
const children: ChildProcess[] = [];
afterEach(() => {
  for (const child of children.splice(0)) child.kill("SIGKILL");
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function dir(prefix: string, files: Record<string, string> = {}): string {
  const root = mkdtempSync(path.join(tmpdir(), prefix));
  roots.push(root);
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    writeFileSync(path.join(root, rel), body);
  }
  return root;
}

function workflowJson(id: string): string {
  return JSON.stringify({
    id,
    name: `Fixture ${id}`,
    entryNodeIds: ["input"],
    outputNodeId: "final",
    nodes: [
      { id: "input", kind: "input" },
      { id: "final", kind: "output", config: { inputFrom: "input" } }
    ],
    edges: [{ id: "input-final", source: "input", target: "final" }]
  });
}

const hasMkfifo = process.platform !== "win32" && spawnSync("mkfifo", ["--help"], { stdio: "ignore" }).error === undefined;

function mkfifo(file: string): void {
  const made = spawnSync("mkfifo", [file], { stdio: "ignore" });
  if (made.status !== 0) throw new Error(`mkfifo failed for ${file}`);
}

/** Reads through the real file system and records every path it was asked to read. */
function spyReader() {
  const reads: string[] = [];
  return { reads, readFile: (file: string) => { reads.push(file); return readFileSync(file, "utf8"); } };
}

const none = () => false;

/** The operator trusted this workspace: an undecided directory runs reduced and admits no workspace workflow. */
function trust(root: string, home: string): void {
  recordDirectoryTrustDecision({ workspaceRoot: root, decision: "trusted", sessionId: "fixture-trusted", env: { OMEGA_HOME: home } });
}

function reasons(notes: readonly { readonly path: string; readonly reason: string }[]): Record<string, string> {
  return Object.fromEntries(notes.map((note) => [path.basename(note.path), note.reason]));
}

describe("saved-workflow loader file checks (lstat, FIFO, size)", { timeout: 120_000 }, () => {
  it("refuses a symlinked workflow file with a symlink note and does not read it", async () => {
    const { loadSavedWorkflows } = await load();
    const home = dir("omega-swl-home-");
    const outside = dir("omega-swl-outside-", { "target.json": workflowJson("linked") });
    const root = dir("omega-swl-ws-", { ".omega/workflows/good.workflow.json": workflowJson("good") });
    trust(root, home);
    const link = path.join(root, ".omega", "workflows", "linked.workflow.json");
    symlinkSync(path.join(outside, "target.json"), link);
    const spy = spyReader();
    const loaded = loadSavedWorkflows(root, none, { env: { OMEGA_HOME: home }, readFile: spy.readFile });
    expect(loaded.accepted.map((entry) => entry.command)).toEqual(["/good"]);
    expect(reasons(loaded.notes)).toMatchObject({ "linked.workflow.json": "symlink" });
    expect(spy.reads).not.toContain(link);
    const note = loaded.notes.find((entry) => entry.path === link)!;
    expect(note.message).toContain("linked.workflow.json");
    expect(note.message).toMatch(/symlink/);
  });

  it("refuses a directory named like a workflow file as not_regular_file", async () => {
    const { loadSavedWorkflows } = await load();
    const home = dir("omega-swl-home-");
    const root = dir("omega-swl-ws-", { ".omega/workflows/good.workflow.json": workflowJson("good") });
    trust(root, home);
    mkdirSync(path.join(root, ".omega", "workflows", "folder.workflow.json"));
    const loaded = loadSavedWorkflows(root, none, { env: { OMEGA_HOME: home } });
    expect(loaded.accepted.map((entry) => entry.command)).toEqual(["/good"]);
    expect(reasons(loaded.notes)).toMatchObject({ "folder.workflow.json": "not_regular_file" });
  });

  it.skipIf(!hasMkfifo)("refuses a FIFO as not_regular_file without reading it", async () => {
    const { loadSavedWorkflows } = await load();
    const home = dir("omega-swl-home-");
    const root = dir("omega-swl-ws-", { ".omega/workflows/good.workflow.json": workflowJson("good") });
    trust(root, home);
    const fifo = path.join(root, ".omega", "workflows", "pipe.workflow.json");
    mkfifo(fifo);
    const reads: string[] = [];
    // The reader answers for the FIFO itself (as a writer on the other end would), so a loader that reads the
    // FIFO fails this test rather than blocking on it.
    const readFile = (file: string) => {
      reads.push(file);
      return file === fifo ? workflowJson("pipe") : readFileSync(file, "utf8");
    };
    const loaded = loadSavedWorkflows(root, none, { env: { OMEGA_HOME: home }, readFile });
    expect(loaded.accepted.map((entry) => entry.command)).toEqual(["/good"]);
    expect(reasons(loaded.notes)).toMatchObject({ "pipe.workflow.json": "not_regular_file" });
    expect(reads).not.toContain(fifo);
  });

  it.skipIf(!hasMkfifo)("refuses a FIFO with the default reader without hanging", async () => {
    const { loadSavedWorkflows } = await load();
    const home = dir("omega-swl-home-");
    const root = dir("omega-swl-ws-", { ".omega/workflows/good.workflow.json": workflowJson("good") });
    trust(root, home);
    const fifo = path.join(root, ".omega", "workflows", "pipe.workflow.json");
    mkfifo(fifo);
    // A writer on the far end, so a loader that opens the FIFO gets a valid workflow back instead of blocking.
    const writer = spawn(process.execPath, ["-e", "require('node:fs').writeFileSync(process.argv[1], process.argv[2])", fifo, workflowJson("pipe")], { stdio: "ignore" });
    children.push(writer);
    const loaded = loadSavedWorkflows(root, none, { env: { OMEGA_HOME: home } });
    expect(loaded.accepted.map((entry) => entry.command)).toEqual(["/good"]);
    expect(reasons(loaded.notes)).toMatchObject({ "pipe.workflow.json": "not_regular_file" });
  });

  it("refuses an oversize file by its lstat size before reading it", async () => {
    const { loadSavedWorkflows, SAVED_WORKFLOW_MAX_BYTES } = await load();
    const home = dir("omega-swl-home-");
    const root = dir("omega-swl-ws-", {
      ".omega/workflows/good.workflow.json": workflowJson("good"),
      ".omega/workflows/huge.workflow.json": " ".repeat(SAVED_WORKFLOW_MAX_BYTES + 1) + workflowJson("huge")
    });
    trust(root, home);
    const huge = path.join(root, ".omega", "workflows", "huge.workflow.json");
    const spy = spyReader();
    const loaded = loadSavedWorkflows(root, none, { env: { OMEGA_HOME: home }, readFile: spy.readFile });
    expect(loaded.accepted.map((entry) => entry.command)).toEqual(["/good"]);
    expect(reasons(loaded.notes)).toMatchObject({ "huge.workflow.json": "too_large" });
    expect(spy.reads).not.toContain(huge);
  });

  it("the injected lstat hook decides the size refusal before the read", async () => {
    const { loadSavedWorkflows, SAVED_WORKFLOW_MAX_BYTES } = await load();
    const home = dir("omega-swl-home-");
    const root = dir("omega-swl-ws-", { ".omega/workflows/grown.workflow.json": workflowJson("grown") });
    trust(root, home);
    const grown = path.join(root, ".omega", "workflows", "grown.workflow.json");
    const spy = spyReader();
    const lstat = (file: string) => {
      const stats = lstatSync(file);
      return file === grown
        ? { isFile: () => true, isSymbolicLink: () => false, size: SAVED_WORKFLOW_MAX_BYTES + 1 }
        : stats;
    };
    const io = { env: { OMEGA_HOME: home }, readFile: spy.readFile, lstat };
    const loaded = loadSavedWorkflows(root, none, io);
    expect(loaded.accepted).toEqual([]);
    expect(reasons(loaded.notes)).toMatchObject({ "grown.workflow.json": "too_large" });
    expect(spy.reads).not.toContain(grown);
  });

  it("the default reader refuses a symlink that the lstat check saw as a regular file", async () => {
    const { loadSavedWorkflows } = await load();
    const home = dir("omega-swl-home-");
    const outside = dir("omega-swl-outside-", { "target.json": workflowJson("swapped") });
    const root = dir("omega-swl-ws-");
    trust(root, home);
    mkdirSync(path.join(root, ".omega", "workflows"), { recursive: true });
    const link = path.join(root, ".omega", "workflows", "swapped.workflow.json");
    symlinkSync(path.join(outside, "target.json"), link);
    // An lstat that answers "regular file" stands in for a file swapped for a symlink after the check.
    const lstat = (file: string) => {
      const stats = lstatSync(file);
      return file === link ? { isFile: () => true, isSymbolicLink: () => false, size: 64 } : stats;
    };
    const loaded = loadSavedWorkflows(root, none, { env: { OMEGA_HOME: home }, lstat });
    expect(loaded.accepted).toEqual([]);
    expect(loaded.notes.map((note) => path.basename(note.path))).toContain("swapped.workflow.json");
  });

  it("an undecided directory reads no workspace workflow file and notes the reduced directory", async () => {
    const { loadSavedWorkflows } = await load();
    const home = dir("omega-swl-home-");
    const root = dir("omega-swl-ws-", { ".omega/workflows/good.workflow.json": workflowJson("good") });
    const spy = spyReader();
    const loaded = loadSavedWorkflows(root, none, { env: { OMEGA_HOME: home }, readFile: spy.readFile });
    expect(loaded.accepted).toEqual([]);
    expect(loaded.notes).toContainEqual(expect.objectContaining({ reason: "directory_reduced" }));
    expect(spy.reads).toEqual([]);
  });
});
