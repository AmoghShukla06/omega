import { createHash } from "node:crypto";

/** The first port a lane may claim when a project does not choose its own base. */
export const DEFAULT_LANE_PORT_BASE = 3_000;
/** Ten adjacent ports let a lane run a small local stack without sharing its primary port. */
export const LANE_PORT_RANGE_SIZE = 10;
const LANE_PORT_OFFSET_SPAN = 1_000;
const LANE_SLUG_MAX_CHARS = 32;

export interface LaneEnvironment {
  readonly laneId: string;
  readonly composeProjectName: string;
  readonly portOffset: number;
  readonly port: number;
  readonly portRange: string;
  readonly dbSuffix: string;
  readonly variables: Readonly<Record<string, string>>;
}

/**
 * Build the stable environment contract for one isolated lane.
 *
 * The id is intentionally derived from the lane's durable identity rather than its checkout path:
 * a resumed lane keeps the same Compose project and port names. The hash prevents two long or
 * punctuation-heavy identities from collapsing to the same namespace.
 */
export function createLaneEnvironment(input: {
  readonly laneId: string;
  readonly basePort?: number;
}): LaneEnvironment {
  const identity = input.laneId.trim() || "lane";
  // A non-cryptographic identifier digest, not a security boundary: it only keeps lane namespaces apart.
  const digest = createHash("sha256").update(identity).digest("hex").slice(0, 10);
  const readable =
    identity
      .toLowerCase()
      .replace(/[^a-z0-9]+/gu, "-")
      .replace(/^-+|-+$/gu, "")
      .slice(0, LANE_SLUG_MAX_CHARS)
      .replace(/-+$/gu, "") || "lane";
  const laneId = `${readable}-${digest}`;
  const composeProjectName = `omega-${laneId}`;
  const basePort = input.basePort ?? DEFAULT_LANE_PORT_BASE;
  if (
    !Number.isInteger(basePort) ||
    basePort < 1 ||
    basePort + LANE_PORT_OFFSET_SPAN + LANE_PORT_RANGE_SIZE > 65_535
  ) {
    throw new RangeError("basePort must leave room for the lane port range");
  }
  const portOffset = Number.parseInt(digest.slice(0, 8), 16) % LANE_PORT_OFFSET_SPAN;
  const port = basePort + portOffset;
  const portRange = `${port}-${port + LANE_PORT_RANGE_SIZE - 1}`;
  const dbSuffix = `_${laneId}`;
  const variables = {
    OMEGA_LANE: laneId,
    OMEGA_LANE_ID: laneId,
    COMPOSE_PROJECT_NAME: composeProjectName,
    OMEGA_LANE_PORT: String(port),
    OMEGA_LANE_PORT_OFFSET: String(portOffset),
    OMEGA_LANE_PORT_RANGE: portRange,
    OMEGA_LANE_DB_SUFFIX: dbSuffix,
    OMEGA_LANE_DATABASE_SUFFIX: dbSuffix,
    PORT: String(port),
  };
  return { laneId, composeProjectName, portOffset, port, portRange, dbSuffix, variables };
}
