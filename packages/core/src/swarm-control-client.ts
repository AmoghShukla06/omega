/**
 * The HTTP side of a remote society's controls: each verb is one POST to the swarm hub that owns the member leases.
 * Pass the result as `createSocietyTreeControl({ remote })`, so the TUI and Studio keys reach remote members.
 */

import type {
  SocietyRemoteControl,
  SocietyRemoteControlRequest,
  SocietyRemoteControlStatus,
} from "./society-tree.js";

export interface SwarmHubControlOptions {
  /** The `omega serve` origin that mounts `/swarm/v1`. */
  readonly serverUrl: string;
  readonly swarmId: string;
  /** An operator credential: the serve token, never a worker's swarm token. */
  readonly token: string;
  readonly fetchImpl?: typeof fetch;
}

const STATUSES = new Set<SocietyRemoteControlStatus>(["delivered", "queued", "not_running"]);

/** The hub path of one control verb. */
export function swarmControlPath(swarmId: string, request: SocietyRemoteControlRequest): string {
  const swarm = `/swarm/v1/swarms/${encodeURIComponent(swarmId)}`;
  if (request.scope === "swarm") return `${swarm}/${request.action}`;
  if (request.memberId === undefined) throw new TypeError("A member control needs a memberId.");
  return `${swarm}/members/${encodeURIComponent(request.memberId)}/${request.action}`;
}

export function createSwarmHubControl(options: SwarmHubControlOptions): SocietyRemoteControl {
  const fetchImpl = options.fetchImpl ?? fetch;
  return {
    async control(request) {
      const url = new URL(swarmControlPath(options.swarmId, request), options.serverUrl);
      const response = await fetchImpl(url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${options.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          ...(request.nodeId === undefined ? {} : { nodeId: request.nodeId }),
          ...(request.note === undefined ? {} : { note: request.note }),
          ...(request.reason === undefined ? {} : { reason: request.reason }),
        }),
      });
      if (!response.ok)
        throw new Error(`The swarm hub refused ${request.action} (HTTP ${response.status}).`);
      const body = (await response.json()) as { readonly status?: unknown };
      const status = Object.hasOwn(body, "status") ? body.status : undefined;
      return STATUSES.has(status as SocietyRemoteControlStatus)
        ? (status as SocietyRemoteControlStatus)
        : "not_running";
    },
  };
}
