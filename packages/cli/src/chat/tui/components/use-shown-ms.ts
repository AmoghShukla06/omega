import { useStdout } from "ink";
import { useLayoutEffect, useRef } from "react";

/**
 * Consent rule 9's clock: how long the terminal has SHOWN this prompt at its present size. It starts when the
 * frame that holds the prompt has been written, never when the prompt mounts: frames are paced by their cost,
 * so on a slow screen a prompt could otherwise be answered before it was drawn. A waiting frame is painted at
 * once here. Another prompt in its place, or a resize, draws the prompt anew and starts the clock again; until
 * that frame is out, the time shown is not a finite number, which never arms a prompt.
 */
export function useShownMs(prompt: string, now: () => number = () => Date.now()): () => number {
  const { stdout, paintPending } = useStdout();
  const key = `${prompt} ${stdout?.columns}x${stdout?.rows}`;
  const shown = useRef({ key, since: Number.POSITIVE_INFINITY });
  if (shown.current.key !== key) {
    shown.current = { key, since: Number.POSITIVE_INFINITY };
  }
  useLayoutEffect(() => {
    paintPending();
    shown.current.since = now();
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  return () => now() - shown.current.since;
}
