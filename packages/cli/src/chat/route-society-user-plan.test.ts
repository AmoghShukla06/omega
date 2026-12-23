import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
  type ToolCall,
} from "@omega/core";
import { chatCommand, type ChatTurnRecord } from "../chat-command.js";
import { directDecisionFixture } from "./organism-acceptance-fixtures/direct-decision.js";
import { captureOutput, parseJsonLines, requireJsonLine, scriptedLines } from "./organism-acceptance-fixtures/io.js";
import { explicitOrganismRequestKind } from "./organism-workflow-choice/explicit-request.js";
import { formatSocietyStatus } from "./status-formatters.js";
import { parseTaskTreeDispatchReceipt, type ParsedTaskTreeDispatchReceipt } from "./task-tree-continuation-tool.js";
import { OMEGA_CHAT_ORGANISM_WORKSTREAM_CONTRACT_PROTOCOL, organismEntryWorkstreamContract, taskTreeRequestConcernsOmega } from "./task-tree-planning-intent.js";
import { createTaskTreeRunTool, parseTaskTreeRunInput } from "./task-tree-run/index.js";
import { dispatchChatTaskTree } from "./task-tree-dispatch/index.js";
import { deriveTaskTreeSocietyParallelTeams, selectTaskTreeSocietyParallelTeamNode } from "./task-tree-society-parallel-teams.js";
import type { ChatTaskPlan, ChatTaskPlanNode } from "./task-tree-tool.js";
import { describeChatWorkflowRouteOverride } from "./workflow-route-override.js";
import { formatWorkflowRouteReceipt } from "./workflow-route-surface.js";
import { createLiveTuiController } from "./tui/live-controller.js";
import type { TuiEventHandlers, TuiStatus } from "./tui/types.js";

// Every node Omega adds says so. The labelling module is new with this fix, so it is loaded per test:
// at the base each test that needs it fails on its own instead of the whole file failing to load.
const OMEGA_ADDED_NODE_PREFIX = "added by Omega: ";
type PlanOrigin = {
  readonly labelOmegaAddedPlanNodes: (planned: ChatTaskPlan, final: ChatTaskPlan) => ChatTaskPlan;
  readonly organismEntryPlanWithOrigins: (input: { task: string; plan: ChatTaskPlan; planningIntent: "organism_entry"; environmentSnapshot?: string; complexitySignals?: readonly string[] }) => ChatTaskPlan;
  readonly omegaAddedNodeLabel: (node: ChatTaskPlanNode) => string | undefined;
};
const PLAN_ORIGIN_MODULE = "./task-tree-plan-origin.js";
const planOrigin = async (): Promise<PlanOrigin> => await import(/* @vite-ignore */ PLAN_ORIGIN_MODULE) as unknown as PlanOrigin;

// The surface probe's s2b scenario (society-works SURF-01): '/route society', then this question, on a
// capable scripted model that plans three nodes. Same prompt kinds and replies as harness/surface-capable.mjs.
const RATE_LIMIT_TASK = "Compare token-bucket and sliding-window rate limiting for our API and recommend one.";
const OMEGA_TASK = "Map Omega's own capability stack: the organism control plane, memory and society lanes, and what each can do.";

const USER_PLAN = {
  mode: "tree",
  rationale: "Two independent algorithm studies, then one recommendation that weighs them.",
  nodes: [
    { id: "token-bucket", title: "Study token bucket", objective: "Summarize token-bucket semantics: refill rate, bucket size, burst behaviour and per-key state cost.", role: "researcher", lane: "researcher", dependsOn: [], successCriteria: ["Names refill rate, capacity and burst allowance"], expectedEvidence: ["a short summary"] },
    { id: "sliding-window", title: "Study sliding window", objective: "Summarize sliding-window log and counter semantics: boundary accuracy and memory per key.", role: "researcher", lane: "researcher", dependsOn: [], successCriteria: ["Contrasts log vs counter variants"], expectedEvidence: ["a short summary"] },
    { id: "recommend", title: "Recommend one", objective: "Weigh both studies for a public REST API with bursty clients and recommend one algorithm with parameters.", role: "integrator", lane: "society", dependsOn: ["token-bucket", "sliding-window"], successCriteria: ["Names one algorithm and its parameters"], expectedEvidence: ["recommendation with rationale"] },
  ],
} as const;

const DECOMPOSITION = {
  mode: "society",
  rationale: "Evidence, critique and a packaged recommendation are different deliverables.", chainReason: "The critique reads the comparison and the package reads both, so each waits for the one before it.",
  subtasks: [
    { id: "subtask-1", objective: "Compare burst handling and boundary accuracy at 100 req/min.", role: "explore", dependsOn: [], successCriterion: "Both algorithms are scored" },
    { id: "subtask-2", objective: "Critique the comparison: find a case where the leading option fails.", role: "review", dependsOn: ["subtask-1"], successCriterion: "One failure case is named" },
    { id: "subtask-3", objective: "Package the final recommendation with concrete parameters.", role: "package", dependsOn: ["subtask-1", "subtask-2"], successCriterion: "One algorithm is recommended" },
  ],
};

// Strings that only Omega's own organism-entry workstreams put into a request (the contract's team
// families and the injected capability-map node). They must never reach a request for a user's question.
const OMEGA_WORKSTREAM_STRINGS = ["roadmap/component", "memory workstream"] as const;

interface RecordedRequest {
  readonly agentId: string;
  /** The standing system prompt (agent instructions and system messages; it describes the chat's tools). */
  readonly instructions: string;
  /** Everything else the request carries for THIS turn (user, assistant, tool and developer messages). */
  readonly messages: string;
  readonly tools: readonly string[];
  readonly kind: string;
}

function messageText(request: ModelRequest, system: boolean): string {
  return request.messages
    .filter((message) => (message.role === "system") === system)
    .map((message) => typeof message.content === "string" ? message.content : JSON.stringify(message.content))
    .join("\n");
}

function lastUserText(request: ModelRequest): string {
  const user = [...request.messages].reverse().find((message) => message.role === "user");
  return user === undefined ? "" : typeof user.content === "string" ? user.content : JSON.stringify(user.content);
}

/** A capable scripted model: one reply per prompt kind the chat sends, recorded for the assertions below. */
class CapableRouteProvider implements ModelProvider {
  readonly id = "fixture-route-society";
  readonly supports = ["text"] as const;
  readonly requests: RecordedRequest[] = [];
  /** What the chat had printed when the first background lane called the model (set by runRouteSociety). */
  printedBeforeFirstLane: string | undefined;
  output: (() => string) | undefined;
  constructor(private readonly plan: unknown = USER_PLAN) {}

  count(kind: string): number {
    return this.requests.filter((request) => request.kind === kind).length;
  }

  private respond(request: ModelRequest): { kind: string; response: ModelResponse } {
    const system = `${request.agent.instructions ?? ""}\n${request.messages.filter((m) => m.role === "system").map((m) => typeof m.content === "string" ? m.content : "").join("\n")}`;
    const user = lastUserText(request);
    const id = request.agent.id;
    if (id === "omega-chat-task-planner") return { kind: "planner", response: { content: JSON.stringify(this.plan) } };
    if (id === "omega-chat-direct-coordinator") return { kind: "direct", response: directDecisionFixture(request) };
    if (id.startsWith("chat-sub-")) {
      this.printedBeforeFirstLane ??= this.output?.();
      return { kind: "background", response: { content: /sliding/i.test(user) && !/token-bucket semantics/i.test(user)
        ? "FINDINGS (sliding window): the counter variant keeps 2 counters per key and removes 2x boundary bursts."
        : "FINDINGS (token bucket): capacity C, refill r per second; bursts up to C after idle; 2 numbers per key." } };
    }
    if (/You staff a small specialist team/.test(system)) return { kind: "staffing", response: { content: "rate-limit-analyst, api-architect, skeptic" } };
    if (/task decomposition planner/.test(system) || id === "society-goal-planner") return { kind: "decomposition", response: { content: JSON.stringify(DECOMPOSITION) } };
    if (/Respond to peer negotiation/.test(system)) return { kind: "peer", response: { content: "Validated: your approach covers burst and boundary accuracy." } };
    if (/You merge a team's partial answers/.test(system)) {
      return { kind: "merger", response: { content: "Recommendation: a token bucket per API key (capacity 20, refill 100 per minute), with Retry-After plus jitter." } };
    }
    // A team member: the chat's tool-capable member ("Member id: ...") or the engine's own worker.
    if (/Member id:/.test(user) || (id.startsWith("worker-") && /Complete subtask/.test(system))) {
      const member = /Member id: (\S+)/.exec(user)?.[1] ?? "member";
      return { kind: "member", response: { content: `[${member}] Evidence: at 100 req/min a token bucket (C=20) admits a 20-request burst; a sliding-window counter admits at most 100 in any 60 s.` } };
    }
    if (/metacognition|forage|forge-codegen|skeptic-verifier/.test(id)) return { kind: "organ", response: { content: "organ call" } };
    return { kind: "lead", response: { content: "Recommendation: token bucket per API key (capacity 20, refill 100/min) with Retry-After plus jitter." } };
  }

  private record(request: ModelRequest): ModelResponse {
    const { kind, response } = this.respond(request);
    this.requests.push({
      agentId: request.agent.id,
      instructions: `${request.agent.instructions ?? ""}\n${messageText(request, true)}`,
      messages: messageText(request, false),
      tools: request.tools.map((tool) => tool.name),
      kind,
    });
    return response;
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.record(request);
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.record(request);
    for (const toolCall of response.toolCalls ?? []) yield { kind: "model.stream.tool_call", toolCall: toolCall as ToolCall };
    const text = typeof response.content === "string" ? response.content : "";
    if (text.length > 0) yield { kind: "model.stream.delta", content: text };
    yield { kind: "model.stream.completed", response };
  }
}

const workspaces: string[] = [];
// Each test's Omega home and shared brain are temp dirs: a society turn on the merged runtime writes the brain, and
// nothing here may touch the Omega home the test process started with; both are restored after each test.
const savedHomeEnv = { OMEGA_HOME: process.env.OMEGA_HOME, OMEGA_BRAIN_DIR: process.env.OMEGA_BRAIN_DIR };
let omegaHome = "";

beforeEach(() => {
  omegaHome = mkdtempSync(path.join(tmpdir(), "omega-route-society-home-"));
  process.env.OMEGA_HOME = omegaHome;
  process.env.OMEGA_BRAIN_DIR = path.join(omegaHome, "brain");
});

afterEach(() => {
  for (const [key, value] of Object.entries(savedHomeEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(omegaHome, { recursive: true, force: true });
  for (const workspace of workspaces.splice(0)) rmSync(workspace, { recursive: true, force: true });
});

function routeSocietyWorkspace(provider: CapableRouteProvider, root?: string) {
  const workspace = root ?? mkdtempSync(path.join(tmpdir(), "omega-route-society-"));
  if (root === undefined) workspaces.push(workspace);
  const out = captureOutput();
  provider.output = out.text;
  return { workspace, out };
}

/** `/route society`, then `task`, in line mode with `--json`: the turn record and the `/task-tree` view after it. */
async function runRouteSociety(task: string, provider: CapableRouteProvider, root?: string) {
  const { workspace, out } = routeSocietyWorkspace(provider, root);
  await chatCommand(["--json", "--model", provider.id, "--session", "route-society-user-plan", "--project", "route-society"], {
    stdout: out.stdout,
    isTty: false,
    provider,
    workspace,
    memory: new InMemoryMemoryStore(),
    sessionStore: new InMemoryDurableRunStore(),
    stdin: scriptedLines(["/route society --json", task, "/task-tree --json", "/route last --json", "/exit"]),
    confirm: async () => true,
  });
  const turn = parseJsonLines<ChatTurnRecord>(out.text(), "{\"turn\":")[0];
  const taskTree = requireJsonLine<{ taskTree: { counts: { total: number }; nodes?: Array<{ id: string }> } }>(
    out.text(), "{\"taskTree\":", "a /task-tree JSON line was emitted",
  );
  return { out, turn, taskTree };
}

/** The same turn as a person types it in line mode (no `--json`): what the chat prints. */
async function runRouteSocietyText(task: string, provider: CapableRouteProvider) {
  const { workspace, out } = routeSocietyWorkspace(provider);
  await chatCommand(["--model", provider.id, "--session", "route-society-user-plan", "--project", "route-society"], {
    stdout: out.stdout,
    isTty: false,
    provider,
    workspace,
    memory: new InMemoryMemoryStore(),
    sessionStore: new InMemoryDurableRunStore(),
    stdin: scriptedLines(["/route society", task, "/exit"]),
    confirm: async () => true,
  });
  return { out };
}

describe("SURF-01: /route society answers the user's question with the user's plan", () => {
  it("runs exactly the planner's 3 nodes for a non-Omega question, and no Omega workstream reaches any request", async () => {
    const provider = new CapableRouteProvider();
    const { turn, taskTree } = await runRouteSociety(RATE_LIMIT_TASK, provider);

    expect.soft(provider.count("planner")).toBe(1);
    expect.soft(taskTree.taskTree.counts.total).toBe(3);
    // No injected capability map, coordinator or integrator node: the run is the user's plan.
    const tools = turn?.toolResults.map((tool) => tool.name) ?? [];
    expect(tools).toContain("run_task_tree");
    expect.soft(tools).not.toContain("organism_status");

    // Every request body, each check once over all of them (soft, so a red run shows every one that fails).
    const bodies = provider.requests.map((request) => ({ kind: request.kind, body: `${request.instructions}\n${request.messages}`, request }));
    for (const needle of OMEGA_WORKSTREAM_STRINGS) {
      expect.soft(bodies.filter((item) => item.body.includes(needle)).map((item) => item.kind), `requests carrying ${needle}`).toEqual([]);
    }
    // organism_status may appear only as a standing tool name in the chat's catalog and tool guidance;
    // nothing this turn calls it, records it or asks the planner, a team or a lane about it.
    expect.soft(bodies.filter((item) => item.request.messages.includes("organism_status")).map((item) => item.kind), "requests whose messages carry organism_status").toEqual([]);
    expect.soft(bodies.filter((item) => item.request.instructions.includes("organism_status:ok")).map((item) => item.kind), "requests whose memory context carries organism_status:ok").toEqual([]);
    // One planner call, two background lanes, one fixed team (staffing, decomposition, 3 members, peers,
    // merger) and the lead's answer: bounded, where the injected workstreams made 64 calls.
    expect.soft(provider.requests.length, "model calls").toBeLessThanOrEqual(15);
    expect.soft(provider.count("decomposition")).toBe(1);
  }, 60_000);

  it("still gives an Omega-capability question the organism-entry workstream contract", async () => {
    const provider = new CapableRouteProvider({
      mode: "tree",
      rationale: "Inspect the control plane, then summarize.",
      nodes: [
        { id: "inspect", title: "Inspect control plane", objective: "Inspect Omega's organism control plane.", role: "researcher", lane: "researcher", dependsOn: [] },
        { id: "summarize", title: "Summarize capabilities", objective: "Summarize what each lane can do.", role: "integrator", lane: "society", dependsOn: ["inspect"] },
      ],
    });
    const { turn } = await runRouteSociety(OMEGA_TASK, provider);

    const planner = provider.requests.find((request) => request.kind === "planner");
    expect(planner?.messages).toContain("roadmap/component");
    expect(turn?.toolResults.map((tool) => tool.name)).toContain("organism_status");
    expect(turn?.workflow?.workstreamContract).toBeDefined();
  }, 60_000);
});

// This repository (the Omega monorepo the test runs in) and a workspace laid out like it: the two package
// manifests that mark Omega's repository, and a few of its real module directories.
const OMEGA_REPOSITORY_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");

function omegaRepositoryShapedWorkspace(): string {
  const root = mkdtempSync(path.join(tmpdir(), "omega-repository-shaped-"));
  workspaces.push(root);
  for (const [file, name] of [["packages/cli/package.json", "@omega/cli"], ["packages/core/package.json", "@omega/core"]] as const) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), JSON.stringify({ name }));
  }
  for (const directory of ["rsi", "bench", "packages/memory", "packages/sdk", "packages/cli/src/chat-command", "packages/cli/src/chat/tui"]) {
    mkdirSync(path.join(root, directory), { recursive: true });
  }
  return root;
}

function plainWorkspace(): string {
  const root = mkdtempSync(path.join(tmpdir(), "omega-plain-workspace-"));
  workspaces.push(root);
  return root;
}

// The owner's own prompts that the base tests used for Omega's coverage. In Omega's repository these name one
// of its modules in a code-like form (a hyphenated module name, a path) or the repository itself.
const OWNER_MODULE_PROMPTS = [
  "can you first check all the code in this dir and then tell me how can i improve the code",
  "review all code in this repository and tell me what you would fix or change",
  "The chat-command is becoming really big. Can we have a folder and split the code into multiple files?",
  "Fix the bug in packages/sdk/src/client.ts",
] as const;
const CHAT_COMMAND_PROMPT = OWNER_MODULE_PROMPTS[2];

// Lead ruling 218 (7): a module name counts only in a code-like form. These owner prompts name modules only as
// bare words (RSI, TUI, roadmap, memory, realtime, framework, bench), so they are not about Omega, even here.
const OWNER_BARE_WORD_PROMPTS = [
  "Study the RSI implementation, docs, and full transcript, then tell me how much of the distributed RSI loop is done without changing code.",
  "We also have a chat layer using TUI; can you see that as well?",
  "Create subagents as teams, give each a small goal on its own git tree, then merge incremental pieces across roadmap, memory, realtime, and framework.",
  "Can we have 2 things in parallel, working on roadmpa and the terminal bench work.",
] as const;

// The repair check's overmatch prompts: everyday words that are also module names (core, gateway, memory).
const EVERYDAY_WORD_PROMPTS = [
  "Explain the core differences between REST and GraphQL",
  "Compare two API gateway designs",
  "Research how memory leaks happen in Node.js",
] as const;

// Lead ruling 218 (8): the owner prompts that name no module are not about Omega (the narrowing).
const OWNER_NO_MODULE_PROMPTS = [
  "Maybe use Claude Code and research online to fix the bridge fast.",
  "Give me a complete handover doc with links of docs you kept editing so my engineers can continue.",
  "Audit diagnostics and report the evidence.",
] as const;

describe("SURF-01: in Omega's own repository, a request about one of its modules is about Omega", () => {
  it.each(OWNER_MODULE_PROMPTS)("about Omega in this repository, and not in another project: %s", (prompt) => {
    expect(taskTreeRequestConcernsOmega(prompt, OMEGA_REPOSITORY_ROOT)).toBe(true);
    expect(taskTreeRequestConcernsOmega(prompt, plainWorkspace())).toBe(false);
    expect(taskTreeRequestConcernsOmega(prompt)).toBe(false);
  });

  it.each(EVERYDAY_WORD_PROMPTS)("a module name as an everyday word is not about Omega, even in this repository: %s", (prompt) => {
    expect(taskTreeRequestConcernsOmega(prompt, OMEGA_REPOSITORY_ROOT)).toBe(false);
  });

  it.each(OWNER_BARE_WORD_PROMPTS)("module names as bare words are not about Omega, even in this repository: %s", (prompt) => {
    expect(taskTreeRequestConcernsOmega(prompt, OMEGA_REPOSITORY_ROOT)).toBe(false);
  });

  it.each([
    ["fix packages/core/src/memory.ts", true],
    ["Look at src/chat/tui/app.tsx", true],
    ["What does the memory package export?", true],
    ["Tidy the `chat-command` module", true],
    ["Use @omega/memory for recall", true],
    ["Compare memory/CPU usage", false],
  ] as const)("a module named in a code-like form is about Omega in this repository: %s -> %s", (prompt, aboutOmega) => {
    expect(taskTreeRequestConcernsOmega(prompt, OMEGA_REPOSITORY_ROOT)).toBe(aboutOmega);
    // @omega/<name> is about Omega in any workspace; the other forms only in Omega's repository.
    expect(taskTreeRequestConcernsOmega(prompt, plainWorkspace())).toBe(prompt.includes("@omega/"));
  });

  it.each(OWNER_NO_MODULE_PROMPTS)("a request that names no module is not about Omega, even in this repository: %s", (prompt) => {
    expect(taskTreeRequestConcernsOmega(prompt, OMEGA_REPOSITORY_ROOT)).toBe(false);
  });

  it.each([
    RATE_LIMIT_TASK,
    "Research three rate limiting algorithms in parallel, implement the best one in rate.ts with tests, then review the change.",
  ])("a request that names none of its modules stays the user's own, even in this repository: %s", (prompt) => {
    expect(taskTreeRequestConcernsOmega(prompt, OMEGA_REPOSITORY_ROOT)).toBe(false);
  });

  it.each([
    "Compare omega-3 and omega-6 fatty acid sources for a diet plan.",
    "Explain how single-celled organisms divide.",
  ])("nutrition and biology text is not about Omega: %s", (prompt) => {
    expect(taskTreeRequestConcernsOmega(prompt)).toBe(false);
  });

  it.each([
    OMEGA_TASK,
    "Create a minimum version of this organism fast; we added a few more modules in the organism.",
    "Use the full organism workflow for this.",
    "wire the full chat organism",
    "Use prior organism evidence and continue only the remaining gaps.",
  ])("Omega and its organism by name stay about Omega anywhere: %s", (prompt) => {
    expect(taskTreeRequestConcernsOmega(prompt, plainWorkspace())).toBe(true);
  });

  it("line mode gives the owner's chat-command request Omega's contract and preflight in this repository's layout, and not elsewhere", async () => {
    const plan = {
      mode: "tree",
      rationale: "Inspect the command, then split it.",
      nodes: [
        { id: "inspect", title: "Inspect chat-command", objective: "List chat-command's parts.", role: "researcher", lane: "researcher", dependsOn: [] },
        { id: "summarize", title: "Summarize the split", objective: "Propose the folder layout.", role: "integrator", lane: "society", dependsOn: ["inspect"] },
      ],
    };
    const omega = new CapableRouteProvider(plan);
    const { turn } = await runRouteSociety(CHAT_COMMAND_PROMPT, omega, omegaRepositoryShapedWorkspace());
    expect(omega.requests.find((request) => request.kind === "planner")?.messages).toContain("roadmap/component");
    expect(turn?.toolResults.map((tool) => tool.name)).toContain("organism_status");
    expect(turn?.workflow?.workstreamContract).toBeDefined();

    const elsewhere = new CapableRouteProvider(plan);
    const other = await runRouteSociety(CHAT_COMMAND_PROMPT, elsewhere, plainWorkspace());
    expect(elsewhere.requests.find((request) => request.kind === "planner")?.messages).not.toContain("roadmap/component");
    expect(other.turn?.toolResults.map((tool) => tool.name)).not.toContain("organism_status");
    expect(other.turn?.workflow?.workstreamContract).toBeUndefined();
  }, 90_000);

  it("the full-screen terminal gives the same request Omega's contract in this repository's layout, and not elsewhere", async () => {
    const omega = new CapableRouteProvider();
    await runTuiRoute(CHAT_COMMAND_PROMPT, omega, "organism", omegaRepositoryShapedWorkspace());
    expect(omega.requests.some((request) => request.messages.includes("roadmap/component")), "a request carries Omega's workstream contract").toBe(true);
    // run_task_tree keeps the routing's contract only after checking the request in this workspace.
    expect(omega.requests.find((request) => request.kind === "planner")?.messages, "the planner gets Omega's contract lines").toContain("roadmap/component");

    const elsewhere = new CapableRouteProvider();
    await runTuiRoute(CHAT_COMMAND_PROMPT, elsewhere, "organism", plainWorkspace());
    expect(elsewhere.requests.filter((request) => request.messages.includes("roadmap/component")).map((request) => request.kind)).toEqual([]);
  }, 120_000);
});

// The environment snapshot the organism entry hands the planner (its capability stack), as a model's own
// run_task_tree call may still pass it.
const OMEGA_SNAPSHOT = [
  "Available Omega capability stack for this organism turn:",
  "- organism control plane: inspect full Omega organism integration posture. Tools: organism_status.",
  "- task-tree orchestration: dependency planning and durable receipts. Tools: run_task_tree.",
  "- society/direct synthesis: direct coordinator or delegated society execution. Tools: delegate_to_society.",
  "- memory: inspect, recall, write, or forget durable chat/brain context. Tools: recall, remember.",
  "- framework/tool-forge organs: adapt runtime tools. Tools: framework_status.",
  "- realtime/session continuity: inspect realtime attachments. Tools: realtime_status.",
].join("\n");

describe("SURF-01: Omega adds its own nodes only to a request about Omega, and labels every node it adds", () => {
  const plan = USER_PLAN as unknown as ChatTaskPlan;

  it("keeps the planner's tree for a user's question, even with Omega's capability stack in the snapshot", async () => {
    const { organismEntryPlanWithOrigins, omegaAddedNodeLabel } = await planOrigin();
    const routed = organismEntryPlanWithOrigins({ task: RATE_LIMIT_TASK, plan, planningIntent: "organism_entry", environmentSnapshot: OMEGA_SNAPSHOT });
    expect(routed.mode === "tree" ? routed.nodes.map((node) => node.id) : []).toEqual(["token-bucket", "sliding-window", "recommend"]);
    expect(routed.mode === "tree" ? routed.nodes.filter((node) => omegaAddedNodeLabel(node) !== undefined) : []).toEqual([]);
  });

  it("adds the capability map to a request about Omega and labels it 'added by Omega: <why>'", async () => {
    const { organismEntryPlanWithOrigins, omegaAddedNodeLabel } = await planOrigin();
    const routed = organismEntryPlanWithOrigins({ task: OMEGA_TASK, plan, planningIntent: "organism_entry", environmentSnapshot: OMEGA_SNAPSHOT });
    if (routed.mode !== "tree") throw new Error("expected a tree");
    const added = routed.nodes.filter((node) => omegaAddedNodeLabel(node) !== undefined);
    expect(added.map((node) => node.id)).toContain("capabilities");
    for (const node of added) expect(omegaAddedNodeLabel(node)?.startsWith(OMEGA_ADDED_NODE_PREFIX)).toBe(true);
    expect(omegaAddedNodeLabel(routed.nodes.find((node) => node.id === "capabilities")!)).toBe(
      "added by Omega: maps Omega's own capability stack for a request about Omega",
    );
    // The planner's own nodes carry no label.
    expect(routed.nodes.filter((node) => USER_PLAN.nodes.some((own) => own.id === node.id)).map(omegaAddedNodeLabel)).toEqual([undefined, undefined, undefined]);
  });

  it("gives a user's question the planner returned no tree for the generic fallback, labelled, with no Omega node", async () => {
    const { organismEntryPlanWithOrigins, omegaAddedNodeLabel } = await planOrigin();
    const routed = organismEntryPlanWithOrigins({
      task: RATE_LIMIT_TASK,
      plan: { mode: "single", rationale: "Planner model failed; deterministic fallback is required." },
      planningIntent: "organism_entry",
      environmentSnapshot: OMEGA_SNAPSHOT,
      complexitySignals: ["memory, tool, MCP, platform, or society integration"],
    });
    if (routed.mode !== "tree") throw new Error("expected the generic fallback tree");
    expect(routed.nodes.map((node) => node.id)).toEqual(["inspect", "integrate"]);
    expect(routed.nodes.map((node) => omegaAddedNodeLabel(node)?.startsWith(OMEGA_ADDED_NODE_PREFIX))).toEqual([true, true]);
  });
});

describe("SURF-01: the plan is printed before dispatch, and every node Omega added says so", () => {
  it("prints the user's own 3-step plan, with nothing added, before the first lane calls the model", async () => {
    const provider = new CapableRouteProvider();
    await runRouteSocietyText(RATE_LIMIT_TASK, provider);

    const printed = provider.printedBeforeFirstLane ?? "";
    const plan = printed.slice(printed.indexOf("  plan: "));
    expect(plan.split("\n").slice(0, 4)).toEqual([
      "  plan: 3 steps",
      "    token-bucket  researcher  Study token bucket",
      "    sliding-window  researcher  Study sliding window",
      "    recommend  society  Recommend one (after token-bucket, sliding-window)",
    ]);
    expect(printed).not.toContain(OMEGA_ADDED_NODE_PREFIX);
  }, 60_000);

  it("labels each node Omega added to a request about Omega in that printed plan", async () => {
    const provider = new CapableRouteProvider({
      mode: "tree",
      rationale: "Inspect the control plane, then summarize.",
      nodes: [
        { id: "inspect", title: "Inspect control plane", objective: "Inspect Omega's organism control plane.", role: "researcher", lane: "researcher", dependsOn: [] },
        { id: "summarize", title: "Summarize capabilities", objective: "Summarize what each lane can do.", role: "integrator", lane: "society", dependsOn: ["inspect"] },
      ],
    });
    await runRouteSocietyText(OMEGA_TASK, provider);

    const printed = provider.printedBeforeFirstLane ?? "";
    const lines = printed.slice(printed.indexOf("  plan: ")).split("\n");
    const nodeLines = lines.flatMap((line, index) => /^ {4}\S/u.test(line) ? [{ id: line.trim().split(/\s+/u)[0] ?? "", next: lines[index + 1] ?? "" }] : []);
    const added = nodeLines.filter((node) => node.id !== "inspect" && node.id !== "summarize");
    expect(lines[0]).toBe(`  plan: ${nodeLines.length} steps, ${added.length} added by Omega`);
    expect(added.length).toBeGreaterThan(0);
    // Every node Omega added says why on the line under it; the planner's own two nodes say nothing.
    for (const node of added) expect(node.next, node.id).toMatch(/^ {6}added by Omega: \S/u);
    for (const node of nodeLines.filter((line) => !added.includes(line))) expect(node.next, node.id).not.toMatch(/added by Omega/u);
    expect(printed).toContain("      added by Omega: maps Omega's runtime organs (tool forge, realtime, session continuity) for a request about Omega");
  }, 60_000);
});

function planNode(input: Partial<ChatTaskPlanNode> & { readonly id: string; readonly title: string }): ChatTaskPlanNode {
  return {
    objective: input.title,
    role: "coder",
    lane: "coder",
    dependsOn: [],
    successCriteria: [`${input.id} has evidence.`],
    expectedEvidence: [`${input.id} receipt`],
    ...input,
  };
}

function contracted(nodes: readonly ChatTaskPlanNode[]): ParsedTaskTreeDispatchReceipt {
  return {
    task: "Wire the Omega organism through distributed workstreams.",
    nodes,
    planningContext: { planningIntent: "organism_entry", workstreamContract: organismEntryWorkstreamContract() },
  };
}

describe("SURF-01: the chat derives parallel teams only for a request about Omega, never for a planner's answer step or a node it added to a planner's plan", () => {
  const workstreams = [
    planNode({ id: "memory-workstream", title: "Advance memory workstream" }),
    planNode({ id: "runtime-workstream", title: "Advance runtime workstream" }),
  ];

  it("never fans an integrator or recommend node out into teams", () => {
    for (const node of [
      planNode({ id: "integrate", title: "Integrate workstream evidence", role: "integrator", lane: "society", dependsOn: ["memory-workstream", "runtime-workstream"] }),
      planNode({ id: "recommend", title: "Recommend one", role: "owner", lane: "society", dependsOn: ["memory-workstream", "runtime-workstream"] }),
    ]) {
      expect(deriveTaskTreeSocietyParallelTeams({ dispatch: contracted([...workstreams, node]), node }), node.id).toBeUndefined();
    }
  });

  it("derives no team from a node Omega added, even when its words name memory or runtime", () => {
    const added = workstreams.map((node) => ({ ...node, addedByOmega: "added by Omega: the organism-entry workstream contract" }));
    const review = planNode({ id: "review-workstreams", title: "Review the parallel workstreams", role: "critic", lane: "society", dependsOn: added.map((node) => node.id) });
    expect(deriveTaskTreeSocietyParallelTeams({ dispatch: contracted([...added, review]), node: review })).toBeUndefined();
  });

  it("never fans out a society node Omega added, even over the user's own workstreams", () => {
    const review = { ...planNode({ id: "review-workstreams", title: "Review the parallel workstreams", role: "critic", lane: "society", dependsOn: workstreams.map((node) => node.id) }), addedByOmega: "added by Omega: reviews the lanes' evidence before the final answer" };
    expect(deriveTaskTreeSocietyParallelTeams({ dispatch: contracted([...workstreams, review]), node: review })).toBeUndefined();
  });

  it("keeps every 'added by Omega' label through the dispatch receipt, so a parsed receipt still keeps Omega's workstreams out of teams", async () => {
    const { labelOmegaAddedPlanNodes, omegaAddedNodeLabel } = await planOrigin();
    const review = planNode({ id: "review-workstreams", title: "Review the parallel workstreams", role: "critic", lane: "society", dependsOn: workstreams.map((node) => node.id) });
    const labelled = labelOmegaAddedPlanNodes({ mode: "tree", rationale: "r", nodes: [review] }, { mode: "tree", rationale: "r", nodes: [...workstreams, review] });
    if (labelled.mode !== "tree") throw new Error("expected a tree");
    const receipt = JSON.parse(JSON.stringify({
      protocol: "omega-chat-task-dispatch/v0", planProtocol: "omega-chat-task-plan/v0", mode: "tree", task: "Wire the Omega organism",
      nodes: labelled.nodes, planningContext: { planningIntent: "organism_entry", workstreamContract: organismEntryWorkstreamContract() },
    })) as unknown;
    const parsed = parseTaskTreeDispatchReceipt(receipt);
    if (parsed === undefined) throw new Error("expected the receipt to parse");
    expect(parsed.nodes.map((node) => omegaAddedNodeLabel(node))).toEqual([
      "added by Omega: a workstream of Omega's organism-entry contract for a request about Omega",
      "added by Omega: a workstream of Omega's organism-entry contract for a request about Omega",
      undefined,
    ]);
    const parsedReview = parsed.nodes.find((node) => node.id === "review-workstreams")!;
    expect(deriveTaskTreeSocietyParallelTeams({ dispatch: parsed, node: parsedReview })).toBeUndefined();
  });

  it("derives no team for a user's question: the same workstreams and critic review with no workstream contract", () => {
    // A question that is not about Omega carries no planningContext, so nothing derives (repair check 2 MEDIUM-2).
    const review = planNode({ id: "review-workstreams", title: "Review the parallel workstreams", role: "critic", lane: "society", dependsOn: workstreams.map((node) => node.id) });
    const dispatch: ParsedTaskTreeDispatchReceipt = { task: RATE_LIMIT_TASK, nodes: [...workstreams, review] };
    expect(deriveTaskTreeSocietyParallelTeams({ dispatch, node: review })).toBeUndefined();
    expect(selectTaskTreeSocietyParallelTeamNode({ dispatch, readyNodeIds: ["review-workstreams"] })).toBeUndefined();
  });

  it("never fans out a planner's integrator, even over Omega's own workstream steps", () => {
    const own = workstreams.map((node) => ({ ...node, addedByOmega: "added by Omega: a workstream of Omega's organism-entry contract for a request about Omega" }));
    const integrate = planNode({ id: "integrate", title: "Integrate workstream evidence", role: "integrator", lane: "society", dependsOn: own.map((node) => node.id) });
    expect(deriveTaskTreeSocietyParallelTeams({ dispatch: contracted([...own, integrate]), node: integrate })).toBeUndefined();
  });

  it("never fans out the integration the chat added to a planner's plan, over the planner's own workstreams", () => {
    const summarize = planNode({ id: "summarize", title: "Summarize the workstreams", role: "researcher", lane: "researcher", dependsOn: workstreams.map((node) => node.id) });
    const integrate = { ...planNode({ id: "integrate", title: "Integrate workstream evidence", role: "integrator", lane: "society", dependsOn: ["summarize"] }), addedByOmega: "added by Omega: joins the lanes' evidence into one final answer" };
    expect(deriveTaskTreeSocietyParallelTeams({ dispatch: contracted([...workstreams, summarize, integrate]), node: integrate })).toBeUndefined();
  });

  it("runs the teams a tool call names in parallelTeams as given, for a user's question and on its recommend integrator", () => {
    // What the route table and line mode's /route now say: the chat derives no team for a question that is
    // not about Omega, but teams a tool call names are used as given, on any society step.
    const nodes = [
      planNode({ id: "token-bucket", title: "Study token bucket", role: "researcher", lane: "researcher" }),
      planNode({ id: "sliding-window", title: "Study sliding window", role: "researcher", lane: "researcher" }),
      planNode({ id: "recommend", title: "Recommend one", role: "integrator", lane: "society", dependsOn: ["token-bucket", "sliding-window"] }),
    ];
    const dispatch: ParsedTaskTreeDispatchReceipt = { task: RATE_LIMIT_TASK, nodes };
    const recommend = nodes[2]!;
    const named = ["token bucket team", "sliding window team"];
    expect(deriveTaskTreeSocietyParallelTeams({ dispatch, node: recommend })).toBeUndefined();
    expect(deriveTaskTreeSocietyParallelTeams({ dispatch, node: recommend, explicitParallelTeams: named })).toEqual(named);
    expect(selectTaskTreeSocietyParallelTeamNode({ dispatch, readyNodeIds: ["recommend"], explicitParallelTeams: named })).toEqual({ node: recommend, parallelTeams: named });
    const six = Array.from({ length: 6 }, (_, i) => `limiter team ${i + 1}`);
    expect(deriveTaskTreeSocietyParallelTeams({ dispatch, node: recommend, explicitParallelTeams: six })).toEqual(six);
  });

  it("fans a non-integrator society node out over the user's own named workstreams it depends on", () => {
    const review = planNode({ id: "review-workstreams", title: "Review the parallel workstreams", role: "critic", lane: "society", dependsOn: workstreams.map((node) => node.id) });
    expect(deriveTaskTreeSocietyParallelTeams({ dispatch: contracted([...workstreams, review]), node: review })).toEqual([
      "memory workstream evidence synthesis",
      "runtime/framework/realtime workstream evidence synthesis",
    ]);
  });
});

// Omega's two workstream fallback plans (the planner returned no tree), with the society-works probe's prompts.
const OMEGA_FALLBACK_SIGNALS = ["distributed subagent team/worktree workflow", "memory, tool, MCP, platform, or society integration"];
const OMEGA_WORKSTREAM_PLANS = [
  {
    task: "Create subagents as teams, give each a small goal on its own git tree, then merge incremental pieces across Omega's roadmap, memory, realtime, and framework.",
    nodes: ["inspect", "capabilities", "roadmap-workstream", "memory-workstream", "runtime-workstream", "review", "coordinate", "integrate"],
    teams: ["roadmap/component workstream evidence synthesis", "memory workstream evidence synthesis", "runtime/framework/realtime workstream evidence synthesis"],
  },
  {
    task: "Can we have 2 things in parallel, working on the Omega roadmap and the terminal bench run without overclaiming parser progress.",
    nodes: ["inspect", "capabilities", "roadmap-workstream", "benchmark-workstream", "review", "coordinate", "integrate"],
    teams: ["roadmap/component workstream evidence synthesis", "benchmark/run-status workstream evidence synthesis"],
  },
] as const;

async function omegaWorkstreamPlan(task: string): Promise<readonly ChatTaskPlanNode[]> {
  const { organismEntryPlanWithOrigins } = await planOrigin();
  const plan = organismEntryPlanWithOrigins({
    task,
    plan: { mode: "single", rationale: "One answer." },
    planningIntent: "organism_entry",
    complexitySignals: OMEGA_FALLBACK_SIGNALS,
  });
  if (plan.mode !== "tree") throw new Error("expected Omega's workstream fallback tree");
  return plan.nodes;
}

describe("Ruling 218 (5): Omega's own workstream plans fan out into parallel teams again", () => {
  it.each(OMEGA_WORKSTREAM_PLANS)("derives $teams.length teams on Omega's own plan for: $task", async ({ task, nodes, teams }) => {
    const plan = await omegaWorkstreamPlan(task);
    expect(plan.map((node) => node.id)).toEqual(nodes);
    const dispatch = contracted(plan);
    // Only the plan's society integration, after Omega's own workstream steps, fans out; the capability map,
    // a society step before them, stays one team. At the parent both plans derived 0 teams at every node.
    const fans = Object.fromEntries(plan.filter((node) => node.lane === "society").map((node) => [node.id, deriveTaskTreeSocietyParallelTeams({ dispatch, node }) ?? null]));
    expect(fans).toEqual({ capabilities: null, integrate: [...teams] });
    expect(selectTaskTreeSocietyParallelTeamNode({ dispatch, readyNodeIds: nodes })).toEqual({ node: plan.find((node) => node.id === "integrate"), parallelTeams: [...teams] });
  });

  it.each(OMEGA_WORKSTREAM_PLANS)("only Omega's own workstream steps seed its teams, never an integrator, review, coordinator or capability node: $task", async ({ task }) => {
    const plan = await omegaWorkstreamPlan(task);
    // Without its workstream steps the plan's integration has nothing to split, even when the titles of Omega's
    // other nodes name memory, runtime and roadmap workstreams.
    const others = plan
      .filter((node) => !node.id.endsWith("-workstream"))
      .map((node) => ({ ...node, title: `${node.title}: memory workstream, runtime workstream, roadmap workstream` }));
    const integrate = others.find((node) => node.id === "integrate")!;
    expect(deriveTaskTreeSocietyParallelTeams({ dispatch: contracted(others), node: integrate })).toBeUndefined();
  });

  it("labels Omega's replacement of a planner's thin tree as Omega's, so its integration fans out too, even where the thin tree used the same ids", async () => {
    const { organismEntryPlanWithOrigins, omegaAddedNodeLabel } = await planOrigin();
    const [distributed] = OMEGA_WORKSTREAM_PLANS;
    const thin = {
      mode: "tree",
      rationale: "Look, then answer.",
      nodes: [
        { id: "inspect", title: "Look around", objective: "Look around the repository.", role: "researcher", lane: "researcher", dependsOn: [], successCriteria: ["Looked"], expectedEvidence: ["notes"] },
        { id: "integrate", title: "Answer", objective: "Answer the request.", role: "integrator", lane: "society", dependsOn: ["inspect"], successCriteria: ["Answered"], expectedEvidence: ["an answer"] },
      ],
    } as unknown as ChatTaskPlan;
    const routed = organismEntryPlanWithOrigins({ task: distributed.task, plan: thin, planningIntent: "organism_entry", complexitySignals: OMEGA_FALLBACK_SIGNALS });
    if (routed.mode !== "tree") throw new Error("expected Omega's workstream tree");
    expect(routed.nodes.map((node) => node.id)).toEqual([...distributed.nodes]);
    // None of the planner's nodes survives the replacement, so every node is Omega's and says so.
    expect(routed.nodes.filter((node) => omegaAddedNodeLabel(node) === undefined).map((node) => node.id)).toEqual([]);
    const integrate = routed.nodes.find((node) => node.id === "integrate")!;
    expect(deriveTaskTreeSocietyParallelTeams({ dispatch: contracted(routed.nodes), node: integrate })).toEqual([...distributed.teams]);
  });

  it.each(OMEGA_WORKSTREAM_PLANS)("derives no team for the same plan without Omega's contract, as for any request not about Omega: $task", async ({ task }) => {
    const plan = await omegaWorkstreamPlan(task);
    const dispatch: ParsedTaskTreeDispatchReceipt = { task: RATE_LIMIT_TASK, nodes: plan };
    expect(plan.map((node) => deriveTaskTreeSocietyParallelTeams({ dispatch, node }))).toEqual(plan.map(() => undefined));
  });
});

// Probe P4 of the repair check: the rate-limit question, a run_task_tree call that carries only Omega's
// contract protocol, and a plan whose planner named memory and runtime workstreams under a critic review.
const P4_PLAN = {
  mode: "tree",
  rationale: "Two named workstreams, then a critic review.",
  nodes: [
    { id: "memory-workstream", title: "Advance memory workstream", objective: "Measure per-key memory for each limiter.", role: "researcher", lane: "researcher", dependsOn: [], successCriteria: ["Bytes per key for both"], expectedEvidence: ["a table"] },
    { id: "runtime-workstream", title: "Advance runtime workstream", objective: "Measure per-request runtime cost for each limiter.", role: "researcher", lane: "researcher", dependsOn: [], successCriteria: ["Cost per request for both"], expectedEvidence: ["a table"] },
    { id: "review-workstreams", title: "Review the parallel workstreams", objective: "Review both workstreams before recommending.", role: "critic", lane: "society", dependsOn: ["memory-workstream", "runtime-workstream"], successCriteria: ["Both reviewed"], expectedEvidence: ["review notes"] },
  ],
} as const;
const CONTRACT_PROTOCOL_ONLY = { protocol: OMEGA_CHAT_ORGANISM_WORKSTREAM_CONTRACT_PROTOCOL };

/** run_task_tree on a scripted planner: the contract its dispatch receipt keeps and the teams that receipt derives. */
async function runP4(task: string, workspaceRoot?: string) {
  const planner: ModelProvider = { id: "fixture-p4-planner", supports: ["text"], generate: async () => ({ content: JSON.stringify(P4_PLAN) }) };
  const tool = createTaskTreeRunTool({
    provider: planner,
    getTasks: () => [],
    start: (spec) => ({ ok: true, id: `bg-${spec.agentId}`, agent: spec.agentId, task: spec.task, status: "running" }),
    runElastic: () => ({ text: "unused" }),
    delegate: () => ({ ok: true }),
    ...(workspaceRoot !== undefined ? { workspaceRoot } : {}),
  });
  const out = await tool.execute({ task, route: "society", maxSteps: 1, workstreamContract: CONTRACT_PROTOCOL_ONLY }, {} as never) as Record<string, unknown>;
  const dispatch = parseTaskTreeDispatchReceipt(out.dispatch);
  if (dispatch === undefined) throw new Error("expected a dispatch receipt");
  const review = dispatch.nodes.find((node) => node.id === "review-workstreams")!;
  return { contract: dispatch.planningContext?.workstreamContract, teams: deriveTaskTreeSocietyParallelTeams({ dispatch, node: review }) };
}

describe("Ruling 235: a tool call's workstream contract is honoured only when its own request is about Omega", () => {
  it("drops the contract a run_task_tree call carries for the rate-limit question, so its plan derives no team", async () => {
    // Soft, so a red run shows each: at the parent the call kept the contract and the plan derived 2 teams.
    const parsed = parseTaskTreeRunInput({ task: RATE_LIMIT_TASK, workstreamContract: CONTRACT_PROTOCOL_ONLY });
    expect.soft(parsed.ok ? parsed.request.workstreamContract : "error").toBeUndefined();
    const p4 = await runP4(RATE_LIMIT_TASK);
    expect.soft(p4.contract).toBeUndefined();
    expect.soft(p4.teams).toBeUndefined();
  });

  it("keeps the contract for a request about Omega, whose plan still derives its teams", async () => {
    const p4 = await runP4("Split Omega's memory and runtime workstreams into parallel teams and review them.");
    expect(p4.contract?.protocol).toBe(OMEGA_CHAT_ORGANISM_WORKSTREAM_CONTRACT_PROTOCOL);
    expect(p4.teams).toEqual(["memory workstream evidence synthesis", "runtime/framework/realtime workstream evidence synthesis"]);
  });

  it("dispatches the rate-limit question without the contract a caller hands it, and an Omega request with it", async () => {
    const planner: ModelProvider = { id: "fixture-p4-dispatch", supports: ["text"], generate: async () => ({ content: JSON.stringify(P4_PLAN) }) };
    const dispatched = async (task: string) => {
      const receipt = await dispatchChatTaskTree({
        task,
        provider: planner,
        start: (spec) => ({ ok: true, id: `bg-${spec.agentId}`, agent: spec.agentId, task: spec.task, status: "running" }),
        workstreamContract: organismEntryWorkstreamContract(),
      });
      return parseTaskTreeDispatchReceipt(receipt)?.planningContext?.workstreamContract?.protocol;
    };
    expect(await dispatched(RATE_LIMIT_TASK)).toBeUndefined();
    expect(await dispatched(OMEGA_TASK)).toBe(OMEGA_CHAT_ORGANISM_WORKSTREAM_CONTRACT_PROTOCOL);
  });

  it("decides a module-named request with the chat's workspace root: kept in Omega's repository, dropped elsewhere", async () => {
    const parsed = (root: string | undefined) => {
      const result = parseTaskTreeRunInput({ task: CHAT_COMMAND_PROMPT, workstreamContract: CONTRACT_PROTOCOL_ONLY }, undefined, root);
      return result.ok ? result.request.workstreamContract?.protocol : "error";
    };
    expect(parsed(omegaRepositoryShapedWorkspace())).toBe(OMEGA_CHAT_ORGANISM_WORKSTREAM_CONTRACT_PROTOCOL);
    expect(parsed(plainWorkspace())).toBeUndefined();
    expect(parsed(undefined)).toBeUndefined();
    expect((await runP4(CHAT_COMMAND_PROMPT, omegaRepositoryShapedWorkspace())).contract?.protocol).toBe(OMEGA_CHAT_ORGANISM_WORKSTREAM_CONTRACT_PROTOCOL);
    expect((await runP4(CHAT_COMMAND_PROMPT, plainWorkspace())).contract).toBeUndefined();
  });
});

/** The full-screen terminal's controller on `/route society`, answering one turn on the scripted model. */
async function runTuiRouteSociety(task: string, provider: CapableRouteProvider): Promise<readonly Partial<TuiStatus>[]> {
  return await runTuiRoute(task, provider, "society");
}

/** The full-screen terminal's controller on `/route <mode>` in `root` (a fresh one by default); under organism it approves each consent. */
async function runTuiRoute(task: string, provider: CapableRouteProvider, mode: "society" | "organism", root?: string): Promise<readonly Partial<TuiStatus>[]> {
  const workspace = root ?? mkdtempSync(path.join(tmpdir(), "omega-route-society-tui-"));
  if (root === undefined) workspaces.push(workspace);
  const status: Partial<TuiStatus>[] = [];
  const controller = createLiveTuiController({
    io: { provider, memory: new InMemoryMemoryStore(), workspace },
    args: ["--model", provider.id, "--no-society-auto"],
    workspaceRoot: workspace,
  });
  const handlers: TuiEventHandlers = {
    onMessage: () => {}, onStreamDelta: () => {}, onStreamEnd: () => {}, onTool: () => {}, onThinking: () => {},
    onStatus: (next) => status.push(next), onApproval: (request) => { if (mode === "organism") void controller.resolveApproval(request.id, "once"); }, onModelOptions: () => {}, onSocietyTree: () => {}, onExit: () => {},
  };
  try {
    await controller.start(handlers);
    controller.setWorkflowMode?.(mode);
    controller.submit(task);
    await vi.waitFor(() => expect(status.some((item) => item.settledTurn === true)).toBe(true), { timeout: 45_000 });
  } finally {
    if (controller.shutdown !== undefined) await controller.shutdown();
    else controller.stop();
  }
  return status;
}

describe("SURF-15: the same /route society input makes the same member calls on both surfaces", () => {
  it("line mode's society step and the full-screen terminal's fixed team each call the 3 staffed members once", async () => {
    const line = new CapableRouteProvider();
    await runRouteSociety(RATE_LIMIT_TASK, line);

    // The full-screen terminal runs its fixed team directly for this turn (its classifier does not send
    // it to the task tree); line mode runs the planner's tree, whose one society step is that team.
    const tui = new CapableRouteProvider();
    const status = await runTuiRouteSociety(RATE_LIMIT_TASK, tui);

    expect(status.some((item) => item.workflowReceipt?.routeMode === "society")).toBe(true);
    expect(tui.count("planner")).toBe(0);
    expect(tui.count("member")).toBe(3);
    expect(line.count("member")).toBe(tui.count("member"));
  }, 90_000);

  it("says exactly what line mode does on /route society", () => {
    const lines = formatWorkflowRouteReceipt({ mode: "society", json: false, changed: true, societyRoutesViaTaskTree: true }).split("\n");
    expect(lines).toEqual([
      "",
      "  route set: society - fixed-society route for explicit delegated teams",
      "  options: elastic | auto | direct | organism | society",
      "  line mode: society and elastic plan your request with the task tree; each society step of that plan runs one team, or, under society, parallel teams: those the chat derives for a request about Omega from the plan's own workstream steps, or those a tool call names in parallelTeams (the full-screen terminal runs the team directly for a turn it does not send to the task tree)",
      "",
    ]);
  });
});

describe("SURF-13: a capability question with a trailing clause is not a launch", () => {
  it.each([
    ["Can you use subagents for this kind of work?", undefined],
    ["Could you use subagents for tasks like this?", undefined],
    ["Can you use background lanes for things like this?", undefined],
    ["Can you use subagents in general?", undefined],
    ["can you use subagents?", undefined],
    ["Could you split this across agents?", "task_tree"],
    ["Could you use subagents for this?", "task_tree"],
  ] as const)("%s -> %s", (text, kind) => {
    expect(explicitOrganismRequestKind(text)).toBe(kind);
  });
});

describe("SURF-14: 'default' names only the auto route", () => {
  it("describes every route, and no route but auto as a default", () => {
    expect(["auto", "direct", "organism", "society", "elastic"].map((mode) => describeChatWorkflowRouteOverride(mode as "auto"))).toEqual([
      "auto - answers directly; the task tree or team runs only when you ask for it (OMEGA_CHAT_ORGANISM_AUTO=1 routes complex work automatically)",
      "direct - single-agent route",
      "organism - full Omega task tree; its society steps run as an elastic team",
      "society - fixed-society route for explicit delegated teams",
      "elastic - recommended adaptive team route",
    ]);
  });

  it("renders the /society run line without calling elastic the default", () => {
    const text = formatSocietyStatus({ json: false, model: "fixture", delegateToolEnabled: true, manualSubagents: [], mcpToolCount: 0 });
    expect(text.split("\n").slice(0, 4)).toEqual([
      "",
      "  society:",
      "    ▸ run multi-agent: /society-mode elastic - recommended adaptive team; then type your task",
      "    compatibility : /society-mode auto (gate decides direct/fixed/elastic per turn)",
    ]);
  });
});
