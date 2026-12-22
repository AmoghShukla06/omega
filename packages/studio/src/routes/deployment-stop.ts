import { StudioProtocolError, runControlReasonProblem } from "@omega/studio-protocol";
import { parseJsonBody, readBody } from "../http/body.js";
import { studioReceiptActor } from "../receipts/receipt-actor.js";
import type { StudioControlCall } from "../deployment-stop.js";
import type { StudioRoute, StudioRouteContext } from "./route.js";

export const deploymentStopRoutes: readonly StudioRoute[] = [
  {
    method: "POST", path: "/studio/v1/deployment/stop", group: "api", operationId: "stopDeployment",
    async handle(context) {
      const { req, state, reply } = context;
      const body = parseJsonBody(await readBody(req, state.maxBodyBytes));
      if (typeof body !== "object" || body === null || Array.isArray(body)) throw new StudioProtocolError("invalid_request", "Deployment stop requires an object");
      const request = controlBody(body as Record<string, unknown>, "stopDeployment");
      reply.json(200, await state.controls.deploymentStop.stopWithControl({ ...request, by: studioReceiptActor(context) }, controlCall(context)));
    }
  },
  {
    method: "POST", path: "/studio/v1/deployment/resume", group: "api", operationId: "resumeDeployment",
    async handle(context) {
      const { req, state, reply } = context;
      // An absent or empty body is a plain resume; a body is an object that may carry `version` and `reason`.
      const body = parseJsonBody(await readBody(req, state.maxBodyBytes));
      if (typeof body !== "object" || body === null || Array.isArray(body)) throw new StudioProtocolError("invalid_request", "Deployment resume requires an object");
      const request = controlBody(body as Record<string, unknown>, "resumeDeployment");
      const version = Object.hasOwn(request, "version") ? request.version : undefined, reason = Object.hasOwn(request, "reason") ? request.reason : undefined;
      reply.json(200, await state.controls.deploymentStop.resumeWithControl({
        by: studioReceiptActor(context), ...(version === undefined ? {} : { version: version as number }), ...(reason === undefined ? {} : { reason: reason as string })
      }, controlCall(context)));
    }
  },
  {
    method: "GET", path: "/studio/v1/deployment/stop", group: "api", operationId: "getDeploymentStop",
    async handle({ state, reply }) {
      const current = await state.controls.deploymentStop.readState();
      const control = state.controls.deploymentStop.lastControl();
      reply.json(200, { ...current, ...(control === undefined ? {} : { control }) });
    }
  }
];

/** The body without a client-sent actor (`actor` or `by`), which is dropped and logged; an invalid reason is refused on its field. */
function controlBody(body: Record<string, unknown>, operationId: string): Record<string, unknown> {
  const rest = Object.fromEntries(Object.entries(body).filter(([key]) => key !== "actor" && key !== "by"));
  if (Object.hasOwn(body, "actor") || Object.hasOwn(body, "by")) console.warn("run_control_body_actor_ignored", { operationId });
  const problem = runControlReasonProblem(Object.hasOwn(rest, "reason") ? rest.reason : undefined);
  if (problem !== undefined) throw new StudioProtocolError("invalid_request", problem, 400, { field: "reason" });
  return rest;
}

/** The deployment the server answers for (never the verified user's display name). */
function controlCall(context: StudioRouteContext): StudioControlCall {
  const identity = context.state.identity;
  if (identity?.mode !== "serve") return {};
  const target = identity.deployment?.name;
  return target === undefined ? {} : { target };
}
