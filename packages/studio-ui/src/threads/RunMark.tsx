// A run's status mark in the conversations list. The list's rows carry the server's status only, and a run an approval's
// rejection ended is "failed" there, or "refused" under its own record says why, so such a run's mark reads
// Rejected when it was a rejection (the story and the map say the same), read once for each such run the list shows.
// Without a connection the mark is the status's own word.

import type { ReactElement } from "react";
import type { StudioRunView } from "@omega/studio-protocol/client";
import { useLoad } from "../app/hooks.js";
import { useOptionalConnection } from "../connection/ConnectionProvider.js";
import { isRejectedRun, REJECTED_LOOK, runStatusLook, type RunPhase, type StatusLook } from "../run/status.js";
import { StatusMark } from "../run/StatusMark.js";

/** The status's look, except a run an approval's rejection ended (failed, or refused under): Rejected. */
export function listLook(status: RunPhase, view: Pick<StudioRunView, "steps"> | undefined): StatusLook {
  return isRejectedRun(status, view) ? REJECTED_LOOK : runStatusLook(status);
}

export function RunMark({ runId, status }: { readonly runId: string; readonly status: RunPhase }): ReactElement {
  const connected = useOptionalConnection() !== undefined;
  return (status === "failed" || status === "refused") && connected ? <EndedRunMark runId={runId} status={status} /> : <StatusMark look={runStatusLook(status)} compact />;
}

function EndedRunMark({ runId, status }: { readonly runId: string; readonly status: RunPhase }): ReactElement {
  const loaded = useLoad(`list-run-look:${runId}`, (api) => api.getRun(runId));
  return <StatusMark look={listLook(status, loaded.state === "ready" ? loaded.value : undefined)} compact />;
}
