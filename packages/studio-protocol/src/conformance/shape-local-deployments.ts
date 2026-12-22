// The shape suite's local deployments pass (omega serve only): the list and its 400, an unknown name's 404 on both name
// routes, the events page's 400, and one listed deployment and its events when the project has one. Read-only: GET only.

import type { StudioShapeCall } from "./shape-runs.js";

const LIST = "/studio/v1/deployments";

export async function exerciseLocalDeployments(call: StudioShapeCall): Promise<string[]> {
  const listed = (await call("GET", LIST)).body;
  await call("GET", `${LIST}?source=no-such-source`);
  await call("GET", `${LIST}/no-such-deployment`);
  await call("GET", `${LIST}/no-such-deployment/events`);
  // The page query is checked before the name is looked up.
  await call("GET", `${LIST}/no-such-deployment/events?limit=0`);
  const first: unknown = Array.isArray(listed) ? listed[0] : undefined;
  const name =
    typeof first === "object" && first !== null && Object.hasOwn(first, "name")
      ? (first as { name: unknown }).name
      : undefined;
  // A project with no local Docker deployment (omega deploy --local-docker) has none to read.
  if (typeof name !== "string") return ["getLocalDeployment 200", "listLocalDeploymentEvents 200"];
  await call("GET", `${LIST}/${encodeURIComponent(name)}`);
  await call("GET", `${LIST}/${encodeURIComponent(name)}/events?limit=1`);
  return [];
}
