// Studio's society control routes. They are deliberately thin: authorization and the receipt happen in the
// server process, while the live SocietyTreeControl is invoked in the process that owns the run.

import { createHash } from "node:crypto";
import {
  approvalRefusalError,
  parseStudioSocietyControlRequest,
  STUDIO_LOCAL_ACTOR,
  STUDIO_RECEIPT_HEADER,
  StudioProtocolError,
  type JsonObject,
  type StudioSocietyControlAction,
  type StudioSocietyControlResult,
} from "@omega/studio-protocol";
import { decodePathSegment, parseJsonBody, readBody } from "../http/body.js";
import { approverIdentitiesOf } from "../approvals/approvers.js";
import { studioServerAuthUser } from "../receipts/auth-user.js";
import { studioReceiptActor } from "../receipts/receipt-actor.js";
import type { StudioRoute, StudioRouteContext } from "../routes/route.js";
import { readRunView, runInThreadScopeOnSeam } from "../threads/run-views.js";
import { studioThreadScope } from "../threads/thread-stamp.js";
import { controlStudioSociety } from "./watch.js";

const SETTLED = new Set(["succeeded", "failed", "refused", "cancelled", "interrupted"]);
const MEMBER_ACTIONS = new Set<StudioSocietyControlAction>(["pause", "resume", "stop", "steer"]);
const SWARM_ACTIONS = new Set<StudioSocietyControlAction>(["hold", "release"]);

interface ControlTarget {
  readonly scope: "member" | "swarm";
  readonly taskId?: string;
}

function notSettled(status: string): StudioProtocolError {
  return new StudioProtocolError("run_not_steerable", `Society run is already ${status}`, 409, {
    status,
    settled: true,
  });
}

/** The task id belongs to several live societies of the run: refused before any of them acted. */
function sharedTask(taskId: string, societies: readonly string[]): StudioProtocolError {
  return new StudioProtocolError(
    "run_not_steerable",
    `Task ${JSON.stringify(taskId)} belongs to ${societies.length} running societies of this run, so nothing was done. Send the action again with "society" set to one of: ${societies.join(", ")}.`,
    409,
    { taskId, societies: [...societies] },
  );
}

/**
 * Under omega dev the one caller is `local`. Under serve the caller is the authenticated user and the proxy's actor;
 * `local` there is only the fallback for a missing or malformed actor header, so it never names an approver.
 */
function checkApprover(context: StudioRouteContext, actor: string): void {
  const user = studioServerAuthUser(context);
  const identities =
    context.state.identity?.mode !== "serve"
      ? [actor]
      : [...(actor === STUDIO_LOCAL_ACTOR ? [] : [actor]), ...approverIdentitiesOf(actor, user)];
  if (identities.some((identity) => context.state.societyApprovers.includes(identity))) return;
  throw approvalRefusalError("APPROVAL_NOT_ALLOWED", { operation: "controlSociety" });
}

async function controlSociety(context: StudioRouteContext, target: ControlTarget): Promise<void> {
  const runId = decodePathSegment(context.params.runId ?? "", "run id");
  const actor = studioReceiptActor(context);
  checkApprover(context, actor);
  let request;
  try {
    request = parseStudioSocietyControlRequest(
      parseJsonBody(await readBody(context.req, context.state.maxBodyBytes)),
    );
  } catch (error) {
    if (error instanceof TypeError)
      throw new StudioProtocolError("invalid_request", error.message, 400);
    throw error;
  }
  if ((target.scope === "member" ? MEMBER_ACTIONS : SWARM_ACTIONS).has(request.action) === false) {
    throw new StudioProtocolError(
      "invalid_request",
      `${request.action} is not valid for ${target.scope} society control`,
      400,
      { field: "action", scope: target.scope },
    );
  }
  if (target.scope === "member" && target.taskId === undefined)
    throw new StudioProtocolError("invalid_request", "task id is required", 400);

  // The same thread scope as /runs/{id}/steer: a run outside the caller's scope is not found.
  const scope = studioThreadScope(context);
  if (scope !== undefined && !(await runInThreadScopeOnSeam(context.state, runId, scope)))
    throw new StudioProtocolError("not_found", `run ${runId} was not found`, 404);
  const view = await readRunView(context.state, runId);
  if (SETTLED.has(view.status)) throw notSettled(view.status);
  const controlRequest = {
    runId,
    scope: target.scope,
    action: request.action,
    ...(target.taskId === undefined ? {} : { taskId: target.taskId }),
    ...(request.note === undefined ? {} : { note: request.note }),
    ...(request.society === undefined ? {} : { society: request.society }),
  } as const;
  const outcome =
    context.state.dev?.societyControl === undefined
      ? await controlStudioSociety(controlRequest)
      : await context.state.dev.societyControl(controlRequest);
  if (outcome.status === "ambiguous") throw sharedTask(target.taskId ?? "", outcome.societies);
  const receipt = await appendControlReceipt(
    context,
    actor,
    target,
    request.action,
    request.note,
    request.society,
    outcome,
  );
  const answer: StudioSocietyControlResult = {
    runId,
    scope: target.scope,
    action: request.action,
    status: outcome.status,
    ...(target.taskId === undefined ? {} : { taskId: target.taskId }),
  };
  context.reply.json(200, answer, { [STUDIO_RECEIPT_HEADER]: receipt });
}

async function appendControlReceipt(
  context: StudioRouteContext,
  actor: string,
  target: ControlTarget,
  action: StudioSocietyControlAction,
  note: string | undefined,
  society: string | undefined,
  outcome: StudioSocietyControlResult,
): Promise<string> {
  const runId = decodePathSegment(context.params.runId ?? "", "run id");
  const detail: JsonObject = {
    scope: target.scope,
    action,
    status: outcome.status,
    ...(target.taskId === undefined ? {} : { taskId: target.taskId }),
    ...(society === undefined ? {} : { society }),
    ...(note === undefined
      ? {}
      : {
          noteLength: note.length,
          noteSha256: `sha256:${createHash("sha256").update(note).digest("hex")}`,
        }),
  };
  const threadId = (await context.state.devStore.records.threads.linkOf(runId))?.threadId ?? null;
  const receipt = await context.state.controls.receipts.append({
    action: "society.control",
    operationId: target.scope === "member" ? "controlSocietyMember" : "controlSociety",
    actor,
    summary: `${action} ${target.scope === "member" ? `society member ${target.taskId}` : "society"}`,
    runId,
    threadId,
    at: context.state.devStore.clock().toISOString(),
    detail,
  });
  return receipt.id;
}

export const societyControlRoutes: readonly StudioRoute[] = [
  {
    method: "POST",
    path: "/studio/v1/runs/{runId}/society/members/{taskId}/control",
    group: "api",
    operationId: "controlSocietyMember",
    handle: (context) =>
      controlSociety(context, {
        scope: "member",
        taskId: decodePathSegment(context.params.taskId ?? "", "task id"),
      }),
  },
  {
    method: "POST",
    path: "/studio/v1/runs/{runId}/society/control",
    group: "api",
    operationId: "controlSociety",
    handle: (context) => controlSociety(context, { scope: "swarm" }),
  },
];
