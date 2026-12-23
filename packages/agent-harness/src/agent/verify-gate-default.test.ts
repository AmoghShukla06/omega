// The strict verify gate is ON by default for a single-agent harness run; "off" turns it off. A scripted provider, temp workdirs
// and the harness's own tools; no network. `verify-gate-off-baseline.fixture.json` is what the same run recorded before the gate existed.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  InMemoryTraceSink, VERIFY_GATE_NUDGE_TEXT,
  type JsonObject, type Message, type ModelProvider, type ModelRequest, type ModelResponse
} from "@omega/core";
import { functionModel } from "@omega/core/testing";
import type { AgentTaskInput, AgentTaskResult } from "./contract.js";
import { createHarnessAgent } from "./create-harness-agent.js";
import { leanProfile, longHorizonV2Profile, societyProfile, type HarnessProfile } from "./profiles.js";

// Every file read discovery makes, and every gate built, goes through this recorder.
const discovery = vi.hoisted(() => ({ reads: [] as string[], built: 0 }));
vi.mock("./verify-gate.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./verify-gate.js")>();
  const fs = await import("node:fs");
  const record = <T>(fn: (path: string) => T) => (path: string): T => { discovery.reads.push(path); return fn(path); };
  return {
    ...actual,
    createVerifyGate: (workdir: string, options: Parameters<typeof actual.createVerifyGate>[1] = {}) => {
      discovery.built += 1;
      return actual.createVerifyGate(workdir, {
        ...options,
        fs: {
          lstat: record((path) => { try { return fs.lstatSync(path); } catch { return undefined; } }),
          readdir: record((path) => fs.readdirSync(path)),
          readFile: record((path) => fs.readFileSync(path, "utf8")),
          readlink: record((path) => fs.readlinkSync(path))
        }
      });
    }
  };
});
beforeEach(() => { discovery.reads.length = 0; discovery.built = 0; });
// The shell tool runs, and its evidence names, the shell OMEGA_SHELL or SHELL resolves; the default keeps the baseline host-independent.
beforeEach(() => { vi.stubEnv("OMEGA_SHELL", ""); vi.stubEnv("SHELL", ""); });
afterEach(() => { vi.unstubAllEnvs(); });

// Since re-pinned for file_write's append mode, the only change: its longer description, the `mode` property
// (overwrite | append) and `idempotent: false` in each recorded request.
const BASELINE = resolve(import.meta.dirname, "verify-gate-off-baseline.fixture.json");
const roots: string[] = [];
function workspace(files: Record<string, string> = { "package.json": JSON.stringify({ name: "p", scripts: { test: "node t.js" } }) }): string {
  const parent = resolve(process.cwd(), ".omega/verify-gate");
  mkdirSync(parent, { recursive: true });
  const root = mkdtempSync(join(parent, "default-"));
  roots.push(root);
  for (const [name, text] of Object.entries(files)) writeFileSync(join(root, name), text);
  return root;
}
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

class ScriptedProvider implements ModelProvider {
  readonly id = "gate-default-script";
  readonly supports = ["text"] as const;
  readonly requests: ModelRequest[] = [];
  constructor(readonly script: readonly ModelResponse[]) {}
  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.requests.push(JSON.parse(JSON.stringify({ ...request, signal: undefined })) as ModelRequest);
    return this.script[Math.min(this.requests.length - 1, this.script.length - 1)]!;
  }
}
const done: ModelResponse = { content: "Finished." };
const call = (name: string, args: JsonObject, id: string): ModelResponse => ({ content: "", toolCalls: [{ id, name, arguments: args }] });
const SCRIPT = [call("file_write", { path: "answer.txt", content: "42\n" }, "write-1"), call("shell", { command: "ls" }, "shell-1"), done] as const;
const gateMessages = (messages: readonly Message[]) => messages.filter((m) => m.role === "user" && m.metadata?.runtimeContinuation === "verify_before_finish");

interface Run { readonly result: AgentTaskResult; readonly provider: ScriptedProvider; readonly trace: InMemoryTraceSink; readonly workdir: string }
async function runSingle(profileOverrides: Partial<HarnessProfile> = {}, task: Partial<AgentTaskInput> = {}): Promise<Run> {
  const provider = new ScriptedProvider(SCRIPT);
  const trace = new InMemoryTraceSink();
  const workdir = workspace();
  const result = await createHarnessAgent({ profile: { ...leanProfile(), webSearch: false, toolConcurrency: 1, ...profileOverrides }, provider, traceSinks: [trace], sandboxKind: "local" })
    .runTask({ taskId: "default", goal: "Write answer.txt.", workdir, maxTurns: 12, allowedTools: ["file_write", "shell"], ...task });
  return { result, provider, trace, workdir };
}
const sentGateMessages = (run: Run) => gateMessages(run.provider.requests.at(-1)!.messages);

/** What a run looks like to a caller, with the parts that differ between runs of the same script removed. */
function snapshot(run: Run) {
  const text = (value: unknown) => JSON.stringify(value).replaceAll(run.workdir, "<workdir>").replace(/"omegaMemory\w+AtMs":\d+/gu, '"omegaMemoryAtMs":0');
  return {
    requests: JSON.parse(text(run.provider.requests)) as unknown,
    transcript: run.provider.requests.at(-1)!.messages.map((m) => `${m.role}:${typeof m.content === "string" ? m.content : "[parts]"}`),
    traceKinds: run.trace.events.map((event) => event.kind),
    resultKeys: Object.keys(run.result).sort()
  };
}

describe("the gate is on by default for a single-agent run", () => {
  it("sends a run that wrote and then ran only `ls` back once, with the fixed text", async () => {
    const run = await runSingle();
    expect(run.result.status).toBe("completed");
    expect(run.result.verifyGate).toMatchObject({ nudges: 1, qualifyingChecks: 0, fallback: false });
    expect(sentGateMessages(run)).toHaveLength(1);
    expect(sentGateMessages(run)[0]?.content).toBe(VERIFY_GATE_NUDGE_TEXT);
    expect(discovery.built).toBe(1);
  });
});

describe("explicit off is the behaviour before the gate existed", () => {
  const recorded = (): ReturnType<typeof snapshot> => JSON.parse(readFileSync(BASELINE, "utf8")) as ReturnType<typeof snapshot>;
  it("records the baseline when asked to (never in a normal run)", async () => {
    if (process.env.OMEGA_RECORD_VERIFY_GATE_BASELINE !== "1") return;
    writeFileSync(BASELINE, `${JSON.stringify(snapshot(await runSingle()), null, 2)}\n`);
  });
  it.skipIf(process.env.OMEGA_RECORD_VERIFY_GATE_BASELINE === "1").each([
    ["the profile", { verifyGate: "off" as const }, {}],
    ["the task", {}, { verifyGate: "off" as const }]
  ])("off on %s: requests, transcript, trace events and result keys equal the baseline, and discovery reads nothing", async (_where, profile, task) => {
    expect(existsSync(BASELINE)).toBe(true);
    const run = await runSingle(profile, task);
    expect(snapshot(run)).toEqual(recorded());
    expect("verifyGate" in run.result).toBe(false);
    expect(sentGateMessages(run)).toHaveLength(0);
    expect(discovery.built).toBe(0);
    expect(discovery.reads).toEqual([]);
  });
  it("the same run with the gate on does read the workdir", async () => {
    await runSingle({}, { verifyGate: "strict" });
    expect(discovery.reads.length).toBeGreaterThan(0);
  });
});

describe("which setting wins", () => {
  it("a task's off beats the profile's strict", async () => {
    const run = await runSingle({ verifyGate: "strict" }, { verifyGate: "off" });
    expect("verifyGate" in run.result).toBe(false);
    expect(sentGateMessages(run)).toHaveLength(0);
    expect(discovery.built).toBe(0);
  });
  it("a task's strict beats the profile's off", async () => {
    const run = await runSingle({ verifyGate: "off" }, { verifyGate: "strict" });
    expect(run.result.verifyGate).toMatchObject({ nudges: 1 });
    expect(sentGateMessages(run)).toHaveLength(1);
  });
  it("the profile's setting applies when the task has none", async () => {
    expect("verifyGate" in (await runSingle({ verifyGate: "off" })).result).toBe(false);
    expect((await runSingle({ verifyGate: "strict" })).result.verifyGate).toMatchObject({ nudges: 1 });
  });
  it.each([
    ["the task", {}, { verifyGate: "loose" }],
    ["the profile", { verifyGate: "loose" }, {}],
    ["the task, over a valid profile value", { verifyGate: "off" }, { verifyGate: true }]
  ])("a value that is neither strict nor off on %s throws a TypeError naming both", async (_where, profile, task) => {
    await expect(runSingle(profile as Partial<HarnessProfile>, task as unknown as Partial<AgentTaskInput>))
      .rejects.toThrow(expect.objectContaining({ name: "TypeError", message: expect.stringMatching(/"strict".*"off"/u) }));
  });
});

describe("a completion check's repair run uses the same gate", () => {
  it("builds one gate for the task and passes it to both runs", async () => {
    const run = await runSingle({}, { completionCheck: () => ({ passed: false, reason: "wrong" }) });
    expect(run.result.taskCheck?.repairs).toBe(1);
    expect(discovery.built).toBe(1);
    expect(run.result.verifyGate).toBeDefined();
  });
  it("off builds none for either run", async () => {
    const run = await runSingle({ verifyGate: "off" }, { completionCheck: () => ({ passed: false, reason: "wrong" }) });
    expect(run.result.taskCheck?.repairs).toBe(1);
    expect(discovery.built).toBe(0);
    expect("verifyGate" in run.result).toBe(false);
  });
});

describe("known interactions", () => {
  it("the long-horizon-v2 profile's bounded reminder is replaced by the gate for the run: one nudge, then the finish is allowed", async () => {
    const provider = new ScriptedProvider([call("file_write", { path: "answer.txt", content: "42\n" }, "write-1"), done]);
    const result = await createHarnessAgent({ profile: { ...longHorizonV2Profile(), organs: leanProfile().organs, webSearch: false }, provider, sandboxKind: "local" })
      .runTask({ taskId: "v2", goal: "Write answer.txt.", workdir: workspace(), maxTurns: 12, allowedTools: ["file_write", "shell"] });
    expect(result.verifyGate).toMatchObject({ nudges: 1, overridden: 1 });
    // Three model calls, not the policy's two bounces plus the finish: the gate's one nudge, then the second finish is allowed.
    expect(provider.requests).toHaveLength(3);
    expect(gateMessages(provider.requests.at(-1)!.messages).map((m) => m.content)).toEqual([VERIFY_GATE_NUDGE_TEXT]);
  });
});

// A scripted team: the planner gets a one-part plan, the society's own calls get "ok", and the member writes a file and then finishes.
const PLAN = JSON.stringify({
  mode: "society", rationale: "one part",
  subtasks: [{ id: "notes", objective: "Write the notes to notes.md", role: "implement", owner: "harness:researcher", dependsOn: [], successCriterion: "notes written" }]
});
const textOf = (message: Message): string => typeof message.content === "string" ? message.content : JSON.stringify(message.content);
function teamProvider(requests: ModelRequest[]): ModelProvider {
  return functionModel({
    id: "gate-default-team",
    respond: async (request: ModelRequest) => {
      requests.push(JSON.parse(JSON.stringify({ ...request, signal: undefined })) as ModelRequest);
      if (request.messages.map(textOf).join("\n").includes("You are the planner for a society of agents")) return PLAN;
      if ((request.tools ?? []).length === 0) return "ok";
      const wrote = request.messages.some((m) => m.role === "tool");
      if (!wrote && request.messages.some((m) => m.role === "user" && textOf(m).includes("Write the notes to notes.md"))) {
        return { content: "", toolCalls: [{ id: "member-write", name: "file_write", arguments: { path: "notes.md", content: "notes\n" } }] };
      }
      return "The notes are written.";
    }
  });
}

describe("a society run keeps the gate off unless a task or profile sets it", () => {
  async function team(profile: HarnessProfile) {
    const requests: ModelRequest[] = [];
    const root = workspace({});
    const result = await createHarnessAgent({ profile, provider: teamProvider(requests), workdirRoot: root, sandboxKind: "local" })
      .runTask({ taskId: "team", goal: "Write the notes in parts", workdir: root });
    return { result, requests };
  }
  const teamProfile = (overrides: Partial<HarnessProfile> = {}): HarnessProfile =>
    societyProfile({ organs: leanProfile().organs, webSearch: false, society: { maxConcurrentSubtasks: 1 }, ...overrides });
  const sentToModel = (requests: readonly ModelRequest[]) => requests.flatMap((request) => gateMessages(request.messages));

  it("with no setting the members carry no verifyGate, the result has none, and no gate message is sent", async () => {
    const { result, requests } = await team(teamProfile());
    expect(requests.some((request) => (request.tools ?? []).length > 0 && request.messages.some((m) => m.role === "tool"))).toBe(true);
    expect("verifyGate" in result).toBe(false);
    expect(JSON.stringify(result)).not.toContain("verifyGateEvaluations");
    expect(sentToModel(requests)).toHaveLength(0);
    expect(discovery.built).toBe(0);
    expect(discovery.reads).toEqual([]);
  });
  it("a profile that sets strict does reach the members, so the check above can fail", async () => {
    const { requests } = await team(teamProfile({ verifyGate: "strict" }));
    expect(discovery.built).toBeGreaterThan(0);
    expect(sentToModel(requests).length).toBeGreaterThan(0);
  });
  it("a verified society's nodes build no gate with no setting", async () => {
    const result = await createHarnessAgent({
      profile: { ...leanProfile(), society: { mode: "verified", verifiedMaxDepth: 1 } },
      provider: new ScriptedProvider([done]), workdirRoot: workspace({}),
      sandboxKind: "local"
    }).runTask({ taskId: "verified", goal: "An open-ended goal." });
    expect(result.status).toBe("failed");
    expect(discovery.built).toBe(0);
    expect("verifyGate" in result).toBe(false);
  });
});

