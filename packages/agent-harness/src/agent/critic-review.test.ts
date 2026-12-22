import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, expectTypeOf, it, vi } from "vitest";
import type { ModelProvider, ModelRequest, ModelResponse } from "@omega/core";
import type { CriticChangeSet, CriticOptions, CriticTask, CriticVerdict } from "./index.js";

// A missing B1.2 module at BASE must be an individual assertion failure, not a suite collection error.
const path = "./critic-review.js";
const api = await import(/* @vite-ignore */ path).catch(() => undefined) as typeof import("./critic-review.js") | undefined;
const barrel = await import("./index.js");
async function load() {
  expect(api?.critic, "critic-review must export standalone critic()").toBeTypeOf("function");
  return api!;
}
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
const filename = "inventory.txt";
const marker = "inventory is empty";
const changeSet: CriticChangeSet = { diff: `--- /dev/null\n+++ b/${filename}\n@@ -0,0 +1 @@\n+${marker}\n`, changedFiles: [filename] };
const pass = { content: JSON.stringify({ verdict: "PASS", failures: [] }) };
const finding = { claim: "The inventory has no entries.", command: `cat ${filename}`, evidence: marker };
const fail = { content: JSON.stringify({ verdict: "FAIL", failures: [finding] }) };
const shell = (command: string): ModelResponse => ({ content: "", toolCalls: [{ id: "probe", name: "shell", arguments: { command } }] });

async function fixture() {
  const api = await load();
  const workdir = await mkdtemp(join(tmpdir(), "critic-contract-"));
  roots.push(workdir);
  const task: CriticTask = { goal: "Provide a nonempty inventory.", workdir };
  return { api, task };
}

async function scripted(...script: ModelResponse[]) {
  const { api, task } = await fixture();
  await writeFile(join(task.workdir, filename), `${marker}\n`);
  const { createHarnessAgent } = await import("./create-harness-agent.js");
  const { leanProfile } = await import("./profiles.js");
  const requests: ModelRequest[] = [];
  const provider: ModelProvider = {
    id: "scripted-critic", supports: ["text"], billing: "free", honorsMaxOutputTokens: true,
    hardBudget: { estimateInputTokens: () => 5 },
    async generate(request) {
      requests.push({ ...request, messages: structuredClone(request.messages) });
      const response = script[requests.length - 1];
      if (!response) throw new Error("Unexpected critic turn");
      return { ...response, usage: { inputTokens: 5, outputTokens: 2 } };
    },
  };
  const verdict = await api.critic(task, changeSet, {
    execution: "readonly", graderPaths: [], maxTurns: 4, maxTokens: 4096, budgetMs: 5000,
    createCriticAgent: caps => createHarnessAgent({ profile: { ...leanProfile(), webSearch: false }, provider,
      sandboxFor: caps.sandboxFor, traceSinks: caps.traceSinks }),
  });
  return { verdict, requests };
}

it("exports the standalone critic contract and shared review helpers from agent/index", async () => {
  const api = await load();
  expectTypeOf(api.critic).toMatchTypeOf<(task: CriticTask, changeSet: CriticChangeSet, options: CriticOptions) => Promise<CriticVerdict>>();
  for (const name of ["critic", "captureCriticSnapshot", "criticChanges", "withCriticReview"] as const) {
    expect(api[name]).toBeTypeOf("function");
    expect(barrel[name]).toBe(api[name]);
  }
});

it("builds a swarm-consumable change set from before and after snapshots", async () => {
  const { api, task } = await fixture();
  const before = await api.captureCriticSnapshot(task.workdir, []);
  await writeFile(join(task.workdir, filename), `${marker}\n`);
  const changes: CriticChangeSet = api.criticChanges(before, await api.captureCriticSnapshot(task.workdir, []));
  expect(changes.changedFiles).toEqual([filename]);
  expect(changes.diff).toContain(marker);
});

it("builds a withheld change set when a grader directory was present at capture", async () => {
  const { api, task } = await fixture();
  const grader = join(task.workdir, "assessment");
  await mkdir(grader);
  const before = await api.captureCriticSnapshot(task.workdir, [grader]);
  await rm(grader, { recursive: true });
  await writeFile(join(task.workdir, filename), marker);
  const changes = api.criticChanges(before, await api.captureCriticSnapshot(task.workdir, [grader]));
  expect(changes.changedFiles).toEqual([]);
  expect(changes.diff).not.toContain(marker);
  const factory = vi.fn(() => { throw new Error("Should not review a withheld diff without isolation"); });
  const verdict = await api.critic(task, changes, { execution: "readonly", createCriticAgent: factory });
  expect(factory).not.toHaveBeenCalled();
  expect(verdict).toMatchObject({ status: "skipped", pass: false, skipReason: "grader_path_present" });
});

it("accepts a caller-built change set and returns a metered standalone PASS", async () => {
  const { verdict, requests } = await scripted(pass);
  expect(requests).toHaveLength(1);
  expect(JSON.stringify(requests[0]!.messages)).toContain(marker);
  expect(verdict).toMatchObject({ pass: true, status: "pass", failures: [], executionMode: "readonly-fallback",
    usage: { turns: 1, tokens: 7, ms: expect.any(Number) } });
  expect(verdict.usage.ms).toBeGreaterThanOrEqual(0);
});

it("returns the supported claim, exact command, and evidence for a standalone FAIL", async () => {
  const { verdict, requests } = await scripted(shell(finding.command), fail);
  expect(requests).toHaveLength(2);
  expect(JSON.stringify(requests[1]!.messages.filter(m => m.role === "tool"))).toContain(marker);
  expect(verdict).toMatchObject({ pass: false, status: "fail", failures: [finding], executionMode: "readonly-fallback" });
});

it("answers the probes of a shell tool that resolved bash or zsh by path", async () => {
  // The shell tool spawns the shell OMEGA_SHELL/SHELL resolves (`/bin/zsh` on a default Mac), not the word `bash`.
  const bin = await mkdtemp(join(tmpdir(), "critic-login-shell-"));
  roots.push(bin);
  try {
    for (const name of ["bash", "zsh"]) {
      const loginShell = join(bin, name);
      await writeFile(loginShell, "#!/bin/sh\n", { mode: 0o755 });
      vi.stubEnv("OMEGA_SHELL", "");
      vi.stubEnv("SHELL", loginShell);
      const { verdict } = await scripted(shell(finding.command), fail);
      expect(verdict, name).toMatchObject({ pass: false, status: "fail", failures: [finding], executionMode: "readonly-fallback" });
    }
  } finally {
    vi.unstubAllEnvs();
  }
});

it("the read-only view answers a probe sent through any resolved bash or zsh, and no other program", async () => {
  const { criticSandbox } = await load();
  const view = criticSandbox({ ...changeSet, files: new Map([[filename, `${marker}\n`]]), listed: new Set([filename]) });
  for (const command of ["bash", "/bin/bash", "/usr/bin/zsh", "C:\\Program Files\\Git\\bin\\bash.exe"]) {
    await expect(view.run({ command, args: ["-lc", `cat ${filename}`] }), command).resolves.toMatchObject({ exitCode: 0, stdout: `${marker}\n` });
  }
  for (const command of ["sh", "/bin/dash", "python3", "/tmp/bash/node"]) {
    await expect(view.run({ command, args: ["-lc", `cat ${filename}`] }), command).rejects.toThrow();
  }
});

it("returns inconclusive rather than pass or fail for an unexecuted allegation", async () => {
  const { verdict } = await scripted(fail);
  expect(verdict).toMatchObject({ pass: false, status: "inconclusive", failures: [] });
});

it("rejects fallback evidence absent from the recorded command output", async () => {
  const invented = { ...finding, evidence: "unobserved excerpt" };
  const { verdict } = await scripted(shell(finding.command), { content: JSON.stringify({ verdict: "FAIL", failures: [invented] }) });
  expect(verdict).toMatchObject({ pass: false, status: "inconclusive", failures: [], skipReason: "no_evidence" });
});

it("retains metered responses when the reviewer later rejects", async () => {
  const { api, task } = await fixture();
  const verdict = await api.critic(task, changeSet, { execution: "readonly", createCriticAgent: caps => ({ runTask: async () => {
    for (const sink of caps.traceSinks) await sink.record({ kind: "model.responded", runId: "review", id: "response", traceId: "review", timestamp: new Date(0).toISOString(),
      data: { usage: { inputTokens: 8, outputTokens: 3 } } });
    throw new Error("scripted failure after metered response");
  } }) });
  expect(verdict).toMatchObject({ status: "inconclusive", usage: { turns: 1, tokens: 11 } });
});

it("readonly fallback refuses project execution and reports its execution mode", async () => {
  const { verdict, requests } = await scripted(shell("node --version"), pass);
  expect(requests).toHaveLength(2);
  const results = requests[1]!.messages.filter(m => m.role === "tool");
  expect(JSON.stringify(results)).toMatch(/refused|read.only|not allowed/i);
  expect(verdict.executionMode).toBe("readonly-fallback");
});

it("withholds all tool names until the trusted factory binds the supplied sandbox", async () => {
  const { api, task } = await fixture();
  let names: readonly string[] | undefined;
  await api.critic(task, changeSet, { execution: "readonly", createCriticAgent: () => ({
    runTask: async input => { names = input.allowedTools; throw new Error("No tools bound"); },
  }) });
  expect(names).toEqual([]);
});

it("skips an expired absolute deadline without calling the factory or treating it as pass", async () => {
  const { api, task } = await fixture();
  const createCriticAgent = vi.fn(() => { throw new Error("Expired task reached factory"); });
  const verdict = await api.critic({ ...task, deadline: { atMs: Date.now() - 1 } }, changeSet,
    { execution: "readonly", graderPaths: [], createCriticAgent });
  expect(createCriticAgent).not.toHaveBeenCalled();
  expect(verdict).toMatchObject({ pass: false, status: "skipped", failures: [], skipReason: expect.any(String), usage: { turns: 0, tokens: 0 } });
});

it("aborts an active reviewer at its wall budget and returns inconclusive within grace", async () => {
  const { api, task } = await fixture();
  let aborted = false;
  const budgetMs = 200;
  const start = performance.now();
  const verdict = await api.critic(task, changeSet, { execution: "readonly", graderPaths: [], budgetMs,
    createCriticAgent: () => ({ runTask: async input => {
      const signal = input.signal!;
      if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
      aborted = signal.aborted;
      throw new Error("Scripted reviewer canceled");
    } }),
  });
  expect(aborted).toBe(true);
  expect(performance.now() - start).toBeLessThan(budgetMs + 1000);
  expect(verdict).toMatchObject({ pass: false, status: "inconclusive", failures: [], skipReason: "timeout" });
}, 4000);

it("honors a relative TEST_DIR in standalone snapshot capture", async () => {
  const { api, task } = await fixture();
  vi.stubEnv("TEST_DIR", "assessment-fixture");
  try {
    await mkdir(join(task.workdir, "assessment-fixture"));
    const before = await api.captureCriticSnapshot(task.workdir);
    expect(before.graderPresent).toBe(true);
    expect(before.files.size).toBe(0);
  } finally { vi.unstubAllEnvs(); }
});

for (const phase of ["pre", "post", "cancel"] as const) it(`stops ${phase} snapshot work without starting a reviewer`, async () => {
  const { api, task } = await fixture();
  await writeFile(join(task.workdir, filename), marker);
  const controller = new AbortController();
  let inCheck = false, ticks = 0;
  const now = () => {
    if ((phase === "pre" && !inCheck) || (phase !== "pre" && inCheck)) ticks++;
    if (phase === "cancel" && ticks === 8) controller.abort();
    return ticks * 100;
  };
  const factory = vi.fn(() => { throw new Error("Unexpected review"); });
  const reviewed = api.withCriticReview(async input => {
    inCheck = true;
    await input.completionCheck!({ answer: "finished", workdir: task.workdir, signal: controller.signal });
    return { taskId: input.taskId, status: "completed", output: "finished", turns: 1, toolCalls: 0,
      toolsUsed: [], toolFailures: 0, artifacts: [], startedAtMs: 0, endedAtMs: 0 };
  }, { createCriticAgent: factory, execution: "readonly", revisionReserveMs: 1000, budgetMs: 1200 });
  const out = await reviewed({ ...task, taskId: "fixture", deadline: { at: 60_000, now }, signal: controller.signal });
  expect(out.output).toBe("finished");
  expect(factory).not.toHaveBeenCalled();
  expect(out.criticReview.criticMs).toBeGreaterThanOrEqual(600);
  expect(out.criticReview.skipReason).toMatch(/^(timeout|no_time)$/);
});

it("anchors a relative caller deadline before pre-run capture", async () => {
  const { api, task } = await fixture();
  const now = () => 500;
  let forwarded: import("./contract.js").AgentTaskInput["deadline"];
  const reviewed = api.withCriticReview(async input => {
    forwarded = input.deadline;
    return { taskId: input.taskId, status: "completed", output: "finished", turns: 1, toolCalls: 0,
      toolsUsed: [], toolFailures: 0, artifacts: [], startedAtMs: 500, endedAtMs: 500 };
  });
  await reviewed({ ...task, taskId: "fixture", deadline: { inMs: 200_000, now } });
  expect(forwarded).toEqual({ at: 200_500, now });
});

it("charges snapshot time to the review budget but not time in the primary run", async () => {
  const { api, task } = await fixture();
  let t = 1000;
  const now = () => (t += 5);
  let offered = 0;
  const answer = { taskId: "fixture", status: "completed" as const, output: "finished", turns: 1, toolCalls: 0,
    toolsUsed: [], toolFailures: 0, artifacts: [], startedAtMs: 0, endedAtMs: 0 };
  const run = api.withCriticReview(async input => {
    t += 40_000;
    await input.completionCheck!({ answer: answer.output, workdir: task.workdir, signal: new AbortController().signal });
    return answer;
  }, { execution: "readonly", budgetMs: 5000, revisionReserveMs: 1000, createCriticAgent: () => ({
    runTask: async input => { offered = input.deadline!.inMs!; return { ...answer, output: pass.content! }; },
  }) });
  const out = await run({ ...task, taskId: "fixture", deadline: { inMs: 100_000, now } });
  expect(out.criticReview.verdict).toBe("pass");
  expect(offered).toBeGreaterThan(0);
  expect(offered).toBeLessThan(4950);
  expect(out.criticReview.criticMs).toBeGreaterThanOrEqual(50);
  expect(out.criticReview.criticMs).toBeLessThan(5000);
});
