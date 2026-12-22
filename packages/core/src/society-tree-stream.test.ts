import { afterEach, describe, expect, it, vi } from "vitest";
import {
  SOCIETY_PROGRESS_COALESCE_WINDOW_MS,
  createSocietyProgressCoalescer,
} from "./society-tree.js";
import type { SocietyMemberEvent } from "./society-runtime.js";

const delta = (text: string): SocietyMemberEvent => ({
  kind: "member.delta",
  memberId: "member-1",
  subtaskId: "task-1",
  text,
});

describe("society tree progress stream", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("coalesces a 1,000-delta burst to one trailing event that keeps every chunk", () => {
    vi.useFakeTimers();
    const emitted: SocietyMemberEvent[] = [];
    const coalescer = createSocietyProgressCoalescer((event) => emitted.push(event));

    for (let index = 0; index < 1_000; index += 1) coalescer.push(delta(`delta-${index}`));
    expect(emitted).toEqual([]);

    vi.advanceTimersByTime(SOCIETY_PROGRESS_COALESCE_WINDOW_MS - 1);
    expect(emitted).toEqual([]);
    vi.advanceTimersByTime(1);
    const burst = delta(Array.from({ length: 1_000 }, (_, index) => `delta-${index}`).join(""));
    expect(emitted).toEqual([burst]);

    coalescer.push(delta("final"));
    coalescer.flush();
    expect(emitted).toEqual([burst, delta("final")]);
  });

  it("flushes the pending delta when the same member streams a different call", () => {
    const emitted: SocietyMemberEvent[] = [];
    const coalescer = createSocietyProgressCoalescer((event) => emitted.push(event));

    coalescer.push(delta("draft "));
    coalescer.push(delta("text"));
    coalescer.push({ ...delta("review"), callKind: "review" });
    coalescer.flush();

    expect(emitted).toEqual([delta("draft text"), { ...delta("review"), callKind: "review" }]);
  });

  it("flushes a short stream before the member completes", () => {
    const emitted: SocietyMemberEvent[] = [];
    const coalescer = createSocietyProgressCoalescer((event) => emitted.push(event));

    coalescer.push(delta("last"));
    coalescer.push({
      kind: "member.completed",
      memberId: "member-1",
      subtaskId: "task-1",
      ok: true,
      summary: "done",
    });

    expect(emitted).toEqual([
      delta("last"),
      {
        kind: "member.completed",
        memberId: "member-1",
        subtaskId: "task-1",
        ok: true,
        summary: "done",
      },
    ]);
  });

  it("keeps delivering after an observer throws, including the member's completion", () => {
    const seen: SocietyMemberEvent[] = [];
    const coalescer = createSocietyProgressCoalescer((event) => {
      seen.push(event);
      if (seen.length === 1) throw new Error("a board observer failed");
    });
    const completed: SocietyMemberEvent = {
      kind: "member.completed",
      memberId: "member-1",
      subtaskId: "task-1",
      ok: true,
      summary: "done",
    };

    coalescer.push(delta("first"));
    coalescer.flush();
    coalescer.push(delta("second"));
    coalescer.push(completed);
    expect(() => coalescer.flush()).not.toThrow();
    expect(seen).toEqual([delta("first"), delta("second"), completed]);
  });
});
