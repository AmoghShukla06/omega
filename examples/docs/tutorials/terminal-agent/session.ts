// Tutorial "Work with the terminal agent", the whole session: the lines in sessions/*.txt, typed into
// `omega chat` in the tutorial's `greet` project. Step 1 runs on the offline echo backend. Steps 2 to 6
// are one chat on a model, and step 7 reopens that chat with `--continue`. `describeStep` prints what
// each step did, from the chat's JSON records and, when the scripted model plays the LLM, from what the
// model was shown.
//
// With no settings the scripted model plays the LLM, so the run needs no key. OMEGA_LIVE_MODEL runs
// the same lines on a real model instead: `vendor:model`, such as anthropic:claude-sonnet-4-6 or
// vertex:gemini-3.5-flash, or a bare backend name, such as openai, for its default model. It bills
// that vendor, and its replies differ from the scripted ones.
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createProject, runChat, tempDir, type ChatRecord, type ChatSession, type LineOutput } from "./chat.ts";
import { startScriptedModel, type ModelRequest } from "./scripted-model.ts";

/** The seven steps: which file holds the lines, and which chat process types them. */
export const STEPS = [
  { step: 1, file: "sessions/1-first-turn.txt", chat: "echo" },
  { step: 2, file: "sessions/2-first-model-turn.txt", chat: "model" },
  { step: 3, file: "sessions/3-fix-with-approvals.txt", chat: "model" },
  { step: 4, file: "sessions/4-remember.txt", chat: "model" },
  { step: 5, file: "sessions/5-background.txt", chat: "model" },
  { step: 6, file: "sessions/6-task-tree.txt", chat: "model" },
  { step: 7, file: "sessions/7-resume.txt", chat: "resume" }
] as const;

/** The lines a step types, one per line of its file. */
export function stepLines(step: number): string[] {
  const entry = STEPS.find((s) => s.step === step);
  if (entry === undefined) throw new Error(`No step ${step}; the steps are 1 to ${STEPS.length}.`);
  return readLines(fileURLToPath(new URL(entry.file, import.meta.url)));
}

/** The non-empty lines of a file: what you type, one per line. */
export function readLines(path: string): string[] {
  return readFileSync(path, "utf8").split("\n").filter((line) => line.trim().length > 0);
}

export interface SessionRun {
  readonly project: string;
  /** The temporary directories the run made: the project's parent, the chat's HOME and lane worktrees. */
  readonly dirs: readonly string[];
  readonly live: string | null;
  /** Each step's typed lines and the records they produced. */
  readonly steps: ReadonlyMap<number, readonly LineOutput[]>;
  /** The `resume` record `--continue` printed, when step 7 ran. */
  readonly resume: ChatRecord | null;
  /** What the scripted model was shown, request by request (empty on a live model). */
  readonly requests: readonly ModelRequest[];
  /** `node test.mjs` before the session, and `git status --short` after it. */
  readonly testBefore: string;
  readonly gitStatus: string;
  readonly chats: readonly ChatSession[];
  /** The names in the project's `.omega/` after step 1. */
  readonly omegaFiles: readonly string[];
}

/**
 * The backend flags for OMEGA_LIVE_MODEL, or null for the scripted model. `vendor:model` picks a
 * backend and a model; a bare `vendor` uses that backend's default model.
 */
export function liveBackend(spec: string | undefined): string[] | null {
  const value = spec?.trim() ?? "";
  if (value === "") return null;
  const colon = value.indexOf(":");
  if (colon === -1) return ["--backend", value];
  if (colon === 0 || colon === value.length - 1) {
    throw new Error(`OMEGA_LIVE_MODEL=${value} is not vendor or vendor:model, such as anthropic:claude-sonnet-4-6.`);
  }
  return ["--backend", value.slice(0, colon), "--model", value.slice(colon + 1)];
}

// The variables a live backend reads its credential from. The keyless run passes none of them.
const LIVE_ENV = /(?:_API_KEY|^GOOGLE_APPLICATION_CREDENTIALS|^OMEGA_VERTEX_SA|^OMEGA_VERTEX_CREDS)$/;

function liveEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined && LIVE_ENV.test(key)) env[key] = value;
  return env;
}

// On a live model the coder lane of step 6 may get another id than bg-4; type the id it really got.
function coderLaneId(outputs: readonly LineOutput[]): string | null {
  for (const output of outputs) {
    for (const record of output.records) {
      const started = driveStarted(record);
      const coder = started.find((lane) => lane.agent === "coder");
      if (coder !== undefined) return coder.taskId;
    }
  }
  return null;
}

/** Run steps 1 to `upTo` in a new project, on the scripted model or on OMEGA_LIVE_MODEL. */
export async function runSession(upTo: number = STEPS.length, spec = process.env.OMEGA_LIVE_MODEL): Promise<SessionRun> {
  const home = tempDir("omega-terminal-agent-home-");
  const parent = tempDir("omega-terminal-agent-");
  const project = createProject(parent, home);
  const testBefore = spawnSync(process.execPath, ["test.mjs"], { cwd: project, encoding: "utf8" }).stdout.trim();
  const live = liveBackend(spec);
  const scripted = live === null ? await startScriptedModel() : null;
  // The scripted session has no terminal to answer the trust question for the project we just created.
  const backend = live ?? ["--backend", "gateway", "--trust-directory", "trusted"];
  const env = scripted !== null ? { OMEGA_MODEL_BASE_URL: scripted.baseUrl } : liveEnv();
  // A real model takes longer than the scripted one: allow each chat process 15 minutes.
  const timeoutMs = live === null ? 90_000 : 900_000;
  const steps = new Map<number, LineOutput[]>();
  const chats: ChatSession[] = [];
  let resume: ChatRecord | null = null;
  let omegaFiles: string[] = [];
  try {
    // The first chat in the project is where the reader answers the trust question and ticks remember.
    // A script has no terminal to ask at, so it records the same decision with --trust-directory;
    // without one the directory runs reduced and the first command stops the run.
    const echo = await runChat(stepLines(1), { cwd: project, home, args: ["--backend", "echo", "--trust-directory", "trusted"] });
    chats.push(echo);
    steps.set(1, [...echo.lines]);
    omegaFiles = readdirSync(join(project, ".omega")).sort();

    const modelSteps = STEPS.filter((s) => s.chat === "model" && s.step <= upTo);
    if (modelSteps.length > 0) {
      const counts = modelSteps.map((s) => stepLines(s.step).length);
      const outputs: LineOutput[] = [];
      const lines = modelSteps.flatMap((s) => stepLines(s.step));
      const rewrite = (line: string, earlier: readonly LineOutput[]) => {
        const id = coderLaneId(earlier);
        return id === null ? line : line.replace(/\bbg-4\b/, id);
      };
      const chat = await runChat(lines, { cwd: project, home, args: backend, env, timeoutMs, ...(live !== null ? { rewrite } : {}) });
      chats.push(chat);
      outputs.push(...chat.lines);
      let at = 0;
      modelSteps.forEach((s, i) => {
        steps.set(s.step, outputs.slice(at, at + counts[i]!));
        at += counts[i]!;
      });
    }
    if (upTo >= 7) {
      const again = await runChat(stepLines(7), { cwd: project, home, args: [...backend, "--continue"], env, timeoutMs });
      chats.push(again);
      resume = again.startup.find((record) => record.resume === true) ?? null;
      steps.set(7, [...again.lines]);
    }
  } finally {
    await scripted?.close();
  }
  const gitStatus = spawnSync("git", ["status", "--short"], { cwd: project, encoding: "utf8" }).stdout.trimEnd();
  const dirs = [parent, home, ...worktreeDirs(chats)];
  return { project, dirs, live: spec?.trim() || null, steps, resume, requests: scripted?.requests ?? [], testBefore, gitStatus, chats, omegaFiles };
}

// ---- Printing what a step did ---------------------------------------------------------------------

interface ToolCallSeen {
  readonly name: string;
  readonly args: Record<string, unknown>;
  readonly result: string;
}

/** Every tool call the model made and the result it was shown, by call id. */
export function toolCallsSeen(requests: readonly ModelRequest[]): Map<string, ToolCallSeen> {
  const calls = new Map<string, ToolCallSeen>();
  for (const request of requests) {
    for (const message of request.messages) {
      for (const call of message.toolCalls) {
        if (!calls.has(call.id)) calls.set(call.id, { name: call.name, args: parse(call.args), result: "" });
      }
      if (message.role === "tool" && message.toolCallId !== undefined) {
        const seen = calls.get(message.toolCallId);
        if (seen !== undefined) calls.set(message.toolCallId, { ...seen, result: message.text });
      }
    }
  }
  return calls;
}

function parse(text: string): Record<string, unknown> {
  try {
    const value = JSON.parse(text) as unknown;
    return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

const firstLine = (text: unknown) => String(text ?? "").split("\n")[0]!.trim();

function target(call: ToolCallSeen): string {
  const { args } = call;
  if (typeof args.command === "string") return ` ${args.command}`;
  if (typeof args.fact === "string") return ` "${args.fact}"`;
  if (typeof args.pattern === "string") return ` /${args.pattern}/ in ${String(args.path ?? ".")}`;
  if (typeof args.path === "string") return ` ${args.path}`;
  return "";
}

// "Declined: the operator did not confirm the edit to src/greet.mjs. The write ..." -> the first clause.
const declined = (text: unknown) => `declined, ${firstLine(text).replace(/^Declined[^:]*: /, "").split(". ")[0]!.replace(/\.$/, "")}`;

function outcome(result: { ok?: boolean; summary?: string; error?: string }, seen: ToolCallSeen | undefined): string {
  const shown = parse(seen?.result ?? "");
  if (shown.approval === "rejected") return declined(shown.reason);
  if (typeof shown.exitCode === "number") return `exit ${shown.exitCode}, ${firstLine(shown.stdout)}`;
  const error = result.error ?? result.summary;
  if (result.ok === false) return /^Declined/.test(String(error)) ? declined(error) : `failed, ${firstLine(error)}`;
  return result.summary ?? "ok";
}

interface LaneStart {
  readonly nodeId?: string;
  readonly agent?: string;
  readonly taskId: string;
  readonly scope?: string;
  readonly worktree?: unknown;
}

function describeLane(lane: LaneStart): string {
  const where = lane.worktree !== undefined ? "own git worktree" : (lane.scope ?? "");
  return `  started: ${lane.taskId} ${lane.nodeId ?? ""} (${lane.agent ?? "lane"}, ${where})`;
}

function driveStarted(record: ChatRecord): LaneStart[] {
  const tree = record.taskTree as { result?: { steps?: { result?: { result?: { started?: LaneStart[] } } }[] } } | undefined;
  return (tree?.result?.steps ?? []).flatMap((step) => step.result?.result?.started ?? []);
}

function describeRecord(record: ChatRecord, calls: Map<string, ToolCallSeen>): string[] {
  if (typeof record.turn === "number") {
    const results = (record.toolResults ?? []) as { id: string; name: string; ok?: boolean; summary?: string; error?: string }[];
    const lines = results.map((result) => {
      const seen = calls.get(result.id);
      return `  ${result.name}${seen !== undefined ? target(seen) : ""}: ${outcome(result, seen)}`;
    });
    return [...lines, `  ${firstLine(record.content)}`];
  }
  if (record.mode !== undefined) {
    const mode = record.mode as { mode: string; description: string };
    return [`  mode: ${mode.mode} (${mode.description.split(" — ")[1] ?? mode.description})`];
  }
  if (record.command === "memory-search") {
    // The project records, not this session's transcript: facts the remember tool stored, then the
    // conventions the chat's own learning capture kept. Printed in that order, whatever the ranking.
    const results = (record.results ?? []) as { record: { scope: string; content: string; tags?: string[] } }[];
    const project = results.filter((r) => r.record.scope === "workspace");
    const tagged = (tag: string) => project.filter((r) => r.record.tags?.includes(tag) === true);
    return [
      ...tagged("user-fact").map((r) => `  project memory: ${r.record.content}`),
      ...tagged("learned").map((r) => `  learned convention: ${r.record.content}`)
    ];
  }
  if (record.background !== undefined) {
    const lane = record.background as { id: string; agent: string; scope: string; status: string };
    return [`  ${lane.id}: ${lane.agent}, ${lane.scope}, ${lane.status}`];
  }
  if (Array.isArray(record.tasks)) {
    return (record.tasks as { id: string; agent: string; status: string; origin?: { node?: { id: string } } }[]).map(
      (task) => `  ${task.id}: ${task.agent}, ${task.status}${task.origin?.node !== undefined ? `, node ${task.origin.node.id}` : ""}`
    );
  }
  if (record.task !== undefined) {
    const task = record.task as {
      id: string;
      ok: boolean;
      artifact?: { agent: string; result: string; executionStatus?: string; worktree?: { diffStat?: string }; provenance?: { execution?: { mode?: string } } };
    };
    const artifact = task.artifact;
    if (artifact === undefined) return [`  ${task.id ?? ""}: no result, ${firstLine(JSON.stringify(record.task)).slice(0, 300)}`];
    const where = artifact.provenance?.execution?.mode;
    const lines = [`  ${task.id}: ${artifact.agent}, ${artifact.executionStatus ?? "done"}${where !== undefined ? `, ${where}` : ""}`];
    if (artifact.worktree?.diffStat) lines.push(`  worktree diff: ${firstLine(artifact.worktree.diffStat)}`);
    lines.push(`  result: ${firstLine(artifact.result)}`);
    return lines;
  }
  if (record.taskTree !== undefined) {
    const tree = record.taskTree as { command: string; result: { verified?: boolean; dispatch?: Dispatch } };
    if (tree.command === "/task-tree run") return describePlan(tree.result);
    return driveStarted(record).map(describeLane);
  }
  if (record.mergeTask !== undefined) {
    const merge = record.mergeTask as { taskId?: string; mode?: string; ok?: boolean; error?: string };
    const how = merge.mode?.replace(/_/g, " ") ?? `not merged, ${firstLine(merge.error ?? JSON.stringify(merge))}`;
    return [`  merge ${merge.taskId ?? ""}: ${how}`];
  }
  if (record.history !== undefined) {
    const history = record.history as { turns: number; messages: number };
    return [`  history: ${history.turns} turns, ${history.messages} messages`];
  }
  if (record.workflowRouteReceipt !== undefined) {
    const receipt = record.workflowRouteReceipt as { summary: string[] };
    return [`  ${receipt.summary[0]}`, `  ${receipt.summary[receipt.summary.length - 1]}`];
  }
  return [`  ${Object.keys(record)[0]}`];
}

interface Dispatch {
  readonly nodes: { id: string; role: string; dependsOn: string[] }[];
  readonly waves: string[][];
  readonly started: LaneStart[];
  readonly deferred: { id: string; reason: string }[];
}

function describePlan(result: { verified?: boolean; dispatch?: Dispatch }): string[] {
  const plan = result.dispatch;
  if (plan === undefined) return ["  no plan"];
  const role = new Map(plan.nodes.map((node) => [node.id, node]));
  const lines = [`  plan: ${plan.nodes.length} nodes in ${plan.waves.length} waves, verified: ${String(result.verified)}`];
  plan.waves.forEach((wave, i) => {
    const nodes = wave.map((id) => `${id} (${role.get(id)?.role ?? "?"})`).join(", ");
    lines.push(`    wave ${i + 1}: ${nodes}`);
  });
  for (const lane of plan.started) lines.push(describeLane(lane));
  for (const node of plan.deferred) lines.push(`  waiting: ${node.id} (${node.reason.replace(/_/g, " ")})`);
  return lines;
}

/** What one step did, as the checkpoint prints it. */
export function describeStep(step: number, run: SessionRun): string[] {
  const calls = toolCallsSeen(run.requests);
  const out: string[] = [];
  if (step === 1) out.push(`$ node test.mjs`, `  ${run.testBefore}`);
  if (step === 7 && run.resume !== null) {
    out.push(`$ omega chat --continue`, `  resumed: ${String(run.resume.restoredTurns)} turns restored`);
  }
  for (const output of run.steps.get(step) ?? []) {
    out.push(`> ${output.line}`);
    for (const record of output.records) out.push(...describeRecord(record, calls));
  }
  if (step === 1) out.push(`$ ls -A .omega`, `  ${run.omegaFiles.join(" ")}`);
  if (step === 7) {
    const fact = rememberedFact(run.requests);
    if (fact !== null) out.push(`memory the model was shown: ${fact}`);
    out.push(`$ git status --short`, ...run.gitStatus.split("\n").map((line) => `  ${line.trim()}`));
  }
  return out;
}

/** The rule the remember tool stored, if a subsequent request showed it to the model as a project memory. */
export function rememberedFact(requests: readonly ModelRequest[]): string | null {
  const facts = [...toolCallsSeen(requests).values()]
    .filter((call) => call.name === "remember" && typeof call.args.fact === "string")
    .map((call) => call.args.fact as string);
  if (facts.length === 0) return null;
  for (let i = requests.length - 1; i >= 0; i -= 1) {
    for (const message of requests[i]!.messages) {
      if (message.role !== "system") continue;
      // A recalled record is one line: "- [mem:<id>] [workspace] recorded-at=<time> <text>".
      const shown = message.text.split("\n").filter((l) => l.startsWith("- [mem:") && l.includes(" [workspace] "));
      const texts = shown.map((l) => / recorded-at=\S+ (.*)$/.exec(l)?.[1]);
      const fact = facts.find((f) => texts.includes(f));
      if (fact !== undefined) return fact;
    }
  }
  return null;
}

/** Delete the temporary project and home a run made. */
export function cleanUp(run: SessionRun): void {
  for (const dir of run.dirs) rmSync(dir, { recursive: true, force: true });
}

// A coder lane's worktree stays on disk for merge review, under <tmp>/omega-chat-worktrees/<project
// hash>/. The hash is this run's own project, so the run removes that directory when it is done.
function worktreeDirs(chats: readonly ChatSession[]): string[] {
  const root = join(tmpdir(), "omega-chat-worktrees");
  const dirs = new Set<string>();
  for (const chat of chats) {
    for (const output of chat.lines) {
      for (const record of output.records) {
        const task = record.task as { artifact?: { worktree?: { path?: unknown } } } | undefined;
        const path = task?.artifact?.worktree?.path;
        if (typeof path !== "string") continue;
        const [hash] = relative(root, path).split(sep);
        if (hash !== undefined && hash !== "" && hash !== ".." && !hash.startsWith(`..${sep}`)) dirs.add(join(root, hash));
      }
    }
  }
  return [...dirs];
}

/**
 * Run all seven steps and print what each did. The project stays on disk for you to review with
 * `git diff`; the last line names it, and `cleanUp(run)` deletes it with the run's other directories.
 */
export async function main(spec = process.env.OMEGA_LIVE_MODEL) {
  const run = await runSession(STEPS.length, spec);
  if (run.live !== null) console.log(`live model: ${run.live}`);
  for (const { step } of STEPS) {
    console.log(`step ${step}`);
    for (const line of describeStep(step, run)) console.log(line);
  }
  console.log(`project left for review: ${run.project}`);
  return run;
}

if (process.argv[1] === import.meta.filename) await main();
