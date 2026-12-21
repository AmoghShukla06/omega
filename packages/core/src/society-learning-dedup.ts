const SOCIETY_LEARNING_FLAG_TYPES = new Set([
  "society-evolution-specialization",
  "society-evolution-tool-need",
]);

function isSocietyLearningFlag(hit: {
  readonly content: string;
  readonly sourceScope?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}): boolean {
  const meta = hit.metadata;
  if (meta !== undefined && Object.hasOwn(meta, "type")) {
    const kind = meta["type"];
    if (typeof kind === "string" && SOCIETY_LEARNING_FLAG_TYPES.has(kind)) {
      return true;
    }
  }
  return (
    hit.sourceScope === "society" &&
    (hit.content.startsWith("society specialization flag ") ||
      hit.content.startsWith("society tool need "))
  );
}

/**
 * Deduplicate identical society learning flags before slicing to `limit`,
 * preserving ranked order so repeated flags cannot crowd stored artifacts
 * out of top-K recall.
 */
export function dedupeSocietyLearningHits<
  T extends {
    readonly content: string;
    readonly sourceScope?: string;
    readonly metadata?: Readonly<Record<string, unknown>>;
  },
>(hits: readonly T[], limit: number): T[] {
  const seenFlags = new Set<string>();
  const out: T[] = [];
  for (const hit of hits) {
    if (out.length >= limit) {
      break;
    }
    if (isSocietyLearningFlag(hit)) {
      if (seenFlags.has(hit.content)) {
        continue;
      }
      seenFlags.add(hit.content);
    }
    out.push(hit);
  }
  return out;
}
