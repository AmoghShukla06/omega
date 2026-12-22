/**
 * Society tree reducer (Phase C) — pure fold of a `SocietyEvent` stream into a `SocietyTree`. The SAME
 * function powers the live UI (fed event-by-event) and tests (fed a recorded log). No engine/ui imports.
 */
import { normalizeChildReasonCode } from "../chat/child-status.js";
import {
  EMPTY_SOCIETY_TREE,
  NOTHING_RUNNABLE_REASON,
  type SocietyEvent,
  type SocietyMeshLine,
  type SocietyStatus,
  type SocietyTree,
  type SocietyTreeAgent,
  type SocietyTreeNode,
} from "./contract.js";

interface MutableAgent {
  id: string;
  label: string;
  status: SocietyStatus;
  model?: string;
  reasonCode?: string;
  activity?: string;
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number;
  toolCount: number;
  lastTool?: string;
  lastToolOk?: boolean;
  startedAt?: number;
  endedAt?: number;
  attempts?: number;
}

interface MutableNode {
  id: string;
  parentId?: string;
  title: string;
  status: SocietyStatus;
  agents: MutableAgent[];
  childIds: string[];
  childIdsSet: Set<string>;
}

/** The statuses a member ends in without doing its part. */
const FAILED_STATUSES: readonly SocietyStatus[] = ["timed_out", "failed_early", "failed"];

/** A finished node reads as its worst member: a failure first, then a member still waiting, retrying or running. */
function nodeStatusFromAgents(node: MutableNode): SocietyStatus {
  const statuses = new Set(node.agents.map((agent) => agent.status));
  return [...FAILED_STATUSES, "waiting_for_input" as const, "retrying" as const, "running" as const]
    .find((status) => statuses.has(status)) ?? "ok";
}

/**
 * Mutable event index used by the live CLI. Applying an event touches one node/member and the aggregate counters;
 * taking a public tree snapshot is deliberately separate, because copying every member for every token is not.
 */
export interface SocietyTreeFold {
  /** Apply one event in O(1) amortized time. */
  apply(event: SocietyEvent): void;
  /** Materialize an immutable view for a UI update, replay result, or terminal snapshot. */
  snapshot(): SocietyTree;
}

/** How many recent mesh messages the live tree keeps (the panel shows the tail; the recap uses the run's full log). */
const MESH_LINE_CAP = 8;

type AgentLocation = { readonly node: MutableNode; readonly agent: MutableAgent };

class MutableSocietyTreeFold implements SocietyTreeFold {
  private readonly nodes = new Map<string, MutableNode>();
  private readonly agents = new Map<string, AgentLocation>();
  private readonly unverified = new Map<string, { readonly nodeId: string; readonly reason: string }>();
  private rootId: string | undefined;
  private startedAt: number | undefined;
  private final: string | undefined;
  private messages: SocietyMeshLine[] = [];
  private totalAgents = 0;
  private totalTools = 0;

  constructor(initial: SocietyTree = EMPTY_SOCIETY_TREE) {
    this.rootId = initial.rootId;
    this.startedAt = initial.startedAt;
    this.final = initial.final;
    this.messages = [...(initial.messages ?? [])].slice(-MESH_LINE_CAP);
    for (const [nodeId, source] of initial.nodes) {
      const node: MutableNode = {
        id: source.id,
        ...(source.parentId !== undefined ? { parentId: source.parentId } : {}),
        title: source.title,
        status: source.status,
        agents: [],
        childIds: [...source.childIds],
        childIdsSet: new Set(source.childIds),
      };
      for (const sourceAgent of source.agents) {
        const agent: MutableAgent = { ...sourceAgent };
        node.agents.push(agent);
        this.agents.set(this.agentKey(nodeId, agent.id), { node, agent });
        this.totalAgents += 1;
        this.totalTools += agent.toolCount;
      }
      this.nodes.set(nodeId, node);
    }
    for (const entry of initial.unverified ?? []) this.unverified.set(entry.nodeId, { ...entry });
  }

  private agentKey(nodeId: string, agentId: string): string {
    return `${nodeId}\u0000${agentId}`;
  }

  private node(nodeId: string): MutableNode {
    const current = this.nodes.get(nodeId);
    if (current !== undefined) return current;
    const created: MutableNode = {
      id: nodeId,
      title: nodeId,
      status: "running",
      agents: [],
      childIds: [],
      childIdsSet: new Set(),
    };
    this.nodes.set(nodeId, created);
    return created;
  }

  private updateAgent(nodeId: string, agentId: string, update: (agent: MutableAgent) => void): void {
    const location = this.agents.get(this.agentKey(nodeId, agentId));
    if (location === undefined) return;
    update(location.agent);
  }

  apply(event: SocietyEvent): void {
    switch (event.kind) {
      case "plan": {
        const node = this.node(event.nodeId);
        node.title = event.title;
        if (event.parentId !== undefined) {
          node.parentId = event.parentId;
          const parent = this.nodes.get(event.parentId);
          if (parent !== undefined && !parent.childIdsSet.has(event.nodeId)) {
            parent.childIdsSet.add(event.nodeId);
            parent.childIds.push(event.nodeId);
          }
        } else {
          delete node.parentId;
          if (this.rootId === undefined) {
            this.rootId = event.nodeId;
            if (this.startedAt === undefined && event.at !== undefined) this.startedAt = event.at;
          }
        }
        break;
      }
      case "agent.start": {
        const node = this.node(event.nodeId);
        if (this.rootId === undefined) this.rootId = event.nodeId;
        const key = this.agentKey(event.nodeId, event.agentId);
        const location = this.agents.get(key);
        if (location === undefined) {
          const agent: MutableAgent = {
            id: event.agentId,
            label: event.label,
            status: "running",
            toolCount: 0,
            ...(event.model !== undefined ? { model: event.model } : {}),
            ...(event.task !== undefined ? { activity: event.task } : {}),
            ...(event.at !== undefined ? { startedAt: event.at } : {}),
          };
          node.agents.push(agent);
          this.agents.set(key, { node, agent });
          this.totalAgents += 1;
        } else if (FAILED_STATUSES.includes(location.agent.status)) {
          // A failed member started again: a retry of its part.
          location.agent.status = "running";
          delete location.agent.reasonCode;
          location.agent.attempts = (location.agent.attempts ?? 1) + 1;
        }
        break;
      }
      case "agent.usage": {
        const add = (agent: MutableAgent): void => {
          agent.inputTokens = (agent.inputTokens ?? 0) + event.inputTokens;
          agent.outputTokens = (agent.outputTokens ?? 0) + event.outputTokens;
          if (event.costUsd !== undefined) agent.costUsd = (agent.costUsd ?? 0) + event.costUsd;
        };
        for (const nodeId of event.nodeId !== undefined ? [event.nodeId] : this.nodes.keys()) this.updateAgent(nodeId, event.agentId, add);
        break;
      }
      case "agent.state":
        this.updateAgent(event.nodeId, event.agentId, (agent) => {
          agent.status = event.status;
          const reasonCode = normalizeChildReasonCode(event.reasonCode);
          if (reasonCode !== undefined) agent.reasonCode = reasonCode;
          if (event.at !== undefined && FAILED_STATUSES.includes(event.status)) agent.endedAt = event.at;
        });
        break;
      case "agent.delta":
        this.updateAgent(event.nodeId, event.agentId, (agent) => { agent.activity = event.text; });
        break;
      case "tool":
        this.updateAgent(event.nodeId, event.agentId, (agent) => {
          agent.activity = event.name;
          if (event.state === "running") {
            agent.toolCount += 1;
            this.totalTools += 1;
          }
        });
        break;
      case "agent.tool":
        this.updateAgent(event.nodeId, event.agentId, (agent) => {
          if (event.executed !== false) {
            agent.toolCount += 1;
            this.totalTools += 1;
          }
          agent.lastTool = event.toolName;
          agent.lastToolOk = event.ok;
        });
        break;
      case "agent.end": {
        const location = this.agents.get(this.agentKey(event.nodeId, event.agentId));
        if (location !== undefined) {
          location.agent.status = event.ok ? "ok" : "failed";
          if (event.summary !== undefined) location.agent.activity = event.summary;
          if (event.at !== undefined) location.agent.endedAt = event.at;
        }
        break;
      }
      case "rollup": {
        const node = this.nodes.get(event.nodeId);
        if (node !== undefined) node.status = nodeStatusFromAgents(node);
        break;
      }
      case "mesh": {
        this.messages.push({
          from: event.from,
          to: event.to,
          content: event.content,
          ...(event.crossNode !== undefined ? { crossNode: event.crossNode } : {}),
          ...(event.at !== undefined ? { at: event.at } : {}),
        });
        if (this.messages.length > MESH_LINE_CAP) this.messages.shift();
        break;
      }
      case "check": {
        this.unverified.delete(event.nodeId);
        if (event.verified === false && event.reason !== NOTHING_RUNNABLE_REASON) {
          this.unverified.set(event.nodeId, { nodeId: event.nodeId, reason: event.reason ?? "not run" });
        }
        break;
      }
      case "final": {
        this.final = event.text;
        if (this.rootId !== undefined) {
          const root = this.nodes.get(this.rootId);
          if (root !== undefined) root.status = nodeStatusFromAgents(root);
        }
        break;
      }
    }
  }

  snapshot(): SocietyTree {
    const nodes = new Map<string, SocietyTreeNode>();
    for (const node of this.nodes.values()) {
      const agents = node.agents.map((agent) => Object.freeze({ ...agent })) as readonly SocietyTreeAgent[];
      const childIds = Object.freeze([...node.childIds]) as readonly string[];
      nodes.set(node.id, Object.freeze({
        id: node.id,
        title: node.title,
        status: node.status,
        agents,
        childIds,
        ...(node.parentId !== undefined ? { parentId: node.parentId } : {}),
      }));
    }
    const messages = this.messages.length > 0
      ? Object.freeze(this.messages.map((line) => Object.freeze({ ...line }))) as readonly SocietyMeshLine[]
      : undefined;
    const unverified = this.unverified.size > 0
      ? Object.freeze([...this.unverified.values()].map((entry) => Object.freeze({ ...entry })))
      : undefined;
    return {
      nodes,
      totalAgents: this.totalAgents,
      totalTools: this.totalTools,
      ...(this.rootId !== undefined ? { rootId: this.rootId } : {}),
      ...(this.startedAt !== undefined ? { startedAt: this.startedAt } : {}),
      ...(this.final !== undefined ? { final: this.final } : {}),
      ...(messages !== undefined ? { messages } : {}),
      ...(unverified !== undefined ? { unverified } : {}),
    };
  }
}

export function createSocietyTreeFold(initial: SocietyTree = EMPTY_SOCIETY_TREE): SocietyTreeFold {
  return new MutableSocietyTreeFold(initial);
}

const foldBySnapshot = new WeakMap<object, SocietyTreeFold>();

/** Fold ONE event over a tree (immutable). The compatibility API snapshots; live callers use `SocietyTreeFold` directly. */
export function foldSocietyEvent(tree: SocietyTree, event: SocietyEvent): SocietyTree {
  // EMPTY_SOCIETY_TREE is shared by every run, so never associate one mutable index with it globally.
  const fold = tree === EMPTY_SOCIETY_TREE ? createSocietyTreeFold(tree) : (foldBySnapshot.get(tree) ?? createSocietyTreeFold(tree));
  fold.apply(event);
  const snapshot = fold.snapshot();
  foldBySnapshot.set(snapshot, fold);
  return snapshot;
}

/** Fold a whole event log into a tree without materializing a snapshot for every event. */
export function foldSocietyTree(events: readonly SocietyEvent[]): SocietyTree {
  if (events.length === 0) return EMPTY_SOCIETY_TREE;
  const fold = createSocietyTreeFold();
  for (const event of events) fold.apply(event);
  return fold.snapshot();
}

/**
 * Reports a node check's verdict to `out` as a `check` event (the tree keeps the latest per node) and returns the
 * verdict unchanged. Presentation only: an `out` that throws never changes the verdict the engine gets.
 */
export function reportSocietyCheck<V extends { readonly ok: boolean; readonly verified?: boolean; readonly reason?: string }>(
  out: (event: SocietyEvent) => void,
  nodeId: string,
  verdict: V
): V {
  try {
    out({ kind: "check", nodeId, ok: verdict.ok,
      ...(verdict.verified !== undefined ? { verified: verdict.verified } : {}),
      ...(verdict.reason !== undefined ? { reason: verdict.reason } : {}) });
  } catch { /* presentation only */ }
  return verdict;
}

/** Compact mm:ss / h:mm:ss for the recap (kept local so this module stays UI-free). */
function recapDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  const hh = Math.floor(s / 3600), mm = Math.floor((s % 3600) / 60), ss = s % 60;
  const pad = (n: number): string => String(n).padStart(2, "0");
  return hh > 0 ? `${hh}:${pad(mm)}:${pad(ss)}` : `${mm}:${pad(ss)}`;
}

/**
 * A compact, DURABLE recap of a finished society run (R19) — the live tree clears at turn end, so this persists what
 * the multi-agent run actually did into the transcript: agent count, total elapsed, each team with its members, and
 * (R21) any FAILURES — a member that failed is marked `✗` and the head carries a `(N failed)` count, so the durable
 * trace surfaces problems instead of hiding them. An answer whose runnable block the execution check did not run
 * (`tree.unverified`) gets an `unverified — <reason>` line. Returns undefined for a trivial/empty run. Pure + testable; no UI.
 */
/** One member→member mesh delivery, structurally typed so fold-tree keeps its zero-engine-import boundary. */
export interface SocietyRecapMeshMessage {
  readonly from: string;
  readonly to: string;
  readonly content: string;
  readonly blocked?: boolean;
  readonly crossNode?: boolean;
}
/** The mesh-bus result a society run returns (`{ log: { messages } }`); only the delivered messages are recapped. */
export interface SocietyRecapMesh {
  readonly log?: { readonly messages?: readonly SocietyRecapMeshMessage[] };
}

/** Max member-to-member messages listed in the recap before collapsing to a "+K more" count. */
const RECAP_MESH_MAX = 4;

export function summarizeSocietyRun(tree: SocietyTree, mesh?: SocietyRecapMesh): string | undefined {
  if (tree.rootId === undefined) return undefined;
  const root = tree.nodes.get(tree.rootId);
  if (root === undefined || tree.totalAgents === 0) return undefined;

  let lastEnd: number | undefined;
  let failed = 0;
  for (const n of tree.nodes.values()) for (const a of n.agents) {
    if (a.endedAt !== undefined) lastEnd = Math.max(lastEnd ?? 0, a.endedAt);
    if (a.status === "failed") failed += 1;
  }
  const dur = tree.startedAt !== undefined && lastEnd !== undefined ? ` · ${recapDuration(lastEnd - tree.startedAt)}` : "";

  // A failed member shows `✗` AND its REASON (the agent's last activity/summary — e.g. the captured worker-error
  // message), so the recap is diagnosable instead of a bare ✗ the user can't act on. One-line, truncated.
  const member = (a: SocietyTreeAgent): string => {
    if (a.status !== "failed") return a.label;
    const why = a.activity !== undefined && a.activity.trim().length > 0
      ? ` — ${cutForDisplay(maskForDisplay(a.activity).replace(/\s+/g, " ").trim(), 90)}`
      : "";
    return `${a.label} ✗${why}`;
  };
  const teamLine = (id: string): string | undefined => {
    const n = tree.nodes.get(id);
    if (n === undefined || n.agents.length === 0) return undefined;
    return `  ${n.title} — ${n.agents.map(member).join(" · ")}`;
  };
  const lines: string[] = [];
  if (root.agents.length > 0) { lines.push(`  ${root.agents.map(member).join(" · ")}`); }
  for (const childId of root.childIds) { const l = teamLine(childId); if (l !== undefined) lines.push(l); }
  // An answer whose runnable block the execution check did not run is marked unverified, with the check's reason.
  for (const reason of new Set((tree.unverified ?? []).map((entry) => maskForDisplay(entry.reason).replace(/\s+/g, " ").trim()))) {
    lines.push(`  unverified — ${cutForDisplay(reason, 160)}`);
  }

  // Cross-member cooperation (the mesh): members DM each other during the run — surface the delivered
  // messages so the recap shows the society actually coordinated, not just ran in parallel. Blocked
  // sends are omitted (they never reached a peer). `↔` flags a cross-team message.
  const delivered = (mesh?.log?.messages ?? []).filter((m) => m.blocked !== true);
  if (delivered.length > 0) {
    lines.push(`  ⇄ ${delivered.length} member message${delivered.length === 1 ? "" : "s"}`);
    for (const m of delivered.slice(0, RECAP_MESH_MAX)) {
      const arrow = m.crossNode === true ? "↔" : "→";
      const content = cutForDisplay(maskForDisplay(m.content).replace(/\s+/g, " ").trim(), 80);
      lines.push(`    ${m.from} ${arrow} ${m.to}: ${content}`);
    }
    if (delivered.length > RECAP_MESH_MAX) lines.push(`    + ${delivered.length - RECAP_MESH_MAX} more`);
  }

  const failNote = failed > 0 ? ` (${failed} failed)` : "";
  const head = `⧉ society recap · ${tree.totalAgents} agent${tree.totalAgents === 1 ? "" : "s"}${failNote}${dur}`;
  return lines.length > 0 ? `${head}\n${lines.join("\n")}` : head;
}

/**
 * A compact, single-line TOPOLOGY of a society run — `research team[web-scout,doc-reader] · synthesis[writer]` — for
 * DISPLAY (a one-line shape of what ran). Pure + testable; returns undefined when there's nothing to record.
 *
 * NOTE: this is NOT the brain SEED path. An empirical probe showed the folded tree's member labels are opaque engine
 * ids (`agent`, `agent-2-implementer`, post-cull), so the v2/L2 structural seed persists the SEMANTIC formed roster
 * (`roster.ts` / `SOCIETY_ROSTER_MARKER`) captured at formation time instead of reverse-engineering this string.
 */
export function societyTopology(tree: SocietyTree): string | undefined {
  if (tree.rootId === undefined) return undefined;
  const root = tree.nodes.get(tree.rootId);
  if (root === undefined || tree.totalAgents === 0) return undefined;
  const parts: string[] = [];
  if (root.agents.length > 0) { parts.push(root.agents.map((a) => a.label).join(",")); }
  for (const childId of root.childIds) {
    const n = tree.nodes.get(childId);
    if (n !== undefined && n.agents.length > 0) { parts.push(`${n.title}[${n.agents.map((a) => a.label).join(",")}]`); }
  }
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

// Display cuts are masked as cut. Imported last (hoisted) so the lines above keep their numbers.
import { cutForDisplay, maskForDisplay } from "../display-cut.js";
