// A stopped deployment, under Chat's message box. A write refused with 503 deployment_stopped says nothing
// ran (an alert). Under omega serve the same place has the stop controls' Resume deployment (app/StopControls.tsx), with
// the line that says which stop is in force (a status): read when Chat opens, after each stopped refusal and when the
// page's shared stop state reports another mode (a stop or resume made outside Chat), so recovery does not need the
// Deploy panel, which Chat's header lacks at most widths. A resume clears both and puts focus back in the message box. Under omega dev the refusal shows alone. A separate chunk (Composer.tsx, app/lazy-chunk.ts).

import { useRef, useState, type ReactElement } from "react";
import { useOptionalConnection } from "../connection/ConnectionProvider.js";
import { StopControls, type StopMode } from "../app/StopControls.js";
import { servedBy } from "../deployment/stop-words.js";

export interface ChatStopProps {
  /** The words of a write the stopped deployment refused (useChat.ts STOP_REFUSED), else undefined. */
  readonly refusal: string | undefined;
}

export function ChatStop({ refusal }: ChatStopProps): ReactElement | null {
  const serving = servedBy(useOptionalConnection()?.connection.info);
  const refused = refusal !== undefined;
  // Each stopped refusal reads the stop again (a fresh StopControls), with the refusal as proof of a stop meanwhile.
  const [refusals, setRefusals] = useState({ refused, count: 0 });
  if (refusals.refused !== refused) setRefusals({ refused, count: refusals.count + (refused ? 1 : 0) });
  const [seen, setSeen] = useState<{ count: number; mode: StopMode | null }>({ count: 0, mode: null });
  const mode = seen.count === refusals.count ? seen.mode : null;
  const root = useRef<HTMLDivElement>(null);
  const before = useRef<StopMode | null>(null);
  const onMode = (next: StopMode | null) => {
    const resumed = next === "running" && (before.current === "plain" || before.current === "emergency");
    before.current = next;
    setSeen({ count: refusals.count, mode: next });
    // The Resume pressed here is gone once it worked: focus goes back to the message box.
    const focused = document.activeElement;
    if (resumed && (focused === null || focused === document.body || root.current?.contains(focused) === true)) {
      document.getElementById("chat-input")?.focus();
    }
  };
  if (!serving) return refused ? <p className="problem chat-note" role="alert" data-testid="chat-stop-refusal">{refusal}</p> : null;
  return <div ref={root} className="chat-stop" data-testid="chat-stop">
    {refused && mode !== "running" && <p className="problem" role="alert" data-testid="chat-stop-refusal">{refusal} Resume it here to send again.</p>}
    <StopControls key={refusals.count} project={null} resumeOnly known={refused ? "plain" : null} onMode={onMode} />
  </div>;
}
