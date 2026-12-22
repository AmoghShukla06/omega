/**
 * SOC-S2 (SURF-02) — line mode, as a user meets it: `omega chat --token-budget 1000`, `/route society`, one
 * request, `/tokens`. The scripted model bills 120 tokens in and 40 out on every call (the society probe's stub,
 * scenario s16-budget), so `/tokens` must equal the number of requests the model received times 160, and the
 * society must stop at the session budget and say so.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryDurableRunStore, InMemoryMemoryStore, type ModelProvider, type ModelRequest } from "@omega/core";
import { chatCommand } from "./chat-command.js";

const IN = 120;
const OUT = 40;
const TASK = "Compare token-bucket and sliding-window rate limiting for our API and recommend one.";

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((part) => (part as { text?: string }).text ?? "").join(" ");
  return "";
}

const PLAN = {
  mode: "tree",
  rationale: "Two independent algorithm studies, then one recommendation that weighs them.",
  nodes: [
    { id: "token-bucket", title: "Study token bucket", objective: "Summarize token-bucket semantics: refill rate, bucket size, burst behaviour.", role: "researcher", lane: "researcher", dependsOn: [], successCriteria: ["Names refill rate and capacity"], expectedEvidence: ["a short summary"] },
    { id: "sliding-window", title: "Study sliding window", objective: "Summarize sliding-window log and counter semantics and memory per key.", role: "researcher", lane: "researcher", dependsOn: [], successCriteria: ["Contrasts log vs counter"], expectedEvidence: ["a short summary"] },
    { id: "recommend", title: "Recommend one", objective: "Weigh both studies for a public REST API with bursty clients and recommend one algorithm.", role: "integrator", lane: "society", dependsOn: ["token-bucket", "sliding-window"], successCriteria: ["Names one algorithm and its parameters"], expectedEvidence: ["recommendation"] },
  ],
};
const DECOMPOSITION = {
  mode: "society", rationale: "Evidence, critique and a packaged recommendation are different deliverables.",
  subtasks: [
    { id: "subtask-1", objective: "Compare burst handling and boundary accuracy at 100 req/min.", role: "explore", dependsOn: [], successCriterion: "Both algorithms are scored" },
    { id: "subtask-2", objective: "Critique the comparison: find a failure case.", role: "review", dependsOn: ["subtask-1"], successCriterion: "One failure case is named" },
    { id: "subtask-3", objective: "Package the recommendation with parameters.", role: "package", dependsOn: ["subtask-1", "subtask-2"], successCriterion: "One algorithm is recommended" },
  ],
};

/** The probe's scripted capable model (`surface-capable.mjs`), as an in-process provider. */
function capableModel() {
  const requests: ModelRequest[] = [];
  const reply = (request: ModelRequest): string => {
    const system = request.messages.filter((m) => m.role === "system").map((m) => textOf(m.content)).join("\n");
    const users = request.messages.filter((m) => m.role === "user");
    const lastUser = users.length > 0 ? textOf(users[users.length - 1]!.content) : "";
    const all = request.messages.map((m) => textOf(m.content)).join("\n");
    const toolResults = request.messages.filter((m) => m.role === "tool").length;
    if (/^Plan this Omega chat task/.test(lastUser)) return JSON.stringify(PLAN);
    if (/focused investigation sub-agent/.test(system)) return "FINDINGS: a token bucket allows bursts up to its capacity; a sliding-window counter keeps two counters per key.";
    if (/omega-chat-direct-decision\/v1/.test(lastUser) || /previous response was rejected \(invalid_decision\)/.test(lastUser)) {
      const ids = [...all.matchAll(/^- (\S+) via bg-\d+/gm)].map((m) => m[1]);
      return JSON.stringify({ protocol: "omega-chat-direct-decision/v1", status: "complete", decision: "Adopt a token bucket per API key.",
        evidenceUsed: [...new Set(ids)].map((nodeId) => ({ nodeId, summary: "used its findings as stated" })), remainingRisks: [], nextActions: [] });
    }
    if (/You staff a small specialist team/.test(system)) return "rate-limit-analyst, api-architect, skeptic";
    if (/task decomposition planner/.test(system)) return JSON.stringify(DECOMPOSITION);
    if (/Respond to peer negotiation/.test(system)) return "Validated: your approach covers burst and boundary accuracy.";
    if (/You merge a team's partial answers/.test(system)) return "Recommendation: a token bucket per API key (capacity 20, refill 100/min).";
    const member = /Member id: (\S+)/.exec(lastUser)?.[1];
    if (member !== undefined) return `[${member}] Evidence: a token bucket admits a 20-request burst at 100 req/min.`;
    if (/You are Omega/.test(system) && toolResults > 0) return `Recommendation: token bucket per API key. (lead read ${toolResults} tool result(s))`;
    return "Direct answer: token bucket for bursty API clients.";
  };
  const provider: ModelProvider = {
    id: "scripted-model",
    supports: ["text"],
    async generate(request) {
      requests.push(request);
      return { content: reply(request), usage: { inputTokens: IN, outputTokens: OUT, totalTokens: IN + OUT } };
    },
  };
  return { provider, requests };
}

const roots: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A fresh project (a git repository) with fresh HOME, OMEGA_HOME and OMEGA_BRAIN_DIR. */
function freshSession(): { readonly workspace: string; readonly env: NodeJS.ProcessEnv } {
  const root = mkdtempSync(path.join(tmpdir(), "omega-soc-s2-"));
  roots.push(root);
  const workspace = path.join(root, "project");
  mkdirSync(workspace, { recursive: true });
  writeFileSync(path.join(workspace, "README.md"), "# demo\n");
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Probe", "-c", "user.email=probe@example.invalid", ...args], { cwd: workspace, stdio: "ignore" });
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-q", "-m", "initial");
  const env = { HOME: path.join(root, "home"), OMEGA_HOME: path.join(root, "omega"), OMEGA_BRAIN_DIR: path.join(root, "brain") };
  for (const dir of Object.values(env)) mkdirSync(dir, { recursive: true });
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  return { workspace, env: { ...process.env, ...env, NO_COLOR: "1", OMEGA_NO_UPDATE_CHECK: "1" } };
}

async function* lines(values: readonly string[]): AsyncIterable<string> {
  for (const value of values) yield value;
}

async function runLineSession(args: readonly string[]) {
  const model = capableModel();
  const { workspace, env } = freshSession();
  const buffer: string[] = [];
  await chatCommand(["--model", "scripted-model", "--session", "soc-s2-line", "--dangerously-allow-all-tools", ...args], {
    stdout: { write: (value: string) => { buffer.push(value); return true; } },
    isTty: false,
    provider: model.provider,
    workspace,
    env,
    memory: new InMemoryMemoryStore(),
    sessionStore: new InMemoryDurableRunStore(),
    stdin: lines(["/route society", TASK, "/tokens", "/exit"]),
  });
  return { text: buffer.join(""), requests: model.requests };
}

/** The sentinel's compact token count (`chat-sentinel.ts`): 980 → "980 tok", 1280 → "1.3k tok". */
function compactTokens(total: number): string {
  return total >= 1000 ? `${(total / 1000).toFixed(1)}k tok` : `${total} tok`;
}

function tokensLine(text: string): { readonly input: number; readonly output: number; readonly sentinel: string } {
  const usage = /tokens\/cost\s*:\s*(\d+) tok in · (\d+) out/.exec(text);
  const sentinel = /sentinel\s*:\s*[^\n]*?(\d+(?:\.\d)?k? tok)/.exec(text);
  expect(usage, "/tokens printed its tokens/cost line").not.toBeNull();
  expect(sentinel, "/tokens printed its sentinel line").not.toBeNull();
  return { input: Number(usage![1]), output: Number(usage![2]), sentinel: sentinel![1]! };
}

describe("omega chat line mode (SOC-S2): society spend in /tokens and the session budget", () => {
  it("s16-budget: /tokens equals every request the model received times 160, and the society stops at the budget", async () => {
    const { text, requests } = await runLineSession(["--token-budget", "1000"]);
    const calls = requests.length;
    expect(calls, "the task tree ran lanes and a society").toBeGreaterThan(5);
    expect(text).toMatch(/societ(?:y|ies) stopped at the session token budget; their finished work was kept/);
    const tokens = tokensLine(text);
    expect(tokens).toEqual({ input: calls * IN, output: calls * OUT, sentinel: compactTokens(calls * (IN + OUT)) });
  }, 120_000);

  it("without a budget, /tokens still counts every society, lane and member call", async () => {
    const { text, requests } = await runLineSession([]);
    const tokens = tokensLine(text);
    expect(tokens).toEqual({ input: requests.length * IN, output: requests.length * OUT, sentinel: compactTokens(requests.length * (IN + OUT)) });
    expect(text).not.toContain("stopped at the session token budget");
  }, 120_000);
});

describe("omega chat line mode (SOC-S2 verify H3): the sentinel keeps the lead's reported total", () => {
  it("a plain turn whose model reports 400 total tokens (thinking included) for 100 in / 50 out passes --token-budget 300", async () => {
    const requests: ModelRequest[] = [];
    // Vertex Gemini reports totalTokens = totalTokenCount, thinking tokens included, so it can exceed input + output.
    const provider: ModelProvider = {
      id: "scripted-model",
      supports: ["text"],
      async generate(request) {
        requests.push(request);
        return { content: "Plain answer.", usage: { inputTokens: 100, outputTokens: 50, totalTokens: 400 } };
      },
    };
    const { workspace, env } = freshSession();
    const buffer: string[] = [];
    await chatCommand(["--model", "scripted-model", "--session", "soc-s2-total", "--token-budget", "300"], {
      stdout: { write: (value: string) => { buffer.push(value); return true; } },
      isTty: false,
      provider,
      workspace,
      env,
      memory: new InMemoryMemoryStore(),
      sessionStore: new InMemoryDurableRunStore(),
      stdin: lines(["Say hello.", "/tokens", "/exit"]),
    });
    const text = buffer.join("");
    expect(requests, "one plain lead turn, no society").toHaveLength(1);
    expect(tokensLine(text), "/cost counts input and output; the sentinel counts the reported total").toEqual({ input: 100, output: 50, sentinel: "400 tok" });
    expect(text, "the budget warning fires on the reported total").toMatch(/budget exceeded/i);
  }, 120_000);
});

describe("omega chat line mode (S2-spend-b, lead ruling 312 (3b)): a society checks the billed total the sentinel counts", () => {
  const SOCIETY_AGENTS = new Set(["society-roster-planner", "tb-decomposition-planner", "chat-society-member", "society-synthesizer"]);
  const isSocietyCall = (request: ModelRequest): boolean =>
    SOCIETY_AGENTS.has(request.agent?.id ?? "") || (request.agent?.name ?? "").startsWith("worker-");

  /** A first plain turn whose model reports `firstUsage`, then `between`, `/route society` and the task: the later requests. */
  async function afterFirstTurn(firstUsage: { inputTokens: number; outputTokens: number; totalTokens?: number }, between: readonly string[] = []) {
    const model = capableModel();
    let first = true;
    const provider: ModelProvider = {
      id: model.provider.id,
      supports: model.provider.supports,
      async generate(request) {
        const response = await model.provider.generate(request);
        if (!first) return response;
        first = false;
        return { ...response, usage: firstUsage };
      },
    };
    const { workspace, env } = freshSession();
    const buffer: string[] = [];
    await chatCommand(["--model", "scripted-model", "--session", "soc-s2-billed", "--dangerously-allow-all-tools", "--token-budget", "20000"], {
      stdout: { write: (value: string) => { buffer.push(value); return true; } },
      isTty: false,
      provider,
      workspace,
      env,
      memory: new InMemoryMemoryStore(),
      sessionStore: new InMemoryDurableRunStore(),
      stdin: lines(["Say hello.", ...between, "/route society", TASK, "/exit"]),
    });
    return { text: buffer.join(""), later: model.requests.slice(1) };
  }

  // The society route's whole turn (planner, lanes, society, lead) is about 59 calls, 9.4k tokens, well under 20000.
  it("a plain turn of 120 in / 40 out / 25000 total (thinking) passes --token-budget 20000: the next turn's society starts no call", async () => {
    const { text, later } = await afterFirstTurn({ inputTokens: IN, outputTokens: OUT, totalTokens: 25_000 });
    expect(text, "the sentinel counts the billed total").toMatch(/sentinel alert[^\n]*25\.0k tok/);
    expect(later.length, "the task tree's planner and lanes ran").toBeGreaterThan(0);
    expect(later.filter(isSocietyCall).map((request) => request.agent?.id), "the society sends no roster, plan, member or synthesis call").toEqual([]);
    expect(text).toMatch(/1 society stopped at the session token budget; their finished work was kept/);
  }, 120_000);

  it("control: the same turn with no reported total counts 160 of 20000, and the society runs", async () => {
    const { text, later } = await afterFirstTurn({ inputTokens: IN, outputTokens: OUT });
    expect(later.filter(isSocietyCall).map((request) => request.agent?.id)).toContain("society-roster-planner");
    expect(text).not.toContain("stopped at the session token budget");
  }, 120_000);

  // Verify LOW-1: `/new` resets `/cost` but not the sentinel, and the check follows the sentinel (at 018d6f2d5b it read
  // the reset cost, and the society ran again: 54 calls).
  it("/new resets /cost but not the budget check: after a turn of 15000 in / 6000 out past --token-budget 20000, /new, then the society starts no call", async () => {
    const { text, later } = await afterFirstTurn({ inputTokens: 15_000, outputTokens: 6_000 }, ["/new", "/tokens"]);
    expect(tokensLine(text), "/new reset /cost; the sentinel kept the first turn").toEqual({ input: 0, output: 0, sentinel: "21.0k tok" });
    expect(later.length, "the task tree's planner and lanes ran").toBeGreaterThan(0);
    expect(later.filter(isSocietyCall).map((request) => request.agent?.id), "the society sends no roster, plan, member or synthesis call").toEqual([]);
    expect(text).toMatch(/1 society stopped at the session token budget; their finished work was kept/);
  }, 120_000);
});

describe("omega chat line mode: a failed turn", () => {
  it("counts the requests that were answered before it failed, once", async () => {
    const usage = { inputTokens: IN, outputTokens: OUT };
    let calls = 0;
    const provider: ModelProvider = {
      id: "scripted-model",
      supports: ["text"],
      async generate() {
        calls += 1;
        if (calls > 2) throw Object.assign(new Error("bad field"), { status: 400 });
        return { content: "", toolCalls: [{ id: `t${calls}`, name: "file_read", arguments: { path: "README.md" } }], usage };
      },
    };
    const { workspace, env } = freshSession();
    const buffer: string[] = [];
    await chatCommand(["--model", "scripted-model", "--session", "failed-turn", "--dangerously-allow-all-tools"], {
      stdout: { write: (value: string) => { buffer.push(value); return true; } },
      isTty: false,
      provider,
      workspace,
      env,
      memory: new InMemoryMemoryStore(),
      sessionStore: new InMemoryDurableRunStore(),
      stdin: lines(["read README.md", "/tokens", "/exit"]),
    });
    expect(calls).toBeGreaterThan(2);
    expect(tokensLine(buffer.join(""))).toMatchObject({ input: 2 * IN, output: 2 * OUT });
  }, 120_000);
});
