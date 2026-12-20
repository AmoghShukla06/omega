/** Approval routing and grant state for a lane that shares the chat runtime. */
import { AsyncLocalStorage } from "node:async_hooks";
import type { ChatCommandIo, ChatConfirmRequest } from "./types.js"; import { ownField } from "../own-fields.js";

type ChatConfirm = NonNullable<ChatCommandIo["confirm"]>;
type ApprovalGrant = NonNullable<ChatConfirmRequest["onApprovalScope"]>;

/** Adds the lane's provenance before forwarding to an approval surface. */
export type LaneConfirm = (confirm: ChatConfirm) => ChatConfirm;

export interface LaneApprovalScope {
  readonly io: ChatCommandIo;
  readonly isTty: boolean;
  readonly confirm: LaneConfirm;
  readonly commandPrefixes: Set<string>;
  /** Canonical working directories paired with the lane's session grants. */
  readonly commandWorkingDirectories: Map<string, string>;
  readonly orchestration: { approved: boolean };
  readonly grants: WeakSet<ApprovalGrant>;
}

const laneAsking = new AsyncLocalStorage<LaneApprovalScope | LaneConfirm | undefined>();

/** An absent scope clears inherited state for a lane with its own gate or a foreground callback. */
export function askingAsLane<T>(asLane: LaneApprovalScope | LaneConfirm | undefined, run: () => T): T {
  return laneAsking.run(asLane, run);
}

export function currentLaneApprovalScope(): LaneApprovalScope | undefined {
  const scope = laneAsking.getStore();
  return typeof scope === "function" ? undefined : scope;
}

/** Marks a grant sink whose state belongs to the current lane gate. */
export function laneLocalApprovalGrant(grant: ApprovalGrant): ApprovalGrant {
  currentLaneApprovalScope()?.grants.add(grant);
  return grant;
}

export function laneAwareConfirm(confirm: ChatConfirm): ChatConfirm {
  const scope = laneAsking.getStore();
  if (scope === undefined) return confirm;
  if (typeof scope === "function") {
    const ask = scope(confirm);
    return (request) => ask({
      ...request,
      grants: request.onApprovalScope !== undefined && ownField(request, "grants")?.includes("session") === true ? ["session"] : [],
    });
  }
  const ask = scope.confirm(confirm);
  return async ({ onApprovalScope, ...request }) => {
    // Only sinks created by the lane gate can record a grant; other requests are once-or-deny.
    const grant = onApprovalScope !== undefined && scope.grants.has(onApprovalScope)
      && (ownField(request, "grants") === undefined || ownField(request, "grants")!.includes("session")) ? onApprovalScope : undefined;
    let remember = false;
    const approved = await ask({
      ...request,
      grants: grant === undefined ? [] : ["session"],
      ...(grant === undefined ? {} : { onApprovalScope: (choice) => { if (choice === "session") remember = true; } }),
    });
    if (approved !== true || request.signal?.aborted === true || scope.io.getControlPromptSignal?.()?.aborted === true) return false;
    if (remember) await grant?.("session");
    return true;
  };
}
