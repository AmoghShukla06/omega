import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FileWorkflowRunStore, type AgentWorkflow, type SandboxNetworkNoneHostInput } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { main } from "./index.js";
import { initCommand } from "./init-command.js";

// The default `omega init` project is governed, so its workflow waits at a required
// "Policy approval" step (core builder.ts createWorkflowFromBuilderBrief). That wait was silent: init named only the
// template, and `omega workflow run` printed `Status: waiting` and the raw waiting JSON. Init now names the step and
// the approve command, --json carries workflowApproval, and a run waiting at an approval prints its approve command.

const HOLDS = () => ({ ok: true as const, executable: "/usr/bin/unshare", args: ["--user", "--map-current-user", "--net", "--"] });
const LINUX_HOLDS: SandboxNetworkNoneHostInput = { platform: "linux", probeNamespace: HOLDS, probeDocker: () => { throw new Error("not asked"); } };

const approvalWorkflow: AgentWorkflow = {
  id: "fw119-approval",
  name: "fw119 approval",
  entryNodeIds: ["input"],
  outputNodeId: "final",
  nodes: [
    { id: "input", kind: "input" },
    { id: "gate", kind: "approval", label: "Release sign-off", config: { approvalId: "ship", required: true } },
    { id: "final", kind: "output", config: { inputFrom: "nodes.gate" } }
  ],
  edges: [
    { id: "input-gate", source: "input", target: "gate" },
    { id: "gate-final", source: "gate", target: "final" }
  ]
};

const waitWorkflow: AgentWorkflow = {
  id: "fw119-wait",
  name: "fw119 wait",
  entryNodeIds: ["input"],
  outputNodeId: "final",
  nodes: [
    { id: "input", kind: "input" },
    { id: "reply", kind: "wait", config: { resumeKey: "customer-reply" } },
    { id: "final", kind: "output", config: { input: { order: "{{nodes.reply.value}}" } } }
  ],
  edges: [
    { id: "input-reply", source: "input", target: "reply" },
    { id: "reply-final", source: "reply", target: "final" }
  ]
};

let dir = "";
let stdout = "";
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "omega-fw119-"));
  stdout = "";
  for (const [name, variable] of [["home", "HOME"], ["omega-home", "OMEGA_HOME"], ["brain", "OMEGA_BRAIN_DIR"]] as const) {
    await mkdir(path.join(dir, name), { recursive: true });
    vi.stubEnv(variable, path.join(dir, name));
  }
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  process.exitCode = undefined;
  await rm(dir, { recursive: true, force: true });
});

function capturedInit(): { io: { stdout: { write(chunk: string): void }; stderr: { write(chunk: string): void }; sandboxNetworkHost: SandboxNetworkNoneHostInput; pnpmVersion: () => string }; text(): string } {
  let out = "";
  return {
    io: { stdout: { write(chunk: string) { out += chunk; } }, stderr: { write(chunk: string) { out += chunk; } }, sandboxNetworkHost: LINUX_HOLDS, pnpmVersion: () => "10.12.1" },
    text: () => out
  };
}

async function runWorkflow(workflow: AgentWorkflow, extra: readonly string[]): Promise<string> {
  const file = path.join(dir, `${workflow.id}.json`);
  await writeFile(file, JSON.stringify(workflow));
  vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
    stdout += String(chunk);
    return true;
  });
  await main(["workflow", "run", file, "--input", "T-1", ...extra]);
  vi.mocked(process.stdout.write).mockRestore();
  return stdout;
}

describe("omega init names the approval step its default workflow waits at", () => {
  it("prints the step and where to approve it, and --json carries workflowApproval", async () => {
    const text = capturedInit();
    expect(await initCommand([path.join(dir, "desk"), "--model", "echo"], text.io)).toBe(0);
    // Walk 2 S2 and RC walk 3 R2: omega dev's next-step note says what waits (Studio workflow runs), so it does not
    // contradict `omega run`, whose own note says it runs the agent in this terminal.
    expect(text.text()).toContain("  omega dev           next: opens Studio; workflow runs wait for your approval under \"Waiting for you\"\n");
    expect(text.text()).not.toContain("every run waits");
    expect(text.text()).not.toContain("<runId>");
    const json = capturedInit();
    expect(await initCommand([path.join(dir, "desk-json"), "--model", "echo", "--json"], json.io)).toBe(0);
    expect(JSON.parse(json.text())).toMatchObject({ workflowApproval: { nodeId: "approval", approvalId: "policy-approval", label: "Policy approval", required: true } });
  });

  it("prints neither when the scaffolded workflow has no approval step (--category research)", async () => {
    const text = capturedInit();
    expect(await initCommand([path.join(dir, "lab"), "--model", "echo", "--category", "research"], text.io)).toBe(0);
    expect(text.text()).not.toContain("Workflow: every run waits at");
    expect(text.text()).not.toContain("wait for your approval");
    const json = capturedInit();
    expect(await initCommand([path.join(dir, "lab-json"), "--model", "echo", "--category", "research", "--json"], json.io)).toBe(0);
    expect(JSON.parse(json.text())).not.toHaveProperty("workflowApproval");
  });
});

describe("omega workflow run names the command that approves a run waiting at an approval step", () => {
  it("prints the run id and the approve command, and that command approves the run", async () => {
    const storePath = path.join(dir, "runs.json");
    const out = await runWorkflow(approvalWorkflow, ["--run-store", storePath]);
    expect(out).toContain("Status: waiting\n");
    const runs = await new FileWorkflowRunStore(storePath).list();
    expect(runs).toHaveLength(1);
    expect(runs[0]!.run.checkpoints[0]).toMatchObject({
      phase: "after_superstep",
      superstep: -1,
      nextNodeIds: ["input"]
    });
    const id = runs[0]!.id;
    expect(out).toContain(`Waiting for approval ship at node gate. Approve: omega workflow approve ${id} --approval ship --run-store ${storePath}   Reject: add --reject --reason "<why>"\n`);
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    await main(["workflow", "approve", id, "--approval", "ship", "--run-store", storePath, "--json"]);
    expect((await new FileWorkflowRunStore(storePath).get(id))?.status).toBe("succeeded");
  });

  it("prints nothing for a run waiting at a wait step, or a run that is not stored (--no-run-store)", async () => {
    const waiting = await runWorkflow(waitWorkflow, ["--run-store", path.join(dir, "wait-runs.json")]);
    expect(waiting).toContain("Status: waiting\n");
    expect(waiting).not.toContain("Waiting for approval");
    stdout = "";
    const ephemeral = await runWorkflow(approvalWorkflow, ["--no-run-store"]);
    expect(ephemeral).toContain("Status: waiting\n");
    expect(ephemeral).not.toContain("Waiting for approval");
  });
});

// New seams are read through a namespace so the red tests still compile before the exports exist.
import * as cli from "./cli-main.js";
import * as initModule from "./init-command.js";
import { spawnSync } from "node:child_process";
import type { AgentWorkflowRunOutput, JsonObject } from "@omega/core";

const SAVED_KEY = "cobaltwillowpaperlantern"; // Prefix-free: only the connect store identifies it as a key.
const MASKED_ARGUMENT_WARNING = "(replace [redacted] with the real values)";

type PrintRun = (input: {
  providerId: string; path: string; result: AgentWorkflowRunOutput; traceEvents: number; runStorePath: string; json: boolean;
}) => void;

function rawRunText(result: AgentWorkflowRunOutput, runStorePath: string, providerId = "echo"): string {
  const print = (cli as unknown as { printWorkflowRun?: PrintRun }).printWorkflowRun;
  expect(typeof print).toBe("function");
  let text = "";
  const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => { text += String(chunk); return true; });
  try {
    print!({ providerId, path: "workflow.json", result, traceEvents: 0, runStorePath, json: false });
  } finally {
    spy.mockRestore();
  }
  return text;
}

function waitingLines(text: string): string[] {
  return text.split("\n").filter((line) => line.startsWith("Waiting for approval"));
}

function approveCommands(text: string): string[] {
  return waitingLines(text).map((line) => {
    const command = /\. Approve: (omega .*?)   Reject: add --reject --reason "<why>"$/u.exec(line)?.[1];
    expect(command).toBeDefined();
    return command!;
  });
}

// Let a POSIX shell parse the displayed command, but replace omega with an argv-only function.
function displayedArgv(command: string): string[] {
  const parsed = spawnSync("/bin/sh", ["-c", `omega() { printf '%s\\000' "$@"; }; ${command}`], {
    cwd: dir, encoding: "utf8", env: { PATH: "/usr/bin:/bin", HOME: dir }
  });
  expect(parsed.status).toBe(0);
  expect(parsed.stderr).toBe("");
  expect(parsed.stdout.endsWith("\0")).toBe(true);
  return parsed.stdout.slice(0, -1).split("\0");
}

function withApprovalId(approvalId: string): AgentWorkflow {
  return { ...approvalWorkflow, nodes: approvalWorkflow.nodes.map((node) => node.kind === "approval" ? { ...node, config: { ...node.config, approvalId } } : node) };
}

async function saveTestKey(): Promise<void> {
  vi.stubEnv("OMEGA_PROFILE", "default");
  await writeFile(path.join(dir, "omega-home", "connect.json"), JSON.stringify({
    version: 1, tosAcknowledged: false,
    credentials: { openai: { vendor: "openai", authMode: "apiKey", secret: SAVED_KEY, source: "manual" } }
  }), { mode: 0o600 });
}

async function storedRun(workflow = approvalWorkflow): Promise<AgentWorkflowRunOutput> {
  const storePath = path.join(dir, "seed-runs.json");
  await runWorkflow(workflow, ["--run-store", storePath]);
  const records = await new FileWorkflowRunStore(storePath).list();
  expect(records).toHaveLength(1);
  return records[0]!.run;
}

describe("fw119 H1: approval hints mask their own values, not just the output boundary", () => {
  it.each(["approval", "store"] as const)("runMain masks a saved key in the %s argument and warns that the command needs real values", async (field) => {
    await saveTestKey();
    const workflow = field === "approval" ? withApprovalId(SAVED_KEY) : approvalWorkflow;
    const file = path.join(dir, "secret-workflow.json");
    const storePath = path.join(dir, field === "store" ? `${SAVED_KEY}-runs.json` : "runs.json");
    await writeFile(file, JSON.stringify(workflow));
    let text = "";
    const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => { text += String(chunk); return true; });
    try {
      await cli.runMain(["workflow", "run", file, "--input", "T-1", "--run-store", storePath]);
    } finally {
      spy.mockRestore();
    }
    expect(text).not.toContain(SAVED_KEY);
    expect(waitingLines(text)).toHaveLength(1);
    expect(waitingLines(text)[0]).toContain("[redacted]");
    expect(waitingLines(text)[0]).toContain(`Approve: ${MASKED_ARGUMENT_WARNING} omega workflow approve`);
  });

  it.each(["approval", "store", "run", "node"] as const)("printWorkflowRun masks the %s value before any output wrapper runs", async (field) => {
    await saveTestKey();
    const workflow = field === "approval" ? withApprovalId(SAVED_KEY) : field === "node" ? {
      ...approvalWorkflow,
      nodes: approvalWorkflow.nodes.map((node) => node.id === "gate" ? { ...node, id: SAVED_KEY } : node),
      edges: approvalWorkflow.edges.map((edge) => ({ ...edge, source: edge.source === "gate" ? SAVED_KEY : edge.source, target: edge.target === "gate" ? SAVED_KEY : edge.target }))
    } : approvalWorkflow;
    const run = await storedRun(workflow);
    const lines = waitingLines(rawRunText(field === "run" ? { ...run, id: SAVED_KEY } : run,
      path.join(dir, field === "store" ? `${SAVED_KEY}-runs.json` : "runs.json")));
    // Other pre-existing printer fields are the output boundary's job; fw119 must mask its own hint.
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain(SAVED_KEY);
    expect(lines[0]).toContain("[redacted]");
    if (field !== "node") expect(lines[0]).toContain(MASKED_ARGUMENT_WARNING);
    else expect(lines[0]).not.toContain(MASKED_ARGUMENT_WARNING);
  });

  it("the init text line and JSON workflowApproval mask saved ids and labels without changing the workflow", async () => {
    await saveTestKey();
    const workflow: AgentWorkflow = { ...approvalWorkflow, nodes: [{ id: SAVED_KEY, kind: "approval", label: `Review ${SAVED_KEY}`, config: { approvalId: SAVED_KEY } }] };
    const seams = initModule as unknown as {
      writeInitWorkflowApprovalLine?: (io: ReturnType<typeof capturedInit>["io"], workflow: AgentWorkflow) => void;
      initWorkflowApprovalField?: (workflow: AgentWorkflow) => { workflowApproval?: { nodeId: string; approvalId: string; label: string; required: boolean } };
    };
    expect(typeof seams.writeInitWorkflowApprovalLine).toBe("function");
    expect(typeof seams.initWorkflowApprovalField).toBe("function");
    const captured = capturedInit();
    seams.writeInitWorkflowApprovalLine!(captured.io, workflow);
    expect(captured.text()).not.toContain(SAVED_KEY);
    expect(captured.text()).toContain("Review [redacted] (approval [redacted])");
    expect(captured.text()).toContain(`until it is approved: ${MASKED_ARGUMENT_WARNING} omega workflow approve <runId>`);
    expect(seams.initWorkflowApprovalField!(workflow)).toEqual({ workflowApproval: {
      nodeId: "[redacted]", approvalId: "[redacted]", label: "Review [redacted]", required: true
    } });
    expect((initModule as unknown as { initWorkflowApproval?: (value: AgentWorkflow) => { approvalId: string } | undefined }).initWorkflowApproval?.(workflow)?.approvalId).toBe(SAVED_KEY);
  });
});

describe("fw119 H2: displayed approval argv survives POSIX shell parsing", () => {
  it.each([
    { approvalId: "ship now", runId: "run one", store: "team runs.json" },
    { approvalId: "reviewer's sign-off", runId: "run'one", store: "team's runs.json" },
    { approvalId: "ship; : $HOME $(printf expanded) *", runId: "run$(printf expanded)", store: "team [ab]; $HOME.json" }
  ])("quotes spaces, apostrophes and metacharacters: $store", async ({ approvalId, runId, store }) => {
    const run = await storedRun(withApprovalId(approvalId));
    const storePath = path.join(dir, store);
    const commands = approveCommands(rawRunText({ ...run, id: runId }, storePath));
    expect(commands).toHaveLength(1);
    expect(displayedArgv(commands[0]!)).toEqual(["workflow", "approve", runId, "--approval", approvalId, "--run-store", storePath]);
    if (approvalId.includes("'")) expect(commands[0]).toContain("'\"'\"'");
  });

  it("the displayed command with a spaced and quoted store path approves the stored run", async () => {
    const storePath = path.join(dir, "team's runs.json");
    const text = await runWorkflow(approvalWorkflow, ["--run-store", storePath]);
    const argv = displayedArgv(approveCommands(text)[0]!);
    expect(argv.at(-1)).toBe(storePath);
    const spy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try { await main([...argv, "--json"]); } finally { spy.mockRestore(); }
    expect((await new FileWorkflowRunStore(storePath).list())[0]?.status).toBe("succeeded");
  });

  it("init quotes its dynamic approval argument but keeps the run-id placeholder", () => {
    const writeLine = (initModule as unknown as { writeInitWorkflowApprovalLine?: (io: ReturnType<typeof capturedInit>["io"], workflow: AgentWorkflow) => void }).writeInitWorkflowApprovalLine;
    expect(typeof writeLine).toBe("function");
    const approvalId = "reviewer's $HOME sign-off";
    const captured = capturedInit();
    writeLine!(captured.io, withApprovalId(approvalId));
    const command = captured.text().slice(captured.text().indexOf("omega workflow approve")).trimEnd();
    expect(displayedArgv(command.replace("<runId>", "run-one"))).toEqual(["workflow", "approve", "run-one", "--approval", approvalId]);
  });
});

describe("fw119 H3: --reject is a decision flag only outside option values", () => {
  it.each([false, true])("the printed command for approval id --reject makes the requested decision (reject=%s)", async (reject) => {
    const storePath = path.join(dir, "runs.json");
    const text = await runWorkflow(withApprovalId("--reject"), ["--run-store", storePath]);
    expect(text).toContain("--approval --reject");
    expect(text).toContain('Reject: add --reject --reason "<why>"');
    // A rejection needs a reason on every surface (RL G9), so the rejecting call gives one.
    const argv = displayedArgv(`${approveCommands(text)[0]!}${reject ? " --reject --reason Not-ready" : ""}`);
    const spy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try { await main([...argv, "--json"]); } finally { spy.mockRestore(); }
    const record = (await new FileWorkflowRunStore(storePath).list())[0]!;
    // The fixture's gate is required with no branch on its decision, so a rejection fails the run (core's
    // documented contract); the decision is pinned by the step core records for approval id --reject.
    const gate = record.run.steps.filter((step) => step.nodeId === "gate").at(-1);
    if (reject) {
      expect(record.status).toBe("refused");
      expect(gate).toMatchObject({ status: "failed", metadata: { failure: "approval_rejected", approvalId: "--reject" } });
    } else {
      expect(record.status).toBe("succeeded");
      expect(gate?.output).toMatchObject({ approved: true, approvalId: "--reject" });
    }
  });

  it.each([
    { approvalId: "ship", routed: false }, { approvalId: "--reject", routed: false },
    { approvalId: "ship", routed: true }, { approvalId: "--reject", routed: true }
  ])("approval id $approvalId with a trailing --reject is the same rejection as a normal id (routed=$routed)", async ({ approvalId, routed }) => {
    const storePath = path.join(dir, "runs.json");
    const base = withApprovalId(approvalId);
    // routed: the gate's edge carries a condition, so the workflow routes on the decision and a rejection does not fail it.
    const workflow: AgentWorkflow = routed
      ? { ...base, edges: base.edges.map((edge) => edge.source === "gate" ? { ...edge, kind: "branch", condition: { path: "output.kind", equals: "approval" } } : edge) }
      : base;
    const text = await runWorkflow(workflow, ["--run-store", storePath]);
    const argv = displayedArgv(`${approveCommands(text)[0]!} --reject --reason Not-ready`); // a rejection needs a reason (RL G9)
    expect(argv[argv.indexOf("--approval") + 1]).toBe(approvalId);
    const spy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try { await main([...argv, "--json"]); } finally { spy.mockRestore(); }
    const record = (await new FileWorkflowRunStore(storePath).list())[0]!;
    const gate = record.run.steps.filter((step) => step.nodeId === "gate").at(-1);
    if (routed) {
      expect(record.status).toBe("succeeded");
      expect(gate?.output).toMatchObject({ approved: false, approvalId });
    } else {
      expect(record.status).toBe("refused");
      expect(gate).toMatchObject({ status: "failed", error: `Approval ${approvalId} was rejected: Not-ready`,
        metadata: { failure: "approval_rejected", approvalId } });
    }
  });

  it.each(["--reason", "--approver"])("--reject used as the %s value is not a rejection", async (flag) => {
    const storePath = path.join(dir, "runs.json");
    const text = await runWorkflow(approvalWorkflow, ["--run-store", storePath]);
    const argv = displayedArgv(approveCommands(text)[0]!);
    // --approver names one of the CLI user's own identities (KI #50), so make "--reject" one through OMEGA_APPROVER.
    if (flag === "--approver") vi.stubEnv("OMEGA_APPROVER", "--reject");
    const spy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try { await main([...argv, flag, "--reject", "--json"]); } finally { spy.mockRestore(); }
    const record = (await new FileWorkflowRunStore(storePath).list())[0]!;
    expect(record.run.steps.filter((step) => step.nodeId === "gate").at(-1)?.output).toMatchObject({ approved: true });
  });
});

function parallelApprovals(includeWait: boolean): AgentWorkflow {
  return {
    id: "parallel-sign-off", name: "Parallel sign-off", entryNodeIds: ["input"], outputNodeId: "final",
    nodes: [
      { id: "input", kind: "input" },
      { id: "left", kind: "approval", config: { approvalId: "ship" } },
      includeWait ? { id: "right", kind: "wait", config: { resumeKey: "reply" } } : { id: "right", kind: "approval", config: { approvalId: "finance" } },
      { id: "final", kind: "output", config: { input: { left: "{{nodes.left}}", right: "{{nodes.right}}" } } }
    ],
    edges: [
      { id: "a", source: "input", target: "left" }, { id: "b", source: "input", target: "right" },
      { id: "c", source: "left", target: "final" }, { id: "d", source: "right", target: "final" }
    ]
  };
}

function nestedApprovalWorkflow(workflow: AgentWorkflow, nodeId: string): AgentWorkflow {
  return {
    id: `${nodeId}-parent`, name: `${nodeId} parent`, entryNodeIds: [nodeId], outputNodeId: "out",
    nodes: [
      { id: nodeId, kind: "workflow", config: { workflow: workflow as unknown as JsonObject } },
      { id: "out", kind: "output", config: { inputFrom: `nodes.${nodeId}` } }
    ],
    edges: [{ id: "a", source: nodeId, target: "out" }]
  };
}

describe("fw119 H4: every pending approval gets one hint", () => {
  it.each([false, true])("prints each parallel approval and no wait-only hint (includeWait=%s)", async (includeWait) => {
    const storePath = path.join(dir, "parallel.json");
    const text = await runWorkflow(parallelApprovals(includeWait), ["--run-store", storePath]);
    const record = (await new FileWorkflowRunStore(storePath).list())[0]!;
    expect(Array.isArray((record.run.output as JsonObject).waiting)).toBe(true);
    expect(waitingLines(text)).toHaveLength(includeWait ? 1 : 2);
    expect(text).toContain("Waiting for approval ship at node left.");
    if (!includeWait) expect(text).toContain("Waiting for approval finance at node right.");
    else expect(waitingLines(text).join("\n")).not.toContain("reply");
    const ids = approveCommands(text).map((command) => { const argv = displayedArgv(command); return argv[argv.indexOf("--approval") + 1]; });
    expect(ids).toEqual(includeWait ? ["ship"] : ["ship", "finance"]);
  });

  it.each([false, true])("uses scoped nested pending approvals without repeating the first (includeWait=%s)", async (includeWait) => {
    const storePath = path.join(dir, "nested.json");
    const workflow = nestedApprovalWorkflow(nestedApprovalWorkflow(parallelApprovals(includeWait), "review"), "outer");
    const text = await runWorkflow(workflow, ["--run-store", storePath]);
    expect(waitingLines(text)).toHaveLength(includeWait ? 1 : 2);
    const argv = approveCommands(text).map(displayedArgv);
    expect(argv.map((args) => args[args.indexOf("--approval") + 1])).toEqual(includeWait ? ["outer/review/ship"] : ["outer/review/ship", "outer/review/finance"]);
    const spy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      for (const args of argv) await main([...args, "--json"]);
    } finally { spy.mockRestore(); }
    const record = (await new FileWorkflowRunStore(storePath).list())[0]!;
    expect(record.status).toBe(includeWait ? "waiting" : "succeeded");
    expect(waitingLines(rawRunText(record.run, storePath))).toEqual([]);
  });

  it("uses the current checkpoint, not stale display output, and omits server hints", async () => {
    const run = await storedRun(parallelApprovals(false));
    const result = { ...run, output: { waiting: { kind: "approval", nodeId: "old", approvalId: "already-answered" } } };
    const text = rawRunText(result, path.join(dir, "runs.json"));
    expect(waitingLines(text)).toHaveLength(2);
    expect(waitingLines(text).join("\n")).not.toContain("already-answered");
    expect(waitingLines(rawRunText(result, path.join(dir, "runs.json"), "server:local"))).toEqual([]);
  });
});
