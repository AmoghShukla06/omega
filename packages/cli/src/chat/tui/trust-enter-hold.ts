/**
 * The Enter that answers the trust card is often pressed twice or held down. The composer is back by then with the
 * text typed at the card, so that Enter must not send it: the person has not seen it in the composer yet.
 */

/** Enter does not send the kept text for this long after the card closes (longer than the usual key-repeat delay). */
export const TRUST_ENTER_HOLD_MS = 1_000;
/** After that, an Enter this soon after the last one is still the same held key. */
export const TRUST_ENTER_REPEAT_MS = 500;

export interface TrustEnterHold {
  /** The card was answered with Enter while `kept` waited for the composer. */
  answered(kept: string): void;
  /** Whether this Enter belongs to the card's answer. An edit to the text ends the hold at once. */
  holds(draft: string): boolean;
}

export function createTrustEnterHold(now: () => number = Date.now): TrustEnterHold {
  let hold: { readonly kept: string; readonly closedAt: number; lastAt: number } | undefined;
  return {
    answered(kept) {
      const at = now();
      hold = kept.trim() === "" ? undefined : { kept, closedAt: at, lastAt: at };
    },
    holds(draft) {
      if (hold === undefined) return false;
      const at = now();
      if (
        draft === hold.kept &&
        (at - hold.closedAt < TRUST_ENTER_HOLD_MS || at - hold.lastAt < TRUST_ENTER_REPEAT_MS)
      ) {
        hold.lastAt = at;
        return true;
      }
      hold = undefined;
      return false;
    },
  };
}
