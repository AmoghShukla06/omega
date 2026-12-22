/**
 * The Enter that answers the trust card is often pressed twice or held down. The composer is back by then with the
 * text typed at the card, so that Enter must not send it: the person has not seen it in the composer yet.
 *
 * Time is counted only while the terminal is being read. The session starts right after the card closes and can keep
 * the process busy for seconds; keys pressed meanwhile arrive late, all at once, and still belong to the answer.
 */

/** Enter does not send the kept text for this long after the card closes (longer than the usual key-repeat delay). */
export const TRUST_ENTER_HOLD_MS = 1_000;
/** After that, an Enter this soon after the last one is still the same held key. */
export const TRUST_ENTER_REPEAT_MS = 500;
const TICK_MS = 50;

export interface TrustEnterHold {
  /** The card was answered with Enter while `kept` waited for the composer. */
  answered(kept: string): void;
  /** Unsent text came back to the composer and turned `before` into `after`: that is not an edit by the person. */
  returned(before: string, after: string): void;
  /** Whether this Enter belongs to the card's answer. An edit to the text ends the hold at once. */
  holds(draft: string): boolean;
  end(): void;
}

export function createTrustEnterHold(): TrustEnterHold {
  let hold:
    | {
        /** The text at the card, and what it became when unsent messages came back. */
        readonly kept: Set<string>;
        readonly timer: ReturnType<typeof setInterval>;
        sinceEnter: number;
        sinceClose: number;
        tickedAt: number;
      }
    | undefined;
  const end = (): void => {
    clearInterval(hold?.timer);
    hold = undefined;
  };
  const tick = (): void => {
    if (hold === undefined) return;
    const at = Date.now();
    const passed = Math.min(Math.max(0, at - hold.tickedAt), TICK_MS * 2); // a longer gap was the process being busy
    hold.tickedAt = at;
    hold.sinceClose += passed;
    hold.sinceEnter += passed;
    if (hold.sinceClose >= TRUST_ENTER_HOLD_MS && hold.sinceEnter >= TRUST_ENTER_REPEAT_MS) end();
  };
  return {
    answered(kept) {
      end();
      const timer = setInterval(tick, TICK_MS);
      timer.unref?.();
      hold = { kept: new Set([kept]), timer, sinceEnter: 0, sinceClose: 0, tickedAt: Date.now() };
    },
    returned(before, after) {
      if (hold?.kept.has(before)) hold.kept.add(after);
    },
    holds(draft) {
      if (hold === undefined) return false;
      if (!hold.kept.has(draft)) {
        end();
        return false;
      }
      hold.sinceEnter = 0;
      return draft.trim() !== "";
    },
    end,
  };
}
