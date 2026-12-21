/**
 * The run-wide member limiter on its own: turns are given first in, first out across every branch; every turn comes
 * back whether the work returns, throws (also synchronously) or is canceled while it waits; a member that starts a
 * society gives its turn back while that society runs and takes one again in order; and a member that does not wait
 * for the society it started holds nothing once its work has ended.
 */
import { describe, expect, it } from "vitest";
import {
  createLocalSocietyRunLimiter,
  createSocietyRunLimiter,
  currentSocietyRunAdmission,
  currentSocietyRunLimiter,
  giveBackSocietyRunTurn,
  societyRunStartsInsideTurn,
  societyRunTurnHeld,
  withoutSocietyRunTurn,
} from "./society-run-limiter.js";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const tick = () => new Promise((resolve) => setImmediate(resolve));

describe("createSocietyRunLimiter", () => {
  it("takes any positive whole number or Infinity, and refuses anything else", () => {
    for (const size of [1, 32, 10_000, Number.POSITIVE_INFINITY])
      expect(createSocietyRunLimiter(size).size).toBe(size);
    for (const size of [0, -1, 1.5, Number.NaN])
      expect(() => createSocietyRunLimiter(size)).toThrow(RangeError);
  });

  it("gives turns first in, first out across branches, so a deep branch cannot keep a sibling waiting", async () => {
    const limiter = createSocietyRunLimiter(1);
    const order: string[] = [];
    const step = (name: string, then?: () => Promise<void>) =>
      limiter.run(async () => {
        order.push(name);
        await tick();
        await then?.();
      });
    // Branch A keeps asking for more as soon as each of its members works; branch B asks once, early.
    const a = step("a1", () => {
      void step("a3");
      return Promise.resolve();
    });
    const a2 = step("a2", () => {
      void step("a4");
      return Promise.resolve();
    });
    const b = step("b1");
    await Promise.all([a, a2, b]);
    while (limiter.active() > 0 || limiter.waiting() > 0) await tick();
    expect(order).toEqual(["a1", "a2", "b1", "a3", "a4"]);
  });

  it("gives the turn back when the work returns, throws, or throws before returning a promise", async () => {
    const limiter = createSocietyRunLimiter(2);
    await limiter.run(async () => "ok");
    await expect(
      limiter.run(async () => {
        throw new Error("member failed");
      }),
    ).rejects.toThrow("member failed");
    await expect(
      limiter.run(() => {
        throw new Error("sync");
      }),
    ).rejects.toThrow("sync");
    expect(limiter.active()).toBe(0);
    expect(limiter.waiting()).toBe(0);
  });

  it("drops a waiter canceled while it waits, without running it or holding a turn", async () => {
    const limiter = createSocietyRunLimiter(1);
    let release!: () => void;
    const holder = limiter.run(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const controller = new AbortController();
    let ran = false;
    const waiter = limiter.run(async () => {
      ran = true;
    }, controller.signal);
    expect(limiter.waiting()).toBe(1);
    controller.abort(new Error("canceled"));
    await expect(waiter).rejects.toThrow("canceled");
    expect(limiter.waiting()).toBe(0);
    release();
    await holder;
    expect(ran).toBe(false);
    expect(limiter.active()).toBe(0);
    await expect(limiter.run(async () => "x", controller.signal)).rejects.toThrow("canceled");
    expect(limiter.active()).toBe(0);
  });

  it("a member that starts a society gives its turn back while it runs and takes one again in order (no deadlock at 1)", async () => {
    const limiter = createSocietyRunLimiter(1);
    const order: string[] = [];
    await limiter.run(async () => {
      expect(societyRunTurnHeld()).toBe(true);
      expect(currentSocietyRunLimiter()).toBe(limiter);
      order.push("parent works");
      await withoutSocietyRunTurn(async () => {
        expect(societyRunTurnHeld()).toBe(false);
        expect(limiter.active()).toBe(0);
        await Promise.all(
          [1, 2].map((n) =>
            limiter.run(async () => {
              order.push(`child ${n}`);
              await sleep(2);
            }),
          ),
        );
      });
      expect(societyRunTurnHeld()).toBe(true);
      expect(limiter.active()).toBe(1);
      order.push("parent resumes");
    });
    expect(order).toEqual(["parent works", "child 1", "child 2", "parent resumes"]);
    expect(limiter.active()).toBe(0);
  });

  it("a member that does not wait for the society it started holds nothing once its own work has ended", async () => {
    const limiter = createSocietyRunLimiter(1);
    let finishChild!: () => void;
    let detached!: Promise<void>;
    await limiter.run(async () => {
      detached = withoutSocietyRunTurn(
        () =>
          new Promise<void>((resolve) => {
            finishChild = resolve;
          }),
      );
    });
    expect(limiter.active()).toBe(0);
    finishChild();
    await detached;
    await tick();
    expect(limiter.active()).toBe(0);
    expect(limiter.waiting()).toBe(0);
  });

  it("a member canceled while it waits to take its turn back holds nothing", async () => {
    const limiter = createSocietyRunLimiter(1);
    const controller = new AbortController();
    let other!: () => void;
    const parent = limiter.run(async () => {
      await withoutSocietyRunTurn(async () => {
        void limiter.run(
          () =>
            new Promise<void>((resolve) => {
              other = resolve;
            }),
        );
        await tick();
        controller.abort(new Error("canceled"));
      });
    }, controller.signal);
    await expect(parent).rejects.toThrow("canceled");
    other();
    await tick();
    expect(limiter.active()).toBe(0);
    expect(limiter.waiting()).toBe(0);
  });

  /** Starts society A in the running member's work and returns once A's members are done and its re-take waits. */
  async function societyWaitingToTakeItsTurnBack(
    limiter: ReturnType<typeof createSocietyRunLimiter>,
  ) {
    let releaseOther!: () => void;
    const a = withoutSocietyRunTurn(async () => {
      // Another member of the run takes the free turn, so A's re-take has to queue behind it.
      void limiter.run(
        () =>
          new Promise<void>((resolve) => {
            releaseOther = resolve;
          }),
      );
    });
    while (limiter.waiting() === 0) await tick();
    return { a, releaseOther };
  }

  it("a society started while the member waits to take its turn back gives back too, so nothing stalls at 1", async () => {
    const limiter = createSocietyRunLimiter(1);
    let peak = 0;
    const member = limiter.run(async () => {
      const { a, releaseOther } = await societyWaitingToTakeItsTurnBack(limiter);
      // Society B starts in that window; its member queues behind A's re-take.
      const b = withoutSocietyRunTurn(() =>
        limiter.run(async () => {
          peak = Math.max(peak, limiter.active());
          await tick();
        }),
      );
      releaseOther();
      await Promise.all([a, b]);
      expect(societyRunTurnHeld()).toBe(true);
      expect(limiter.active()).toBe(1);
    });
    const outcome = await Promise.race([
      member.then(() => "finished"),
      sleep(1_000).then(() => "stalled: B's member never got a turn"),
    ]);
    expect(outcome).toBe("finished");
    expect(peak).toBe(1);
    expect(limiter.active()).toBe(0);
    expect(limiter.waiting()).toBe(0);
  });

  it("a society entered while the member waits to take its turn back takes the run's limit and admission", async () => {
    const limiter = createSocietyRunLimiter(1);
    await limiter.run(async () => {
      const { a, releaseOther } = await societyWaitingToTakeItsTurnBack(limiter);
      expect(societyRunStartsInsideTurn({}, undefined)).toBe(true);
      expect(currentSocietyRunLimiter()).toBe(limiter);
      releaseOther();
      await a;
      expect(societyRunTurnHeld()).toBe(true);
    });
    expect(limiter.active()).toBe(0);
  });

  it("a member canceled while one society waits to take its turn back and another still runs holds nothing", async () => {
    const limiter = createSocietyRunLimiter(1);
    const controller = new AbortController();
    let releaseOther!: () => void;
    const member = limiter.run(async () => {
      const waiting = await societyWaitingToTakeItsTurnBack(limiter);
      releaseOther = waiting.releaseOther;
      let finishB!: () => void;
      const b = withoutSocietyRunTurn(
        () =>
          new Promise<void>((resolve) => {
            finishB = resolve;
          }),
      );
      controller.abort(new Error("canceled"));
      await expect(waiting.a).rejects.toThrow("canceled");
      expect(limiter.waiting()).toBe(0);
      finishB();
      await b;
    }, controller.signal);
    await expect(member).rejects.toThrow("canceled");
    releaseOther();
    await tick();
    expect(limiter.active()).toBe(0);
    expect(limiter.waiting()).toBe(0);
  });

  it("carries the run's admission check to the societies a member starts", async () => {
    const limiter = createSocietyRunLimiter(Number.POSITIVE_INFINITY);
    let spent = false;
    await limiter.run(
      async () => {
        expect(currentSocietyRunAdmission()?.()).toBeUndefined();
        spent = true;
        expect(currentSocietyRunAdmission()?.()).toBe("cost:1");
      },
      undefined,
      () => (spent ? "cost:1" : undefined),
    );
    expect(currentSocietyRunAdmission()).toBeUndefined();
  });

  it("settles with the work itself: work that ended wins a race against a cancel that comes one step later", async () => {
    const limiter = createSocietyRunLimiter(1);
    const work = Promise.resolve("solved");
    const ran = limiter.run(() => work);
    expect(ran).toBe(work);
    // As elastic-society.ts races a finished member against its round's cancel: the member's result must win.
    const cancel = Promise.resolve().then(() => "canceled");
    expect(await Promise.race([ran, cancel])).toBe("solved");
    await tick();
    expect(limiter.active()).toBe(0);
  });

  it("a society's own limiter is not shared: a society its member starts keeps its own width, and the member its turn", async () => {
    const limiter = createLocalSocietyRunLimiter(1);
    await limiter.run(async () => {
      expect(currentSocietyRunLimiter()).toBeUndefined();
      expect(societyRunStartsInsideTurn({}, undefined)).toBe(true); // the run's admission still reaches it
      // The society it starts runs on a limiter of its own, so the member keeps its turn while it runs.
      const resume = giveBackSocietyRunTurn(createLocalSocietyRunLimiter(8));
      expect(societyRunTurnHeld()).toBe(true);
      expect(limiter.active()).toBe(1);
      await resume();
    });
    expect(limiter.active()).toBe(0);
  });
});
