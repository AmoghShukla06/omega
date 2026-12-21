// The organs through createHarnessAgent: each one on and off, observed from the model's side of the
// loop (what it is asked, which tools it sees, how often the skeptic is consulted), not from the wiring.
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ModelProvider, ModelRequest, ModelResponse } from "@omega/core";
import { createHarnessAgent } from "./create-harness-agent.js";
import { buildOrgans } from "./organs.js";
import { resolveModelProvider } from "./provider.js";
import { ablate, fullProfile, leanProfile } from "./profiles.js";

interface Probe {
  readonly provider: ModelProvider;
  readonly requests: ModelRequest[];
  readonly skeptic: () => ModelRequest[];
}

/** Scripted: the worker answers "ANSWER"; the skeptic follows `skepticVerdicts` then repeats the last. */
function probe(skepticVerdicts: readonly string[], worker: (n: number, r: ModelRequest) => ModelResponse = () => ({ content: "ANSWER" })): Probe {
  const requests: ModelRequest[] = [];
  let workerCalls = 0;
  let skepticCalls = 0;
  const provider: ModelProvider = {
    id: "probe",
    supports: ["text"],
    async generate(request) {
      requests.push(request);
      if (request.agent.id === "harness-skeptic") {
        const v = skepticVerdicts[Math.min(skepticCalls, skepticVerdicts.length - 1)]!;
        skepticCalls += 1;
        return { content: v };
      }
      workerCalls += 1;
      return worker(workerCalls, request);
    }
  };
  return { provider, requests, skeptic: () => requests.filter((r) => r.agent.id === "harness-skeptic") };
}

const toolNames = (r: ModelRequest) => (r.tools ?? []).map((t) => t.name);
const task = (id: string) => ({ taskId: id, goal: "Answer ANSWER.", workdir: mkdtempSync(join(tmpdir(), `organs-${id}-`)) });

describe("adversarialVerify organ", () => {
  it("on: a refuted answer goes back to the worker once (maxRetries 1) and the second verdict ends the run", async () => {
    const p = probe(["VERDICT: WRONG\nFLAW: the answer is empty of evidence", "VERDICT: CORRECT"]);
    const result = await createHarnessAgent({ profile: leanProfile({ organs: { ...leanProfile().organs, adversarialVerify: { maxRetries: 1 } } }), provider: p.provider, sandboxKind: "local" }).runTask(task("av-on"));
    expect(result.status).toBe("completed");
    expect(p.skeptic()).toHaveLength(2);
    const workerCalls = p.requests.length - p.skeptic().length;
    expect(workerCalls).toBe(2);
  });

  it("on: a model-skeptic verdict that stays WRONG after maxRetries delivers the answer with a refuted receipt", async () => {
    const p = probe(["VERDICT: WRONG\nFLAW: still wrong"]);
    const result = await createHarnessAgent({ profile: leanProfile({ organs: { ...leanProfile().organs, adversarialVerify: { maxRetries: 1 } } }), provider: p.provider, sandboxKind: "local" }).runTask(task("av-exhaust"));
    expect(result.status).toBe("completed");
    expect(result.output.length).toBeGreaterThan(0);
    expect(result.verification).toMatchObject({ status: "refuted" });
    // 1 answer + 1 repair, then core's default 2 continuations (continueOnRefutation), each checked once.
    expect(p.skeptic()).toHaveLength(4);
  });

  it("on, exhaustion fail_closed: a verdict that stays WRONG after maxRetries fails closed", async () => {
    const p = probe(["VERDICT: WRONG\nFLAW: still wrong"]);
    const result = await createHarnessAgent({ profile: leanProfile({ organs: { ...leanProfile().organs, adversarialVerify: { maxRetries: 1, exhaustion: "fail_closed" } } }), provider: p.provider, sandboxKind: "local" }).runTask(task("av-exhaust-closed"));
    expect(result.status).not.toBe("completed");
    expect(p.skeptic()).toHaveLength(2);
  });

  it("off: the skeptic is never consulted", async () => {
    const p = probe(["VERDICT: WRONG"]);
    const result = await createHarnessAgent({ profile: ablate(fullProfile(), "adversarialVerify"), provider: p.provider, sandboxKind: "local" }).runTask(task("av-off"));
    expect(result.status).toBe("completed");
    expect(p.skeptic()).toHaveLength(0);
  });
});

describe("toolForgeEngine organ", () => {
  it("on: the model is offered forge_tool; off (ablated): it is not", async () => {
    const on = probe(["VERDICT: CORRECT"]);
    await createHarnessAgent({ profile: fullProfile(), provider: on.provider, sandboxKind: "local" }).runTask(task("forge-on"));
    expect(toolNames(on.requests.find((r) => r.agent.id !== "harness-skeptic")!)).toContain("forge_tool");
    const off = probe(["VERDICT: CORRECT"]);
    await createHarnessAgent({ profile: ablate(fullProfile(), "toolForgeEngine"), provider: off.provider, sandboxKind: "local" }).runTask(task("forge-off"));
    expect(toolNames(off.requests.find((r) => r.agent.id !== "harness-skeptic")!)).not.toContain("forge_tool");
  });
});

describe("contextManager organ: admitToolResults", () => {
  const big = "X".repeat(12_000);
  const script = (n: number): ModelResponse =>
    n === 1 ? { content: "reading", toolCalls: [{ id: "c1", name: "file_read", arguments: { path: "big.txt" } }] } : { content: "ANSWER" };

  async function lastToolContent(admit: boolean): Promise<string> {
    const p = probe(["VERDICT: CORRECT"], script);
    const profile = leanProfile({
      organs: { ...leanProfile().organs, contextManager: { metacognition: false, engageMinTokens: 8000, windowMax: 180_000, admitToolResults: admit } }
    });
    const t = task(`admit-${String(admit)}`);
    const handle = createHarnessAgent({ profile, provider: p.provider, sandboxKind: "local" });
    await handle.runTask({ ...t, seedFiles: [{ path: "big.txt", contents: big }] });
    const second = p.requests.filter((r) => r.agent.id !== "harness-skeptic")[1]!;
    return JSON.stringify(second.messages);
  }

  it("on: a 12k tool result reaches the model capped; off: verbatim", async () => {
    const capped = await lastToolContent(true);
    const verbatim = await lastToolContent(false);
    expect(verbatim.length).toBeGreaterThan(12_000);
    expect(capped.length).toBeLessThan(verbatim.length - 5_000);
  });
});

describe("organs reach the runtime: each leaves its own trace event when on and none when ablated", () => {
  // Foraging runs a real web search when the agent is stuck. With no search key configured the default
  // is the public DuckDuckGo endpoint, which made this suite wait ~21 s per case on the internet (and
  // fail offline). A local SearXNG-protocol server keeps the search a real HTTP call, but hermetic.
  let searchServer: Server;
  let searchEnv: NodeJS.ProcessEnv;
  const searchQueries: string[] = [];
  beforeAll(async () => {
    searchServer = createServer((req, res) => {
      searchQueries.push(new URL(req.url ?? "/", "http://x").searchParams.get("q") ?? "");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ results: [{ title: "Empty results guide", url: "http://127.0.0.1/guide", content: "what to try when a tool returns nothing" }] }));
    });
    await new Promise<void>((resolve) => searchServer.listen(0, "127.0.0.1", resolve));
    searchEnv = { OMEGA_SEARCH_PROVIDER: "searxng", SEARXNG_URL: `http://127.0.0.1:${(searchServer.address() as AddressInfo).port}` };
  });
  afterAll(async () => { await new Promise<void>((resolve) => searchServer.close(() => resolve())); });

  // Two identical calls to a tool that succeeds with an empty result, then the answer: enough for rot, tool-skill, curiosity, pressure and embodiment to act.
  const script = (n: number): ModelResponse =>
    n <= 2 ? { content: "reading", toolCalls: [{ id: `c${n}`, name: "probe_empty", arguments: {} }] } : { content: "ANSWER" };
  const EMPTY_TOOL = {
    name: "probe_empty", description: "Succeeds with nothing.", inputSchema: { type: "object", properties: {} },
    async execute() { return []; }
  } as never;
  const EVENT: Record<string, string> = {
    rotDetector: "context.rot.detected",
    toolSkill: "tool_skill.recalled",
    curiosity: "curiosity.observed",
    pressure: "pressure.observed",
    embodiment: "embodiment.recalled"
  };

  async function eventTypes(profile: ReturnType<typeof fullProfile>, id: string): Promise<Set<string>> {
    const traceFile = join(mkdtempSync(join(tmpdir(), `organs-trace-${id}-`)), "trace.jsonl");
    const p = probe(["VERDICT: CORRECT"], script);
    const result = await createHarnessAgent({ profile, provider: p.provider, extraTools: [EMPTY_TOOL], env: searchEnv, sandboxKind: "local" }).runTask({
      ...task(id), metadata: { traceFile }
    });
    expect(result.status, id).toBe("completed");
    expect(existsSync(traceFile), id).toBe(true);
    return new Set(readFileSync(traceFile, "utf8").split("\n").filter(Boolean).map((l) => (JSON.parse(l) as { kind: string }).kind));
  }

  it("with every organ on, each of rotDetector, toolSkill, curiosity, pressure and embodiment acts through the runtime", async () => {
    searchQueries.length = 0;
    const seen = await eventTypes(fullProfile(), "all-on");
    expect(seen.has("foraging.researched"), [...seen].join(",")).toBe(true);
    expect(searchQueries.length, "foraging searched the local engine").toBeGreaterThanOrEqual(1);
    for (const [organ, type] of Object.entries(EVENT)) expect(seen.has(type), `${organ} -> ${type} in ${[...seen].join(",")}`).toBe(true);
  });

  for (const [organ, type] of Object.entries(EVENT)) {
    it(`ablating ${organ} removes ${type} and leaves the others`, async () => {
      const seen = await eventTypes(ablate(fullProfile(), organ as never), `off-${organ}`);
      expect(seen.has(type)).toBe(false);
      for (const [other, otherType] of Object.entries(EVENT)) if (other !== organ) expect(seen.has(otherType), other).toBe(true);
    });
  }
});

describe("foraging threshold from the profile", () => {
  it("the harness forages below fok 0.35 and not at 0.4", async () => {
    const urls: string[] = [];
    const fetchImpl = (async (url: unknown) => { urls.push(String(url)); return new Response("<html><body></body></html>", { status: 200 }); }) as never;
    const echo = resolveModelProvider("echo", { env: {} });
    const w = buildOrgans({ organs: { ...leanProfile().organs, foraging: { maxForagesPerRun: 3, relevanceJudge: false } }, provider: echo, env: {}, fetchImpl });
    const above = await w.foraging!.forageIfNeeded({ turn: 1, goal: "g", fok: 0.4, query: "q" });
    expect(above.researched).toBe(false);
    expect(urls).toHaveLength(0);
    await w.foraging!.forageIfNeeded({ turn: 2, goal: "g", fok: 0.3, query: "q" });
    expect(urls.length).toBeGreaterThan(0);
  });
});

describe("organs under abort", () => {
  it("an aborted task stops and reports canceled even with every organ on", async () => {
    const ac = new AbortController();
    const p = probe(["VERDICT: CORRECT"], (n) => {
      if (n === 1) ac.abort();
      return { content: "ANSWER" };
    });
    const result = await createHarnessAgent({ profile: fullProfile(), provider: p.provider, sandboxKind: "local" }).runTask({ ...task("abort"), signal: ac.signal });
    expect(result.status).toBe("canceled");
  });
});

describe("every organ, on and off, through a whole run", () => {
  const ORGANS = ["contextManager", "curiosity", "toolSkill", "toolForgeHints", "toolForgeEngine", "foraging", "pressure", "embodiment", "embodiedCuriosity", "rotDetector", "adversarialVerify"] as const;

  it("the full profile with any ONE organ switched off still completes, and a worker call happens for each", async () => {
    for (const organ of ORGANS) {
      const p = probe(["VERDICT: CORRECT"]);
      const result = await createHarnessAgent({ profile: ablate(fullProfile(), organ), provider: p.provider, sandboxKind: "local" }).runTask(task(`off-${organ}`));
      expect(result.status, organ).toBe("completed");
      expect(p.requests.some((r) => r.agent.id !== "harness-skeptic"), organ).toBe(true);
      // The skeptic runs exactly when its organ is on.
      expect(p.skeptic().length > 0, organ).toBe(organ !== "adversarialVerify");
    }
  });

  it("the lean profile with any ONE organ switched on still completes (each organ composes alone)", async () => {
    const lean = leanProfile();
    const full = fullProfile();
    for (const organ of ORGANS) {
      const p = probe(["VERDICT: CORRECT"]);
      const profile = leanProfile({ organs: { ...lean.organs, [organ]: full.organs[organ] } });
      const result = await createHarnessAgent({ profile, provider: p.provider, sandboxKind: "local" }).runTask(task(`on-${organ}`));
      expect(result.status, organ).toBe("completed");
      expect(p.skeptic().length > 0, organ).toBe(organ === "adversarialVerify");
    }
  });
});
