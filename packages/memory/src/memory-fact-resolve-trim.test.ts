// trimming a resolved-facts section group by group to fit a token budget (synthetic data only).
import { describe, expect, it } from "vitest";

import * as factResolve from "./memory-fact-resolve.js";
import type { MemoryRecord } from "./types.js";

function makeRecord(id: string, content: string, seq: number): MemoryRecord {
  const ts = "2026-11-30T12:00:00.000Z";
  return { id, scope: "user", ownerId: "u1", kind: "semantic", content, tags: [], importance: 0.5, createdAt: ts, updatedAt: ts, metadata: { ingestSeq: seq } };
}

const RECORDS = [
  makeRecord("r1", "Station Birch is located in Old Quarter 2.", 1),
  makeRecord("r2", "Station Alder was located in Old Quarter 1.", 2),
  makeRecord("r3", "Station Cedar is located in Old Quarter 3.", 3),
  makeRecord("r4", "Station Alder is located in New Harbor 1.", 4),
  makeRecord("r5", "Station Alder opened in 2019.", 5)
];

const CLAIMS = [
  { recordId: "r1", subject: "Station Birch", attribute: "location", value: "Old Quarter 2" },
  { recordId: "r2", subject: "Station Alder", attribute: "location", value: "Old Quarter 1" },
  { recordId: "r3", subject: "Station Cedar", attribute: "location", value: "Old Quarter 3" },
  { recordId: "r4", subject: "Station Alder", attribute: "location", value: "New Harbor 1" },
  { recordId: "r5", subject: "Station Alder", attribute: "opening year", value: "2019" }
];

const QUESTION = "Where is Station Alder located?";

function resolved() {
  const result = factResolve.resolveExtractedFactClaims({ query: QUESTION, records: RECORDS, claims: CLAIMS });
  expect(result).toBeDefined();
  return result!;
}

describe("trimResolvedFacts", () => {
  it("returns the section as given, with no group dropped, when it fits", () => {
    const section = resolved();
    const trimmed = factResolve.trimResolvedFacts({ query: QUESTION, records: RECORDS, resolved: section, fits: () => true });
    expect(trimmed).toEqual({ resolved: section, dropped: 0 });
  });

  it("drops other subjects' groups first and keeps the question subject's current group last, with its line as rendered untrimmed", () => {
    const section = resolved();
    expect(section.groups).toHaveLength(4);
    const lines = section.text.split("\n");
    const alderLocation = lines.find((line) => line.startsWith("- Station Alder | location"))!;
    expect(alderLocation).toContain("current: New Harbor 1 (newest; [mem:r4], seq=4)");

    const keepTwo = factResolve.trimResolvedFacts({ query: QUESTION, records: RECORDS, resolved: section, fits: (candidate) => candidate.groups.length <= 2 });
    expect(keepTwo?.dropped).toBe(2);
    expect(keepTwo?.resolved.groups.map((group) => `${group.subject}|${group.attribute}`)).toEqual(["Station Alder|location", "Station Alder|opening year"]);
    expect(keepTwo?.resolved.text.split("\n")).toEqual(lines.filter((line, index) => index === 0 || line.startsWith("- Station Alder")));

    const keepOne = factResolve.trimResolvedFacts({ query: QUESTION, records: RECORDS, resolved: section, fits: (candidate) => candidate.text.length <= lines[0]!.length + 1 + alderLocation.length });
    expect(keepOne?.dropped).toBe(3);
    expect(keepOne?.resolved.text).toBe(`${lines[0]}\n${alderLocation}`);
    expect(keepOne?.resolved.citedRecordIds).toEqual(["r4", "r2"]);
  });

  it("returns undefined when not even one group fits", () => {
    expect(factResolve.trimResolvedFacts({ query: QUESTION, records: RECORDS, resolved: resolved(), fits: () => false })).toBeUndefined();
  });

  it("keeps a current-intent multi-valued group for the question subject at rank 0 ahead of a conflicting group", () => {
    const records: MemoryRecord[] = [
      { ...makeRecord("m1", "Kestrel Guild members are Ilsa and Brann.", 1), metadata: { ingestSeq: 1, source: { sourceUri: "doc://roster" } } },
      { ...makeRecord("m2", "Kestrel Guild members are Ilsa and Corvo.", 2), metadata: { ingestSeq: 2, source: { sourceUri: "chat://thread" } } },
      { ...makeRecord("m3", "Kestrel Guild halls are Rook and Sable.", 3), metadata: { ingestSeq: 3, source: { sourceUri: "doc://roster" } } }
    ];
    const claims = [
      { recordId: "m1", subject: "Kestrel Guild", attribute: "member", value: "Ilsa" },
      { recordId: "m1", subject: "Kestrel Guild", attribute: "member", value: "Brann" },
      { recordId: "m2", subject: "Kestrel Guild", attribute: "member", value: "Ilsa" },
      { recordId: "m2", subject: "Kestrel Guild", attribute: "member", value: "Corvo" },
      { recordId: "m3", subject: "Kestrel Guild", attribute: "hall", value: "Rook" },
      { recordId: "m3", subject: "Kestrel Guild", attribute: "hall", value: "Sable" }
    ];
    // Query names "members" so the conflicting member group sorts at index 0 ahead of the current multi-valued hall group at index 1.
    const query = "Tell me about Kestrel Guild members.";
    const section = factResolve.resolveExtractedFactClaims({ query, records, claims });
    expect(section).toBeDefined();
    expect(section!.groups.map((group) => `${group.subject}|${group.attribute}`)).toEqual(["Kestrel Guild|member", "Kestrel Guild|hall"]);
    const trimmed = factResolve.trimResolvedFacts({ query, records, resolved: section!, fits: (candidate) => candidate.groups.length <= 1 });
    expect(trimmed?.dropped).toBe(1);
    expect(trimmed?.resolved.groups.map((group) => `${group.subject}|${group.attribute}`)).toEqual(["Kestrel Guild|hall"]);
    expect(trimmed?.resolved.groups[0]?.contested).toBe(false);
    expect(trimmed?.resolved.groups[0]?.currentValues?.map((c) => c.value)).toEqual(["Sable", "Rook"]);
  });
});
