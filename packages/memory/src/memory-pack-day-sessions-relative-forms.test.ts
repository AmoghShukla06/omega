import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { buildContextPack, renderContextPack, type ContextPackOptions } from "./stores/memory.js";
import { withSourceTimeEnvelope } from "./temporal/source-time-envelope.js";
import type { MemoryRecord, MemorySearchResult } from "./types.js";

// two opt-in context-pack options, both off by default.
//   sessionGroupFallback: "utc-day"  — with session-grouped rendering, records that carry a source time but no
//                                      source session position are grouped by the UTC day of that time.
//   relativeTimeForms: "extended"    — the [dates: ...] note also resolves today, tonight, yesterday evening,
//                                      "on <weekday>" and "in N days/weeks", up to 6 forms per record.
// Synthetic fixtures only.

const sha = (text: string): string => createHash("sha256").update(text).digest("hex");

function row(
  record: Omit<MemoryRecord, "createdAt" | "updatedAt" | "tags"> & { tags?: string[] },
  score = 0.5,
): MemorySearchResult {
  return {
    record: {
      tags: [],
      createdAt: "2024-03-07T00:00:00.000Z",
      updatedAt: "2024-03-07T00:00:00.000Z",
      ...record,
    } as MemoryRecord,
    score,
    reason: "fixture",
  } as MemorySearchResult;
}

// Automatic-turn shaped records: a source time and a turn role, no source session position.
function dayTurn(
  id: string,
  content: string,
  role: "user" | "assistant",
  timestamp: string,
  ownerId = "u1",
): MemorySearchResult {
  return row({
    id,
    scope: "user",
    ownerId,
    agentId: "garden-agent",
    content,
    metadata: { runId: `run-${id}`, turnRole: role, source: { timestamp } },
  });
}

const dayRows: MemorySearchResult[] = [
  dayTurn("r3", "The basil sprouted this week.", "user", "2024-03-05T23:30:00.000Z"),
  dayTurn("r1", "I planted tomatoes in the garden.", "user", "2024-03-04T09:00:00.000Z"),
  row({ id: "r5", scope: "user", ownerId: "u1", content: "Prefers organic seeds.", metadata: {} }),
  dayTurn("r4", "Water it lightly.", "assistant", "2024-03-05T23:30:04.000Z"),
  dayTurn("r2", "Tomatoes like full sun.", "assistant", "2024-03-04T09:00:05.000Z"),
];

const relativeText =
  "I sent the draft today and the review is tonight. Yesterday evening I called Sam, on Monday I met Lee, the demo is in 3 days and the launch in two weeks. Last year was quiet.";
const capText =
  "Yesterday, tomorrow, last week, last month, last year, next week, next month and next year.";
// 2024-03-06 is a Wednesday.
const STAMP = "2024-03-06T10:00:00.000Z";
function stamped(id: string, content: string): MemorySearchResult {
  const base = row({
    id,
    scope: "user",
    ownerId: "u1",
    content,
    metadata: { source: { timestamp: STAMP } },
  });
  return { ...base, record: withSourceTimeEnvelope(base.record, { sourceTimeEnvelope: true }) };
}
const relativeRows = [stamped("t1", relativeText), stamped("t2", capText)];

function render(rows: readonly MemorySearchResult[], options: ContextPackOptions): string {
  return renderContextPack(buildContextPack([...rows], options));
}
function datesNote(rendered: string, id: string): string {
  const line = rendered.split("\n").find((text) => text.includes(`[mem:${id}]`)) ?? "";
  return line.includes(" [dates: ") ? line.slice(line.indexOf(" [dates: ")) : "";
}

describe('sessionGroupFallback: "utc-day"', () => {
  for (const evidence of [false, true]) {
    const arm = evidence ? "evidence" : "legacy";
    const grouped = {
      sessionGroupedContext: true,
      ...(evidence ? { answerFromRecalledEvidence: true } : {}),
    } as ContextPackOptions;

    it(`${arm}: groups timestamped turns without a source session by UTC day, oldest day first, turns in time order`, () => {
      const rendered = render(dayRows, {
        ...grouped,
        sessionGroupFallback: "utc-day",
      } as ContextPackOptions);
      const lines = rendered.split("\n");
      const at = (needle: string): number => lines.findIndex((line) => line.includes(needle));
      expect(at("Session 1 — 2024-03-04")).toBeGreaterThan(-1);
      expect(at("Session 2 — 2024-03-05")).toBeGreaterThan(at("Session 1 — 2024-03-04"));
      expect(at("User: I planted tomatoes")).toBeGreaterThan(at("Session 1 — 2024-03-04"));
      expect(at("Assistant: Tomatoes like full sun.")).toBeGreaterThan(
        at("User: I planted tomatoes"),
      );
      expect(at("Session 2 — 2024-03-05")).toBeGreaterThan(
        at("Assistant: Tomatoes like full sun."),
      );
      expect(at("User: The basil sprouted")).toBeGreaterThan(at("Session 2 — 2024-03-05"));
      expect(at("Assistant: Water it lightly.")).toBeGreaterThan(at("User: The basil sprouted"));
      expect(at("Other memories:")).toBeGreaterThan(at("Assistant: Water it lightly."));
      expect(at("Prefers organic seeds.")).toBeGreaterThan(at("Other memories:"));
    });

    it(`${arm}: a producer-written session position keeps its own session; two owners on one day stay apart`, () => {
      const positioned = row({
        id: "p1",
        scope: "user",
        ownerId: "u1",
        agentId: "garden-agent",
        content: "Positioned turn.",
        metadata: {
          source: {
            conversationId: "c1",
            sessionId: "s1",
            turnIndex: 0,
            role: "user",
            timestamp: "2024-03-04T08:00:00.000Z",
          },
        },
      });
      const other = dayTurn(
        "o1",
        "Another owner on the same day.",
        "user",
        "2024-03-04T10:00:00.000Z",
        "u2",
      );
      const rendered = render([...dayRows, positioned, other], {
        ...grouped,
        sessionGroupFallback: "utc-day",
      } as ContextPackOptions);
      // A day session's date is the day itself (00:00 UTC), so it sorts before a positioned session later that day.
      const headers = rendered.split("\n").filter((line) => line.startsWith("Session "));
      expect(headers).toEqual([
        "Session 1 — 2024-03-04",
        "Session 2 — 2024-03-04",
        "Session 3 — 2024-03-04T08:00:00.000Z",
        "Session 4 — 2024-03-05",
      ]);
    });

    it(`${arm}: the fallback pack is its own context version`, () => {
      const off = buildContextPack([...dayRows], grouped);
      const on = buildContextPack([...dayRows], {
        ...grouped,
        sessionGroupFallback: "utc-day",
      } as ContextPackOptions);
      expect(on.version.id).not.toBe(off.version.id);
      expect((on as unknown as Record<string, unknown>).sessionGroupFallback).toBe("utc-day");
    });

    it(`${arm}: absent, other values, inherited or an accessor render no day sessions`, () => {
      const off = render(dayRows, grouped);
      expect(off).not.toContain("Session ");
      const inherited = Object.assign(
        Object.create({ sessionGroupFallback: "utc-day" }),
        grouped,
      ) as ContextPackOptions;
      const accessor = Object.defineProperty({ ...grouped }, "sessionGroupFallback", {
        enumerable: true,
        get: () => "utc-day",
      }) as ContextPackOptions;
      for (const options of [
        { ...grouped, sessionGroupFallback: "day" },
        { ...grouped, sessionGroupFallback: true },
        inherited,
        accessor,
      ] as ContextPackOptions[]) {
        expect(render(dayRows, options)).toBe(off);
      }
    });
  }

  it("needs session-grouped rendering: without it the option renders the pack as without it", () => {
    for (const evidence of [false, true]) {
      const base = evidence ? { answerFromRecalledEvidence: true } : {};
      expect(
        render(dayRows, { ...base, sessionGroupFallback: "utc-day" } as ContextPackOptions),
      ).toBe(render(dayRows, base as ContextPackOptions));
    }
  });
});

describe('relativeTimeForms: "extended"', () => {
  for (const evidence of [false, true]) {
    const arm = evidence ? "evidence" : "legacy";
    const base = (evidence ? { answerFromRecalledEvidence: true } : {}) as ContextPackOptions;

    it(`${arm}: resolves today, tonight, yesterday evening, on <weekday> and in N days/weeks against the record's own time`, () => {
      const note = datesNote(
        render(relativeRows, { ...base, relativeTimeForms: "extended" } as ContextPackOptions),
        "t1",
      );
      expect(note).toBe(
        ' [dates: "today" = 6 March 2024; "tonight" = 6 March 2024; "Yesterday evening" = 5 March 2024; "on Monday" = 4 March 2024; "in 3 days" = 9 March 2024; "in two weeks" = 20 March 2024]',
      );
    });

    it(`${arm}: caps the note at 6 forms per record (3 without the option)`, () => {
      const on = datesNote(
        render(relativeRows, { ...base, relativeTimeForms: "extended" } as ContextPackOptions),
        "t2",
      );
      expect(on.split("; ")).toHaveLength(6);
      expect(datesNote(render(relativeRows, base), "t2").split("; ")).toHaveLength(3);
    });

    it(`${arm}: "on <weekday>" is the most recent such day strictly before the record's day`, () => {
      const rows = [stamped("w1", "We spoke on Wednesday and on Tuesday.")];
      expect(
        datesNote(
          render(rows, { ...base, relativeTimeForms: "extended" } as ContextPackOptions),
          "w1",
        ),
      ).toBe(' [dates: "on Wednesday" = 28 February 2024; "on Tuesday" = 5 March 2024]');
    });

    it(`${arm}: the extended pack is its own context version; absent, other values, inherited or an accessor keep the shipped note`, () => {
      const off = render(relativeRows, base);
      expect(datesNote(off, "t1")).toBe(' [dates: "Yesterday" = 5 March 2024; "Last year" = 2023]');
      const inherited = Object.assign(
        Object.create({ relativeTimeForms: "extended" }),
        base,
      ) as ContextPackOptions;
      const accessor = Object.defineProperty({ ...base }, "relativeTimeForms", {
        enumerable: true,
        get: () => "extended",
      }) as ContextPackOptions;
      for (const options of [
        { ...base, relativeTimeForms: "basic" },
        { ...base, relativeTimeForms: true },
        inherited,
        accessor,
      ] as ContextPackOptions[]) {
        expect(render(relativeRows, options)).toBe(off);
      }
      expect(
        buildContextPack([...relativeRows], {
          ...base,
          relativeTimeForms: "extended",
        } as ContextPackOptions).version.id,
      ).not.toBe(buildContextPack([...relativeRows], base).version.id);
    });
  }
});

describe("options off: rendered pack bytes match BASE", () => {
  // The hashes were taken at BASE (7bfb5857) over the same fixtures; they cover only the bytes these options can touch.
  const fixtures = [...dayRows, ...relativeRows];
  const arms: Record<string, ContextPackOptions> = {
    legacy: {},
    legacyGrouped: { sessionGroupedContext: true },
    evidence: { answerFromRecalledEvidence: true },
    evidenceGrouped: { answerFromRecalledEvidence: true, sessionGroupedContext: true },
    evidenceGroupedTimes: {
      answerFromRecalledEvidence: true,
      sessionGroupedContext: true,
      recordTimes: true,
    },
    budgetFirstGrouped: { sessionGroupedContext: true, budgetFirstRecall: true, tokenBudget: 400 },
  };
  const expected: Record<string, string> = {
    legacy: "4397407d5f5d0b8612e153bd5fca7dcd53106b80342a4043f6a51457ddb1dc13",
    legacyGrouped: "7a4fcf1023e8a6bcb299d6fd2259653b9c14b5e00ba0c0e36929266079288a72",
    evidence: "c937dc5f0bd24a49e49688d68397479b1c53339936cfedf9eac34cd9f635f7af",
    evidenceGrouped: "23a0d2f6e3dceb5cb52ca51b87a8d516bda8785395fd58777e9aeb6af7ee72ba",
    evidenceGroupedTimes: "0cf2f84a559520f5a94fa7c16ce8b1a510b01d55eafe71d6e69edced3ec38d22",
    budgetFirstGrouped: "43df553dab0ae1d13e9c6d769ab4690fc977cbd568c3e06d297a4d2521ae1b27",
  };
  for (const [name, options] of Object.entries(arms)) {
    it(`${name}: pack text and version id`, () => {
      const pack = buildContextPack([...fixtures], options);
      expect(
        sha(`${pack.version.id}\n${pack.totalEstimatedTokens}\n${renderContextPack(pack)}`),
      ).toBe(expected[name]);
    });
  }
});
