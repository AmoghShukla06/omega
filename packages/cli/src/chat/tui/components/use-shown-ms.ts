import { useInput, useStdout } from "ink";
import { useCallback, useEffect, useLayoutEffect, useRef } from "react";
import { subscribeMotion } from "../motion.js";

/**
 * Consent rule 9's clock: how long the terminal has SHOWN this prompt at its present size. It starts when the
 * frame that holds the prompt has been written, never when the prompt mounts: frames are paced by their cost,
 * so on a slow screen a prompt could otherwise be answered before it was drawn. A waiting frame is painted at
 * once here, and painted again every second. Another prompt in its place, a resize, or a stop of the process
 * (the terminal showed the shell) starts the clock again; until that frame is out, the time shown is not a
 * finite number, which never arms a prompt.
 */
export function useShownMs(prompt: string, now: () => number = () => Date.now()): () => number {
  const { stdout, paintPending, repaint } = useStdout();
  const keyNow = (): string => `${prompt} ${stdout?.columns}x${stdout?.rows}`;
  const key = keyNow();
  const shown = useRef({ key, since: Number.POSITIVE_INFINITY });
  if (shown.current.key !== key) {
    shown.current = { key, since: Number.POSITIVE_INFINITY };
  }
  useLayoutEffect(() => {
    paintPending();
    shown.current.since = now();
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  // Something else may draw over what the person is deciding on: write all of it again every second.
  useEffect(() => subscribeMotion({ level: "full", baseMs: 1_000, onTick: repaint }), [repaint]);
  // A key can arrive after a resize and before the prompt is drawn at the new size: the clock starts again on the
  // event itself, not at the next render.
  useEffect(() => {
    const restart = (): void => {
      shown.current.since = now();
      repaint(); // a terminal that goes back to its old size may have moved the rows
    };
    stdout?.on("resize", restart);
    process.on("SIGCONT", restart);
    return () => {
      stdout?.off("resize", restart);
      process.off("SIGCONT", restart);
    };
  }, [stdout, repaint]); // eslint-disable-line react-hooks/exhaustive-deps
  // Node may hand over a key before the signal for a resize that came first: ask the terminal, ahead of the
  // prompt's own key handler. A changed size arrives as the event above.
  useInput(
    useCallback(
      () => (stdout as { _refreshSize?: () => void } | undefined)?._refreshSize?.(),
      [stdout],
    ),
  );
  return () =>
    keyNow() === shown.current.key ? now() - shown.current.since : Number.NEGATIVE_INFINITY;
}
