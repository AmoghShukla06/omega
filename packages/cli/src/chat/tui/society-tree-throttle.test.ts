import { describe, expect, it } from "vitest";
import type { SocietyTree } from "../../society/contract.js";
import { createSocietyTreeThrottle } from "./society-tree-throttle.js";

function tree(totalAgents: number): SocietyTree {
  return { nodes: new Map(), totalAgents, totalTools: 0, rootId: "root" };
}

function harness() {
  let clock = 0;
  const timers: Array<{ at: number; fn: () => void; cleared: boolean }> = [];
  const forwarded: number[] = [];
  const throttle = createSocietyTreeThrottle((t) => forwarded.push(t.totalAgents), {
    intervalMs: 120,
    now: () => clock,
    setTimer: (fn, ms) => {
      const handle = { at: clock + ms, fn, cleared: false };
      timers.push(handle);
      return handle;
    },
    clearTimer: (handle) => { (handle as { cleared: boolean }).cleared = true; },
  });
  const advance = (ms: number): void => {
    clock += ms;
    for (const timer of timers) {
      if (!timer.cleared && timer.at <= clock) {
        timer.cleared = true;
        timer.fn();
      }
    }
  };
  return { throttle, forwarded, advance };
}

describe("society tree throttle — rate-limited, never lossy", () => {
  it("forwards the first tree at once and the LATEST tree of a burst when the window closes", () => {
    const { throttle, forwarded, advance } = harness();
    throttle.push(tree(0)); // plan
    advance(2);
    throttle.push(tree(0)); // child plan
    throttle.push(tree(1)); // agent.start — the one the leading-edge throttle dropped (sweep flow f0016)
    expect(forwarded).toEqual([0]);
    advance(118);
    expect(forwarded).toEqual([0, 1]);
    // Nothing else arrives while the member works: the watch keeps the member it already has.
    advance(5_000);
    expect(forwarded).toEqual([0, 1]);
  });

  it("still caps the rate under a token flood", () => {
    const { throttle, forwarded, advance } = harness();
    for (let i = 0; i < 100; i += 1) {
      throttle.push(tree(i));
      advance(5);
    }
    advance(200);
    // 100 trees over 500 ms at a 120 ms cap: a handful forwarded, the last one included.
    expect(forwarded.length).toBeLessThanOrEqual(6);
    expect(forwarded.at(-1)).toBe(99);
  });

  it("cancel() drops the held tree, so a late flush never overwrites the settled tree", () => {
    const { throttle, forwarded, advance } = harness();
    throttle.push(tree(1));
    throttle.push(tree(2));
    throttle.cancel();
    advance(500);
    expect(forwarded).toEqual([1]);
  });

  it("snapshots a mutable fold only when it forwards", () => {
    const { throttle, forwarded, advance } = harness();
    let snapshots = 0;
    const fold = { snapshot: () => { snapshots += 1; return tree(7); } };
    throttle.push(fold);
    expect(snapshots).toBe(1);
    throttle.push(fold);
    expect(snapshots).toBe(1);
    advance(120);
    expect(snapshots).toBe(2);
    expect(forwarded).toEqual([7, 7]);
  });
});
