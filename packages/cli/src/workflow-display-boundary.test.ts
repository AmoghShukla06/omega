import { readMemoryStoreText } from "./memory-store-reader.test-helper.js";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { outputSpellingsOf } from "./environment-variable-name.js";
import { readStoreFile } from "../../../scripts/lib/store-text.mjs";

// Real process pipes, not a mocked stdout writer. runMain installs the production
// OutputMaskStream, including its JSON contract, shared store reader and flush.
const program = (entry: string): string => `
import { runMain, withTypedEchoMaskedOnOutput } from ${JSON.stringify(entry)};
let input = "";
for await (const chunk of process.stdin) input += chunk;
const request = JSON.parse(input);
process.chdir(request.cwd);
try {
  if (request.predecessor !== undefined) {
    await withTypedEchoMaskedOnOutput(["--json"], async () => { process.stdout.write(request.predecessor + "\\n"); });
  } else {
    await runMain(request.args);
  }
} catch { process.stderr.write("WDB-CHILD-REFUSED\\n"); process.exitCode = 1; }
`;

async function invoke(root: string, args: string[], protectedValue?: string, predecessor?: string, pathFirst?: string): Promise<{ text: string; error: string; code: number | null }> {
  const child = spawn(process.execPath, ["--input-type=module", "--eval", program(builtCliMain())], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    env: {
      PATH: pathFirst === undefined ? process.env.PATH : pathFirst + path.delimiter + (process.env.PATH ?? ""), HOME: path.join(root, "home"), OMEGA_HOME: path.join(root, "home"),
      OMEGA_BRAIN_DIR: path.join(root, "brain"), NO_COLOR: "1",
      ...(protectedValue === undefined ? {} : { OMEGA_WDB_PASSPHRASE: protectedValue })
    },
    stdio: ["pipe", "pipe", "pipe"]
  });
  const stdout: Buffer[] = [], stderr: Buffer[] = [];
  child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
  child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
  const result = new Promise<{ text: string; error: string; code: number | null }>((resolve) => {
    child.once("error", () => resolve({ text: "", error: "WDB-SPAWN", code: -1 }));
    child.once("close", (code) => resolve({ text: Buffer.concat(stdout).toString("utf8"), error: Buffer.concat(stderr).toString("utf8"), code }));
  });
  child.stdin.on("error", () => {});
  child.stdin.end(JSON.stringify({ cwd: root, args, predecessor }));
  return result;
}

async function fixture(run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(path.join(tmpdir(), "omega-wdb-"));
  try { await mkdir(path.join(root, "home")); await run(root); }
  finally { await rm(root, { recursive: true, force: true }); }
}

// The child runs the real `omega init` pnpm probe (vitest.setup.ts answers it only in-process), so a stub pnpm first
// on the child's PATH answers it instead of this machine's pnpm, and leaves a `ran` marker next to itself.
async function stubPnpm(root: string): Promise<string> {
  const bin = path.join(root, "stub-bin");
  await mkdir(bin);
  const file = path.join(bin, "pnpm");
  await writeFile(file, "#!/bin/sh\n: > \"$(dirname \"$0\")/ran\"\necho 10.12.1\n");
  await chmod(file, 0o755);
  // Windows: the probe goes through the shell, and PATHEXT finds pnpm.cmd.
  await writeFile(path.join(bin, "pnpm.cmd"), "@echo off\r\ntype nul > \"%~dp0ran\"\r\necho 10.12.1\r\n");
  return bin;
}

function parsed(text: string): any {
  try { return JSON.parse(text); } catch { throw new Error("WDB-JSON"); }
}

function valueFor(code: number): string {
  // Synthetic protected values only, built at runtime; no credential-shaped literal.
  return Array.from({ length: 10 }, (_, n) => String.fromCharCode(97 + n)).join("") + String.fromCodePoint(code) +
    Array.from({ length: 10 }, (_, n) => String.fromCharCode(110 + n)).join("");
}

function recoverableCount(text: string, value: string): number {
  const strings = [text];
  const walk = (entry: unknown): void => {
    if (typeof entry === "string") strings.push(entry);
    else if (Array.isArray(entry)) entry.forEach(walk);
    else if (entry !== null && typeof entry === "object") for (const [key, item] of Object.entries(entry)) { strings.push(key); walk(item); }
  };
  try { walk(JSON.parse(text)); } catch { /* Raw output is still checked. */ }
  return strings.reduce((count, entry) => count + outputSpellingsOf(value).filter((spelling) => entry.includes(spelling)).length, 0);
}

// Frozen r2 presentation transform: the control goes through the real boundary,
// but its canonical JSON spelling has already been changed, reproducing the leak.
function predecessorJson(value: unknown): string {
  const short: Record<string, string> = { "\\b": "\\u0008", "\\f": "\\u000c", "\\n": "\\u000a", "\\r": "\\u000d", "\\t": "\\u0009" };
  return JSON.stringify(value, null, 2).replace(/\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4})|[\u007f-\u009f\p{Cf}\p{Zl}\p{Zp}]/gu, (character) => {
    if (character.startsWith("\\")) return short[character] ?? character;
    const code = character.codePointAt(0)!;
    const unit = (n: number): string => "\\u" + n.toString(16).padStart(4, "0");
    return code <= 0xffff ? unit(code) : unit(0xd800 + ((code - 0x10000) >> 10)) + unit(0xdc00 + ((code - 0x10000) & 0x3ff));
  });
}

function approvalWorkflow(reason: string, approvalId = "ship", nodeId = "gate") {
  return {
    id: "wdb-workflow", name: "WDB", entryNodeIds: ["input"], outputNodeId: "final",
    nodes: [{ id: "input", kind: "input" }, { id: nodeId, kind: "approval", config: { approvalId, reason } }, { id: "final", kind: "output" }],
    edges: [{ id: "start-gate", source: "input", target: nodeId }, { id: "gate-final", source: nodeId, target: "final" }]
  };
}

function unsafeCount(text: string): number {
  return text.match(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\p{Cf}\p{Zl}\p{Zp}]/gu)?.length ?? 0;
}

async function runFixture(root: string, value: string, protectedValue?: string) {
  const source = path.join(root, "workflow.json"), store = path.join(root, "runs.json");
  await writeFile(source, JSON.stringify(approvalWorkflow(value)));
  const run = await invoke(root, ["workflow", "run", source, "--provider", "echo", "--input", value, "--run-store", store, "--json"], protectedValue);
  expect(run.code === 0, "WDB-RUN-EXIT").toBe(true);
  return { run, store, source, runId: parsed(run.text).run.id as string };
}

describe("WDB", () => {
  for (const [id, code] of [["WDB-001", 10], ["WDB-002", 9], ["WDB-003", 0x202e], ["WDB-004", 0x180e], ["WDB-005", 0xe0001]] as const) {
    it(id, async () => fixture(async (root) => {
      const value = valueFor(code);
      const control = await invoke(root, [], value, predecessorJson({ reason: value }));
      // WDB-001/002 rewrite \n/\t to non-canonical \u000a/\u0009 (still reproducing the r2 leak); WDB-003..005 Cf/tag escapes are now redacted by outputSpellingsOf too.
      expect(control.code === 0 && (code < 0x20 ? recoverableCount(control.text, value) > 0 : recoverableCount(control.text, value) === 0), "WDB-PREDECESSOR-LEAK-COUNT").toBe(true);
      const { run, store, runId } = await runFixture(root, value, value);
      expect(recoverableCount(run.text, value) === 0 && run.text.includes("[redacted]"), "WDB-RUN-MASK-FIRST").toBe(true);
      for (const command of ["approvals", "get", "evidence", "list"]) {
        const receipt = await invoke(root, ["workflow", command, ...(["get", "evidence"].includes(command) ? [runId] : []), "--run-store", store, "--json"], value);
        expect(receipt.code === 0 && recoverableCount(receipt.text, value) === 0, "WDB-STORE-MASK-FIRST").toBe(true);
        expect(unsafeCount(receipt.text) === 0, "WDB-STORE-DISPLAY").toBe(true);
        parsed(receipt.text);
      }
      // The child made its store key in the fixture home (no OMEGA_STORE_KEY in its environment).
      const saved = await readStoreFile(store, { OMEGA_HOME: path.join(root, "home") });
      expect(recoverableCount(saved, value) > 0, "WDB-PERSISTENCE-UNCHANGED").toBe(true);
    }), 120_000);
  }

  it("WDB-006", async () => fixture(async (root) => {
    const value = "ordinary" + String.fromCodePoint(0x202e, 0xe0001) + "id";
    const { run, store, runId } = await runFixture(root, value);
    const receipt = await invoke(root, ["workflow", "approvals", "--run-store", store, "--json"]);
    const queue = parsed(receipt.text);
    expect(receipt.code === 0 && queue.approvals.length === 1 && queue.approvals[0].reason === value && queue.approvals[0].runId === runId, "WDB-ROUND-TRIP").toBe(true);
    expect(unsafeCount(run.text + receipt.text) === 0, "WDB-ROUND-TRIP-DISPLAY").toBe(true);
  }), 120_000);

  it("WDB-007", async () => fixture(async (root) => {
    const value = valueFor(0x202e);
    const target = path.join(root, value);
    const receipt = await invoke(root, ["init", target, "--model", "echo", "--sandbox", "none", "--json"], value);
    expect(receipt.code === 0 && recoverableCount(receipt.text, value) === 0, "WDB-INIT-MASK-FIRST").toBe(true);
    expect(parsed(receipt.text).targetDir.includes("[redacted]") && unsafeCount(receipt.text) === 0, "WDB-INIT-DISPLAY").toBe(true);
  }), 120_000);

  it("WDB-008", async () => fixture(async (root) => {
    const value = "ancestor" + String.fromCodePoint(27) + "]0;row" + String.fromCodePoint(7, 10, 0x202e);
    const target = path.join(root, value, "project");
    const bin = await stubPnpm(root);
    const receipt = await invoke(root, ["init", target, "--model", "echo", "--sandbox", "none"], undefined, undefined, bin);
    expect(existsSync(path.join(bin, "ran")) && !receipt.text.includes("needs pnpm"), "WDB-INIT-STUB-PNPM").toBe(true);
    expect(receipt.code === 0 && unsafeCount(receipt.text) === 0, "WDB-INIT-HUMAN-SAFE").toBe(true);
    expect(!receipt.text.split("\n").some((line) => line.trimStart().startsWith("cd ")) && receipt.text.includes("Command not shown as pasteable;") && receipt.text.includes("--json"), "WDB-INIT-NO-MISLEADING-CD").toBe(true);
    const receiptJson = await invoke(root, ["init", target, "--force", "--model", "echo", "--sandbox", "none", "--json"]);
    expect(receiptJson.code === 0 && parsed(receiptJson.text).targetDir === target && unsafeCount(receiptJson.text) === 0, "WDB-INIT-PATH-RECOVERY").toBe(true);
    const saved = parsed(await readFile(path.join(target, "omega.workflow.json"), "utf8"));
    expect(Array.isArray(saved.nodes), "WDB-INIT-FILESYSTEM-TARGET").toBe(true);
  }), 120_000);

  it("WDB-009", async () => fixture(async (root) => {
    const value = "gate" + String.fromCodePoint(27) + "[31m" + String.fromCodePoint(10, 9, 0x202e, 0xe0001) + "tail";
    const source = path.join(root, "workflow.json"), store = path.join(root, "runs.json");
    const workflow = approvalWorkflow(value, value, value);
    await writeFile(source, JSON.stringify(workflow));
    const run = await invoke(root, ["workflow", "run", source, "--provider", "echo", "--input", "ordinary", "--run-store", store, "--stream"]);
    expect(run.code === 0 && unsafeCount(run.text) === 0 && run.text.includes("[workflow]"), "WDB-STREAM-BOUNDARY").toBe(true);
    expect(!run.text.includes("omega workflow approve "), "WDB-STREAM-NO-COMMAND").toBe(true);
    const queue = await invoke(root, ["workflow", "approvals", "--run-store", store, "--json"]);
    const approval = parsed(queue.text).approvals[0];
    expect(queue.code === 0 && approval.approvalId === value && approval.nodeId === value, "WDB-IDS-ROUND-TRIP").toBe(true);
    for (const command of ["approvals", "list", "get", "evidence"]) {
      const receipt = await invoke(root, ["workflow", command, ...(["get", "evidence"].includes(command) ? [approval.runId] : []), "--run-store", store]);
      expect(receipt.code === 0 && unsafeCount(receipt.text) === 0 && !receipt.text.includes(value), "WDB-HUMAN-STORE-BOUNDARY").toBe(true);
    }
    workflow.nodes.push({ id: value, kind: "input" });
    await writeFile(source, JSON.stringify(workflow));
    for (const flags of [[], ["--json"]]) {
      const receipt = await invoke(root, ["workflow", "validate", source, ...flags]);
      expect(receipt.code === 1 && unsafeCount(receipt.text) === 0, "WDB-INVALID-WORKFLOW-DISPLAY").toBe(true);
      if (flags.length) expect(parsed(receipt.text).issues.some((issue: { message: string }) => issue.message.includes(value)), "WDB-VALIDATION-ROUND-TRIP").toBe(true);
    }
    for (const command of ["approve", "resume"]) {
      const receipt = await invoke(root, ["workflow", command, value, "--approval", value, "--run-store", store]);
      expect(receipt.code === 1 && unsafeCount(receipt.text) === 0, "WDB-NOT-FOUND-HUMAN").toBe(true);
      const json = await invoke(root, ["workflow", command, value, "--approval", value, "--run-store", store, "--json"]);
      expect(json.code === 1 && parsed(json.text).found === false && unsafeCount(json.text) === 0, "WDB-NOT-FOUND-JSON").toBe(true);
    }
  }), 120_000); // Asserts display safety, not speed: 12 CLI children in sequence, each from the bundle built below. 7.5 s and 6.0 s on 8 vCPUs; 120 s is 16x the larger.
});

describe("WDB-SURROGATES", () => {
  for (const [id, code] of [["WDB-010", 0xd800], ["WDB-011", 0xdc00]] as const) {
    it(id, async () => fixture(async (root) => {
      const lone = "approval" + String.fromCharCode(code) + "id";
      const replacement = "approval" + String.fromCharCode(0xfffd) + "id";
      const protectedValue = valueFor(0x180e); // nonempty masker: exercise source-side UTF-8 too
      const source = path.join(root, "parallel.json"), store = path.join(root, "runs.json");
      const workflow = {
        id: "parallel", name: "WDB", entryNodeIds: ["input"], outputNodeId: "final",
        nodes: [
          { id: "input", kind: "input" },
          { id: "left", kind: "approval", config: { approvalId: lone } },
          { id: "right", kind: "approval", config: { approvalId: replacement } },
          { id: "final", kind: "output", config: { input: { left: "{{nodes.left}}", right: "{{nodes.right}}" } } }
        ],
        edges: [{ id: "a", source: "input", target: "left" }, { id: "b", source: "input", target: "right" }, { id: "c", source: "left", target: "final" }, { id: "d", source: "right", target: "final" }]
      };
      await writeFile(source, JSON.stringify(workflow));
      expect(Buffer.from(lone).toString("utf8") === replacement, "WDB-PREDECESSOR-COLLISION").toBe(true);
      const run = await invoke(root, ["workflow", "run", source, "--provider", "echo", "--input", "ordinary", "--run-store", store], protectedValue);
      const leftLine = run.text.split("\n").find((line) => line.includes("at node left.")) ?? "";
      const rightLine = run.text.split("\n").find((line) => line.includes("at node right.")) ?? "";
      const escaped = String.fromCharCode(92) + "u" + code.toString(16).toUpperCase();
      expect(run.code === 0 && leftLine.includes(escaped) && leftLine.includes("approvals --json") && !leftLine.includes("omega workflow approve "), "WDB-NO-WRONG-APPROVE-COMMAND").toBe(true);
      expect(rightLine.includes(replacement) && rightLine.includes("omega workflow approve ") && run.text.split("omega workflow approve ").length === 2, "WDB-REPLACEMENT-ID-DISTINCT").toBe(true);
      const receipt = await invoke(root, ["workflow", "approvals", "--run-store", store, "--json"], protectedValue);
      const approvals = parsed(receipt.text).approvals as { approvalId: string; runId: string; nodeId: string }[];
      const left = approvals.find((approval) => approval.nodeId === "left");
      const right = approvals.find((approval) => approval.nodeId === "right");
      expect(receipt.code === 0 && approvals.length === 2 && left?.approvalId === lone && right?.approvalId === replacement && unsafeCount(receipt.text) === 0, "WDB-SURROGATE-JSON-RECOVERY").toBe(true);
      if (!left) throw new Error("WDB-MISSING-APPROVAL");
      // Pass the recovered JS string to the real command via JSON stdin, not lossy OS argv.
      const approved = await invoke(root, ["workflow", "approve", left.runId, "--approval", left.approvalId, "--provider", "echo", "--run-store", store, "--json"], protectedValue);
      expect(approved.code === 0, "WDB-RECOVERED-ID-SELECTABLE").toBe(true);
      const remaining = await invoke(root, ["workflow", "approvals", "--run-store", store, "--json"], protectedValue);
      const pending = parsed(remaining.text).approvals;
      expect(remaining.code === 0 && pending.length === 1 && pending[0].approvalId === replacement && pending[0].nodeId === "right", "WDB-ONLY-EXACT-APPROVAL-SELECTED").toBe(true);
      const missing = await invoke(root, ["workflow", "get", lone, "--run-store", store, "--json"], protectedValue);
      expect(missing.code === 1 && parsed(missing.text).id === lone, "WDB-NOT-FOUND-UTF16-ROUND-TRIP").toBe(true);
    }), 120_000); // Asserts display safety, not speed: 5 CLI children each, from the bundle. 3.1 s and 2.5 s on 8 vCPUs; 120 s is 39x the larger.
  }
});

// R4: delegated dispatch receipts exercise the real output boundary, not copied printers.
describe("WDB-R4", () => {
  it("WDB-012", async () => fixture(async (root) => {
    const value = "left" + String.fromCodePoint(27) + "]0;row" + String.fromCodePoint(7, 10, 0x85, 0x202e, 0x2028) + "right";
    const id = "receipt-" + value, store = path.join(root, "store-" + value + ".json"), memory = path.join(root, "memory-" + value + ".json");
    const source = path.join(root, "receipt.json");
    const receipt = { receiptId: id, candidateId: value, memoryId: "memory-" + value, route: value, reviewerId: value, policyPatch: "Prefer reviewed work.", evidence: "Reviewed evidence.", promotionGate: "reviewed", expectedScore: 1, scoreDelta: 0 };
    await writeFile(source, JSON.stringify(receipt));
    const saved = await invoke(root, ["workflow", "dispatch-policy-receipt", "save", source, "--store", store]);
    expect(saved.code === 0 && unsafeCount(saved.text) === 0 && !saved.text.includes(value), "WDB-RECEIPT-SAVE-DISPLAY").toBe(true);
    expect(unsafeCount(value) > 0 && JSON.stringify(receipt).includes(String.fromCodePoint(0x202e)), "WDB-RECEIPT-PREDECESSOR-NEEDLE-COUNT").toBe(true);
    const before = await readFile(store, "utf8");
    for (const command of ["list", "get", "materialize-memory"]) {
      const args = ["workflow", "dispatch-policy-receipt", command, ...(command === "list" ? [] : [id]), "--store", store, ...(command === "materialize-memory" ? ["--memory-store", memory, "--scope", "agent", "--agent-id", "reviewer"] : [])];
      const human = await invoke(root, args);
      expect(human.code === 0 && unsafeCount(human.text) === 0 && !human.text.includes(value), "WDB-RECEIPT-HUMAN-DISPLAY").toBe(true);
      expect(!human.text.split("\n").some((line) => line.startsWith("right")), "WDB-RECEIPT-NO-FORGED-ROW").toBe(true);
      const machine = await invoke(root, [...args, "--json"]), shown = parsed(machine.text);
      expect(machine.code === 0 && unsafeCount(machine.text) === 0, "WDB-RECEIPT-JSON-DISPLAY").toBe(true);
      const record = command === "list" ? shown.receipts[0] : shown.receipt;
      expect(record.receiptId === id && record.candidateId === value, "WDB-RECEIPT-EXACT-LOOKUP").toBe(true);
      if (command === "materialize-memory") {
        expect(shown.receiptStore === store && shown.memoryStore === memory && shown.created === false, "WDB-RECEIPT-MATERIALIZATION-ROUND-TRIP").toBe(true);
        expect(recoverableCount(readMemoryStoreText(memory), value) > 0, "WDB-RECEIPT-MEMORY-PERSISTENCE").toBe(true);
      } else expect(shown.store === store, "WDB-RECEIPT-PATH-ROUND-TRIP").toBe(true);
      expect((await readFile(store, "utf8")) === before, "WDB-RECEIPT-NON-MUTATION").toBe(true);
    }
    expect(recoverableCount(before, value) > 0, "WDB-RECEIPT-PERSISTENCE").toBe(true);
  }), 180_000); // Asserts display safety, not speed: 7 CLI children, from the bundle. 4.2 s and 3.4 s on 8 vCPUs; 180 s is 43x the larger.

  it("WDB-013", async () => fixture(async (root) => {
    const value = valueFor(0x202e), source = path.join(root, "receipt.json"), store = path.join(root, "receipts.json");
    await writeFile(source, JSON.stringify({ receiptId: "review", candidateId: value, policyPatch: "Reviewed patch.", evidence: "Reviewed evidence.", promotionGate: "reviewed", expectedScore: 1, scoreDelta: 0 }));
    const saved = await invoke(root, ["workflow", "dispatch-policy-receipt", "save", source, "--store", store, "--json"], value);
    expect(saved.code === 0 && recoverableCount(saved.text, value) === 0 && unsafeCount(saved.text) === 0, "WDB-RECEIPT-MASK-BEFORE-ESCAPE").toBe(true);
    parsed(saved.text);
    expect(recoverableCount(await readFile(store, "utf8"), value) > 0, "WDB-RECEIPT-PROTECTED-PERSISTENCE").toBe(true);
  }), 120_000);

  it("WDB-014", async () => fixture(async (root) => {
    // Disclosed fail-closed P2: retain the existing generated-looking-id heuristic.
    const value = ["Customer", "Support", String(1).padStart(2, "0")].join("");
    const graph = approvalWorkflow("ordinary"); graph.id = value;
    const source = path.join(root, "workflow.json"), store = path.join(root, "runs.json");
    await writeFile(source, JSON.stringify(graph));
    const run = await invoke(root, ["workflow", "run", source, "--provider", "echo", "--run-store", store, "--json"]);
    expect(run.code === 0 && parsed(run.text).run.workflowId === value, "WDB-OVERMASK-JSON-RECOVERY").toBe(true);
    const human = await invoke(root, ["workflow", "list", "--run-store", store]);
    expect(human.code === 0 && !human.text.includes(value) && human.text.includes("[redacted]"), "WDB-ACCEPTED-OVERMASK").toBe(true);
    expect(recoverableCount(await readStoreFile(store, { OMEGA_HOME: path.join(root, "home") }), value) > 0, "WDB-OVERMASK-PERSISTENCE").toBe(true);
  }), 120_000);
});

// Every child above imports ONE esbuild bundle of the current src/cli-main.ts, built here once per run of this file, in
// the release bundle's shape (scripts/bundle.mjs) but from source, not dist. A child used to load cli-main.ts through tsx,
// a cold load of its whole module graph each time: 2.4-4.4 s a child on 8 vCPUs, 5-21 s on 4 under load. From the bundle
// a child took 0.5-0.9 s on 8 vCPUs. The bundle sits under packages/cli (node_modules/.cache, ignored by git), so code that
// finds its own manifest from the running file (omega init's checkout detection) finds packages/cli/package.json, as it
// does from src. Nothing stale or missing can run: the bundle is built from the source on every run of this file, a failed
// build fails the beforeAll, and invoke refuses (WDB-CLI-NOT-BUILT) without it. @omega/* packages come in through their
// package exports (their dist), as they did under tsx.
const cli = { dir: "", entry: "" };
function builtCliMain(): string {
  if (cli.entry === "") throw new Error("WDB-CLI-NOT-BUILT");
  return cli.entry;
}
beforeAll(async () => {
  const { build } = await import("esbuild");
  const cache = fileURLToPath(new URL("../node_modules/.cache/", import.meta.url));
  await mkdir(cache, { recursive: true });
  cli.dir = await mkdtemp(path.join(cache, "omega-wdb-cli-"));
  await build({
    entryPoints: { "cli-main": fileURLToPath(new URL("./cli-main.ts", import.meta.url)) }, outdir: cli.dir, outExtension: { ".js": ".mjs" },
    bundle: true, splitting: true, format: "esm", platform: "node", target: "node22", keepNames: true, logLevel: "error",
    // playwright stays external as in scripts/bundle.mjs; the other three stay external here (the release bundle stubs them), as they
    // were under tsx, and no case loads them. CommonJS dependencies that call require("<builtin>") get a real require.
    external: ["playwright", "react-devtools-core", "bufferutil", "utf-8-validate"],
    banner: { js: "import { createRequire as __omegaCreateRequire } from 'node:module';\nconst require = __omegaCreateRequire(import.meta.url);" }
  });
  cli.entry = pathToFileURL(path.join(cli.dir, "cli-main.mjs")).href;
}, 60_000); // One esbuild build of 3741 inputs: 1.2 s on 8 vCPUs; 60 s leaves room for a loaded 4-vCPU machine.
afterAll(async () => { if (cli.dir !== "") await rm(cli.dir, { recursive: true, force: true }); });
