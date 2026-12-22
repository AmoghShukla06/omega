/**
 * Rate-limit the live society tree the controller forwards to the UI — WITHOUT losing the latest one.
 *
 * A society run folds a new tree per event, and Phase M streams one per member TOKEN (hundreds a
 * second); re-rendering the live region that fast floods the terminal, so forwarding is capped at one
 * tree per `intervalMs`. The cap used to be LEADING-edge only: a tree arriving inside the window was
 * dropped, full stop. Structural events arrive in bursts (plan, plan, agent.start within
 * milliseconds), so the tree that first held a member was the one dropped — and a tool-capable
 * member streams no deltas, so nothing newer arrived until it had FINISHED. Society Watch (Ctrl-A)
 * therefore read "0 members · all joined" for the whole time a fixed-society member worked (sweep
 * flow f0016).
 *
 * Now a tree inside the window is held and forwarded when the window closes (trailing edge), and a
 * newer one replaces it. `cancel()` drops the held tree — call it before forwarding the settled tree,
 * so a late trailing flush can never overwrite it.
 */
import type { SocietyTree } from "../../society/contract.js";
import type { SocietyTreeFold } from "../../society/fold-tree.js";

export const SOCIETY_TREE_THROTTLE_MS = 120;

type SocietyTreeSource = SocietyTree | Pick<SocietyTreeFold, "snapshot">;

export interface SocietyTreeThrottle {
  /** Offer a newer tree or mutable fold; folds are snapshotted only when the update is forwarded. */
  push(tree: SocietyTreeSource): void;
  /** Drop any held tree and its timer (the run settled or was abandoned). */
  cancel(): void;
}

export interface SocietyTreeThrottleOptions {
  readonly intervalMs?: number;
  /** Test seams. */
  readonly now?: () => number;
  readonly setTimer?: (fn: () => void, ms: number) => unknown;
  readonly clearTimer?: (handle: unknown) => void;
}

export function createSocietyTreeThrottle(
  forward: (tree: SocietyTree) => void,
  options: SocietyTreeThrottleOptions = {},
): SocietyTreeThrottle {
  const intervalMs = options.intervalMs ?? SOCIETY_TREE_THROTTLE_MS;
  const now = options.now ?? Date.now;
  const setTimer = options.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const clearTimer = options.clearTimer ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  let lastForwardAt = Number.NEGATIVE_INFINITY;
  let held: SocietyTreeSource | undefined;
  let timer: unknown;

  const snapshot = (source: SocietyTreeSource): SocietyTree => {
    return "snapshot" in source ? source.snapshot() : source;
  };
  const forwardNow = (source: SocietyTreeSource): void => {
    lastForwardAt = now();
    forward(snapshot(source));
  };
  const flush = (): void => {
    timer = undefined;
    const tree = held;
    held = undefined;
    if (tree !== undefined) forwardNow(tree);
  };

  return {
    push(tree) {
      const elapsed = now() - lastForwardAt;
      if (timer === undefined && elapsed >= intervalMs) {
        held = undefined;
        forwardNow(tree);
        return;
      }
      held = tree;
      if (timer === undefined) {
        timer = setTimer(flush, Math.max(0, intervalMs - elapsed));
      }
    },
    cancel() {
      if (timer !== undefined) clearTimer(timer);
      timer = undefined;
      held = undefined;
    },
  };
}
