/**
 * Human control of one society role.
 *
 * A society member is still an ordinary member to the engine: the runner either executes the
 * model or returns the operator's submitted text. That keeps the handoff visible to every later
 * member through the normal dependency context instead of inventing a second transcript format.
 */

export interface SocietyTakeoverResult {
  readonly ok: boolean;
  readonly note: string;
}

export interface TuiSocietyTakeoverController {
  readonly takeSocietyRole: (role: string) => SocietyTakeoverResult;
  readonly giveSocietyRole: (role: string) => SocietyTakeoverResult;
  readonly submitSocietyRole: (text: string) => SocietyTakeoverResult;
  readonly heldSocietyRole: () => string | undefined;
  readonly waitForSocietyRole: (role: string, signal?: AbortSignal) => Promise<string | undefined>;
  readonly consumeSocietyRoleOutput: (role: string) => string | undefined;
  readonly lastSocietyRoleOutput: (role: string) => string | undefined;
}

/** Recover the optional takeover surface attached to a local TUI controller. */
export function tuiSocietyTakeoverOf(
  controller: unknown,
): TuiSocietyTakeoverController | undefined {
  if (typeof controller !== "object" || controller === null) return undefined;
  const candidate = controller as Partial<TuiSocietyTakeoverController>;
  return typeof candidate.takeSocietyRole === "function" &&
    typeof candidate.giveSocietyRole === "function" &&
    typeof candidate.submitSocietyRole === "function" &&
    typeof candidate.heldSocietyRole === "function" &&
    typeof candidate.waitForSocietyRole === "function" &&
    typeof candidate.consumeSocietyRoleOutput === "function" &&
    typeof candidate.lastSocietyRoleOutput === "function"
    ? (controller as TuiSocietyTakeoverController)
    : undefined;
}

interface PendingAnswer {
  readonly resolve: (answer: string | undefined) => void;
}

function normalizeRole(role: string): string {
  return role.trim().toLowerCase();
}

function normalizeText(text: string): string {
  return text.trim();
}

/** A controller-scoped, single-held-role handoff. */
export function createSocietyRoleTakeover(): TuiSocietyTakeoverController {
  let heldRole: string | undefined;
  const lastOutput = new Map<string, string>();
  const queuedOutput = new Map<string, string>();
  let pending: PendingAnswer | undefined;

  const releasePending = (answer: string | undefined): void => {
    const current = pending;
    pending = undefined;
    current?.resolve(answer);
  };

  const takeSocietyRole = (role: string): SocietyTakeoverResult => {
    const normalized = normalizeRole(role);
    if (normalized.length === 0) {
      return { ok: false, note: "usage: /take <role>" };
    }
    if (heldRole === normalized) {
      return {
        ok: true,
        note: `you already hold ${normalized}; type the role's next output or /give ${normalized}.`,
      };
    }
    releasePending(undefined);
    heldRole = normalized;
    return {
      ok: true,
      note: `✓ you now hold ${normalized} — type its next output, or /give ${normalized} to hand it back.`,
    };
  };

  const giveSocietyRole = (role: string): SocietyTakeoverResult => {
    const normalized = normalizeRole(role);
    if (normalized.length === 0) {
      return { ok: false, note: "usage: /give <role>" };
    }
    if (heldRole === undefined) {
      return { ok: false, note: "no society role is currently held." };
    }
    if (heldRole !== normalized) {
      return { ok: false, note: `you hold ${heldRole}, not ${normalized}.` };
    }
    releasePending(undefined);
    heldRole = undefined;
    const previous = lastOutput.get(normalized);
    return {
      ok: true,
      note:
        previous === undefined
          ? `✓ ${normalized} is back with the agent.`
          : `✓ ${normalized} is back with the agent; it will continue from your last output.`,
    };
  };

  const submitSocietyRole = (text: string): SocietyTakeoverResult => {
    const normalized = normalizeText(text);
    if (heldRole === undefined) {
      return { ok: false, note: "no society role is held — this remains a normal chat message." };
    }
    if (normalized.length === 0) {
      return { ok: false, note: `type output for ${heldRole}, or /give ${heldRole}.` };
    }
    const role = heldRole;
    lastOutput.set(role, normalized);
    queuedOutput.set(role, normalized);
    releasePending(normalized);
    return {
      ok: true,
      note: `✓ sent your output as ${role}; the other members will see it as ${role}'s work.`,
    };
  };

  const waitForSocietyRole = async (
    role: string,
    signal?: AbortSignal,
  ): Promise<string | undefined> => {
    const normalized = normalizeRole(role);
    if (heldRole !== normalized) return undefined;
    const queued = queuedOutput.get(normalized);
    if (queued !== undefined) {
      queuedOutput.delete(normalized);
      return queued;
    }
    if (signal?.aborted === true || heldRole !== normalized) return undefined;
    return new Promise<string | undefined>((resolve) => {
      let waiter: PendingAnswer;
      const abort = (): void => {
        signal?.removeEventListener("abort", abort);
        if (pending === waiter) pending = undefined;
        resolve(undefined);
      };
      waiter = {
        resolve: (answer) => {
          signal?.removeEventListener("abort", abort);
          resolve(answer);
        },
      };
      pending = waiter;
      signal?.addEventListener("abort", abort, { once: true });
      if (heldRole !== normalized) abort();
    });
  };

  return {
    takeSocietyRole,
    giveSocietyRole,
    submitSocietyRole,
    heldSocietyRole: () => heldRole,
    waitForSocietyRole,
    consumeSocietyRoleOutput: (role) => {
      const normalized = normalizeRole(role);
      if (heldRole !== normalized) return undefined;
      const output = queuedOutput.get(normalized);
      queuedOutput.delete(normalized);
      return output;
    },
    lastSocietyRoleOutput: (role) => lastOutput.get(normalizeRole(role)),
  };
}
