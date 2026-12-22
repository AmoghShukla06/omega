/**
 * Phase D / D2 — the store-backed SHARED BRAIN (binds the real core stores to the `SocietyBrain` facade).
 *
 * This is the ONLY file that imports the core memory stores; everything else depends on the `SocietyBrain` seam
 * (brain.ts). It opens, against the resolved brain dir (brain-dir.ts):
 *   - insights   — file-backed `BrainMemoryBackend` (fuzzy ACT-R recall) at `insights-brain.json`  [read + WRITE]
 *   - verified   — `FileVerifiedTreeMemory` at `verified-tree.json`        (ground truth)            [recall + dormant write]
 *   - decomp     — `FileVerifiedTreeMemory` at `decompositions-tree.json`  (working splits)          [recall + dormant write]
 *   - tools      — `FileForgedToolStore`   at `forged-org-tools.json`      (forged capabilities)     [recall only]
 * (filenames mirror the fleet's brain, so a chat pointed at the fleet brain recalls real fleet learnings.)
 *
 * CONCURRENCY: every entry point — recall INCLUDED (recall mutates: `recallVerified` bumps a hits counter, the
 * insight write is read-modify-write) — runs inside `withFileStoreLock` keyed on the store's file path, so N
 * societies across terminals can't corrupt the brain. Recall is fail-soft: a half-written/corrupt file degrades
 * to empty, never a broken turn.
 *
 * CONTRIBUTE GATE (the safety-critical decision): self-assessed chat outcomes may only land as `insight` soft
 * priors; `saveVerified` ground truth is reserved for `executionVerified` results (a tool/test actually passed).
 */
import { constants, lstatSync } from "node:fs";
import { mkdir, open } from "node:fs/promises";
import {
  BrainMemoryBackend,
  FileForgedToolStore,
  FileVerifiedTreeMemory,
  cosineSimilarity,
  goalKeyOf,
  inputHashOf,
  isEmbeddingSendRefusal,
  lexicalFallbackEmbed,
  withFileStoreLock,
  writeFileAtomicSync,
  type BatchMemoryEmbedder,
  type BrainMemoryState,
  type BrainSimilarityPort,
} from "@omega/core";
import { resolveBrainDir, type ResolveBrainDirOptions } from "./brain-dir.js";
import { assertHeldSecretAdmission, isHeldSecretAdmissionRefused, knownSecretValues, stringifyRedacted } from "../connect/known-secret-values.js";
import { resolveDefaultEmbedder } from "../model-resolver.js";
import {
  EMPTY_BRAIN_RECALL,
  type BrainContribution,
  type BrainRecall,
  type BrainRecallQuery,
  type BrainWriteResult,
  type SocietyBrain,
  createNullBrain,
} from "./brain.js";
import path from "node:path";

const DEFAULT_RECALL_LIMIT = 5;

/** Reads `file` itself as UTF-8: a symlink in its place, or anything but a regular file, is refused. */
async function readOwnFile(file: string): Promise<string> {
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    if (!(await handle.stat()).isFile()) throw new Error("not a regular file");
    return await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
}

function isSymlink(target: string): boolean {
  try {
    return lstatSync(target).isSymbolicLink();
  } catch {
    return false;
  }
}

/** Run an async op, returning `fallback` if it throws (recall must never break a turn). */
async function softAsync<T>(op: () => Promise<T>, fallback: T): Promise<T> {
  try {
    return await op();
  } catch {
    return fallback;
  }
}

type RecallRelease = <T>(release: () => T) => T | undefined;

/**
 * The authoritative terminal latch has exactly two epochs: admitted (0), refused (1).
 * Its only transition advances the epoch; it never resets. Read it directly, not a
 * cached refusal observed by one phase, so a trip in ANY awaited dependency fences
 * every recall admitted before it. No await may separate this check from release
 * or effect initiation; callbacks must perform their guarded action synchronously.
 */
function recallReleaseFence(): { guardedRelease: RecallRelease; beforeSend: () => void } {
  const admissionEpoch = isHeldSecretAdmissionRefused() ? 1 : 0;
  // The same admission epoch guards logical effects, public release, AND physical
  // embedding sends. This must throw synchronously, not return a rejected promise.
  function beforeSend(): void {
    assertHeldSecretAdmission(); // Keep the nominal NT03 refusal and fail-soft path.
    const currentEpoch = isHeldSecretAdmissionRefused() ? 1 : 0;
    if (currentEpoch !== admissionEpoch) throw new Error("Brain recall admission changed");
  }
  return {
    beforeSend,
    guardedRelease<T>(release: () => T): T | undefined {
      try {
        beforeSend();
        return release();
      } catch {
        return undefined;
      }
    },
  };
}

/** Tokenize a goal into sparse tags for associative recall (entities the insight co-occurred with). */
function keywords(text: string): string[] {
  return Array.from(
    new Set(
      text
        .toLowerCase()
        .split(/[^a-z0-9]+/g)
        .filter((w) => w.length > 2)
    )
  ).slice(0, 12);
}

function outputToText(output: unknown): string {
  if (typeof output === "string") return output;
  try {
    return JSON.stringify(output);
  } catch {
    return String(output);
  }
}

/**
 * Open the store-backed shared brain at `dir`. `shared` is informational (the HUD/telemetry distinguishes the
 * machine brain from a solo one). Stores are constructed per-op inside the lock so each op sees the latest
 * on-disk state (correct cross-process semantics).
 */
export function createFileBrain(dir: string, shared: boolean, embedder?: BatchMemoryEmbedder): SocietyBrain {
  const insightsPath = path.join(dir, "insights-brain.json");
  const verifiedPath = path.join(dir, "verified-tree.json");
  const decompPath = path.join(dir, "decompositions-tree.json");
  const forgedPath = path.join(dir, "forged-org-tools.json");

  // `similarity` overrides the default lexical Jaccard partial-match. When provided (the semantic-recall path),
  // insight recall scores by MEANING (cosine) rather than token overlap.
  async function loadInsightsBackend(similarity?: BrainSimilarityPort): Promise<BrainMemoryBackend> {
    const backend = new BrainMemoryBackend(similarity !== undefined ? { similarity } : {});
    const raw = await softAsync(async () => await readOwnFile(insightsPath), "");
    if (raw.length > 0) {
      try {
        backend.importState(JSON.parse(raw) as BrainMemoryState);
      } catch {
        // corrupt/half-written snapshot → start from empty rather than crash the turn.
      }
    }
    return backend;
  }

  /**
   * Build a SYNCHRONOUS similarity port from the (async) embedder over a PRE-WARMED cache: the query + all stored
   * insight texts are embedded in ONE batch before scoring, then the port serves cosine from that cache (lexical
   * fallback at the embedder's dimension on a cache miss). This is how a network embedder satisfies the brain's
   * sync `BrainSimilarityPort` contract without a per-comparison await. Fail-soft end-to-end: a failed embed
   * degrades each vector to the lexical fallback. Admission refusal instead aborts the phase without fallback.
   */
  async function prewarmedSemanticPort(
    queryText: string,
    itemTexts: readonly string[],
    guardedRelease: RecallRelease,
    beforeSend: () => void
  ): Promise<BrainSimilarityPort | undefined> {
    if (embedder === undefined) return undefined;
    const dims = embedder.dimensions;
    const cache = new Map<string, number[]>();
    // The scorer passes `content + " " + tags` as `itemText`, so we MUST pre-embed exactly those strings (a bare-
    // content prewarm would cache-miss and silently fall back to lexical for every item — the wiring-correct,
    // result-wrong trap). `itemTexts` is therefore the scorer's haystack, not the raw content.
    const texts = [queryText, ...itemTexts];
    let vectors: number[][] | undefined;
    try {
      // Call core directly: @omega/memory's batching helper drops the third argument.
      // Each transport invokes this gate after auth/signing awaits, before EVERY send.
      vectors = await guardedRelease(() => embedder.embedBatch(texts, undefined, { beforeSend }));
    } catch (error) {
      // Restore the nominal NT03 refusal for the outer fail-soft recall phase; a
      // refused send must never become lexical vectors or a degraded semantic hit.
      if (isEmbeddingSendRefusal(error)) throw error.cause;
      vectors = [];
    }
    if (vectors === undefined) return undefined; // Logical dispatch was refused.
    beforeSend(); // Cache hits/provider failures also remain provisional after the await.
    texts.forEach((t, i) => {
      cache.set(t, vectors[i] ?? lexicalFallbackEmbed(t, dims));
    });
    const vec = (t: string): number[] => cache.get(t) ?? lexicalFallbackEmbed(t, dims);
    return {
      id: `${embedder.id ?? "vertex-embedder"}.prewarmed`,
      similarity(query: string, itemText: string): number {
        const sim = cosineSimilarity(vec(query), vec(itemText));
        return sim > 0 ? sim : 0;
      },
    };
  }

  return {
    dir,
    shared,

    async recall(query: BrainRecallQuery): Promise<BrainRecall> {
      const { guardedRelease, beforeSend } = recallReleaseFence();
      const text = query.text;
      const k = query.limit ?? DEFAULT_RECALL_LIMIT;
      if (text.trim().length === 0) {
        return EMPTY_BRAIN_RECALL;
      }

      const insights = await softAsync(
        () =>
          withFileStoreLock(insightsPath, "society brain insights", async () => {
            // First load with the lexical default to enumerate stored insight texts, then (if a semantic embedder
            // is configured) pre-warm a cosine port over query + those texts and re-score by MEANING.
            const lexical = await loadInsightsBackend();
            let backend = lexical;
            if (embedder !== undefined) {
              // Match the scorer's haystack EXACTLY: relevance is similarity(query, content + " " + [...entry.tags]),
              // where entry.tags is the LOWER-CASED tag set (brain-memory store() lowercases). Reproducing that
              // string verbatim (lowercased tags, original-case content) is what makes the prewarm cache HIT for
              // every real insight — a casing/order mismatch would silently cache-miss → lexical fallback.
              const itemTexts = lexical
                .exportState()
                .entries.map((e) => `${e.record.content} ${e.record.tags.map((t) => t.toLowerCase()).join(" ")}`);
              const port = await prewarmedSemanticPort(text, itemTexts, guardedRelease, beforeSend);
              if (port !== undefined) backend = await loadInsightsBackend(port);
            }
            const hits = await guardedRelease(() => backend.retrieve(text, k));
            return guardedRelease(() => hits?.map((h) => h.content) ?? []) ?? [];
          }),
        [] as string[]
      );

      const verifiedSolutions = await softAsync(
        () =>
          withFileStoreLock(verifiedPath, "society brain verified", async () => {
            const mem = new FileVerifiedTreeMemory(verifiedPath, undefined, await brainRedaction()); // a recall rewrites the file
            const goalKey = goalKeyOf(text), inputHash = inputHashOf(text);
            return guardedRelease(() => {
              // Retain the r3 pre-write gate: the snapshot may predate refusal.
              assertHeldSecretAdmission();
              const rec = mem.recallVerified(goalKey, inputHash);
              return rec && ownField(rec, "sanitized") !== true ? [{ goal: text, artifact: outputToText(rec.output) }] : [];
            }) ?? [];
          }),
        [] as BrainRecall["verifiedSolutions"]
      );

      const decompositions = await softAsync(
        () =>
          withFileStoreLock(decompPath, "society brain decompositions", async () => {
            const mem = new FileVerifiedTreeMemory(decompPath, undefined, await brainRedaction());
            const goalKey = goalKeyOf(text);
            return guardedRelease(() => {
              const rec = mem.recallDecomposition(goalKey);
              return rec ? [{ goal: text, subtasks: [...rec.subgoals] }] : [];
            }) ?? [];
          }),
        [] as BrainRecall["decompositions"]
      );

      const toolNames = await softAsync(
        () =>
          withFileStoreLock(forgedPath, "society brain forged tools", async () => {
            return guardedRelease(() => {
              const store = new FileForgedToolStore(forgedPath);
              return store.load().map((t) => t.name);
            }) ?? [];
          }),
        [] as string[]
      );

      // Phase fallbacks cannot authorize an earlier result. Fence the whole public
      // release AFTER lock cleanup and all later phases, with no further await.
      return guardedRelease(() => ({ insights, verifiedSolutions, decompositions, toolNames })) ?? EMPTY_BRAIN_RECALL;
    },

    async contribute(c: BrainContribution): Promise<BrainWriteResult> {
      const provenance = ownField(c, "provenance"); if (provenance === undefined || !isBrainProvenanceSource(ownField(provenance, "source"))) return { written: false, reason: "refused: the contribution names no known source" }; await mkdir(dir, { recursive: true }).catch(() => {});
      let wroteInsight = false;
      let wroteVerified = false;

      // A write attempt is recorded as SUCCESSFUL only if the lock-protected op actually completed. Swallowing
      // the throw to `false` (not `undefined`) means lock-timeout / disk-full surfaces as written:false with a
      // reason — never a silent {written:true} lie about a lost learning (honesty bug found in the Phase D audit).
      let attempted = false;
      let failed = false;

      // LIVE chat path: a self-assessed learning → a SOFT PRIOR (never certified truth).
      const insight = c.insight?.trim();
      if (insight !== undefined && insight.length > 0) {
        attempted = true;
        const ok = await softAsync(
          () =>
            withFileStoreLock(insightsPath, "society brain insights", async () => {
              const backend = await loadInsightsBackend();
              await backend.store({
                content: insight,
                tags: keywords(c.goal),
                importance: 0.5,
                metadata: {
                  goal: c.goal,
                  verification: c.executionVerified ? "executed" : "self-assessed",
                  source: c.provenance.source,
                  ...(c.provenance.sessionId !== undefined ? { sessionId: c.provenance.sessionId } : {}),
                },
              });
              // Each string is masked, never the serialized text: a rule that ate a quote's escape would corrupt the file.
              const text = stringifyRedacted(backend.exportState(), await knownSecretValues()); assertHeldSecretAdmission();
              // A private temp file renamed into place: a link planted at the brain file is replaced, never written through.
              writeFileAtomicSync(insightsPath, text);
              return true;
            }),
          false
        );
        if (ok) { wroteInsight = true; } else { failed = true; }
      }

      // DORMANT ground-truth path: ONLY when an execution oracle actually passed (text-only chat never sets this).
      if (c.executionVerified) {
        attempted = true;
        const ok = await softAsync(
          () =>
            withFileStoreLock(verifiedPath, "society brain verified", async () => {
              const mem = new FileVerifiedTreeMemory(verifiedPath, undefined, await brainRedaction());
              const entry = {
                goalKey: goalKeyOf(c.goal),
                inputHash: inputHashOf(c.goal),
                output: snapshotForBrain(c.artifact), // masked by the store (redactValues), which marks the record sanitized when it changes
                certificateKind: "execute",
                evidence: c.provenance.source,
              } as const; assertHeldSecretAdmission(); mem.saveVerified(entry);
              return true;
            }),
          false
        );
        if (ok) {
          wroteVerified = true;
          if (c.decomposition !== undefined && c.decomposition.length > 0) {
            await softAsync(
              () =>
                withFileStoreLock(decompPath, "society brain decompositions", async () => {
                  const mem = new FileVerifiedTreeMemory(decompPath, undefined, await brainRedaction());
                  const goalKey = goalKeyOf(c.goal), decomposition = snapshotForBrain(c.decomposition!); assertHeldSecretAdmission(); mem.saveDecomposition(goalKey, decomposition);
                  return true;
                }),
              false
            );
          }
        } else {
          failed = true;
        }
      }

      if (!attempted) {
        return { written: false, reason: "nothing to contribute (no insight; not execution-verified)" };
      }
      if (!wroteInsight && !wroteVerified) {
        return { written: false, reason: failed ? "write failed (lock contention or disk error) — nothing persisted" : "nothing to contribute" };
      }
      return { written: true };
    },
  };
}

export interface OpenSocietyBrainOptions extends ResolveBrainDirOptions {
  /** Force the null brain (e.g. a flag/config that disables the shared brain). */
  readonly disabled?: boolean;
}

/**
 * Resolve the brain dir (D1) and open the store-backed brain — or the null brain when disabled. This is the one
 * call the chat controller uses; it never throws (a resolution failure degrades to the null brain).
 */
export function openSocietyBrain(args: readonly string[], opts: OpenSocietyBrainOptions = {}): SocietyBrain {
  if (opts.disabled === true) {
    return createNullBrain("brain disabled");
  }
  try {
    const resolved = resolveBrainDir(args, opts);
    // A `--solo` brain lives inside the workspace, which may be a cloned repository: a `.omega` or brain folder
    // that is a link would carry every brain write out of it.
    if (resolved.source === "solo" && [path.dirname(resolved.dir), resolved.dir].some(isSymlink)) {
      return createNullBrain("brain unavailable");
    }
    // SEMANTIC RECALL (opt-in): a real embedder puts a network call in the per-turn hot recall path, so it is
    // gated behind OMEGA_SEMANTIC_RECALL=1 AND a provider's keys (Vertex, Azure, OpenAI…). Absent either, recall stays lexical
    // (byte-identical to before). The embedder is fail-soft, so even when enabled a network blip degrades to
    // lexical rather than breaking a turn.
    const semanticEnabled = (process.env.OMEGA_SEMANTIC_RECALL ?? "").trim() === "1";
    const embedder = semanticEnabled ? resolveDefaultEmbedder({ env: process.env }) : undefined;
    return createFileBrain(resolved.dir, resolved.shared, embedder);
  } catch {
    return createNullBrain("brain unavailable");
  }
}

/**
 * The verified-tree and decomposition files are opened with the held secret values, so core
 * masks each record's content fields (answer, evidence, subgoals) as it reads, saves, recalls and snapshots them,
 * legacy records included, marks a record whose content changed `sanitized`, and never touches its identities or
 * receipts. The brain therefore passes the answer and split as given; masking them here first would hide that a record
 * was sanitized. A held value inside the masking placeholder cannot grow it: the form is canonical.
 */
async function brainRedaction(): Promise<FileVerifiedTreeMemoryOptions> {
  return { redactValues: await knownSecretValues(), contentFields: ["output", "evidence", "code", "answer", "patch"] }; // the CLI can open the fleet's files
}

/** Materialize JSON input before the final admission gate, but leave masking to the store so it records sanitization. */
function snapshotForBrain<T extends string | readonly string[]>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/** Whether `source` is one of the closed {@link BRAIN_PROVENANCE_SOURCES} (read as given; anything else is refused). */
function isBrainProvenanceSource(source: unknown): boolean {
  return typeof source === "string" && (BRAIN_PROVENANCE_SOURCES as readonly string[]).includes(source);
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import type { FileVerifiedTreeMemoryOptions } from "@omega/core";
import { BRAIN_PROVENANCE_SOURCES } from "./brain.js";
import { ownField } from "../own-fields.js";
