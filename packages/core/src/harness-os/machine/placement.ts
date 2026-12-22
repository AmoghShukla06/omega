/**
 * @module harness-os/machine/placement
 *
 * PURE PLACEMENT SCORING - no I/O, no clock reads, no store. `selectNode` takes the nodes the
 * caller read from the registry (`./node-registry.js`), what the tenant wants, and an explicit
 * time context, and returns a RANKED list with a per-candidate score breakdown. The caller places
 * on `selected`; a refusal is explainable because every candidate carries the reasons it was
 * passed over.
 *
 * ## The ranking, in priority order (PRD Addendum A.2)
 *
 *   1. ELIGIBILITY GATES (hard): alive (heartbeat within `staleAfterMs`), not draining, and has
 *      capacity (`activeTenants < capacity`, with `capacity > 0`). A node failing any gate scores
 *      zero and carries the reason.
 *   2. TEMPLATE LOCALITY (weight {@link TEMPLATE_LOCALITY_WEIGHT}): the node already has the
 *      template cached. This is the term that keeps a warm system warm - a cold node pulls
 *      gigabytes while a warm one starts in milliseconds - so it outweighs region match and
 *      load COMBINED (4 > 2 + 1): a warm node in the wrong region beats an empty cold one in
 *      the right region.
 *   3. REGION MATCH (weight {@link REGION_MATCH_WEIGHT}).
 *   4. LEAST LOADED: `1 - activeTenants / capacity`, in [0, 1] - the tie-breaker among equally
 *      warm, equally placed nodes.
 *
 * Ties are broken DETERMINISTICALLY by `nodeId` (lexicographic), so two schedulers looking at the
 * same registry snapshot pick the same node instead of racing to different ones.
 *
 * ## What this is NOT
 *
 * Scoring a snapshot is not a reservation. Two concurrent placements can both pick the node with
 * one free slot; the loser is corrected by admission and the node's own refusal, not here. And
 * every input is the node's own self-report - see the honesty note in `./node-registry.js`.
 */
import { MachineError, machineIdentifier } from "./types.js";
import {
  isNodeAlive,
  nodeRegistryDuration,
  nodeRegistryInstant,
  type ServingNodeRecord
} from "./node-registry.js";

/** Template locality outweighs region match and load combined. */
export const TEMPLATE_LOCALITY_WEIGHT = 4;
/** Region match outweighs load. */
export const REGION_MATCH_WEIGHT = 2;

/** What the tenant needs from a node. */
export interface PlacementWant {
  readonly templateId: string;
  readonly region: string;
}

/** Explicit time context, so this module stays pure and a decision is reproducible. */
export interface PlacementContext {
  readonly nowMs: number;
  /** A node whose last heartbeat is older than this is not alive. */
  readonly staleAfterMs: number;
}

/** The score breakdown for one candidate. Zeroed when the candidate is ineligible. */
export interface PlacementScore {
  /** {@link TEMPLATE_LOCALITY_WEIGHT} when the wanted template is cached, else 0. */
  readonly templateLocality: number;
  /** {@link REGION_MATCH_WEIGHT} when the regions match, else 0. */
  readonly regionMatch: number;
  /** `1 - activeTenants / capacity`, clamped to [0, 1]; 0 when capacity is 0. */
  readonly leastLoaded: number;
  readonly total: number;
}

/** One node's full evaluation - the unit that makes a decision (or a refusal) explainable. */
export interface PlacementCandidate {
  readonly node: ServingNodeRecord;
  readonly eligible: boolean;
  /** Why this node cannot take the tenant. Empty exactly when `eligible`. */
  readonly reasons: readonly string[];
  readonly score: PlacementScore;
}

/** The ranked outcome. `selected` is absent when no node is eligible. */
export interface PlacementDecision {
  readonly selected?: ServingNodeRecord;
  /** Eligible candidates first (best score first), then ineligible ones; all with breakdowns. */
  readonly candidates: readonly PlacementCandidate[];
  /** One human-readable line: where it went, or why it went nowhere. */
  readonly explanation: string;
}

/** Rank every node for `want` and pick the best eligible one. Pure: same inputs, same answer. */
export function selectNode(
  nodes: readonly ServingNodeRecord[],
  want: PlacementWant,
  context: PlacementContext
): PlacementDecision {
  if (!Array.isArray(nodes)) {
    throw new MachineError("invalid_options", "selectNode requires an array of serving nodes.");
  }
  const templateId = machineIdentifier(want.templateId, "want.templateId");
  const region = machineIdentifier(want.region, "want.region");
  const nowMs = nodeRegistryInstant(context.nowMs, "context.nowMs");
  const staleAfterMs = nodeRegistryDuration(context.staleAfterMs, "context.staleAfterMs");

  const candidates = nodes
    .map((node) => evaluate(node, templateId, region, nowMs, staleAfterMs))
    .sort(compareCandidates);

  const selected = candidates.find((candidate) => candidate.eligible)?.node;
  const explanation =
    selected !== undefined
      ? `placed on ${selected.nodeId}: ${describeScore(candidates[0] as PlacementCandidate)}`
      : candidates.length === 0
        ? "no serving nodes are registered"
        : `no eligible node among ${candidates.length}: ` +
          candidates.map((candidate) => `${candidate.node.nodeId} (${candidate.reasons.join("; ")})`).join(", ");

  return {
    ...(selected !== undefined ? { selected } : {}),
    candidates,
    explanation
  };
}

function evaluate(
  node: ServingNodeRecord,
  templateId: string,
  region: string,
  nowMs: number,
  staleAfterMs: number
): PlacementCandidate {
  const reasons: string[] = [];
  if (!isNodeAlive(node, nowMs, staleAfterMs)) {
    reasons.push(
      `stale: last heartbeat ${Math.max(0, nowMs - node.heartbeatAtMs)}ms ago exceeds ${staleAfterMs}ms`
    );
  }
  if (node.draining) {
    reasons.push("draining: alive but taking nothing new");
  }
  if (node.capacity <= 0) {
    reasons.push("zero capacity: node advertises no tenant slots");
  } else if (node.activeTenants >= node.capacity) {
    reasons.push(`at capacity (${node.activeTenants}/${node.capacity})`);
  }

  const eligible = reasons.length === 0;
  const templateLocality = node.cachedTemplates.includes(templateId) ? TEMPLATE_LOCALITY_WEIGHT : 0;
  const regionMatch = node.region === region ? REGION_MATCH_WEIGHT : 0;
  // Guarded: capacity 0 (or an over-full self-report) must yield 0, never NaN or a negative.
  const leastLoaded =
    node.capacity > 0 ? Math.min(1, Math.max(0, 1 - node.activeTenants / node.capacity)) : 0;
  const total = eligible ? templateLocality + regionMatch + leastLoaded : 0;

  return {
    node,
    eligible,
    reasons,
    score: { templateLocality, regionMatch, leastLoaded, total }
  };
}

/** Eligible before ineligible; higher total first; then nodeId ascending - fully deterministic. */
function compareCandidates(left: PlacementCandidate, right: PlacementCandidate): number {
  if (left.eligible !== right.eligible) {
    return left.eligible ? -1 : 1;
  }
  if (left.score.total !== right.score.total) {
    return right.score.total - left.score.total;
  }
  return left.node.nodeId < right.node.nodeId ? -1 : left.node.nodeId > right.node.nodeId ? 1 : 0;
}

function describeScore(candidate: PlacementCandidate): string {
  const { templateLocality, regionMatch, leastLoaded, total } = candidate.score;
  return (
    `locality=${templateLocality} region=${regionMatch} ` +
    `load=${leastLoaded.toFixed(3)} total=${total.toFixed(3)}`
  );
}

/** A pool's, worker's or work item's non-secret scheduling labels. */
export type PlacementLabels = Readonly<Record<string, string>>;

export interface LabelledPool {
  readonly poolId: string;
  readonly labels: PlacementLabels;
}

export interface PoolPlacementCandidate {
  readonly pool: LabelledPool;
  readonly eligible: boolean;
  /** The requirements this pool does not satisfy. */
  readonly reasons: readonly string[];
}

export interface PoolPlacementDecision {
  readonly selected?: LabelledPool;
  readonly candidates: readonly PoolPlacementCandidate[];
  readonly explanation: string;
}

/**
 * Place a work item's `requires` labels on a pool: the first pool, in the order given, that carries
 * every required label. The order is the operator's preference (a swarm spec lists its cheapest pool
 * first). Matching is exact, so `gpu=a10` never lands on a pool that only has `gpu=h100`.
 */
export function selectPoolForRequirements(
  pools: readonly LabelledPool[],
  requires: PlacementLabels = {}
): PoolPlacementDecision {
  if (!Array.isArray(pools)) throw new MachineError("invalid_options", "selectPoolForRequirements requires pools.");
  const wanted = validatePlacementLabels(requires, "requires");
  const candidates = pools.map((pool): PoolPlacementCandidate => {
    const poolId = machineIdentifier(pool.poolId, "poolId");
    const labels = validatePlacementLabels(pool.labels, `${poolId}.labels`);
    const reasons = Object.entries(wanted)
      .filter(([key, value]) => labels[key] !== value)
      .map(([key, value]) => `requires ${key}=${value}`);
    return { pool: { poolId, labels }, eligible: reasons.length === 0, reasons };
  });
  const selected = candidates.find((candidate) => candidate.eligible)?.pool;
  const wantedText = Object.entries(wanted).map(([key, value]) => `${key}=${value}`).join(", ");
  return {
    ...(selected === undefined ? {} : { selected }),
    candidates,
    explanation:
      selected === undefined ? `no pool satisfies ${wantedText || "the requested labels"}` : `placed on pool ${selected.poolId}`
  };
}

const LABEL_KEY = /^[A-Za-z0-9_.-]{1,64}$/u;
const MAX_LABELS = 128;
const MAX_LABEL_VALUE_BYTES = 256;

/** Validate and copy a label map: bounded keys and values, no control characters. */
export function validatePlacementLabels(value: PlacementLabels | undefined, field: string): PlacementLabels {
  if (value === undefined) return {};
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new MachineError("invalid_options", `${field} must be an object.`);
  }
  const entries = Object.entries(value);
  if (entries.length > MAX_LABELS) {
    throw new MachineError("invalid_options", `${field} may hold at most ${MAX_LABELS} labels.`);
  }
  const labels: Record<string, string> = {};
  for (const [key, raw] of entries) {
    if (
      !regExpTest(LABEL_KEY, key) ||
      typeof raw !== "string" ||
      Buffer.byteLength(raw, "utf8") > MAX_LABEL_VALUE_BYTES ||
      /[\u0000-\u001f\u007f]/u.test(raw)
    ) {
      throw new MachineError("invalid_options", `${field} has an invalid label.`);
    }
    labels[key] = raw;
  }
  return labels;
}

import { regExpTest } from "../../own-fields.js";
