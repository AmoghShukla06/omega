// What Studio says about a stopped deployment (S6): one concern, pure. A run the server refused with HTTP 503
// `deployment_stopped` did not run: that is a definite refusal, so the words say the deployment is stopped and nothing
// ran, how to resume and who can, and not that the send is unconfirmed. The resume path differs by server: under
// `omega serve` the Deploy panel's Resume deployment without project authentication, and with it `POST /deployment/resume`
// as the platform service identity, whose x-omega-platform-authorization header a Studio page does not send (operator
// only: the action table's operatorOnly `deployment:update`, agent-server serve/auth/actions.ts, and front-server.ts
// projectPrincipal); under `omega dev` the Studio route itself.

import { StudioClientError } from "@omega/studio-protocol/client";

/** The deployment control state the Deploy panel reads: running, a plain stop, or an emergency stop (cancelInFlight). */
export type DeploymentStopMode = "running" | "plain" | "emergency";

/** Where the docs say what Studio shows for a stopped deployment and how to resume it (one place; the notice links it). */
export const DEPLOYMENT_STOP_DOCS_URL = "https://github.com/future-agi/omega/blob/main/docs/public-docs/deploy/deployment-operations.md#what-studio-shows-while-a-deployment-is-stopped";
export const DEPLOYMENT_STOP_DOCS_LABEL = "What Studio shows while a deployment is stopped";

/** The notice where runs start, for a plain stop. */
export const STOPPED_NOTICE = "This deployment is stopped. New runs are refused, so nothing sent from here runs. Runs already in progress keep going.";
/**
 * The notice where runs start, for an emergency stop. `cancelInFlight` requests cancellation; a sweep can leave work pending.
 */
export const EMERGENCY_NOTICE = "This deployment is emergency-stopped. New runs are refused, so nothing sent from here runs. The stop requested cancellation of runs in progress. Cancellation can take multiple attempts; check each run's status to confirm it was cancelled.";
/** How to resume under omega serve, and who can: the Deploy panel works only where the serve bearer is the operator. */
export const RESUME_SERVED = "Without project authentication, the deployment's operator, who holds this server's bearer token, resumes it with Resume deployment in the Deploy panel. With project authentication, Studio cannot resume it: the operator sends POST /deployment/resume as the platform service identity allowed deployment:update, with the x-omega-platform-authorization header. App users get 403 forbidden; ask the deployment's operator.";
/** How to resume under omega dev (it has no Deploy panel stop controls). */
export const RESUME_DEV = "To resume it, send POST /studio/v1/deployment/resume with the body {} to this omega dev, with its Studio key as the bearer token: the key in .omega/studio.key, or the OMEGA_STUDIO_TOKEN value omega dev started with. Anyone with that key can resume.";
/** A run refused because the deployment is stopped. */
export const STOP_REFUSED = "Not sent: this deployment is stopped, so nothing ran.";
/**
 * Under omega serve for a project (app/header-actions.ts serveOwnStop) Stop and Resume act on the serve process itself: the
 * notice, the refusal and the resume path name this server, and the Deploy panel's and the Stop sheet's Resume this server.
 */
export const STOPPED_NOTICE_SERVER = "This omega serve server is stopped. New runs are refused, so nothing sent from here runs. Runs already in progress keep going.";
export const EMERGENCY_NOTICE_SERVER = "This omega serve server is emergency-stopped. New runs are refused, so nothing sent from here runs. The stop requested cancellation of runs in progress. Cancellation can take multiple attempts; check each run's status to confirm it was cancelled.";
export const RESUME_SERVE_OWN = "Without project authentication, this server's operator, who holds its bearer token, resumes it with Resume this server in the Deploy panel or the Stop sheet. With project authentication, Studio cannot resume it: the operator sends POST /deployment/resume as the platform service identity allowed deployment:update, with the x-omega-platform-authorization header. App users get 403 forbidden; ask this server's operator.";
export const STOP_REFUSED_SERVER = "Not sent: this server is stopped, so nothing ran.";
export const STOP_REFUSED_AFTER_UNKNOWN_SERVER = "This server is stopped, so this attempt did not run. The earlier attempt's delivery is not confirmed.";
/** A run refused because this server read an older deployment control row than it saw before. */
export const STOP_REGRESSED = "Not sent: this server read an older deployment control row than it saw before, so it refuses new work and nothing ran. Give the deployment operator the studio_deployment_stop_backwards_version log entry.";
/** The refusal of a later attempt when an earlier attempt of the same send has an unknown outcome. */
export const STOP_REFUSED_AFTER_UNKNOWN = "This deployment is stopped, so this attempt did not run. The earlier attempt's delivery is not confirmed.";

/** The stop/resume section's heading: the Deploy panel's title when served, the Stop sheet's, and their loading frame's. */
export function stopTitle(project: string | null): string {
  return `Stop or resume ${project ?? "this deployment"}`;
}

/** The kind of a 503 `deployment_stopped` refusal, or undefined for any other failure. */
export function deploymentRefusal(error: unknown): "stopped" | "regressed" | undefined {
  if (!(error instanceof StudioClientError) || error.status !== 503 || error.code !== "deployment_stopped") return undefined;
  return stopKindOf(error.message);
}

/** The kind of a `deployment_stopped` refusal from its message: the control row regression, or a stop. */
export function stopKindOf(message: string): "stopped" | "regressed" {
  return /\bregressed\b/u.test(message) ? "regressed" : "stopped";
}

/** The words for a stop refusal: what happened, that nothing ran, and the resume path for this server (`serveOwn`: omega serve for a project). */
export function stopRefusalText(kind: "stopped" | "regressed", served: boolean, serveOwn = false): string {
  return kind === "regressed" ? STOP_REGRESSED : serveOwn ? `${STOP_REFUSED_SERVER} ${RESUME_SERVE_OWN}` : `${STOP_REFUSED} ${served ? RESUME_SERVED : RESUME_DEV}`;
}

/** Whether a problem line is a stop refusal's words (stopRefusalText): a definite refusal, not an error. */
export function isStopRefusalText(text: string): boolean {
  return text.startsWith(STOP_REFUSED) || text.startsWith(STOP_REFUSED_SERVER) || text === STOP_REGRESSED;
}

/** A problem line: a stop refusal as it is, anything else after its lead ("Something went wrong: disk"). */
export function problemLine(lead: string, problem: string): string {
  return isStopRefusalText(problem) ? problem : `${lead}: ${problem}`;
}

/** A refused write in words: a stop refusal as stopRefusalText, anything else as the server or client said it. */
export function refusalWords(error: unknown, served: boolean): string {
  const kind = deploymentRefusal(error);
  if (kind !== undefined) return stopRefusalText(kind, served);
  return error instanceof Error ? error.message : String(error);
}

/** A value's own `key`, or undefined when the value is not an object or lacks it. */
export function own(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null && Object.hasOwn(value, key) ? Reflect.get(value, key) : undefined;
}

/** Whether the server's info names omega serve: only there is the stop a deployment's, with the Deploy panel controls. */
import { served as servedBy } from "../app/header-actions.js";
export { servedBy };

/** Under omega serve, the deployment and live revision this page is served by (the info's `deployment`), else null. */
export function servedDeployment(info: unknown): { readonly name: string; readonly revision: number } | null {
  const stamp = servedBy(info) ? own(info, "deployment") : undefined;
  const name = own(stamp, "name"), revision = own(stamp, "revision");
  return typeof name === "string" && name !== "" && typeof revision === "number" && Number.isSafeInteger(revision) ? { name, revision } : null;
}

/** Reads the mode from a stop GET or stop/resume reply, or returns null when the reply is not a stop state. */
export function stopModeOf(value: unknown): DeploymentStopMode | null {
  const stopped = own(value, "stopped");
  if (stopped === null) return "running";
  if (typeof stopped !== "object" || Array.isArray(stopped)) return null;
  return Reflect.get(stopped, "cancelInFlight") === true ? "emergency" : "plain";
}
