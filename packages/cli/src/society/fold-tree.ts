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

function makeNode(id: string, title: string, opts: { parentId?: string; status?: SocietyStatus; agents?: readonly SocietyTreeAgent[]; childIds?: readonly string[] } = {}): SocietyTreeNode {
  return {
    id,
    title,
    status: opts.status ?? "running",
    agents: opts.agents ?? [],
    childIds: opts.childIds ?? [],
    ...(opts.parentId !== undefined ? { parentId: opts.parentId } : {}),
  };
}

function makeAgent(id: string, label: string, opts: {
  status?: SocietyStatus;
  reasonCode?: string;
  activity?: string;
  model?: string;
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number;
  toolCount?: number;
  startedAt?: number;
} = {}): SocietyTreeAgent {
  return {
    id,
    label,
    status: opts.status ?? "running",
    toolCount: opts.toolCount ?? 0,
    ...(opts.model !== undefined ? { model: opts.model } : {}),
    ...(opts.inputTokens !== undefined ? { inputTokens: opts.inputTokens } : {}),
    ...(opts.outputTokens !== undefined ? { outputTokens: opts.outputTokens } : {}),
    ...(opts.costUsd !== undefined ? { costUsd: opts.costUsd } : {}),
    ...(opts.reasonCode !== undefined ? { reasonCode: opts.reasonCode } : {}),
    ...(opts.activity !== undefined ? { activity: opts.activity } : {}),
    ...(opts.startedAt !== undefined ? { startedAt: opts.startedAt } : {}),
  };
}

function nodeStatusFromAgents(node: SocietyTreeNode): SocietyStatus {
  const statuses = node.agents.map((agent) => agent.status);
  if (statuses.includes("timed_out")) return "timed_out";
  if (statuses.includes("failed_early")) return "failed_early";
  if (statuses.includes("failed")) return "failed";
  if (statuses.includes("waiting_for_input")) return "waiting_for_input";
  if (statuses.includes("retrying")) return "retrying";
  if (statuses.includes("running")) return "running";
  return "ok";
}

/** Fold ONE event over a tree (immutable). Exported for incremental UI updates. */
/** How many recent mesh messages the live tree keeps (the panel shows the tail; the recap uses the run's full log). */
const MESH_LINE_CAP = 8;

export function foldSocietyEvent(tree: SocietyTree, event: SocietyEvent): SocietyTree {
  const nodes = new Map(tree.nodes);
  let rootId = tree.rootId;
  let final = tree.final;
  let startedAt = tree.startedAt;
  let messages = tree.messages;
  let unverified = tree.unverified;

  const updateAgent = (nodeId: string, agentId: string, fn: (a: SocietyTreeAgent) => SocietyTreeAgent): void => {
    const node = nodes.get(nodeId);
    if (node === undefined || !node.agents.some((a) => a.id === agentId)) {
      return;
    }
    nodes.set(nodeId, { ...node, agents: node.agents.map((a) => (a.id === agentId ? fn(a) : a)) });
  };
  const updateAgentEverywhere = (agentId: string, fn: (a: SocietyTreeAgent) => SocietyTreeAgent): void => {
    for (const [nodeId, node] of nodes) {
      if (node.agents.some((a) => a.id === agentId)) {
        nodes.set(nodeId, { ...node, agents: node.agents.map((a) => (a.id === agentId ? fn(a) : a)) });
      }
    }
  };

  switch (event.kind) {
    case "plan": {
      const cur = nodes.get(event.nodeId);
      nodes.set(event.nodeId, makeNode(event.nodeId, event.title, {
        ...(event.parentId !== undefined ? { parentId: event.parentId } : {}),
        ...(cur !== undefined ? { status: cur.status, agents: cur.agents, childIds: cur.childIds } : {}),
      }));
      if (event.parentId !== undefined) {
        const parent = nodes.get(event.parentId);
        if (parent !== undefined && !parent.childIds.includes(event.nodeId)) {
          nodes.set(event.parentId, { ...parent, childIds: [...parent.childIds, event.nodeId] });
        }
      } else if (rootId === undefined) {
        rootId = event.nodeId;
        // The society started when its root was planned — stamp it for the live society-total elapsed.
        if (startedAt === undefined && event.at !== undefined) { startedAt = event.at; }
      }
      break;
    }
    case "agent.start": {
      const node = nodes.get(event.nodeId) ?? makeNode(event.nodeId, event.nodeId);
      if (rootId === undefined) { rootId = event.nodeId; }
      if (!node.agents.some((a) => a.id === event.agentId)) {
        nodes.set(event.nodeId, { ...node, agents: [...node.agents, makeAgent(event.agentId, event.label, {
          ...(event.task !== undefined ? { activity: event.task } : {}),
          ...(event.model !== undefined ? { model: event.model } : {}),
          ...(event.at !== undefined ? { startedAt: event.at } : {}),
        })] });
      } else {
        nodes.set(event.nodeId, node);
      }
      break;
    }
    case "agent.usage": {
      const update = (a: SocietyTreeAgent): SocietyTreeAgent => ({
        ...a,
        inputTokens: (a.inputTokens ?? 0) + event.inputTokens,
        outputTokens: (a.outputTokens ?? 0) + event.outputTokens,
        ...(event.costUsd !== undefined ? { costUsd: (a.costUsd ?? 0) + event.costUsd } : {}),
      });
      if (event.nodeId !== undefined) updateAgent(event.nodeId, event.agentId, update);
      else updateAgentEverywhere(event.agentId, update);
      break;
    }
    case "agent.state":
      updateAgent(event.nodeId, event.agentId, (a) => ({
        ...a,
        status: event.status,
        ...(normalizeChildReasonCode(event.reasonCode) !== undefined
          ? { reasonCode: normalizeChildReasonCode(event.reasonCode)! }
          : {}),
        ...(event.at !== undefined && event.status !== "running" && event.status !== "waiting_for_input" && event.status !== "retrying"
          ? { endedAt: event.at }
          : {}),
      }));
      break;
    case "agent.delta":
      updateAgent(event.nodeId, event.agentId, (a) => ({ ...a, activity: event.text }));
      break;
    case "tool":
      updateAgent(event.nodeId, event.agentId, (a) => ({ ...a, activity: event.name, toolCount: a.toolCount + (event.state === "running" ? 1 : 0) }));
      break;
    case "agent.tool":
      // One member tool call → bump the count and remember WHICH tool (+ whether it succeeded) for the row badge.
      // `activity` is left to agent.delta/end so live narration and the tool badge stay independent columns.
      updateAgent(event.nodeId, event.agentId, (a) => ({ ...a, toolCount: a.toolCount + (event.executed === false ? 0 : 1), lastTool: event.toolName, lastToolOk: event.ok }));
      break;
    case "agent.end":
      updateAgent(event.nodeId, event.agentId, (a) => ({ ...a, status: event.ok ? "ok" : "failed", ...(event.summary !== undefined ? { activity: event.summary } : {}), ...(event.at !== undefined ? { endedAt: event.at } : {}) }));
      break;
    case "rollup": {
      const node = nodes.get(event.nodeId);
      if (node !== undefined) { nodes.set(event.nodeId, { ...node, status: nodeStatusFromAgents(node) }); }
      break;
    }
    case "mesh": {
      // A member DM to a peer — append to the bounded live tail so the panel can show cooperation happening.
      const line: SocietyMeshLine = {
        from: event.from,
        to: event.to,
        content: event.content,
        ...(event.crossNode !== undefined ? { crossNode: event.crossNode } : {}),
        ...(event.at !== undefined ? { at: event.at } : {}),
      };
      messages = [...(messages ?? []), line].slice(-MESH_LINE_CAP);
      break;
    }
    case "check": {
      // The node's latest check decides: a runnable answer it did not run is unverified; a check that ran, or an
      // answer with nothing runnable, clears the node.
      const others = (unverified ?? []).filter((entry) => entry.nodeId !== event.nodeId);
      const notRun = event.verified === false && event.reason !== NOTHING_RUNNABLE_REASON;
      unverified = notRun ? [...others, { nodeId: event.nodeId, reason: event.reason ?? "not run" }] : others;
      break;
    }
    case "final": {
      final = event.text;
      if (rootId !== undefined) {
        const root = nodes.get(rootId);
        if (root !== undefined) { nodes.set(rootId, { ...root, status: nodeStatusFromAgents(root) }); }
      }
      break;
    }
  }

  let totalAgents = 0;
  let totalTools = 0;
  for (const n of nodes.values()) {
    totalAgents += n.agents.length;
    for (const a of n.agents) { totalTools += a.toolCount; }
  }
  return { nodes, totalAgents, totalTools, ...(rootId !== undefined ? { rootId } : {}), ...(startedAt !== undefined ? { startedAt } : {}), ...(final !== undefined ? { final } : {}), ...(messages !== undefined ? { messages } : {}), ...(unverified !== undefined && unverified.length > 0 ? { unverified } : {}) };
}

/** Fold a whole event log into a tree. */
export function foldSocietyTree(events: readonly SocietyEvent[]): SocietyTree {
  return events.reduce(foldSocietyEvent, EMPTY_SOCIETY_TREE);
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
