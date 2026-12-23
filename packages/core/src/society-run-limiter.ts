/**
 * The run-wide limit on members working at once, and on the society's own model calls around them.
 *
 * One limiter serves a whole society run when its host passes one (`runLimiter`, from `createSocietyRunLimiter`): every
 * node of a tree, its seeded teams, the helpers it grows, and every society a member starts from inside its own work
 * (such as `delegate_to_society`) take their members' turns from the same limiter, so a run never has more than `size`
 * members working at once however deep or wide it grows. Without one, each society keeps its own width, as before.
 *
 * - Turns are given in the order they were asked for (first in, first out), across every branch of the run, so one
 *   deep branch cannot keep its siblings waiting forever.
 * - A member holds its turn only while it works. A member that starts a society of its own keeps its turn while that
 *   society forms and plans (one call at a time in its place), gives it back while the society's members work (they
 *   need it), and takes a turn again, in order, once they are done. Only the member's own cancellation stops that
 *   wait: a society canceled on a signal of its own (a tool's time limit) leaves a member that goes on working, and
 *   it works on a turn.
 * - A turn is always given back when its work ends, whether it returned, threw, timed out or was canceled; a member
 *   canceled while it waits leaves the queue and holds nothing.
 * - A society's own steps that call a model outside its members' work (proposing its roles, bidding, planning, naming a
 *   grown helper, integrating, the fix round) take a turn each too (`onSocietyRunTurn`), so a run that starts a hundred
 *   teams plans `size` of them at a time. A society started inside a member's work plans on that member's turn.
 * - Members and those steps also ask the run's admission check (`blockReason`) once they hold a turn: a spent budget
 *   starts no further member and no further call of the society's own, at any depth.
 */
import { AsyncLocalStorage } from "node:async_hooks";

/** The members a run lets work at once, and the queue of those waiting for a turn. */
export interface SocietyRunLimiter {
  /** How many members may work at once (`Infinity` for no limit). */
  readonly size: number;
  /** Members working now. */
  readonly active: () => number;
  /** Members waiting for a turn now. */
  readonly waiting: () => number;
  /**
   * Runs `work` as one member: it waits for a turn (first in, first out), holds it while `work` runs and gives it
   * back when `work` settles. Rejects without running `work` when `signal` aborts while it waits.
   */
  readonly run: <T>(
    work: () => Promise<T>,
    signal?: AbortSignal,
    blockReason?: () => string | undefined,
  ) => Promise<T>;
}

interface Turn {
  readonly limiter: SocietyRunLimiter;
  readonly give: () => void;
  readonly take: (signal?: AbortSignal) => Promise<void>;
  readonly blockReason: (() => string | undefined) | undefined;
  /** The member's own cancellation: it alone stops a wait to take the turn back. */
  readonly signal: AbortSignal | undefined;
  held: boolean;
  suspended: number;
  done: boolean;
}

const turns = new AsyncLocalStorage<Turn>();

/** A limiter that lets `size` members work at once (a positive whole number, or `Infinity`). */
export function createSocietyRunLimiter(size: number): SocietyRunLimiter {
  if (!(size === Number.POSITIVE_INFINITY || (Number.isSafeInteger(size) && size >= 1))) {
    throw new RangeError(
      `A society run's member limit must be a positive whole number or Infinity, got ${String(size)}.`,
    );
  }
  let active = 0;
  const queue: Array<() => void> = [];
  const give = (): void => {
    active -= 1;
    const next = queue.shift();
    if (next !== undefined) next();
  };
  const take = (signal?: AbortSignal): Promise<void> => {
    if (signal?.aborted === true) return Promise.reject(abortReason(signal));
    if (active < size && queue.length === 0) {
      active += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const onAbort = (): void => {
        const at = queue.indexOf(grant);
        if (at >= 0) queue.splice(at, 1);
        reject(abortReason(signal!));
      };
      const grant = (): void => {
        signal?.removeEventListener("abort", onAbort);
        active += 1;
        resolve();
      };
      queue.push(grant);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  };
  const limiter: SocietyRunLimiter = {
    size,
    active: () => active,
    waiting: () => queue.length,
    run: <T>(
      work: () => Promise<T>,
      signal?: AbortSignal,
      blockReason?: () => string | undefined,
    ): Promise<T> => {
      const start = (): Promise<T> => {
        const turn: Turn = {
          limiter,
          give,
          take,
          blockReason,
          signal,
          held: true,
          suspended: 0,
          done: false,
        };
        const release = (): void => {
          turn.done = true;
          if (!turn.held) return;
          turn.held = false;
          give();
        };
        let working: Promise<T>;
        try {
          working = turns.run(turn, work);
        } catch (error) {
          release();
          return Promise.reject(error);
        }
        void working.then(release, release); // the work's own promise: no extra step lets a cancel overtake work that ended
        return working;
      };
      // A free turn starts the work with no await in front of it, as a dispatch without the limiter would.
      if (signal?.aborted !== true && active < size && queue.length === 0) {
        active += 1;
        return start();
      }
      return take(signal).then(start);
    },
  };
  return limiter;
}

/**
 * The run-wide limiter of the member whose work is running now, if any: a society it starts takes its turns from it.
 * A society's own limiter (`createLocalSocietyRunLimiter`) is never returned: a society its member starts keeps its
 * own width.
 */
export function currentSocietyRunLimiter(): SocietyRunLimiter | undefined {
  const limiter = turns.getStore()?.limiter;
  return limiter !== undefined && !localLimiters.has(limiter) ? limiter : undefined;
}

/**
 * The admission check of the run whose member's work is running now, if any: a society that member starts stops
 * admitting members once that run would.
 */
export function currentSocietyRunAdmission(): (() => string | undefined) | undefined {
  const turn = turns.getStore();
  if (turn === undefined) return undefined;
  // Once the member's work has ended (it returned, failed, timed out or was canceled), its society admits no one.
  return () =>
    turn.done ? "the member that started this society has ended" : turn.blockReason?.();
}

/** Whether the code running now is a member's work holding its turn (a society it starts must give the turn back). */
export function societyRunTurnHeld(): boolean {
  return turns.getStore()?.held === true;
}

const nestedEntries = new WeakSet<object>();

/**
 * Whether a society starting now with `options` starts inside a member's work (the member holds its turn, or gave it
 * back for another society it started, so several started at once are all caught) and has not yet taken that
 * member's run's limiter and admission: it must, through `withoutSocietyRunTurn` and `nestedSocietyRunOptions`.
 */
export function societyRunStartsInsideTurn(
  options: object,
  limiter: SocietyRunLimiter | undefined,
): boolean {
  const turn = turns.getStore();
  return (
    turn !== undefined &&
    !turn.done &&
    (turn.held || turn.suspended > 0) &&
    limiter !== turn.limiter &&
    !nestedEntries.has(options)
  );
}

/** Marks the options a society started inside a member's work runs with, once they carry that run's limiter and admission. */
export function nestedSocietyRunOptions<T extends object>(options: T): T {
  nestedEntries.add(options);
  return options;
}

/**
 * Gives the turn of the member whose work is running now back, for the members of a society it started, and returns
 * the function that takes a turn again, in order, once they are done (call it once). Outside a member's work, or for a
 * society on another limiter than the member's (`limiter`), both do nothing. Several societies started at once by one member share one give-back; the member that ended meanwhile
 * takes no turn again, and a member canceled while it waits for its turn (its own signal) holds nothing.
 */
export function giveBackSocietyRunTurn(limiter?: SocietyRunLimiter): () => Promise<void> {
  const turn = turns.getStore();
  // A society on a limiter other than the member's (given `limiter`) leaves the member its turn: the two never wait on each other.
  if (
    turn === undefined ||
    (limiter !== undefined && limiter !== turn.limiter) ||
    (!turn.held && turn.suspended === 0)
  ) {
    return () => Promise.resolve();
  }
  turn.suspended += 1;
  if (turn.held) {
    turn.held = false;
    turn.give();
  }
  let resumed = false;
  return async () => {
    if (resumed) return;
    resumed = true;
    if (turn.suspended > 1 || turn.done) {
      turn.suspended -= 1;
      return;
    }
    // The last society out takes the turn again. Until that take settles the member still counts as having given its
    // turn back, so a society it starts meanwhile gives back as well and runs under this run's limit and admission.
    try {
      await turn.take(turn.signal);
    } finally {
      turn.suspended -= 1;
    }
    // A society started while it waited needs the turn, or the member's work settled meanwhile: give it straight back.
    if (turn.suspended > 0 || turn.done) turn.give();
    else turn.held = true;
  };
}

/** Runs `work` with the current member's turn given back (`giveBackSocietyRunTurn`), and takes a turn again after it. */
export async function withoutSocietyRunTurn<T>(work: () => Promise<T>): Promise<T> {
  const resume = giveBackSocietyRunTurn();
  try {
    return await work();
  } finally {
    await resume();
  }
}

/** A hold on the run: a step that waits for a turn starts only once it is over. */
export interface SocietyRunGate {
  readonly held: () => boolean;
  /** Settles once the hold is over, or once the run is canceled. */
  readonly released: () => Promise<void>;
}
/** The key a society tree hands its hold to its nodes' runs under (a symbol: copies of the options keep it). */
export const SOCIETY_RUN_GATE: unique symbol = Symbol("omega.societyRunGate");
/** What a step outside a member's work waits with: the run's limiter (absent: no wait), its hold, cancellation and admission. */
export interface SocietyRunTurnRequest {
  readonly limiter: SocietyRunLimiter | undefined;
  readonly gate?: SocietyRunGate | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly blockReason?: (() => string | undefined) | undefined;
}
/**
 * Runs one step of a society's own work (`work`, one that calls a model) on a turn of the run-wide limit, in order
 * with the members waiting for one. Inside a member's work that holds its turn, and without a limiter, it runs at once.
 * A step that gets its turn while the run is held gives it back and waits for the release. Rejects without running
 * `work` when `signal` aborts first.
 */
export async function onSocietyRunTurn<T>(
  request: SocietyRunTurnRequest,
  work: () => Promise<T>,
): Promise<T> {
  const { limiter, gate, signal, blockReason } = request;
  for (;;) {
    if (gate?.held() === true) await gate.released();
    const turn = turns.getStore();
    if (limiter === undefined || (turn?.limiter === limiter && turn.held)) return work();
    let parked = false;
    const value = await limiter.run<T | undefined>(
      () => {
        parked = gate?.held() === true;
        return parked ? Promise.resolve(undefined) : work();
      },
      signal,
      blockReason,
    );
    if (!parked) return value as T;
  }
}
const bidTurns = new AsyncLocalStorage<SocietyRunTurnRequest>();
/**
 * Runs `form` (a society's formation) with each of its bids on a turn of its own. A society that forms inside a
 * member's work gives that member's turn back meanwhile, so its bids run side by side only while the run has places.
 */
export function withSocietyBidTurns<T>(
  request: SocietyRunTurnRequest,
  form: () => Promise<T>,
): Promise<T> {
  return withoutSocietyRunTurn(() => bidTurns.run(request, form));
}
/**
 * One bid's model call: on a turn inside `withSocietyBidTurns`, else at once. Its own time limit starts with it. When the
 * run starts no more work once its turn comes, `notAsked` gives the bid instead, and no model is called.
 */
export function runSocietyBid<T>(
  bid: () => Promise<T>,
  notAsked: (reason: string) => Promise<T>,
): Promise<T> {
  const request = bidTurns.getStore();
  if (request === undefined) return bid();
  return onSocietyRunTurn(request, () => {
    const reason = request.blockReason?.();
    return reason === undefined ? bid() : notAsked(reason);
  });
}
function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("The society run was canceled.", "AbortError");
}

const localLimiters = new WeakSet<SocietyRunLimiter>();

/**
 * A society's own limit, made when it was given no run-wide limiter (`runLimiter`): its members take their turns from
 * it, but a society one of them starts keeps its own width and the member keeps its turn while it runs, as before the
 * run-wide limit existed. Only the run's admission check (`currentSocietyRunAdmission`) still reaches that society.
 */
export function createLocalSocietyRunLimiter(size: number): SocietyRunLimiter {
  const limiter = createSocietyRunLimiter(size);
  localLimiters.add(limiter);
  return limiter;
}
