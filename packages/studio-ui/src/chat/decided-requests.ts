// A reply's decided approval requests, read when one of its tool rows needs them. A tab opened after a
// decision holds only pending requests in its project snapshot, so a tool row the reply holds no arguments for (a call
// answered with an instruction, or one the model did not stream) reads its run's requests
// (`GET /studio/v1/interrupts?runId=<id>&status=all`) when the row is opened, once per run, and shows the arguments its
// request asked about. A read that fails is tried again the next time a row of that run is opened.

import { useCallback, useEffect, useRef, useState } from "react";
import { listInterrupts, type StudioInterrupt } from "@omega/studio-protocol/client";
import { useConnection } from "../connection/ConnectionProvider.js";

/** Whether `item` is the decided approval request of the tool call `callId` in run `runId`. */
export function isDecidedRequestOf(item: StudioInterrupt, runId: string, callId: string): boolean {
  return item.runId === runId && item.kind === "tool" && item.status === "resolved" && (item.tool?.callId ?? item.key) === callId;
}

export interface DecidedRequests {
  /** The decided approval request of a call, once its run's requests are read. */
  readonly of: (runId: string, callId: string) => StudioInterrupt | undefined;
  /** Reads a run's decided requests, unless they are read or being read. */
  readonly read: (runId: string) => void;
}

export function useDecidedRequests(): DecidedRequests {
  const { connection } = useConnection();
  const [byRun, setByRun] = useState<ReadonlyMap<string, readonly StudioInterrupt[]>>(new Map());
  const asked = useRef(new Set<string>());
  const open = useRef(true);
  useEffect(() => { open.current = true; return () => { open.current = false; }; }, []);
  // Another server or identity: what was read belongs to the one before.
  useEffect(() => { asked.current = new Set(); setByRun(new Map()); }, [connection]);
  const read = useCallback((runId: string) => {
    if (runId === "" || asked.current.has(runId)) return;
    const reads = asked.current;
    reads.add(runId);
    Promise.resolve().then(() => connection.call((api) => listInterrupts(api, { runId, status: "all" }))).then((list) => {
      if (!open.current || asked.current !== reads) return;
      const decided = list.interrupts.filter((item) => item.runId === runId && item.status === "resolved");
      setByRun((before) => new Map(before).set(runId, decided));
    }, () => { reads.delete(runId); });
  }, [connection]);
  const of = useCallback((runId: string, callId: string) => byRun.get(runId)?.find((item) => isDecidedRequestOf(item, runId, callId)), [byRun]);
  return { of, read };
}
