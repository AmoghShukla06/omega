import type { ParsedTaskTreeDispatchReceipt } from "./task-tree-continuation-tool.js";
import { omegaAddedNodeLabel } from "./task-tree-plan-origin.js";
import type { ChatTaskPlanNode } from "./task-tree-tool.js";

export interface DeriveTaskTreeSocietyParallelTeamsInput {
  readonly dispatch: ParsedTaskTreeDispatchReceipt;
  readonly node: ChatTaskPlanNode;
  readonly explicitParallelTeams?: readonly string[];
}

export interface TaskTreeSocietyParallelTeamSelection {
  readonly node: ChatTaskPlanNode;
  readonly parallelTeams: readonly string[];
}

interface WorkstreamTeamPattern {
  readonly exactIds: readonly string[];
  readonly label: string;
  readonly patterns: readonly RegExp[];
}

const ROADMAP_COMPONENT_TEAM: WorkstreamTeamPattern = {
  exactIds: ["roadmap-workstream", "component-workstream"],
  label: "roadmap/component workstream evidence synthesis",
  patterns: [
    /\b(?:roadma?p|component|distribution|planning).*(?:workstream|team|lane)\b/iu,
    /\b(?:workstream|team|lane).*(?:roadma?p|component|distribution|planning)\b/iu,
  ],
};

const RUN_STATUS_TEAM: WorkstreamTeamPattern = {
  exactIds: ["benchmark-workstream"],
  label: "benchmark/run-status workstream evidence synthesis",
  patterns: [
    /\b(?:benchmark|bench|run[- ]?state|run status|parser).*(?:workstream|team|lane)\b/iu,
    /\b(?:workstream|team|lane).*(?:benchmark|bench|run[- ]?state|run status|parser)\b/iu,
  ],
};

const MEMORY_TEAM: WorkstreamTeamPattern = {
  exactIds: ["memory-workstream"],
  label: "memory workstream evidence synthesis",
  patterns: [
    /\bmemory.*(?:workstream|team|lane)\b/iu,
    /\b(?:workstream|team|lane).*memory\b/iu,
  ],
};

const RUNTIME_TEAM: WorkstreamTeamPattern = {
  exactIds: ["runtime-workstream"],
  label: "runtime/framework/realtime workstream evidence synthesis",
  patterns: [
    /\b(?:runtime|framework|realtime|tool[- ]?forge).*(?:workstream|team|lane)\b/iu,
    /\b(?:workstream|team|lane).*(?:runtime|framework|realtime|tool[- ]?forge)\b/iu,
  ],
};

const INTEGRATION_NODE_PATTERNS: readonly RegExp[] = [
  /^integrate(?:[-_].*)?$/iu,
  /\bintegrate\b.*\b(?:workstream|lane|evidence|final|finished)\b/iu,
  /\bfinal\b.*\b(?:synthesis|response|answer|result)\b/iu,
  /\bsociety\b.*\bintegration\b/iu,
  /\brecommend(?:s|ation|ations)?\b/iu,
  /^(?:recommend|decide|conclude|answer|summari[sz]e|synthesi[sz]e)(?:[-_].*)?$/iu,
];

const WORKSTREAM_TEAMS: readonly WorkstreamTeamPattern[] = [ROADMAP_COMPONENT_TEAM, RUN_STATUS_TEAM, MEMORY_TEAM, RUNTIME_TEAM];

/** Omega's own workstream steps: the node ids of its organism-entry workstream contract. */
const OMEGA_WORKSTREAM_IDS: ReadonlySet<string> = new Set(WORKSTREAM_TEAMS.flatMap((team) => team.exactIds));

/**
 * The parallel teams a ready society node fans out into, or `undefined` for one team.
 *
 * Teams the caller names (`parallelTeams`, any number) are used as given. Otherwise teams are derived only
 * under Omega's organism-entry workstream contract, which only a request about Omega itself carries:
 *   - on Omega's own workstream plan (the plan Omega builds for a distributed-worktree or a parallel
 *     roadmap and benchmark request about Omega), a society step Omega made that follows Omega's own
 *     workstream steps (`roadmap-workstream`, `component-workstream`, `benchmark-workstream`,
 *     `memory-workstream`, `runtime-workstream`) runs one team per workstream, directly or through the
 *     steps between: the plan's society integration runs 3 teams (roadmap/component, memory, runtime) or
 *     2 (roadmap, benchmark/run status);
 *   - on a planner's plan, a society step the planner made that does not join the plan's answer runs one
 *     team per workstream step of the planner's it depends on, named a workstream by its id or title (never
 *     by words in an objective or criteria). A planner's integrator, recommend step or final synthesis runs
 *     as one team and never fans out;
 *   - a node the chat added to a planner's plan (`added by Omega: <why>`) never fans out and never seeds a
 *     team.
 * At least two workstreams make teams; fewer leave the node to one team.
 */
export function deriveTaskTreeSocietyParallelTeams(
  input: DeriveTaskTreeSocietyParallelTeamsInput,
): readonly string[] | undefined {
  const explicit = normalizeParallelTeams(input.explicitParallelTeams);
  if (explicit !== undefined) {
    return explicit;
  }

  if (input.dispatch.planningContext?.workstreamContract === undefined) {
    return undefined;
  }
  if (input.node.lane !== "society") {
    return undefined;
  }

  const teams = omegaAddedNodeLabel(input.node) !== undefined
    ? omegaWorkstreamTeams(input.dispatch.nodes, input.node)
    : plannerWorkstreamTeams(input.dispatch.nodes, input.node);
  const normalized = normalizeParallelTeams(teams);
  return normalized !== undefined && normalized.length >= 2 ? normalized : undefined;
}

/** A society step Omega made: one team per Omega workstream step it follows (none follow a node that precedes them). */
function omegaWorkstreamTeams(nodes: readonly ChatTaskPlanNode[], node: ChatTaskPlanNode): readonly string[] {
  const ancestors = dependencyAncestors(nodes, node);
  const sources = nodes.filter((candidate) =>
    ancestors.has(candidate.id) &&
    OMEGA_WORKSTREAM_IDS.has(candidate.id) &&
    omegaAddedNodeLabel(candidate) !== undefined
  );
  return WORKSTREAM_TEAMS
    .filter((team) => sources.some((source) => team.exactIds.includes(source.id)))
    .map((team) => team.label);
}

/** A society step the planner made: one team per planner workstream step it depends on; none for an answer step. */
function plannerWorkstreamTeams(nodes: readonly ChatTaskPlanNode[], node: ChatTaskPlanNode): readonly string[] {
  if (joinsPlanAnswer(node)) {
    return [];
  }
  const sources = nodes.filter((candidate) =>
    candidate.id !== node.id &&
    node.dependsOn.includes(candidate.id) &&
    omegaAddedNodeLabel(candidate) === undefined
  );
  const teams: string[] = [];
  for (const team of WORKSTREAM_TEAMS) {
    appendWorkstreamTeam(teams, sources, team);
  }
  if (teams.length < 2) {
    appendGenericWorkstreamTeams(teams, sources);
  }
  return teams;
}

/** Every node `node` waits on, directly or through the nodes between. */
function dependencyAncestors(nodes: readonly ChatTaskPlanNode[], node: ChatTaskPlanNode): ReadonlySet<string> {
  const byId = new Map(nodes.map((candidate) => [candidate.id, candidate] as const));
  const seen = new Set<string>();
  const pending = [...node.dependsOn];
  for (let id = pending.pop(); id !== undefined; id = pending.pop()) {
    if (id === node.id || seen.has(id)) continue;
    seen.add(id);
    pending.push(...(byId.get(id)?.dependsOn ?? []));
  }
  return seen;
}

export function selectTaskTreeSocietyParallelTeamNode(input: {
  readonly dispatch: ParsedTaskTreeDispatchReceipt;
  readonly readyNodeIds: readonly string[];
  readonly explicitParallelTeams?: readonly string[];
}): TaskTreeSocietyParallelTeamSelection | undefined {
  const ready = new Set(input.readyNodeIds);
  for (const node of input.dispatch.nodes) {
    if (!ready.has(node.id)) {
      continue;
    }
    const parallelTeams = deriveTaskTreeSocietyParallelTeams({
      dispatch: input.dispatch,
      node,
      ...(input.explicitParallelTeams !== undefined ? { explicitParallelTeams: input.explicitParallelTeams } : {}),
    });
    if (parallelTeams !== undefined) {
      return { node, parallelTeams };
    }
  }
  return undefined;
}

function appendWorkstreamTeam(
  teams: string[],
  nodes: readonly ChatTaskPlanNode[],
  team: WorkstreamTeamPattern,
): void {
  const found = nodes.some((node) =>
    team.exactIds.includes(node.id) || namedBy(node, team.patterns),
  );
  if (found) {
    appendUniqueTeam(teams, team.label);
  }
}

function appendGenericWorkstreamTeams(
  teams: string[],
  nodes: readonly ChatTaskPlanNode[],
): void {
  for (const node of nodes) {
    if (!isGenericWorkstreamNode(node)) {
      continue;
    }
    appendUniqueTeam(teams, `${compactLabel(node.title || node.id)} evidence synthesis`);
  }
}

function isGenericWorkstreamNode(node: ChatTaskPlanNode): boolean {
  if (node.role === "reviewer" || node.role === "integrator" || node.role === "owner") {
    return false;
  }
  if (/^(review|coordinate|integrate|final)(?:[-_].*)?$/iu.test(node.id)) {
    return false;
  }
  if (/workstream/iu.test(node.id)) {
    return true;
  }
  return namedBy(node, [/\b(?:dedicated|isolated|parallel)\b.*\b(?:team|lane|workstream)\b/iu]);
}

/** A node's identity (id and title) matches: the words of its objective and criteria never count. */
function namedBy(node: ChatTaskPlanNode, patterns: readonly RegExp[]): boolean {
  return patterns.some((pattern) => [node.id, node.title].some((text) => {
    pattern.lastIndex = 0;
    return pattern.test(text);
  }));
}

/** An integrator, a recommend node or a final synthesis joins the plan's answer once. */
function joinsPlanAnswer(node: ChatTaskPlanNode): boolean {
  return node.role === "integrator" || namedBy(node, INTEGRATION_NODE_PATTERNS);
}

function appendUniqueTeam(teams: string[], value: string): void {
  const normalized = compactLabel(value, 120);
  if (normalized.length > 0 && !teams.includes(normalized)) {
    teams.push(normalized);
  }
}

function normalizeParallelTeams(teams: readonly string[] | undefined): readonly string[] | undefined {
  if (teams === undefined) {
    return undefined;
  }
  const normalized: string[] = [];
  for (const team of teams) {
    appendUniqueTeam(normalized, team);
  }
  return normalized.length > 0 ? normalized : undefined;
}

function compactLabel(value: string, max = 72): string {
  const label = value.replace(/\s+/g, " ").trim();
  return label.length > max ? label.slice(0, max).trimEnd() : label;
}
