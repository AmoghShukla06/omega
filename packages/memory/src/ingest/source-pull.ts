/**
 * The PULL seam: how a source that is not a file — a database, a website — becomes governed memory.
 *
 * ## Why this layer exists at all, instead of making connectors async
 *
 * A connector is a PURE, SYNCHRONOUS function from bytes to segments, and `connector-types.ts`
 * argues at length for that: purity is why a connector is testable without a filesystem, why its
 * output is byte-identical across machines (so chunk ids stay stable and re-ingest REPLACES instead
 * of accumulating), and why a connector "cannot be the component that leaks, because it never
 * touches a store".
 *
 * Live sources need I/O. The lazy move is to relax the connector contract to `async` and let each
 * connector do its own fetching — which is precisely cognee's `LoaderInterface.load()`, and it is
 * how a parser ends up owning a credential, a retry policy and a write side effect. This module
 * takes the other option: **I/O lives strictly ABOVE the connector seam**. A puller does the
 * talking, hands over bytes, and the same pure connectors parse them. Nothing about the connector
 * contract changes, and the properties that contract buys are kept rather than traded.
 *
 * ## The tenancy law of a feed, and it is a TYPE, not a check
 *
 * {@link MemoryPulledSource} has no binding field. There is no way — not a wrong one, not a
 * discouraged one — for a puller to name a tenant. The binding is supplied ONCE, by the caller, in
 * {@link MemoryFeedSpec}, and it is validated before `pull()` is ever invoked.
 *
 * Both halves matter:
 *
 *  - **Validated first** means a misbound feed never opens a connection to the customer's database
 *    or issues a single HTTP request. Failing after the I/O would mean the credential was used, the
 *    remote logs record the access, and the only thing that did not happen is the part we control.
 *  - **Supplied once** means a hostile or buggy remote cannot influence where its data lands. A row
 *    can contain any bytes it likes; none of them are a workspace id.
 *
 * ## Document ids are namespaced, because a live key is attacker-shaped
 *
 * A document id decides what a re-ingest REPLACES. A feed derives its per-document key from the
 * source — a table name, a page URL — so the key is remote-influenced by construction. The id is
 * therefore `<feedId>::<sanitized key>`, with `::` reserved and stripped from the key, so no key can
 * forge a different feed's document id. Together with the tenancy-scoped replace in `pipeline.ts`, a
 * feed can replace its own documents and nothing else: not another feed's, and not another tenant's.
 *
 * ## One failure is not the whole feed, and it is never silent
 *
 * A 500 on page 7 of 200, or one row whose every column is null, must not throw away the other 199.
 * Failures are isolated per document, counted, and returned in the receipt — they are not swallowed
 * and they are not logged and forgotten. `ok=false` on a receipt with 199 documents is a different
 * operational fact from a feed that refused to start, and the receipt distinguishes them.
 */

import type { JsonObject, MemoryKind } from "../types.js";
import { ingestMemorySource, type MemorySourceIngestOptions, type MemorySourceIngestReceipt } from "./connector-registry.js";
import type { MemoryConnectorSource, MemorySourceConnector } from "./connector-types.js";
import { requireDocumentBinding } from "./pipeline.js"; import { snapshotIngestSpec } from "./snapshot.js";
import { memIngFail, type MemoryDocumentBinding } from "./types.js";

/** Separator between a feed's id and a document's key. Reserved: stripped out of every key. */
export const FEED_ID_SEPARATOR = "::";

/** One thing a puller found: bytes, plus everything the SOURCE knows about them. Never a tenant. */
export interface MemoryPulledSource {
  /**
   * Stable identity of this document within the feed, such as a table name or a canonical URL. It must be the
   * same on every sync, or a re-sync stores a second copy instead of replacing the first.
   */
  readonly key: string;
  /** The content to ingest, passed to `ingestMemorySource`. */
  readonly source: MemoryConnectorSource;
  /** A title for the document. It is passed to `ingestMemorySource`, which stores it as `metadata.ingest.title` and a tag. */
  readonly title?: string;
  /** Tags for this document, merged with the feed's `tags`. */
  readonly tags?: readonly string[];
  /** Timestamp the source itself carries, such as an HTTP `Last-Modified` or a row's `updated_at`. */
  readonly sourceUpdatedAt?: string;
  /** Your own JSON data, stored in each chunk's ingest metadata next to the feed id, puller id and source kind. */
  readonly extra?: JsonObject;
  /**
   * Connectors to resolve against, replacing the registry default for this document only.
   *
   * Used by pullers whose bytes do not exist as bytes (a result set) or whose parse depends on the
   * whole crawl rather than one page (cross-page boilerplate). The ingest still runs through
   * `ingestMemorySource`, so there is exactly one write path either way.
   */
  readonly connectors?: readonly MemorySourceConnector[];
}

/** A live source that can be listed. Async because talking to another system is the point. */
export interface MemorySourcePuller {
  readonly id: string;
  /** `database`, `web`, … Recorded on the receipt so an auditor can group a sync by kind. */
  readonly sourceKind: string;
  pull(): AsyncIterable<MemoryPulledSource>;
}

/** Everything the SOURCE cannot say: whose this is, who asked, what it is called. */
export interface MemoryFeedSpec {
  /** Caller-stable feed id. Every document id begins with it; re-syncs replace within it. */
  readonly feedId: string;
  /**
   * The tenancy every chunk is written under: the scope plus the id that scope requires (for
   * example `workspaceId` for `workspace`). A binding that does not satisfy its scope is refused.
   */
  readonly binding: MemoryDocumentBinding;
  /** Who or what ran this sync. Required — an unattributed write cannot be audited. */
  readonly actor: string;
  /** Tags applied to every document of the feed, merged with the tags each pulled source carries. */
  readonly tags?: readonly string[];
  /**
   * Memory kind stamped on every chunk.
   *
   * @default "semantic"
   */
  readonly kind?: MemoryKind;
  /**
   * Importance stamped on every chunk, clamped to [0, 1].
   *
   * @default 0.6
   */
  readonly importance?: number;
  /**
   * Hard ceiling on the documents one sync may write. Reaching it is reported as a warning, not as success, so
   * an unexpectedly large source cannot flood the store.
   *
   * @default 500
   */
  readonly maxDocuments?: number;
}

/** Documents one sync may write before it stops and says so. */
export const DEFAULT_FEED_MAX_DOCUMENTS = 500;

/** What happened to one document in a feed. */
export interface MemoryFeedDocumentOutcome {
  readonly key: string;
  readonly documentId: string;
  readonly sourceUri: string;
  readonly receipt?: MemorySourceIngestReceipt;
  /** Present when this document failed. The rest of the feed still ran. */
  readonly error?: string;
}

/** What one sync did. */
export interface MemoryFeedReceipt {
  readonly feedId: string;
  readonly pullerId: string;
  readonly sourceKind: string;
  /** True when every document the puller yielded was ingested. */
  readonly ok: boolean;
  readonly documents: readonly MemoryFeedDocumentOutcome[];
  readonly documentCount: number;
  readonly failureCount: number;
  readonly chunkCount: number;
  readonly recordCount: number;
  /** Units the connectors REFUSED across the feed — chrome blocks, empty rows. */
  readonly droppedCount: number;
  readonly warnings: readonly string[];
  readonly startedAt: string;
  readonly finishedAt: string;
}

/** Strip the reserved separator and control characters out of a remote-supplied key. */
export function sanitizeFeedKey(key: string): string {
  const cleaned = key
    .split(FEED_ID_SEPARATOR)
    .join("_")
    // Control characters, including the NULs and newlines a hostile row can carry: a key lands in
    // a document id and in a receipt line, and a newline there forges a second log record.
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim();
  if (cleaned.length === 0) {
    memIngFail("MEMING_INVALID_DOCUMENT", "A pulled source needs a non-empty `key`; the document id derives from it.");
  }
  return cleaned;
}

/** `<feedId>::<key>` — the document id a pulled source lands under. */
export function feedDocumentId(feedId: string, key: string): string {
  return `${feedId}${FEED_ID_SEPARATOR}${sanitizeFeedKey(key)}`;
}

/**
 * Run one sync: pull, and ingest everything it yields under ONE binding.
 *
 * The binding is validated before the first byte moves, and the puller never sees it.
 */
export async function ingestMemoryFeed(
  puller: MemorySourcePuller,
  spec: MemoryFeedSpec,
  options: MemorySourceIngestOptions
): Promise<MemoryFeedReceipt> {
  spec = snapshotIngestSpec(spec); if (typeof spec.feedId !== "string" || spec.feedId.trim().length === 0) { // SNAP-2: read once (snapshot.ts)
    memIngFail("MEMING_INVALID_DOCUMENT", "A feed needs a non-empty `feedId`; every document id begins with it.");
  }
  if (typeof spec.actor !== "string" || spec.actor.trim().length === 0) {
    memIngFail(
      "MEMING_INVALID_DOCUMENT",
      `Feed "${spec.feedId}" has no actor. An unattributed sync cannot be audited, retracted at source, or trusted later.`,
      { feedId: spec.feedId }
    );
  }
  // BEFORE the pull. A misbound feed must not reach the customer's system at all — a rejection that
  // arrives after the query ran is a rejection of the write, not of the access.
  requireDocumentBinding(ownField(spec, "binding"), spec.feedId);

  const startedAt = new Date().toISOString();
  const maxDocuments = spec.maxDocuments ?? DEFAULT_FEED_MAX_DOCUMENTS;
  const documents: MemoryFeedDocumentOutcome[] = [];
  const warnings: string[] = [];
  const seenKeys = new Set<string>(), withheldIds = new Set<string>(); // withheld: a document refused for a stored field
  let chunkCount = 0;
  let recordCount = 0;
  let droppedCount = 0;
  let failureCount = 0;
  let truncated = false;

  // A puller that throws mid-iteration (a dropped connection) must not discard what it already
  // delivered: the documents ingested so far stand, and the receipt says the sync is incomplete.
  try {
    for await (const pulled of puller.pull()) {
      if (documents.length >= maxDocuments) {
        truncated = true;
        break;
      }
      const documentId = feedDocumentId(spec.feedId, pulled.key);
      const tags = mergedTags(spec.tags, pulled.tags);
      if (seenKeys.has(documentId)) {
        // Two yields with one key would REPLACE each other and the receipt would report both as
        // written. Refusing here keeps "documentCount" a count of documents rather than of attempts.
        warnings.push(`Puller "${puller.id}" yielded key "${withheldIds.has(documentId) ? FEED_WITHHELD : pulled.key}" twice; the second was skipped.`);
        continue;
      }
      seenKeys.add(documentId);

      try {
        const receipt = await ingestMemorySource(
          pulled.source,
          {
            id: documentId,
            binding: ownField(spec, "binding")!,
            actor: spec.actor,
            ...(pulled.title !== undefined ? { title: pulled.title } : {}),
            ...(tags !== undefined ? { tags } : {}),
            ...(spec.kind !== undefined ? { kind: spec.kind } : {}),
            ...(spec.importance !== undefined ? { importance: spec.importance } : {}),
            ...(pulled.sourceUpdatedAt !== undefined ? { sourceUpdatedAt: pulled.sourceUpdatedAt } : {}),
            extra: {
              feedId: spec.feedId,
              pullerId: puller.id,
              sourceKind: puller.sourceKind,
              ...(pulled.extra ?? {})
            } as JsonObject
          },
          pulled.connectors !== undefined ? { ...options, connectors: pulled.connectors } : options
        );
        chunkCount += receipt.chunkCount;
        recordCount += receipt.recordIds.length;
        droppedCount += receipt.droppedCount;
        for (const warning of receipt.warnings) {
          warnings.push(`${pulled.key}: ${warning}`);
        }
        documents.push({ key: pulled.key, documentId, sourceUri: pulled.source.uri, receipt });
      } catch (error) {
        // Isolated, counted, reported. One unreadable row does not discard the other 199 documents,
        // and it does not disappear either.
        failureCount += 1; if (withheldField(error)) withheldIds.add(documentId);
        documents.push({
          key: withheldField(error) ? FEED_WITHHELD : pulled.key,
          documentId: withheldField(error) ? FEED_WITHHELD : documentId,
          sourceUri: withheldField(error) ? FEED_WITHHELD : pulled.source?.uri ?? "(none)",
          error: (error as Error).message.split("\n")[0] ?? String(error)
        });
      }
    }
  } catch (error) {
    failureCount += 1;
    const message = (error as Error).message?.split("\n")[0] ?? String(error);
    warnings.push(`Puller "${puller.id}" failed mid-iteration: ${message}`);
    documents.push({ key: "(pull)", documentId: feedDocumentId(spec.feedId, "(pull)"), sourceUri: "(none)", error: message });
  }

  if (truncated) {
    warnings.push(
      `Feed "${spec.feedId}" stopped at the ${maxDocuments}-document cap; the source has more. ` +
        "Raise maxDocuments deliberately rather than assuming this sync is complete."
    );
  }

  return {
    feedId: spec.feedId,
    pullerId: puller.id,
    sourceKind: puller.sourceKind,
    ok: failureCount === 0 && !truncated,
    documents,
    documentCount: documents.length - failureCount,
    failureCount,
    chunkCount,
    recordCount,
    droppedCount,
    warnings,
    startedAt,
    finishedAt: new Date().toISOString()
  };
}

function mergedTags(a: readonly string[] | undefined, b: readonly string[] | undefined): string[] | undefined {
  if (a === undefined && b === undefined) {
    return undefined;
  }
  return [...new Set([...(a ?? []), ...(b ?? [])])];
}
import { ownField } from "../internal/own-fields.js";

/** What a feed receipt reports in place of a document's key, id and source URI when a stored field held a secret. */
const FEED_WITHHELD = "(withheld: a field was refused)";
/** True for the field screen's refusal, whose `details.withheld` asks the feed to report no field of the document. */
function withheldField(error: unknown): boolean {
  const details = error instanceof Error ? ownField(error as { details?: unknown }, "details") : undefined;
  return details !== null && typeof details === "object" && ownField(details as { withheld?: unknown }, "withheld") === true;
}
