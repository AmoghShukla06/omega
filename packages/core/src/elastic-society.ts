// ELASTIC SOCIETY — membership scales to the work's PARALLELISM (fork-join, not a fixed roster).
//
// THE LEARNING (owner): the society should GROW and SHRINK itself by need — fan out members for independent
// work (parallel research, multiple similar/separate subtasks), let them work apart, then COME BACK and
// collaborate. The member count is DECIDED BY THE WORK (the decomposition), never hardcoded; it is bounded only
// by machine resources. This is fork-join / map-reduce made elastic and verified.
//
// THE LOOP (budget-driven; one "generation" per pass):
//   decompose → INDEPENDENT units  ⇒  scale to N members (cap maxMembers)
//   FORK   → each member solves its unit in PARALLEL (cap maxConcurrent), in an ISOLATED workspace
//   JOIN   → collaborate/integrate the parallel outputs into the unified deliverable (shrink toward 1)
//   VERIFY → pass ⇒ done; fail ⇒ re-decompose/re-fork with feedback (keep trying until pass or budget)
//
// PURE + dependency-injected: decomposeParallel / solveMember / collaborate / verify are ports, so this is
// task-agnostic and unit-testable without a sandbox or a model.
//
// ── RESEARCH & MATH (≈1920→today) ──
// • Fork-join parallelism (Conway 1963, "A multiprocessor system design"; Dijkstra cobegin/coend; the
//   Cilk fork-join model, Blumofe & Leiserson 1995) — spawn independent work, then join. We add ELASTICITY:
//   the fork width is data-dependent (= the decomposition), recomputed each generation.
// • MapReduce (Dean & Ghemawat 2004, OSDI) — map independent splits in parallel, then reduce/merge. Our
//   FORK = map (members × units), JOIN = reduce (collaborate). Divide-and-conquer (master theorem) is the
//   recurrence: T(n) = a·T(n/b) + join-cost.
// • Amdahl's law (1967): speedup ≤ 1/(s + p/N) — parallelism only helps the parallelizable fraction p, so we
//   only fork over units the decomposer marks INDEPENDENT, and shrink to ~1 for the serial JOIN.
// • Brooks's law (1975, "The Mythical Man-Month"): adding people to a task raises COORDINATION cost
//   (∝ N²) — hence `maxMembers`/`maxConcurrent` caps and "scale DOWN to integrate", not "always more members".
// • Blackboard architecture (Hayes-Roth 1985; Hearsay-II 1980) — independent specialists post to a shared
//   workspace and a controller integrates: our isolated member workspaces + the JOIN integrator.
// • Elastic scaling / autoscaling control (control theory, Hellerstein 2004): match capacity to demand —
//   here demand = number of independent units, capacity = active members.
//
// ── GITA / PURANA GROUNDING ──
// • The cosmic expansion–contraction rhythm — sṛṣṭi (manifestation/fan-out) and pralaya (reabsorption/join):
//   the One projects the many to do the work, then withdraws the many back into the One (cf. BG 8.18–19,
//   "bhūtvā bhūtvā pralīyate" — beings issue forth and dissolve back, again and again). The society projects
//   members for the parallel work and reabsorbs them to integrate — expansion by need, contraction to unify.
// • Many limbs, one body (the Puruṣa/virāṭ image, Ṛgveda 10.90): distinct members act independently yet
//   belong to one organism whose coherence is restored in the JOIN.

/** Protocol id of the elastic society loop. */
export const OMEGA_ELASTIC_SOCIETY_PROTOCOL = "omega-elastic-society/v0" as const;

/** One independent unit of parallel work the society will assign to a member. */
export interface ParallelUnit {
  /** Unit id, unique within a round. */
  readonly id: string;
  /** What the member assigned to this unit must do. */
  readonly subtask: string;
  /** isolated work area for this member so parallel members don't clobber each other (caller-supplied). */
  readonly workspace?: string;
}

/** What one member produced for its unit in a round. */
export interface MemberResult {
  /** The unit. */
  readonly unit: ParallelUnit;
  /** The member's output. Empty when it failed. */
  readonly output: string;
  /** The error message when `solveMember` threw. */
  readonly error?: string;
  /**
   * Which attempt of its unit this member made, from 1. Present only in a round that `minMembers` filled
   * with repeated units; each attempt ran independently of the others.
   */
  readonly attempt?: number;
}

/** The result of `verify` on the integrated deliverable. */
export interface ElasticVerdict {
  /** Whether the deliverable is accepted. `true` ends the loop. */
  readonly passed: boolean;
  /** Why it failed. The next round's `decomposeParallel` receives it as feedback. */
  readonly reason?: string;
  /** What was observed. Also passed on as feedback. */
  readonly observed?: string;
  /**
   * True when there is no real verdict. The loop sets it when it stops early: on abort, at the deadline
   * after a fork, or when the circuit breaker trips.
   */
  readonly inconclusive?: boolean;
}

/**
 * Options for `runElasticSociety`: four callbacks (decompose, solve one unit, integrate, verify) and
 * the limits on membership, concurrency, time and repeated failure.
 */
export interface ElasticSocietyOptions {
  /** Decompose the task into INDEPENDENT units. The COUNT is the elastic signal (how many members to spawn). */
  readonly decomposeParallel: (feedback: string | undefined, round: number) => Promise<readonly ParallelUnit[]>;
  /**
   * Solve one unit (runs in PARALLEL with siblings). `ctx.total` is the number of members this round (the
   * units, or `minMembers` when that is more), and `ctx.index` the member's position among them.
   * `ctx.attempt` is which attempt of its unit the member makes (from 1) and `ctx.attempts` how many
   * attempts the unit gets this round: both 1 unless `minMembers` repeats units.
   */
  readonly solveMember: (
    unit: ParallelUnit,
    ctx: { index: number; total: number; round: number; attempt: number; attempts: number; signal?: AbortSignal }
  ) => Promise<string>;
  /** JOIN: integrate the parallel member outputs into the unified deliverable (the "come back and collaborate"). */
  readonly collaborate: (results: readonly MemberResult[], feedback: string | undefined, round: number) => Promise<void>;
  /** Verify the integrated deliverable. */
  readonly verify: () => Promise<ElasticVerdict>;
  /**
   * Hard cap on how many members run at the same time (machine resources). Default 8. It is not a
   * cap on work: every unit the decomposer returns runs in the round, and units past the cap wait
   * for a free member, so a round of 10 units with `maxMembers: 4` runs in three waves (more when
   * `maxConcurrent` is lower).
   */
  readonly maxMembers?: number;
  /**
   * Concurrency cap (≤ maxMembers). Default = maxMembers. It is the real in-flight bound: a round runs
   * `ceil(memberRuns / maxConcurrent)` waves deep (`memberRuns` is the round's units, or `minMembers`
   * attempts when that is more), the `waves` its `society_scale` progress event reports.
   */
  readonly maxConcurrent?: number;
  /**
   * The fewest members a round runs. Default 1. When the decomposer returns fewer units than this (an
   * empty decomposition counts as one whole-task unit), the round repeats the units in order (unit 1,
   * unit 2, ..., unit 1 again) until `minMembers` members run, each an independent attempt of its unit:
   * `solveMember` gets the attempt number in `ctx.attempt`, and `collaborate` receives every attempt's
   * result, with its `attempt`, to keep the best or merge them. A round with at least `minMembers` units
   * runs one member per unit, as without it. Members past `maxMembers` (or `maxConcurrent`) wait for a free
   * member. A value that is not a whole number of at least 1 makes `runElasticSociety` throw a
   * `RangeError` before any round.
   */
  readonly minMembers?: number;
  /**
   * Absolute deadline, as epoch milliseconds compared with `now()`, not a duration. Checked before each
   * round, after the fork and after verification. When absent, only the round cap (1000) and the
   * circuit breaker stop an unaccepted run.
   */
  readonly deadlineMs?: number;
  /**
   * Outer cancellation (TUI Esc/Ctrl-C). Checked before each round and each queued member, and after
   * each stage, so a cancelled run starts no further work and is not accepted. A member that is already
   * running stops only cooperatively: the caller's `solveMember` port must pass the signal to its own work.
   */
  readonly signal?: AbortSignal;
  /**
   * Circuit breaker: stop re-forking after this many CONSECUTIVE rounds in which EVERY member failed
   * (default 3). Without it, a systemic failure — a provider outage, an expired token, a broken tool —
   * makes members fail instantly, so the loop churns rounds at machine speed and burns the entire agent
   * budget to the 1000-round cap in seconds (observed: 1000 agents in 26s on an expired OAuth token). Once
   * K rounds in a row are all-failure, re-forking cannot help: stop and surface the error.
   */
  readonly circuitBreakerRounds?: number;
  /**
   * Failure ratio threshold in (0, 1] for the circuit breaker (default 0.5). A round trips the consecutive
   * failure counter when all members fail OR when failed/total exceeds this ratio.
   */
  readonly circuitBreakerFailureRatio?: number;
  /**
   * Clock in epoch milliseconds, compared with `deadlineMs`.
   *
   * @default Date.now
   */
  readonly now?: () => number;
  /**
   * Called with a stage name and details at each step (`society_scale`, `society_forked`,
   * `society_verify`, and the stop reasons).
   */
  readonly onProgress?: (stage: string, meta: Record<string, unknown>) => void;
}

/** The result of `runElasticSociety`. */
export interface ElasticSocietyResult {
  /** Whether a round's integrated deliverable passed `verify`. */
  readonly accepted: boolean;
  /**
   * The last verdict, or the loop's own inconclusive verdict when it stopped early. Absent when no
   * round reached verification.
   */
  readonly lastVerdict: ElasticVerdict | undefined;
  /** Rounds run. */
  readonly rounds: number;
  /**
   * The largest membership the society scaled to (peak fan-out): `min(members, maxMembers)` for the
   * round with the most members, where a round's members are its units or `minMembers`, whichever is
   * more. Members past it ran in later waves of the same round.
   */
  readonly peakMembers: number;
}

/** Run N async thunks with at most `limit` in flight; returns results in input order (failures captured per-item). */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const n = Math.max(1, Math.min(limit, items.length || 1));
  const workers = Array.from({ length: n }, async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      results[i] = await fn(items[i] as T, i);
    }
  });
  await Promise.all(workers);
  return results;
}

/**
 * Runs a fork-join society whose size follows the work: each round splits the task into independent
 * units, runs one member per unit in parallel, integrates the outputs, and verifies the result, until
 * the result passes or a limit stops it.
 *
 * Each round: `decomposeParallel` returns the units (an empty list becomes one whole-task unit, and a
 * throw is reported and treated as empty); a round with fewer units than `minMembers` repeats them, in
 * order, until `minMembers` members run; every member runs, at most `maxConcurrent` (≤ `maxMembers`)
 * at a time, so members past `maxMembers` run in later waves of the same round; a member that throws or
 * returns empty text counts as failed, never fatal; `collaborate` integrates every unit's result (a
 * throw is reported and ignored); then `verify` decides. A failed verdict's reason and observation
 * become the next round's feedback.
 *
 * The loop stops when `verify` passes, when `signal` aborts, when `deadlineMs` passes, after
 * `circuitBreakerRounds` consecutive rounds in which every member failed, or after 1000 rounds.
 *
 * @param options - The four callbacks and the limits.
 * @returns Whether the result was accepted, the last verdict, the rounds run and the peak membership.
 * @throws RangeError - When `minMembers` is set and is not a whole number of at least 1.
 * @throws Whatever `verify` throws; it is not caught.
 *
 * @example
 * ```ts
 * import { runElasticSociety } from "@omega/core";
 *
 * const result = await runElasticSociety({
 *   decomposeParallel: async () => packages.map((pkg) => ({ id: pkg, subtask: `Write notes for ${pkg}` })),
 *   solveMember: async (unit) => writeNotes(unit.subtask),
 *   collaborate: async (results) => { notes = results.map((r) => r.output).join("\n"); },
 *   verify: async () => ({ passed: notes.length > 0, reason: "no notes" }),
 *   maxMembers: 4
 * });
 * ```
 * Recipe 49 (`examples/cookbook/49-society-tree-and-elastic-workers`) runs an elastic society keyless.
 */
export async function runElasticSociety(options: ElasticSocietyOptions): Promise<ElasticSocietyResult> {
  if (societyRunStartsInsideTurn(options, options.runLimiter)) return runElasticSociety(inheritedElasticOptions(options)); const now = options.now ?? (() => Date.now());
  const maxMembers = Math.max(1, options.maxMembers ?? 8);
  const maxConcurrent = Math.max(1, Math.min(options.maxConcurrent ?? maxMembers, maxMembers)); const runLimiter = options.runLimiter ?? createLocalSocietyRunLimiter(maxConcurrent);
  const circuitBreakerRounds = Math.max(1, options.circuitBreakerRounds ?? 3);
  const circuitBreakerFailureRatio = options.circuitBreakerFailureRatio ?? 0.5;
  if (!Number.isFinite(circuitBreakerFailureRatio) || circuitBreakerFailureRatio <= 0 || circuitBreakerFailureRatio > 1) {
    throw new RangeError(`circuitBreakerFailureRatio must be a finite number in (0, 1], got ${String(options.circuitBreakerFailureRatio)}.`);
  }
  const minMembers = options.minMembers ?? 1;
  if (!Number.isSafeInteger(minMembers) || minMembers < 1) {
    throw new RangeError(`minMembers must be a whole number of at least 1, got ${String(options.minMembers)}.`);
  }
  const report = options.onProgress ?? (() => {});

  let accepted = false;
  let lastVerdict: ElasticVerdict | undefined;
  let feedback: string | undefined;
  let rounds = 0;
  let peakMembers = 0;
  let consecutiveAllFailedRounds = 0;

  const stopIfAborted = (roundsRun: number): boolean => {
    if (options.signal?.aborted !== true) return false;
    report("elastic_aborted", { roundsRun });
    lastVerdict = { passed: false, inconclusive: true, reason: "elastic society aborted by the caller" };
    rounds = roundsRun;
    return true;
  };

  for (let round = 1; !accepted; round += 1) {
    if (stopIfAborted(round - 1)) break;
    if (options.deadlineMs !== undefined && now() > options.deadlineMs) {
      report("elastic_budget_exhausted", { roundsRun: round - 1 });
      break;
    }
    if (round > 1000) break; // absolute safety cap

    // DECOMPOSE → the elastic signal: how many independent units of work exist right now.
    let units: readonly ParallelUnit[] = [];
    try {
      units = await options.decomposeParallel(feedback, round);
    } catch (e) {
      report("elastic_decompose_error", { round, error: e instanceof Error ? e.message : String(e) });
    }
    if (stopIfAborted(round)) break;
    if (units.length === 0) units = [{ id: "whole", subtask: "Complete the entire task end-to-end." }];

    // SCALE membership to the work (capped). More independent units → more members; integrate → fewer.
    // `minMembers` is the floor: a round with fewer units repeats them in order, each repeat an independent
    // attempt, so the join can keep the best (best-of-N). The cap bounds how many run AT ONCE, not how many
    // run: members past it wait for a free member (later waves of this round) instead of being dropped.
    const replicate = units.length < minMembers;
    const memberRuns = replicate
      ? Array.from({ length: minMembers }, (_, index) => ({
        unit: units[index % units.length]!,
        attempt: Math.floor(index / units.length) + 1,
        attempts: Math.floor(minMembers / units.length) + (index % units.length < minMembers % units.length ? 1 : 0),
      }))
      : units.map((unit) => ({ unit, attempt: 1, attempts: 1 }));
    const members = Math.min(memberRuns.length, maxMembers);
    peakMembers = Math.max(peakMembers, members);
    const waves = Math.ceil(memberRuns.length / maxConcurrent); // the in-flight bound sets how deep the round runs
    report("society_scale", {
      round, requested: units.length, members, waves, maxMembers, maxConcurrent,
      ...(replicate ? { minMembers, memberRuns: memberRuns.length } : {}),
    });

    // FORK — solve units in PARALLEL (bounded concurrency), each isolated; a member failure is captured, not fatal.
    const roundController = new AbortController();
    let roundDeadlineExpired = false;
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    const onOuterAbort = () => {
      if (!roundController.signal.aborted) {
        roundController.abort(options.signal?.reason ?? new Error("aborted"));
      }
    };
    if (options.signal?.aborted === true) {
      onOuterAbort();
    } else if (options.signal) {
      options.signal.addEventListener("abort", onOuterAbort, { once: true });
    }
    if (options.deadlineMs !== undefined) {
      const remainingMs = options.deadlineMs - now();
      if (remainingMs <= 0) {
        roundDeadlineExpired = true;
        if (!roundController.signal.aborted) {
          roundController.abort(new Error("deadline"));
        }
      } else {
        deadlineTimer = setTimeout(() => {
          roundDeadlineExpired = true;
          if (!roundController.signal.aborted) {
            roundController.abort(new Error("deadline"));
          }
        }, remainingMs);
      }
    }

    const raceWithRoundSignal = <T>(
      promise: Promise<T>,
    ): Promise<
      | { ok: true; value: T }
      | { ok: false; aborted: true; reason: "deadline" | "aborted" }
      | { ok: false; aborted: false; error: unknown }
    > =>
      new Promise((resolve) => {
        let settled = false;
        const finishAborted = () => {
          queueMicrotask(() => {
            if (settled) return;
            settled = true;
            promise.catch(() => {});
            resolve({ ok: false, aborted: true, reason: roundDeadlineExpired ? "deadline" : "aborted" });
          });
        };
        promise.then(
          (value) => {
            if (settled) return;
            settled = true;
            roundController.signal.removeEventListener("abort", finishAborted);
            resolve({ ok: true, value });
          },
          (error) => {
            if (settled) return;
            settled = true;
            roundController.signal.removeEventListener("abort", finishAborted);
            resolve({ ok: false, aborted: false, error });
          },
        );
        if (roundController.signal.aborted) {
          finishAborted();
        } else {
          roundController.signal.addEventListener("abort", finishAborted, { once: true });
        }
      });

    let results: MemberResult[]; const takeTurnBack = giveBackSocietyRunTurn(runLimiter); // in a member's work on this limiter: its members need that turn
    try {
      results = (await mapWithConcurrency(memberRuns, maxConcurrent, async (run, index): Promise<MemberResult | undefined> => {
        // Queued attempts are not failed or successful executions: retain only work actually started.
        if (options.signal?.aborted === true || roundController.signal.aborted || options.blockReason?.() !== undefined) return undefined;
        if (options.deadlineMs !== undefined && now() > options.deadlineMs) {
          roundDeadlineExpired = true;
          if (!roundController.signal.aborted) {
            roundController.abort(new Error("deadline"));
          }
          return undefined;
        }
        const attempt = replicate ? { attempt: run.attempt } : {};
        let memberPromise: Promise<string>; let refused = true; // until it starts: a member canceled while it waits, or whose turn came after the run stopped admitting members, never ran
        try {
          memberPromise = runLimiter.run(() => { if (options.blockReason?.() !== undefined) return Promise.resolve(""); refused = false; return Promise.resolve(
            options.solveMember(run.unit, {
              index,
              total: memberRuns.length,
              round,
              attempt: run.attempt,
              attempts: run.attempts,
              signal: roundController.signal,
            }),
          ); }, roundController.signal, options.blockReason);
        } catch (e) {
          return { unit: run.unit, output: "", error: e instanceof Error ? e.message : String(e), ...attempt };
        }
        const outcome = await raceWithRoundSignal(memberPromise); if (refused) return undefined;
        if (outcome.ok) {
          return { unit: run.unit, output: outcome.value, ...attempt };
        }
        if (outcome.aborted) {
          return { unit: run.unit, output: "", error: outcome.reason, ...attempt };
        }
        return {
          unit: run.unit,
          output: "",
          error: outcome.error instanceof Error ? outcome.error.message : String(outcome.error),
          ...attempt,
        };
      })).filter((result): result is MemberResult => result !== undefined);
    } finally {
      if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
      options.signal?.removeEventListener("abort", onOuterAbort); await takeTurnBack().catch(() => undefined);
    }
    // DEFECT B: a member that returns EMPTY without throwing is not a success. Counting it as one let a
    // single non-throwing empty member reset the breaker every round, permanently disarming it.
    const failedResults = results.filter((r) => r.error !== undefined || r.output.trim().length === 0);
    report("society_forked", { round, solved: results.length - failedResults.length, failed: failedResults.length });
    if (stopIfAborted(round)) break;

    // DEFECT B: the deadline used to be checked ONLY at the top of a round, so a long FORK ran to
    // completion and then started another round past the deadline. Check it here too.
    if (roundDeadlineExpired || (options.deadlineMs !== undefined && now() > options.deadlineMs)) {
      report("elastic_budget_exhausted", { roundsRun: round });
      rounds = round;
      lastVerdict = {
        passed: false,
        inconclusive: true,
        reason: "elastic society stopped at its wall-clock deadline after the fork",
      };
      break;
    }

    // CIRCUIT BREAKER — every member failed or the failure ratio exceeded circuitBreakerFailureRatio.
    // Stop before churning the whole agent budget at machine speed.
    const failureRatio = results.length > 0 ? failedResults.length / results.length : 0;
    const roundBreachedBreaker =
      results.length > 0 &&
      (failedResults.length === results.length || failureRatio > circuitBreakerFailureRatio);
    if (roundBreachedBreaker) {
      consecutiveAllFailedRounds += 1;
      if (consecutiveAllFailedRounds >= circuitBreakerRounds) {
        const sampleError = failedResults[0]?.error ?? "unknown error";
        const allFailed = failedResults.length === results.length;
        report("elastic_circuit_break", {
          round,
          consecutiveAllFailedRounds,
          failureRatio,
          failed: failedResults.length,
          total: results.length,
          sampleError,
        });
        lastVerdict = {
          passed: false,
          inconclusive: true,
          reason: allFailed
            ? `elastic society stopped after ${consecutiveAllFailedRounds} consecutive rounds where every member failed`
            : `elastic society stopped after ${consecutiveAllFailedRounds} consecutive rounds with failure ratio ${failureRatio.toFixed(2)} exceeding ${circuitBreakerFailureRatio}`,
          observed: sampleError,
        };
        rounds = round;
        break;
      }
    } else {
      consecutiveAllFailedRounds = 0;
    }

    // JOIN — come back and collaborate: integrate the parallel outputs into the unified deliverable.
    try {
      await options.collaborate(results, feedback, round);
    } catch (e) {
      report("elastic_collaborate_error", { round, error: e instanceof Error ? e.message : String(e) });
    }

    if (stopIfAborted(round)) break;

    // VERIFY the integrated result.
    lastVerdict = await options.verify();
    rounds = round;
    if (stopIfAborted(round)) break;
    report("society_verify", { round, passed: lastVerdict.passed, members });
    if (stopIfAborted(round)) break;
    if (lastVerdict.passed) { accepted = true; break; }
    // …and again after JOIN + VERIFY, so a slow integration cannot buy another whole round.
    if (options.deadlineMs !== undefined && now() > options.deadlineMs) {
      report("elastic_budget_exhausted", { roundsRun: round });
      break;
    }
    feedback = `${lastVerdict.reason ?? "verification failed"}\nObserved:\n${lastVerdict.observed ?? "(none)"}`;
  }

  return { accepted, lastVerdict, rounds, peakMembers };
}

/** The run-wide member limit (society-run-limiter.ts), declared here so the cited lines above keep their numbers. */
export interface ElasticSocietyOptions {
  /**
   * The run's limit on members working at once (`createSocietyRunLimiter`), shared with every society its members
   * start. Absent, the society makes its own of `maxConcurrent`, which a society its member starts does not share;
   * started from inside a member's work on a run-wide limiter, it takes that limiter.
   */
  readonly runLimiter?: SocietyRunLimiter;
  /** Why the run admits no further member, if it does not: a member not yet started then does not start. */
  readonly blockReason?: () => string | undefined;
}

/** An elastic society started from inside a member's work: it takes that member's run's limiter and admission. */
function inheritedElasticOptions(options: ElasticSocietyOptions): ElasticSocietyOptions {
  const limiter = options.runLimiter ?? currentSocietyRunLimiter();
  const parentAdmission = currentSocietyRunAdmission();
  return nestedSocietyRunOptions({
    ...options,
    ...(limiter !== undefined ? { runLimiter: limiter } : {}),
    ...(parentAdmission !== undefined ? { blockReason: () => parentAdmission() ?? options.blockReason?.() } : {}),
  });
}

// Imports for the run-wide member limit, at the end so the lines above do not move.
import {
  createLocalSocietyRunLimiter,
  currentSocietyRunAdmission,
  currentSocietyRunLimiter,
  giveBackSocietyRunTurn,
  nestedSocietyRunOptions,
  societyRunStartsInsideTurn,
  type SocietyRunLimiter,
} from "./society-run-limiter.js";
