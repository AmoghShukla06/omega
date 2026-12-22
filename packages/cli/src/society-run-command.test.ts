/**
 * `omega society run`'s caps and its default model, held to what they do (the SOC-S6 verify: HIGH-1, HIGH-2, MEDIUM-1).
 *
 * - The help said `--max-agents` takes 1 to 32, and 6 or more crashed the fixed and tree routes with core's RangeError,
 *   printing nothing: the society tree seats at most 5. Each route now has its own range, checked before any model.
 * - The help said a run without `--model` takes the model `omega chat` uses with no flags, but the run read only the
 *   environment. omega chat also reads the backend saved in `.omega/chat.config.json` (omega setup) or `~/.omega/config.json`.
 * - The value checks of `--max-output-tokens` and `--max-agents` were tested, and their effect was not.
 *
 * Every model is scripted, or echo. The real resolver runs only on a saved echo backend, or on an OpenAI key variable in
 * a fresh home, and neither sends a request.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ModelProvider, ModelRequest, ModelResponse, SwarmDispatchHubClient, SwarmDispatchRequest } from "@omega/core";
import { resolveChatBackend } from "./chat/backend-resolution.js";
import { runSociety } from "./society/run-society.js";
import { societyCommand, type SocietyCommandIo } from "./society-command.js";
import { resolveSocietyModel, SOCIETY_RUN_MAX_AGENTS, SOCIETY_RUN_REMOTE_MAX_AGENTS, type SocietyModelResolution } from "./society-run-command.js";

const GOAL = "Compare two rate limiters";
const ANSWER = "Use a token bucket for bursty clients and a sliding window log where exact per-minute limits matter.";
/** The tree route runs a code block in an answer; this one passes, so a tree answer is delivered. */
const TREE_ANSWER = `${ANSWER}\n\n\`\`\`bash\nexit 0\n\`\`\``;
const ROSTER_PROMPT = "Propose the specialist roster";
const DECOMPOSE_PROMPT = "Return the JSON array of independent sub-tasks";
/** An OpenAI key variable for resolution only (nothing is sent), built so no secret-shaped literal is in the file. */
const FAKE_OPENAI_KEY = ["sk", "society", "run", "test"].join("-");

let root: string;
beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "omega-society-run-"));
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

/** A fresh home (and a workspace with no saved config) under the test's root, with no credential variables. */
async function freshHome(): Promise<{ readonly env: NodeJS.ProcessEnv; readonly omegaHome: string; readonly workspace: string }> {
  const base = await mkdtemp(path.join(root, "home-"));
  const omegaHome = path.join(base, ".omega");
  const workspace = path.join(base, "work");
  await mkdir(omegaHome, { recursive: true });
  await mkdir(workspace, { recursive: true });
  return { env: { HOME: base, OMEGA_HOME: omegaHome, OMEGA_BRAIN_DIR: path.join(base, "brain") }, omegaHome, workspace };
}

function promptOf(request: ModelRequest): string {
  return request.messages.map((message) => (typeof message.content === "string" ? message.content : JSON.stringify(message.content))).join("\n");
}

/** A scripted model: every request is recorded and answered by `reply`. */
function scriptedModel(reply: (prompt: string) => string) {
  const requests: ModelRequest[] = [];
  const provider: ModelProvider = {
    id: "scripted-model",
    supports: ["text"],
    async generate(request: ModelRequest): Promise<ModelResponse> {
      requests.push(request);
      return { content: reply(promptOf(request)), usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } };
    }
  };
  const specs: Array<string | undefined> = [];
  const resolveModel = async (spec: string | undefined): Promise<SocietyModelResolution> => {
    specs.push(spec);
    return { ok: true, provider };
  };
  return { provider, requests, specs, resolveModel };
}

/** Answers a route's calls: the roster call with two roles, a decomposition with `parts` parts, every other call with `answer`. */
function routeModel(answer: string, parts = 1) {
  return scriptedModel((prompt) => {
    if (prompt.includes(ROSTER_PROMPT)) return "rate-analyst, limiter-critic";
    if (prompt.includes(DECOMPOSE_PROMPT)) return JSON.stringify(Array.from({ length: parts }, (_, i) => `part ${i + 1} of the comparison`));
    return answer;
  });
}

async function run(args: readonly string[], extra: Partial<SocietyCommandIo> = {}) {
  let out = "";
  let err = "";
  const home = await freshHome();
  const io: SocietyCommandIo = {
    stdout: { write: (chunk: string) => { out += chunk; return true; } },
    stderr: { write: (chunk: string) => { err += chunk; return true; } },
    env: home.env,
    ...extra
  };
  const code = await societyCommand(["run", ...args], io);
  return { code, out, err };
}

interface RunReport {
  route: string; model: string; result: string; deliverable: boolean; terminatedBy: string | null;
  members: Array<{ id: string; role: string; status: string }>;
}

describe("HIGH-1 --max-agents has the range each route runs", () => {
  it("fixed and tree take 1 to 5 and refuse 6 to 32 (exit 2) before a model resolves; elastic takes up to 32", async () => {
    for (const [route, value] of [["fixed", "6"], ["tree", "6"], ["fixed", "32"], ["tree", "32"]] as const) {
      const model = routeModel(TREE_ANSWER);
      const result = await run(["--goal", GOAL, "--route", route, "--max-agents", value, "--json"], { resolveModel: model.resolveModel });
      expect(result.code, `${route} ${value}`).toBe(2);
      expect(result.err).toBe(
        `society run: --max-agents needs a whole number from 1 to 5 on --route ${route} ` +
          `(the society tree seats at most 5; --route elastic takes up to 32), not "${value}".\n`
      );
      expect(result.out).toBe("");
      expect(model.specs).toEqual([]);
    }
    const model = routeModel(ANSWER);
    const elastic = await run(["--goal", GOAL, "--route", "elastic", "--max-agents", "33"], { resolveModel: model.resolveModel });
    expect(elastic.code).toBe(2);
    expect(elastic.err).toBe('society run: --max-agents needs a whole number from 1 to 32 on --route elastic, not "33".\n');
    expect(model.specs).toEqual([]);
    expect(SOCIETY_RUN_MAX_AGENTS).toEqual({ fixed: 5, elastic: 32, tree: 5 });
  });

  it("at its limit each route runs and prints its report: fixed and tree at 5, elastic at 32", async () => {
    for (const [route, value, answer] of [["fixed", "5", ANSWER], ["tree", "5", TREE_ANSWER], ["elastic", "32", ANSWER]] as const) {
      const model = routeModel(answer, 3);
      const result = await run(["--goal", GOAL, "--route", route, "--max-agents", value, "--json"], { resolveModel: model.resolveModel });
      expect(result.code, `${route} ${value}: ${result.err}`).toBe(0);
      const report = JSON.parse(result.out) as RunReport;
      expect(report).toMatchObject({ route, deliverable: true, terminatedBy: null });
      expect(report.members.length).toBeGreaterThan(0);
    }
  });

  it("5 is the society tree's own limit: runSociety runs with maxAgents 5 and core refuses 6", async () => {
    const limit = SOCIETY_RUN_MAX_AGENTS.tree;
    const atLimit = await runSociety({ text: GOAL }, { provider: routeModel(ANSWER).provider, budget: { maxAgents: limit } }, () => {});
    expect(atLimit.text.length).toBeGreaterThan(0);
    await expect(runSociety({ text: GOAL }, { provider: routeModel(ANSWER).provider, budget: { maxAgents: limit + 1 } }, () => {}))
      .rejects.toThrow(/survival capacity exceeds spanOfControl/u);
  });
});

describe("MEDIUM-1 --max-output-tokens and --max-agents take effect", () => {
  it("--max-output-tokens 7 holds every model call of the run at 7 or below, on every route", async () => {
    for (const [route, answer] of [["fixed", ANSWER], ["elastic", ANSWER], ["tree", TREE_ANSWER]] as const) {
      const model = routeModel(answer, 2);
      const result = await run(["--goal", GOAL, "--route", route, "--max-output-tokens", "7", "--json"], { resolveModel: model.resolveModel });
      expect(result.code, `${route}: ${result.err}`).toBe(0);
      expect(model.requests.length, route).toBeGreaterThan(0);
      for (const request of model.requests) {
        expect(request.maxOutputTokens, route).toBeDefined();
        expect(request.maxOutputTokens!, route).toBeLessThanOrEqual(7);
      }
    }
  });

  it("--max-agents 1 seats one member on fixed and tree, where the default seats more", async () => {
    for (const [route, answer] of [["fixed", ANSWER], ["tree", TREE_ANSWER]] as const) {
      const wide = await run(["--goal", GOAL, "--route", route, "--json"], { resolveModel: routeModel(answer).resolveModel });
      expect(wide.code, `${route}: ${wide.err}`).toBe(0);
      expect((JSON.parse(wide.out) as RunReport).members.length, route).toBeGreaterThan(1);
      const one = await run(["--goal", GOAL, "--route", route, "--max-agents", "1", "--json"], { resolveModel: routeModel(answer).resolveModel });
      expect(one.code, `${route}: ${one.err}`).toBe(0);
      expect((JSON.parse(one.out) as RunReport).members.length, route).toBe(1);
    }
  });

  it("elastic --max-agents caps the decomposition: a goal in 3 parts runs 3 members, and 2 with --max-agents 2", async () => {
    const all = await run(["--goal", GOAL, "--route", "elastic", "--json"], { resolveModel: routeModel(ANSWER, 3).resolveModel });
    expect(all.code, all.err).toBe(0);
    expect((JSON.parse(all.out) as RunReport).members.map((member) => member.role)).toEqual(["member 1/3", "member 2/3", "member 3/3"]);
    const two = await run(["--goal", GOAL, "--route", "elastic", "--max-agents", "2", "--json"], { resolveModel: routeModel(ANSWER, 3).resolveModel });
    expect(two.code, two.err).toBe(0);
    expect((JSON.parse(two.out) as RunReport).members.map((member) => member.role)).toEqual(["member 1/2", "member 2/2"]);
  });
});

describe("HIGH-2 without --model, the model omega chat uses with no flags", () => {
  it("takes the backend saved in the directory's .omega/chat.config.json: a saved echo backend runs, calling no model", async () => {
    const home = await freshHome();
    await mkdir(path.join(home.workspace, ".omega"), { recursive: true });
    await writeFile(path.join(home.workspace, ".omega", "chat.config.json"), JSON.stringify({ backend: "echo" }), "utf8");
    const resolveModel = (spec: string | undefined, env: NodeJS.ProcessEnv) => resolveSocietyModel(spec, env, home.workspace);
    const result = await run(["--goal", GOAL, "--route", "tree", "--json"], { env: home.env, resolveModel });
    // Echo's replies are not an answer, so the run is not delivered (exit 1), but it ran: no "no model to run on".
    expect(result.err).not.toMatch(/no model to run on/u);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.out) as RunReport).toMatchObject({ route: "tree", model: "echo", deliverable: false });

    const unsaved = await freshHome();
    const refused = await run(["--goal", GOAL, "--json"], { env: unsaved.env, resolveModel: (spec, env) => resolveSocietyModel(spec, env, unsaved.workspace) });
    expect(refused.code).toBe(2);
    expect(refused.err).toMatch(/^society run: no model to run on\./u);
  });

  it("takes the backend saved in ~/.omega/config.json, resolved as omega chat resolves it", async () => {
    const home = await freshHome();
    const env = { ...home.env, OPENAI_API_KEY: FAKE_OPENAI_KEY };
    const chat = await resolveChatBackend({ env }, ["--backend", "openai"]);
    if (!chat.ok) throw new Error(chat.message);
    // Without the saved backend, the key variable alone does not name a backend: refused, as before.
    const before = await resolveSocietyModel(undefined, env, home.workspace);
    expect(before.ok).toBe(false);

    await writeFile(path.join(home.omegaHome, "config.json"), JSON.stringify({ backend: "openai" }), "utf8");
    const saved = await resolveSocietyModel(undefined, env, home.workspace);
    expect(saved.ok && saved.provider.id).toBe(chat.provider.id);
    expect(chat.provider.id).not.toBe("echo");
  });

  it("a model saved with the backend goes with it, and an explicit --model still wins", async () => {
    const home = await freshHome();
    const env = { ...home.env, OPENAI_API_KEY: FAKE_OPENAI_KEY };
    await mkdir(path.join(home.workspace, ".omega"), { recursive: true });
    await writeFile(path.join(home.workspace, ".omega", "chat.config.json"), JSON.stringify({ backend: "openai", model: "gpt-4o-mini" }), "utf8");
    const chat = await resolveChatBackend({ env }, ["--backend", "openai", "--model", "gpt-4o-mini"]);
    if (!chat.ok) throw new Error(chat.message);
    const saved = await resolveSocietyModel(undefined, env, home.workspace);
    expect(saved.ok && saved.provider.id).toBe(chat.provider.id);
    const explicit = await resolveSocietyModel("echo", env, home.workspace);
    expect(explicit.ok && explicit.provider.id).toBe("echo");
  });
});

describe("LOW-4 an unformed form --model plan says what happened", () => {
  /** `form --model` on a roster nothing fits, every bid call answered by `reply`. */
  async function formUnfitRoster(reply: string) {
    const dir = await mkdtemp(path.join(root, "form-"));
    const roster = path.join(dir, "roster.json");
    await writeFile(roster, JSON.stringify([{ id: "zed", name: "Zed", capabilities: "juggles plates" }, { id: "kit", name: "Kit", capabilities: "paints murals" }]), "utf8");
    const model = scriptedModel(() => reply);
    let out = "";
    const code = await societyCommand(["form", "--goal", GOAL, "--roster", roster, "--model", "x:y", "--json"], {
      stdout: { write: (chunk: string) => { out += chunk; return true; } },
      stderr: { write: () => true },
      env: (await freshHome()).env,
      resolveModel: model.resolveModel
    });
    return { code, requests: model.requests, plan: JSON.parse(out) as { assignments: Array<{ rationale: string }> } };
  }

  it("names the model's scores, not 'bid with --model', when the model bid", async () => {
    const { code, requests, plan } = await formUnfitRoster(JSON.stringify({ scores: [{ id: "zed", fitScore: 0, rationale: "no fit" }, { id: "kit", fitScore: 0, rationale: "no fit" }] }));
    expect(code).toBe(2);
    expect(requests.length).toBeGreaterThan(0);
    expect(plan).toMatchObject({ status: "unformed", providerId: "model-bidder:scripted-model",
      unformedReason: "best fit 0: no candidate fits any role; the model scored every candidate 0" });
  });

  it("says the capability scorer scored the bids when the model's reply held no scores (LOW-N3)", async () => {
    const { code, requests, plan } = await formUnfitRoster("I cannot score these candidates.");
    expect(code).toBe(2);
    expect(requests.length).toBeGreaterThan(0);
    expect(plan.assignments.length).toBeGreaterThan(0);
    expect(plan.assignments.every((assignment) => assignment.rationale.startsWith("capability scorer used ("))).toBe(true);
    expect(plan).toMatchObject({ status: "unformed", providerId: "model-bidder:scripted-model",
      unformedReason: "best fit 0: no candidate fits any role; the model's bids failed, so the capability scorer scored them (see each rationale)" });
  });
});

/** A hub that answers each member at once and records what it was sent. */
function fakeSwarmHub() {
  const requests: SwarmDispatchRequest[] = [];
  const client: SwarmDispatchHubClient = {
    enqueue: (request) => void requests.push(request),
    waitForResult: async (request) => ({ artifact: `${ANSWER} (${request.subtaskId})` })
  };
  return { requests, swarmHub: { client, swarmId: "swarm-cli" } };
}

describe("--swarm runs the members on a swarm hub's workers", () => {
  it("a fixed society with --swarm and a fake hub dispatches each subtask exactly once per idempotency key, past the in-process cap", async () => {
    for (const route of ["fixed", "tree"] as const) {
      const hub = fakeSwarmHub();
      const model = routeModel(route === "tree" ? TREE_ANSWER : ANSWER, 3);
      const result = await run(["--goal", GOAL, "--route", route, "--swarm", "--max-agents", "64", "--json"], { resolveModel: model.resolveModel, swarmHub: hub.swarmHub });
      expect(result.code, `${route}: ${result.err}`).toBe(0);
      expect(hub.requests.length, route).toBeGreaterThan(0);
      const keys = hub.requests.map((request) => request.idempotencyKey);
      expect(new Set(keys).size, route).toBe(keys.length);
      for (const request of hub.requests) {
        expect(request.kind).toBe("society.subtask");
        expect(request.idempotencyKey).toBe(`swarm-cli/${request.nodeId}/${request.subtaskId}`);
      }
    }
  });

  it("keeps the in-process limits: without --swarm 6 is still refused on fixed and 33 on elastic", async () => {
    expect(SOCIETY_RUN_MAX_AGENTS).toEqual({ fixed: 5, elastic: 32, tree: 5 });
    expect(SOCIETY_RUN_REMOTE_MAX_AGENTS).toBe(10_000);
    const hub = fakeSwarmHub();
    const fixed = await run(["--goal", GOAL, "--max-agents", "6"], { resolveModel: routeModel(ANSWER).resolveModel, swarmHub: hub.swarmHub });
    expect(fixed.code).toBe(2);
    expect(fixed.err).toContain("--max-agents needs a whole number from 1 to 5 on --route fixed");
    const elastic = await run(["--goal", GOAL, "--route", "elastic", "--max-agents", "33"], { resolveModel: routeModel(ANSWER).resolveModel, swarmHub: hub.swarmHub });
    expect(elastic.code).toBe(2);
    expect(hub.requests).toEqual([]);
  });

  it("uses the remote width knob only for --swarm", async () => {
    const hub = fakeSwarmHub();
    const remote = await run(["--goal", GOAL, "--swarm", "--max-agents", "6", "--json"], {
      env: { OMEGA_SOCIETY_FAN_OUT_CONCURRENCY: "33" },
      resolveModel: routeModel(ANSWER).resolveModel,
      swarmHub: hub.swarmHub,
    });
    expect(remote.code, remote.err).toBe(0);
    expect(hub.requests.length).toBeGreaterThan(0);

    const invalid = await run(["--goal", GOAL, "--swarm"], {
      env: { OMEGA_REMOTE_SOCIETY_FAN_OUT_CONCURRENCY: "10001" },
      resolveModel: routeModel(ANSWER).resolveModel,
      swarmHub: hub.swarmHub,
    });
    expect(invalid.code).toBe(2);
    expect(invalid.err).toContain("OMEGA_REMOTE_SOCIETY_FAN_OUT_CONCURRENCY must be an integer between 1 and 10000");
  });

  it("refuses --swarm above 10000, with no hub, on elastic and with --member-copies, before any model resolves", async () => {
    const hub = fakeSwarmHub();
    const cases: Array<[readonly string[], SocietyCommandIo["swarmHub"], string]> = [
      [["--max-agents", "10001"], hub.swarmHub, 'society run: --max-agents needs a whole number from 1 to 10000 on --route fixed with --swarm, not "10001".\n'],
      [[], undefined, "society run: --swarm needs a swarm hub to send the members to, and none is configured for this command.\n"],
      [["--route", "elastic"], hub.swarmHub, "society run: --swarm needs --route fixed or --route tree; the elastic route runs its members in this process.\n"],
      [["--member-copies"], hub.swarmHub, "society run: --swarm cannot be combined with --member-copies, whose members work in copies on this machine.\n"]
    ];
    for (const [extra, swarmHub, message] of cases) {
      const model = routeModel(ANSWER);
      const result = await run(["--goal", GOAL, "--swarm", ...extra], { resolveModel: model.resolveModel, ...(swarmHub !== undefined ? { swarmHub } : {}) });
      expect(result.code, extra.join(" ")).toBe(2);
      expect(result.err).toBe(message);
      expect(model.specs).toEqual([]);
    }
    expect(hub.requests).toEqual([]);
  });
});

