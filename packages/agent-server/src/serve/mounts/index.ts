// The front server's mounts (seam): one registration line per mount, in the order they are tried. A later
// runtime feature (metrics, /mcp, /a2a) adds its own file and one line here, above `studioMount`, which answers
// every request the others do not and so stays last. Run webhooks need no mount: a run names its webhook in its
// request, and the run events sender (run-events/) sends its notices out.

import { a2aMount } from "./a2a.js";
import { healthMount } from "./health.js";
import { langgraphMount } from "./langgraph/mount.js";
import { mcpMount } from "./mcp.js";
import { metricsMount } from "./metrics.js";
import { sharedRunMount } from "./shared-run.js";
import { swarmMount } from "./swarm.js";
import { studioMount } from "./studio.js";
import type { ServeMount, ServeMountRequest } from "./types.js";

export const SERVE_MOUNTS: readonly ServeMount[] = [
  healthMount,
  mcpMount,
  a2aMount,
  metricsMount,
  // The one public Studio route, by its exact path; before everything that would ask for a token.
  sharedRunMount,
  // Swarm workers use a swarm-scoped bearer, while the compatibility run poll uses the serve bearer.
  swarmMount,
  // LangGraph's exact paths (/ok, /info, /assistants, /threads, /runs); after every root admission, before Studio.
  langgraphMount,
  studioMount
];

/** The mount that answers a request: the first of `mounts` that matches it. */
export function serveMountFor(request: ServeMountRequest, mounts: readonly ServeMount[] = SERVE_MOUNTS): ServeMount {
  const mount = mounts.find((candidate) => candidate.matches(request));
  if (mount === undefined) throw new Error(`No front-server mount answers ${request.method} ${request.pathname}; the Studio mount must be last`);
  return mount;
}

export type { ServeMount, ServeMountAccess, ServeMountContext, ServeMountRequest } from "./types.js";
