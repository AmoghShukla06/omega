import { ownField, regExpExec } from "./internal/own-fields.js";
import { isQuarantinedMemoryRecord } from "./memory-quarantine.js";
import { supersededMemoryIds } from "./memory-supersession.js";
import { readBitemporalEnvelope } from "./temporal/envelope.js";
import type { JsonObject, MemoryRecord } from "./types.js";

/** A normalized claim extracted from a memory record's metadata or plain-language content. */
export interface ExtractedPlainClaim {
  readonly subject: string;
  readonly relation: string;
  readonly key: string;
  readonly value: string;
  readonly explicitSupersession: boolean;
  readonly negatedValues: readonly string[];
}

/** A detected contradiction or plain-language supersession pair between two live records in the same tenancy. */
export interface PlainLanguageContradiction {
  readonly older: MemoryRecord;
  readonly newer: MemoryRecord;
  readonly subject: string;
  readonly kind: "supersession" | "contradiction";
  readonly explicitSupersession: boolean;
  readonly reason: string;
}

function normalizeWhitespace(text: string): string {
  return text.trim().replace(/\s+/g, " ");
}

/** Normalize record content for exact/normalized duplicate detection (case-insensitive, collapsed whitespace). */
export function normalizeMemoryDuplicateText(content: string): string {
  return normalizeWhitespace(content).toLowerCase();
}

function encodeKeyParts(parts: readonly string[]): string {
  return parts.map((part) => `${part.length}:${part}`).join("|");
}

/** Tenancy + scope + kind partition key for safe duplicate and contradiction comparison. */
export function memoryTenancyDuplicateKey(record: Pick<MemoryRecord, "scope" | "kind" | "orgId" | "workspaceId" | "ownerId" | "agentId" | "sessionId">): string {
  return encodeKeyParts([
    String(ownField(record, "scope") ?? ""),
    String(ownField(record, "kind") ?? ""),
    String(ownField(record, "orgId") ?? ""),
    String(ownField(record, "workspaceId") ?? ""),
    String(ownField(record, "ownerId") ?? ""),
    String(ownField(record, "agentId") ?? ""),
    String(ownField(record, "sessionId") ?? "")
  ]);
}

/** Tenancy partition key (across kinds) for contradiction comparison within one tenant boundary. */
export function memoryTenancyPartitionKey(record: Pick<MemoryRecord, "scope" | "orgId" | "workspaceId" | "ownerId" | "agentId" | "sessionId">): string {
  return encodeKeyParts([
    String(ownField(record, "scope") ?? ""),
    String(ownField(record, "orgId") ?? ""),
    String(ownField(record, "workspaceId") ?? ""),
    String(ownField(record, "ownerId") ?? ""),
    String(ownField(record, "agentId") ?? ""),
    String(ownField(record, "sessionId") ?? "")
  ]);
}

function memoryCrossSessionTenancyPartitionKey(
  record: Pick<MemoryRecord, "scope" | "orgId" | "workspaceId" | "ownerId" | "agentId">
): string {
  return encodeKeyParts([
    String(ownField(record, "scope") ?? ""),
    String(ownField(record, "orgId") ?? ""),
    String(ownField(record, "workspaceId") ?? ""),
    String(ownField(record, "ownerId") ?? ""),
    String(ownField(record, "agentId") ?? "")
  ]);
}

const EXACT_TEMPORAL_SUFFIXES = [
  " last week", " last month", " last year", " last night",
  " last friday", " last monday", " last tuesday", " last wednesday",
  " last thursday", " last saturday", " last sunday",
  " yesterday", " today", " recently", " now", " currently"
] as const;

const OPEN_TEMPORAL_MARKERS = [" since ", " as of ", " effective ", " starting "] as const;

const SINGLE_UPDATE_LABEL_PREFIX_RE = /^(?:update|correction|note)\s*:\s*/i;
const SINGLE_DATED_PREFIX_RE =
  /^(?:as of|effective|starting|beginning|since|from|on) (?:\d{4}-\d{2}-\d{2}|[a-z]{3,12} \d{1,2}(?:st|nd|rd|th)?(?:,? \d{4})?|\d{1,2} [a-z]{3,12}(?: \d{4})?|[a-z]{3,12} \d{4}|q[1-4] \d{4}|\d{4}),? /i;

function stripLeadingDatedPrefixes(normalized: string): string {
  let current = normalized;
  for (let i = 0; i < 4; i += 1) {
    const labelMatch = SINGLE_UPDATE_LABEL_PREFIX_RE.exec(current);
    if (labelMatch !== null) {
      current = current.slice(labelMatch[0].length).trimStart();
      continue;
    }
    const datedMatch = SINGLE_DATED_PREFIX_RE.exec(current);
    if (datedMatch !== null) {
      current = current.slice(datedMatch[0].length).trimStart();
      continue;
    }
    break;
  }
  return current;
}

function stripTemporalTail(normalized: string): string {
  const lower = normalized.toLowerCase();
  for (const suffix of EXACT_TEMPORAL_SUFFIXES) {
    if (lower.endsWith(suffix) && normalized.length > suffix.length) {
      return normalized.slice(0, -suffix.length).trimEnd();
    }
  }
  if (/ in \d{4}$/.test(lower)) {
    return normalized.slice(0, -8).trimEnd();
  }
  if (/ on \d{4}-\d{2}-\d{2}$/.test(lower)) {
    return normalized.slice(0, -14).trimEnd();
  }
  let cut = -1;
  for (const marker of OPEN_TEMPORAL_MARKERS) {
    const idx = lower.lastIndexOf(marker);
    if (idx > 0 && idx + marker.length < normalized.length && !/[;,.!?]/.test(normalized.slice(idx + marker.length))) {
      if (cut === -1 || idx > cut) cut = idx;
    }
  }
  if (cut > 0) return normalized.slice(0, cut).trimEnd();
  return normalized;
}

function cleanClaimValue(raw: string): string {
  const firstClause = raw.split(/[;.\n!?]/, 1)[0] ?? raw;
  const normalized = normalizeWhitespace(firstClause);
  const withoutTemporal = stripTemporalTail(normalized);
  return withoutTemporal.replace(/^["']|["']$/g, "").toLowerCase();
}

function normalizeClaimSubject(raw: string): string {
  return normalizeWhitespace(raw).replace(/^the\s+/i, "").toLowerCase();
}

interface PredicateFamilyRule {
  readonly relation: string;
  readonly pattern: RegExp;
  readonly supersedingVerbs?: ReadonlySet<string>;
}

const PREDICATE_RULES: readonly PredicateFamilyRule[] = [
  {
    relation: "location",
    pattern: /^([a-z][a-z0-9 _'’-]{1,80}?)\s+(lives in|live in|resides in|reside in|is based in|based in|located in|is located in|moved to|relocated to|is living in)\s+(.+)$/i,
    supersedingVerbs: new Set(["moved to", "relocated to"])
  },
  {
    relation: "workplace",
    pattern: /^([a-z][a-z0-9 _'’-]{1,80}?)\s+(works at|work at|works for|work for|is employed at|employed at|joined|moved to work at|switched to working at)\s+(.+)$/i,
    supersedingVerbs: new Set(["joined", "moved to work at", "switched to working at"])
  },
  {
    relation: "preference",
    pattern: /^([a-z][a-z0-9 _'’-]{1,80}?)\s+(prefers|prefer|uses|use|switched to|migrated to|defaults to|is set to|runs on)\s+(.+)$/i,
    supersedingVerbs: new Set(["switched to", "migrated to"])
  },
  {
    relation: "state",
    pattern: /^([a-z][a-z0-9 _'’-]{1,80}?)\s+(was changed to|has changed to|changed to|was updated to|has updated to|updated to|is now|are now|now is|is|are|became)\s+(.+)$/i,
    supersedingVerbs: new Set(["was changed to", "has changed to", "changed to", "was updated to", "has updated to", "updated to", "is now", "are now", "now is", "became"])
  }
];

const EXPLICIT_SUPERSESSION_CUE_RE =
  /\b(?:no longer|not\s+\w+\s+anymore|anymore|moved to|relocated to|switched from|switched to|migrated from|migrated to|changed from|changed to|updated from|updated to|is now|are now|as of\s+\S+|effective\s+\S+|replaced\b|instead of|formerly|used to)\b/i;

const NO_LONGER_CLAUSE_RE =
  /\bno longer (?:lives? in|resides? in|works? (?:at|for)|uses?|prefers?|runs? on|is|are) (.+)$/i;
const FROM_TO_VERB_CLAUSE_RE =
  /\b(?:moved|relocated|switched|migrated|changed) from /i;
const INSTEAD_OF_CLAUSE_RE = /\binstead of (.+)$/i;
const USED_TO_CLAUSE_RE =
  /\bused to (?:live in|reside in|work (?:at|for)|use|prefer) (.+)$/i;

function pushCleanedNegated(out: string[], raw: string): void {
  const cleaned = cleanClaimValue(raw);
  if (cleaned.length > 0 && !out.includes(cleaned)) {
    out.push(cleaned);
  }
}

function extractNegatedValues(text: string): string[] {
  const out: string[] = [];
  for (const rawClause of text.split(/[;,.!?]/)) {
    const clause = normalizeWhitespace(rawClause);
    if (clause.length === 0) continue;
    const noLonger = NO_LONGER_CLAUSE_RE.exec(clause);
    if (noLonger?.[1] !== undefined) pushCleanedNegated(out, noLonger[1]);
    const fromVerb = FROM_TO_VERB_CLAUSE_RE.exec(clause);
    if (fromVerb !== null) {
      const afterFrom = clause.slice(fromVerb.index + fromVerb[0].length);
      const toIdx = afterFrom.toLowerCase().indexOf(" to ");
      if (toIdx > 0 && toIdx + 4 < afterFrom.length) {
        pushCleanedNegated(out, afterFrom.slice(0, toIdx));
      }
    }
    const insteadOf = INSTEAD_OF_CLAUSE_RE.exec(clause);
    if (insteadOf?.[1] !== undefined) pushCleanedNegated(out, insteadOf[1]);
    const usedTo = USED_TO_CLAUSE_RE.exec(clause);
    if (usedTo?.[1] !== undefined) pushCleanedNegated(out, usedTo[1]);
  }
  return out;
}

/** Extract structured metadata or plain-language subject/relation/value claims from one record. */
export function extractPlainClaim(record: Pick<MemoryRecord, "content" | "metadata">): ExtractedPlainClaim | undefined {
  const meta = record.metadata;
  if (meta !== undefined) {
    const fact = ownField(meta, "fact");
    if (fact !== null && typeof fact === "object" && !Array.isArray(fact)) {
      const subject = ownField(fact as JsonObject, "subject");
      const relation = ownField(fact as JsonObject, "relation");
      const obj = ownField(fact as JsonObject, "object");
      if (typeof subject === "string" && typeof relation === "string" && typeof obj === "string") {
        const s = subject.trim().toLowerCase();
        const r = relation.trim().toLowerCase();
        const v = obj.trim().toLowerCase();
        if (s.length > 0 && r.length > 0 && v.length > 0) {
          return {
            subject: s,
            relation: r,
            key: `${s}::${r}`,
            value: v,
            explicitSupersession: EXPLICIT_SUPERSESSION_CUE_RE.test(record.content),
            negatedValues: extractNegatedValues(record.content)
          };
        }
      }
    }
    const subjectKey = ownField(meta, "subjectKey");
    if (typeof subjectKey === "string" && subjectKey.trim().length > 0) {
      const s = subjectKey.trim().toLowerCase();
      return {
        subject: s,
        relation: "subject",
        key: `subject::${s}`,
        value: record.content.trim().toLowerCase(),
        explicitSupersession: EXPLICIT_SUPERSESSION_CUE_RE.test(record.content),
        negatedValues: extractNegatedValues(record.content)
      };
    }
  }

  const trimmed = normalizeWhitespace(record.content).replace(/[.!?]+$/, "");
  if (trimmed.length === 0) {
    return undefined;
  }

  const prefixStripped = stripLeadingDatedPrefixes(trimmed).trim();
  const hasDatedPrefix = prefixStripped.length > 0 && prefixStripped !== trimmed;
  const candidate = prefixStripped.length > 0 ? prefixStripped : trimmed;

  // Handle "X moved/switched/migrated/changed/updated from OLD to NEW" cleanly (including dated prefixes).
  const fromPrefixMatch =
    /^([a-z][a-z0-9 _'’-]{1,80}?) (?:was |has )?(moved|relocated|switched|migrated|changed|updated) from /i.exec(candidate);
  const fromRest = fromPrefixMatch !== null ? candidate.slice(fromPrefixMatch[0].length) : "";
  const fromToIdx = fromPrefixMatch !== null ? fromRest.toLowerCase().indexOf(" to ") : -1;
  if (fromPrefixMatch !== null && fromToIdx > 0 && fromToIdx + 4 < fromRest.length) {
    const subject = normalizeClaimSubject(fromPrefixMatch[1]!);
    const verb = fromPrefixMatch[2]!.trim().toLowerCase();
    const oldVal = cleanClaimValue(fromRest.slice(0, fromToIdx));
    const newVal = cleanClaimValue(fromRest.slice(fromToIdx + 4));
    const relation =
      verb === "moved" || verb === "relocated"
        ? "location"
        : verb === "changed" || verb === "updated"
          ? "state"
          : "preference";
    const negated = extractNegatedValues(trimmed);
    if (oldVal.length > 0 && !negated.includes(oldVal)) {
      negated.unshift(oldVal);
    }
    return {
      subject,
      relation,
      key: `${subject}::${relation}`,
      value: newVal,
      explicitSupersession: true,
      negatedValues: negated
    };
  }

  const firstClause = candidate.split(/[;]/, 1)[0]?.trim() ?? candidate;
  const negatedValues = extractNegatedValues(trimmed);
  const hasCue = EXPLICIT_SUPERSESSION_CUE_RE.test(trimmed);

  for (const rule of PREDICATE_RULES) {
    const match = regExpExec(rule.pattern, firstClause);
    if (match === null) continue;
    const subject = match[1] ? normalizeClaimSubject(match[1]) : "";
    const verb = match[2]?.trim().toLowerCase();
    const rawObj = match[3];
    if (!subject || subject.length < 2 || !verb || !rawObj) continue;
    const value = cleanClaimValue(rawObj);
    if (value.length === 0) continue;
    const supersedingVerb = rule.supersedingVerbs?.has(verb) === true;
    return {
      subject,
      relation: rule.relation,
      key: `${subject}::${rule.relation}`,
      value,
      explicitSupersession: hasDatedPrefix || supersedingVerb || hasCue || negatedValues.length > 0,
      negatedValues
    };
  }

  return undefined;
}

function recordTimestampMs(record: MemoryRecord): number {
  const updated = Date.parse(record.updatedAt);
  if (Number.isFinite(updated)) return updated;
  const created = Date.parse(record.createdAt);
  return Number.isFinite(created) ? created : 0;
}

function isAlreadyResolvedOrSuperseded(record: MemoryRecord, supersededIds: ReadonlySet<string>): boolean {
  if (supersededIds.has(record.id)) return true;
  if (ownField(record.metadata ?? {}, "conflict_resolved") === true) return true;
  try {
    if (readBitemporalEnvelope(record.metadata)?.supersededBy !== undefined) return true;
  } catch {
    // ignore damaged envelope
  }
  return false;
}

/**
 * Detect plain-language contradictions and supersessions across live memory records within the same
 * tenancy boundary (e.g. "Alice lives in Paris." vs "Alice moved to Berlin last month; she no longer lives in Paris.").
 */
export function detectPlainLanguageContradictions(
  records: readonly MemoryRecord[],
  options: { readonly includeResolved?: boolean; readonly crossSession?: boolean } = {}
): readonly PlainLanguageContradiction[] {
  const includeResolved = options.includeResolved === true;
  const crossSession = options.crossSession === true;
  const byTenant = new Map<string, MemoryRecord[]>();
  for (const record of records) {
    if (isQuarantinedMemoryRecord(record)) continue;
    const key = crossSession ? memoryCrossSessionTenancyPartitionKey(record) : memoryTenancyPartitionKey(record);
    const list = byTenant.get(key) ?? [];
    list.push(record);
    byTenant.set(key, list);
  }

  const findings: PlainLanguageContradiction[] = [];
  const seenPairs = new Set<string>();

  for (const tenantRecords of byTenant.values()) {
    const supersededIds = supersededMemoryIds(tenantRecords);
    const eligible = includeResolved
      ? tenantRecords
      : tenantRecords.filter((record) => !isAlreadyResolvedOrSuperseded(record, supersededIds));
    if (eligible.length < 2) continue;

    // Preserve insertion order when timestamps tie so the later write is ordered as `newer`.
    const indexed = eligible.map((record, index) => ({
      record,
      index,
      claim: extractPlainClaim(record),
      normalizedContent: normalizeMemoryDuplicateText(record.content)
    }));

    const byClaimKey = new Map<string, typeof indexed>();
    for (const item of indexed) {
      if (item.claim === undefined) continue;
      const bucket = byClaimKey.get(item.claim.key) ?? [];
      bucket.push(item);
      byClaimKey.set(item.claim.key, bucket);
    }

    const MAX_FINDINGS_PER_KEY = 1_000;
    const MAX_TOTAL_FINDINGS = 10_000;

    for (const [claimKey, bucket] of byClaimKey) {
      if (findings.length >= MAX_TOTAL_FINDINGS) break;
      if (bucket.length < 2) continue;
      const ordered = [...bucket].sort(
        (a, b) => recordTimestampMs(a.record) - recordTimestampMs(b.record) || a.index - b.index
      );
      // Linear O(K) pass: maintain the current chronological winner and compare each incoming
      // record against it instead of comparing all K*(K-1)/2 pairs.
      let currentWinner = ordered[0]!;
      let keyFindings = 0;
      for (let i = 1; i < ordered.length; i += 1) {
        if (keyFindings >= MAX_FINDINGS_PER_KEY || findings.length >= MAX_TOTAL_FINDINGS) break;
        const right = ordered[i]!;
        const left = currentWinner;
        if (left.claim === undefined || right.claim === undefined) {
          currentWinner = right;
          continue;
        }
        if (left.claim.value === right.claim.value || left.normalizedContent === right.normalizedContent) {
          currentWinner = right;
          continue;
        }

        // Determine supersession direction: explicit supersession cue overrides tie-breaking.
        const rightSupersedesLeft =
          right.claim.explicitSupersession
          || right.claim.negatedValues.some((neg) => left.claim!.value.includes(neg) || left.normalizedContent.includes(neg));
        const leftSupersedesRight =
          !rightSupersedesLeft
          && (left.claim.explicitSupersession
            || left.claim.negatedValues.some((neg) => right.claim!.value.includes(neg) || right.normalizedContent.includes(neg)));

        const newer = leftSupersedesRight ? left.record : right.record;
        const older = leftSupersedesRight ? right.record : left.record;
        const explicitSupersession = rightSupersedesLeft || leftSupersedesRight;
        const pairKey = older.id < newer.id ? `${older.id}:${newer.id}` : `${newer.id}:${older.id}`;
        if (!seenPairs.has(pairKey)) {
          seenPairs.add(pairKey);
          const newerClaim = leftSupersedesRight ? left.claim : right.claim;
          const olderClaim = leftSupersedesRight ? right.claim : left.claim;
          findings.push({
            older,
            newer,
            subject: claimKey,
            kind: explicitSupersession ? "supersession" : "contradiction",
            explicitSupersession,
            reason: explicitSupersession
              ? `Superseding update for "${claimKey}": "${newerClaim.value.slice(0, 60)}" replaces "${olderClaim.value.slice(0, 60)}"`
              : `Conflicting values for "${claimKey}": "${olderClaim.value.slice(0, 60)}" vs "${newerClaim.value.slice(0, 60)}"`
          });
          keyFindings += 1;
        }
        if (!leftSupersedesRight) {
          currentWinner = right;
        }
      }
    }

    // Cross-relation update pass: a dated/explicit state update ("As of <date>, X changed to Y") can supersede
    // an earlier preference/location/workplace claim with the exact same subject.
    const bySubject = new Map<string, Array<(typeof indexed)[number]>>();
    for (const item of indexed) {
      if (item.claim === undefined) continue;
      const list = bySubject.get(item.claim.subject) ?? [];
      list.push(item);
      bySubject.set(item.claim.subject, list);
    }
    for (const [subject, group] of bySubject) {
      if (group.length < 2) continue;
      const orderedSubj = [...group].sort(
        (a, b) => recordTimestampMs(a.record) - recordTimestampMs(b.record) || a.index - b.index
      );
      for (let i = 0; i < orderedSubj.length; i += 1) {
        const older = orderedSubj[i]!;
        for (let j = i + 1; j < orderedSubj.length; j += 1) {
          const newer = orderedSubj[j]!;
          if (older.claim === undefined || newer.claim === undefined) continue;
          if (older.claim.key === newer.claim.key) continue;
          if (older.claim.value === newer.claim.value) continue;
          if (!newer.claim.explicitSupersession) continue;
          const pairKey = [older.record.id, newer.record.id].sort().join(":");
          if (seenPairs.has(pairKey)) continue;
          seenPairs.add(pairKey);
          findings.push({
            older: older.record,
            newer: newer.record,
            subject: `${subject}::${newer.claim.relation}`,
            kind: "supersession",
            explicitSupersession: true,
            reason: `Superseding update for "${subject}": "${newer.claim.value.slice(0, 60)}" replaces "${older.claim.value.slice(0, 60)}"`
          });
        }
      }
    }

    // Secondary pass: explicit "no longer <phrase>" negation targeting an earlier record sharing the subject.
    // Pre-extract negated phrases in O(N) so tenants without negation statements incur 0 pair comparisons.
    const orderedAll = [...indexed].sort(
      (a, b) => recordTimestampMs(a.record) - recordTimestampMs(b.record) || a.index - b.index
    );
    const negatingEntries: Array<{ readonly pos: number; readonly item: (typeof orderedAll)[number]; readonly negated: readonly string[] }> = [];
    for (let j = 1; j < orderedAll.length; j += 1) {
      const item = orderedAll[j]!;
      const negated = extractNegatedValues(item.record.content);
      if (negated.length > 0) {
        negatingEntries.push({ pos: j, item, negated });
      }
    }
    if (negatingEntries.length > 0 && findings.length < MAX_TOTAL_FINDINGS) {
      // Index earlier records by their leading subject token and bound per-negator comparisons
      // so tenants with thousands of negation-phrased records stay linear O(K).
      const bySubjectToken = new Map<string, Array<{ readonly pos: number; readonly item: (typeof orderedAll)[number] }>>();
      for (let i = 0; i < orderedAll.length; i += 1) {
        const item = orderedAll[i]!;
        const subjectToken = item.normalizedContent.split(/[^a-z0-9]+/)[0];
        if (!subjectToken || subjectToken.length < 2) continue;
        let bucket = bySubjectToken.get(subjectToken);
        if (bucket === undefined) {
          bucket = [];
          bySubjectToken.set(subjectToken, bucket);
        }
        bucket.push({ pos: i, item });
      }
      const MAX_NEGATION_SCAN_PER_SUBJECT = 64;
      const supersededPositions = new Set<number>();
      for (const { pos, item: newer, negated } of negatingEntries) {
        if (findings.length >= MAX_TOTAL_FINDINGS) break;
        const newerTokens = new Set<string>();
        for (const tok of newer.normalizedContent.split(/[^a-z0-9]+/)) {
          if (tok.length >= 2) newerTokens.add(tok);
        }
        for (const subjectToken of newerTokens) {
          if (findings.length >= MAX_TOTAL_FINDINGS) break;
          const bucket = bySubjectToken.get(subjectToken);
          if (bucket === undefined) continue;
          let scanned = 0;
          for (let b = bucket.length - 1; b >= 0 && scanned < MAX_NEGATION_SCAN_PER_SUBJECT; b -= 1) {
            if (findings.length >= MAX_TOTAL_FINDINGS) break;
            const candidate = bucket[b]!;
            if (candidate.pos >= pos) continue;
            if (supersededPositions.has(candidate.pos)) continue;
            scanned += 1;
            const older = candidate.item;
            if (older.normalizedContent === newer.normalizedContent) continue;
            const pairKey = older.record.id < newer.record.id
              ? `${older.record.id}:${newer.record.id}`
              : `${newer.record.id}:${older.record.id}`;
            if (seenPairs.has(pairKey)) continue;
            const matchedNeg = negated.find((val) => val.length >= 3 && older.normalizedContent.includes(val));
            if (matchedNeg === undefined) continue;
            seenPairs.add(pairKey);
            supersededPositions.add(candidate.pos);
            findings.push({
              older: older.record,
              newer: newer.record,
              subject: `${subjectToken}::supersession`,
              kind: "supersession",
              explicitSupersession: true,
              reason: `Plain-language supersession: newer record states "${subjectToken}" no longer matches "${matchedNeg}"`
            });
          }
        }
      }
    }
  }

  return findings;
}
