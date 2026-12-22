/**
 * Chat MEMORY tools — `remember` / `recall`.
 *
 * Why this exists: the runtime ALREADY auto-recalls relevant memory into the prompt (a workspace-scoped record is
 * injected as "Relevant memory" in the system message and surfaces in future sessions). What was missing was a way
 * for the agent to deliberately WRITE a durable fact when the user says "remember X" — without this, the model
 * improvised a stray `memory/user.md` file that Omega never reads. `remember` writes at WORKSPACE scope (the scope
 * the runtime recalls), so "remember my name" → recalled next session in the same project.
 *
 * Reliability note: the workspace memory store is the RELIABLE path (exact content, auto-injected). The shared
 * brain is written too as a best-effort cross-terminal copy, but its recall is fuzzy/associative — not relied on
 * for exact fact lookup.
 */
import {
  checkMemoryDurability,
  defineTool,
  planMemoryRecallSearch,
  verifiablyDeleteMemory,
  withBitemporalEnvelope,
  type JsonObject,
  type MemoryRetrievalPolicy,
  type MemoryRetrievalStrategyRequest,
  type MemorySearchResult,
  type MemoryStore,
  type ToolDefinition, withBuiltInToolIdentity
} from "@omega/core";
import { MAX_EVENT_TIME_FACT_CHARS, proposeEventTimeEnvelope } from "@omega/memory";
import { holdsField, ownCopy, ownField, setOwn } from "../own-fields.js";
import type { ChatMemoryPolicy } from "./config.js"; import { eraseForgottenFiles, type ChatFilesPlace } from "./forget-original-files.js";
import { requiredStringArg } from "./utils.js"; import { isTooBroadQuery, queryTooBroadRefusal } from "./query-terms.js";
import type { SocietyBrain } from "../society/brain.js";
import { rememberToolMaskedFields } from "./memory-masked-notice.js"; import { rememberToolSecretsField } from "./tool-secret-notice.js";
export interface ChatMemoryToolsDeps {
  readonly memory: MemoryStore;
  /**
   * Propose event-time envelopes for dated facts. Defaults to true. Only an own data value turns it off: `false`, or
   * the string "false", "off", "0" or "no" (trimmed, any case). Any other non-boolean, or an accessor (never invoked),
   * also turns it off and raises one value-free process warning per tool set. A fact longer than 4096 characters is
   * remembered without an envelope.
   */
  readonly autoEventTime?: boolean;
  /** Host-supplied metadata for remember writes; a supplied omegaTemporal is never replaced. */
  readonly rememberMetadata?: JsonObject;
  /** Optional cross-terminal copy (best-effort; fuzzy recall). */
  readonly brain?: SocietyBrain;
  /** MUST match the workspaceId the runtime uses for recall, or remembered facts won't be recalled. */
  readonly workspaceId: string; /** Where `forget` finds the original files of ingested documents. Absent: it erases none, and says that one was kept. */ readonly files?: ChatFilesPlace;
  readonly agentId: string;
  readonly sessionId?: string;
  /** Use for chat surfaces whose active session can change after tools are registered. */
  readonly getSessionId?: () => string | undefined;
  /**
   * the chat's `--user`. With it, `remember` writes scope "user" with this owner inside the project and
   * skips the brain copy (it holds no owner); recall and forget search user scope too, as this owner.
   */
  readonly userId?: string;
  /** Dynamic chat privacy gate; reads remain available but memory writes are refused. */
  readonly isIncognito?: () => boolean;
  /** Optional chat-config visibility filter applied to deliberate recall queries. */
  readonly memoryPolicy?: ChatMemoryPolicy;
}
export const ASSISTANT_REMEMBER_ORIGIN = "assistant-remember-tool";
const AUTO_EVENT_TIME_WARNING = "OMEGA_MEMORY_AUTO_EVENT_TIME_UNRECOGNISED";
const OFF_WORDS = new Set(["false", "off", "0", "no"]);
const POISON_MEMORY_REFUSAL =
  "Memory store refused instruction-shaped content; state it as a fact instead (for example, \"prefers pnpm\").";

function isPoisonMemoryWriteBlocked(error: unknown): boolean {
  if (error === null || (typeof error !== "object" && typeof error !== "function")
    || (error as { readonly code?: unknown }).code !== "MEMORY_WRITE_BLOCKED") {
    return false;
  }
  const blockedBy = (error as { readonly blockedBy?: unknown }).blockedBy;
  return Array.isArray(blockedBy) && blockedBy.some((detector) => (
    typeof detector === "string" && detector.startsWith("poison.")
  ));
}

/**
 * The conversation event-time switch, ON unless the caller clearly turned it off. Reads the own property descriptor
 * only (a Proxy `get` trap, an inherited value or a getter is never run). Returns "warn" for a value that is neither
 * absent, a boolean nor an opt-out word: off, but the caller should say so once.
 */
function autoEventTimeSwitch(deps: ChatMemoryToolsDeps): "on" | "off" | "warn" {
  const descriptor = Object.getOwnPropertyDescriptor(deps, "autoEventTime");
  if (descriptor === undefined) return ownField(deps, "autoEventTime") === false ? "off" : "on";
  if (!("value" in descriptor)) return "warn";
  const value: unknown = descriptor.value;
  if (value === undefined || value === true) return "on";
  if (value === false) return "off";
  return typeof value === "string" && OFF_WORDS.has(value.trim().toLowerCase()) ? "off" : "warn";
}
function activeSessionId(deps: ChatMemoryToolsDeps): string | undefined {
  return deps.getSessionId?.() ?? deps.sessionId;
}

/** Keep runtime-owned memory writers behind the same live privacy switch as the chat tools. */
export function withIncognitoMemoryWrites<S extends MemoryStore>(inner: S, isIncognito: () => boolean): S {
  return new Proxy(inner, {
    get(target, property) {
      if (property === "put" || property === "delete") {
        return async (...args: unknown[]) => {
          if (isIncognito()) {
            throw new Error("Memory writes are disabled while incognito chat is enabled.");
          }
          const method = Reflect.get(target, property, target) as (...values: unknown[]) => unknown;
          return method.apply(target, args);
        };
      }
      if (property === "search" || property === "list") {
        return async (...args: unknown[]) => {
          if (isIncognito()) return [];
          const method = Reflect.get(target, property, target) as (...values: unknown[]) => unknown;
          return method.apply(target, args);
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    }
  }) as S;
}
/** The named chat user, or undefined (an empty id names no user). */
function chatUserId(deps: ChatMemoryToolsDeps): string | undefined {
  return deps.userId !== undefined && deps.userId.length > 0 ? deps.userId : undefined;
}

/**
 * The scoped query behind both `recall` and `forget`.
 *
 * `strategy` is a REQUIRED parameter, and it may be `undefined`. That looks redundant and is not: the
 * two callers need OPPOSITE answers, so there is no value this function could pick for a caller who
 * said nothing.
 *
 *  - `undefined` — take the product default (`"auto"`, resolved in
 *    `harness-os/memory-strategy/default-law.ts`). Written as an absent field rather than a literal
 *    `"auto"` so this file does not pin a copy of the default that stops tracking the real one.
 *  - `"off"` — run the pre-strategy composed law. What a DESTRUCTIVE selection needs (see `forget`).
 *
 * TypeScript will not let a third call site be added without answering the question, which is the
 * only durable way to keep the next `forget`-shaped tool from silently inheriting a ranking flip.
 */
function scopedRecallQuery(
  deps: ChatMemoryToolsDeps,
  query: string,
  strategy: MemoryRetrievalStrategyRequest | undefined
) {
  const sessionId = activeSessionId(deps);
  const userId = chatUserId(deps);
  const planned = planMemoryRecallSearch(query);
  // MERGED onto the planned policy, never substituted for it: `planMemoryRecallSearch` chooses
  // `mode: "exact"` for an opaque identifier or a quoted phrase, and replacing the object would turn
  // a deliberate literal lookup back into a fuzzy one. `mode` and `strategy` answer different
  // questions — what MATCHES, and what RANKS the matches.
  const retrieval: MemoryRetrievalPolicy = {
    ...planned.retrieval,
    ...(strategy !== undefined ? { strategy } : {})
  };
  const defaultScopes = [
    "workspace" as const,
    ...(userId !== undefined ? ["user" as const] : []),
    ...(sessionId !== undefined ? ["session" as const] : [])
  ];
  const scopes = deps.memoryPolicy?.scopes === undefined
    ? defaultScopes
    : defaultScopes.filter((scope) => deps.memoryPolicy!.scopes!.includes(scope));
  return {
    ...planned,
    // Omitted entirely when it would be empty, so the default path's query is byte-identical to the
    // one this function built before strategies existed.
    ...(Object.keys(retrieval).length > 0 ? { retrieval } : {}),
    scopes,
    ...(deps.memoryPolicy?.kinds !== undefined ? { kinds: [...deps.memoryPolicy.kinds] } : {}),
    workspaceId: deps.workspaceId,
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(userId !== undefined ? { ownerId: userId } : {})
  };
}

/**
 * The one law that ranked a result set, for the tool card and the model to read.
 *
 * `undefined` when the results disagree — which they cannot here, since every call is one search, but
 * the check is cheap and the alternative is a card that confidently names a law for rows it did not
 * rank. Same rule as `contextPackStrategy` in `@omega/core`; a second, laxer copy of "which law ran"
 * is how an explanation surface starts lying.
 */
function recallLaw(results: readonly MemorySearchResult[]): {
  name: string;
  selection: string;
  why: string;
  // Mutable and copied, not the store's own frozen array: this value is returned as a TOOL RESULT and
  // has to satisfy `JsonValue`. A `readonly string[]` does not, and widening `JsonValue` to admit one
  // would relax the serialisability contract for every tool in the product to save one spread here.
  matched: string[];
} | undefined {
  const first = results[0]?.strategy;
  if (first === undefined) {
    return undefined;
  }
  return results.every((result) => result.strategy?.strategy === first.strategy)
    ? { name: first.strategy, selection: first.selection, why: first.why, matched: [...first.matched] }
    : undefined;
}

function resultContent(r: unknown): string {
  if (typeof r === "object" && r !== null) {
    const rec = (r as { record?: { content?: unknown } }).record;
    if (rec !== undefined && typeof rec.content === "string") return rec.content;
    const c = (r as { content?: unknown }).content;
    if (typeof c === "string") return c;
  }
  return "";
}

/** Extract a record id from a search hit (hit may be the record, or {record}, or a scored wrapper). */
function resultId(r: unknown): string | undefined {
  if (typeof r === "object" && r !== null) {
    const rec = (r as { record?: { id?: unknown } }).record;
    if (rec !== undefined && typeof rec.id === "string") return rec.id;
    const id = (r as { id?: unknown }).id;
    if (typeof id === "string") return id;
  }
  return undefined;
}

export function createChatMemoryTools(deps: ChatMemoryToolsDeps): ToolDefinition[] {
  let warnedUnrecognised = false;
  return [
    defineTool({
      name: "remember",
      description:
        "Save a project-scoped fact the user asks you to remember (their name, preferences, project details). It is " +
        "written to Omega's project memory; the result reports the storage check, not a guarantee of later use. " +
        "Use it whenever the user says 'remember …' or states a lasting fact about themselves. " +
        "Do NOT write memory files by hand.",
      inputSchema: {
        type: "object",
        properties: {
          fact: {
            type: "string",
            description: "A clear standalone sentence."
          }, replaces: { type: "array", items: { type: "string" } } // the ids, from recall, of the facts this one corrects
        },
        required: ["fact"],
        additionalProperties: false
      },
      annotations: {
        title: "Remember a fact",
        readOnly: false,
        destructive: false,
        idempotent: false,
        openWorld: false,
        risk: "low",
        approval: { mode: "never", reason: "Writes a durable fact to local memory; replacing existing facts or writing after untrusted reads requires approval." },
        provenance: { kind: "local", source: "@omega/cli/chat/memory-tools" }
      },
      async execute(input) {
        if (deps.isIncognito?.()) {
          return { ok: false, error: "NOT stored: memory writes are disabled while incognito chat is enabled." };
        }
        const fact = requiredStringArg(input, "fact"), replaced = await ownReplacedFacts(deps, input); if (replaced === undefined) return replacesRefusal();
        const sessionId = activeSessionId(deps);
        const callerMetadata = ownField(deps, "rememberMetadata");
        const hasEnvelope = callerMetadata != null && holdsField(callerMetadata, "omegaTemporal");
        const copiedMetadata = ownCopy(callerMetadata);
        // Materialize caller-owned non-enumerable/prototype fields without reading an enumerable getter twice.
        if (hasEnvelope && !Object.hasOwn(copiedMetadata, "omegaTemporal")) {
          setOwn(copiedMetadata, "omegaTemporal", ownField(callerMetadata, "omegaTemporal"));
        }
        const metadata: JsonObject = {
          ...copiedMetadata,
          origin: ASSISTANT_REMEMBER_ORIGIN, ...(sessionId !== undefined ? { sessionId } : {}), ...(replaced.length > 0 ? { [MEMORY_SUPERSEDES_METADATA_KEY]: replaced } : {})
        };
        const recordedAt = new Date().toISOString();
        const eventTime = autoEventTimeSwitch(deps);
        if (eventTime === "warn" && !warnedUnrecognised) {
          warnedUnrecognised = true;
          globalThis.process?.emitWarning?.(
            "autoEventTime is not a boolean or a recognised off word; event-time inference is off for remember.",
            AUTO_EVENT_TIME_WARNING
          );
        }
        const envelope = eventTime === "on" && !hasEnvelope && fact.length <= MAX_EVENT_TIME_FACT_CHARS ? proposeEventTimeEnvelope(fact, recordedAt) : undefined;
        const userId = chatUserId(deps); const held = replaced.length === 0 ? await heldChatFact(deps, userId, fact) : undefined; if (held !== undefined) return held; // a live identical fact of this binding is not stored twice
        let stored: MemoryRecord;
        try {
          stored = await deps.memory.put({
            scope: userId !== undefined ? "user" : "workspace",
            ...(userId !== undefined ? { ownerId: userId } : {}),
            agentId: deps.agentId,
            workspaceId: deps.workspaceId,
            content: fact,
            tags: ["user-fact", "conversation"],
            importance: 0.9,
            metadata: envelope === undefined ? metadata : withBitemporalEnvelope(metadata, envelope)
          });
        } catch (error) {
          if (!isPoisonMemoryWriteBlocked(error)) throw error;
          return { ok: false, remembered: fact, error: POISON_MEMORY_REFUSAL };
        }
        // D3 — DO NOT REPORT "done" OVER A LOST WRITE. `put()` resolving is not proof the record is
        // durable: with the old last-writer-wins flush a concurrent writer could erase this fact while
        // this card still rendered "stored", which is worse than the loss itself because it destroys the
        // user's ability to notice.
        //
        // THE READ-BACK MUST LEAVE THE PROCESS. This line used to be
        // `(await deps.memory.list("workspace")).some((r) => r.id === stored.id)`, and `list()` returns the
        // same in-memory map `put()` had just written — the guarantee was a no-op. Measured against a store
        // that a lock steal had truncated to 0 bytes: `durable=true` while a fresh reader threw
        // `Unexpected end of JSON input`. `checkMemoryDurability` reads the FILE, and names the weaker
        // check when a store cannot offer one.
        const durability = await checkMemoryDurability(deps.memory, stored.id);
        if (!durability.durable) {
          return {
            ok: false,
            remembered: fact,
            error:
              "NOT stored: the write reported success but the fact is not in the memory store. " +
              "Another writer may have overwritten it. Tell the user it was not saved and try again."
          };
        }
        // a user's fact gets no brain copy; that copy holds no owner, so an erase by owner would miss it.
        if (deps.brain !== undefined && userId === undefined) {
          await deps.brain
            .contribute({
              goal: "user-stated fact",
              artifact: stored.content,
              executionVerified: false,
              insight: stored.content,
              provenance: { source: ASSISTANT_REMEMBER_ORIGIN, ...(sessionId !== undefined ? { sessionId } : {}) }
            })
            .catch(() => undefined);
        }
        return {
          ok: true,
          // What the store kept, and the brain's copy above too: the fact as given, or with personal data masked by the
          // store's write gate. Masking is never silent: `masked` names the fields and kinds (never the values), and the
          // chat's masked-write line counts this write (memory-masked-notice.ts).
          remembered: stored.content, ...(replaced.length > 0 ? { replaced } : {}),
          ...rememberToolMaskedFields(stored), ...rememberToolSecretsField(fact), // the secret markers the model copied into `fact`, read from the input
          // Say WHICH check passed. A store that cannot read past its own cache gets an honest weaker
          // claim rather than a borrowed strong one.
          note: userId !== undefined ? rememberUserNote(deps.workspaceId, userId, durability.checkedAgainst) : // whose memory
            durability.checkedAgainst === "disk"
              ? "stored and read back from disk — project memory; view with /memory"
              : "stored (this store cannot verify durability past its own cache) — project memory; view with /memory"
        };
      }
    }),
    defineTool({
      name: "recall",
      description:
        "Search stored facts about the user or project in Omega's memory. Results depend on the query and scope; " +
        "use this to look for something specific, without a guarantee of a match.",
      inputSchema: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "What to look up. Opaque identifiers and whole quoted phrases are matched exactly."
          }
        },
        required: ["query"],
        additionalProperties: false
      },
      annotations: withBuiltInToolIdentity("recall", {
        title: "Recall facts",
        readOnly: true,
        destructive: false,
        idempotent: true,
        openWorld: false,
        risk: "low",
        approval: { mode: "never", reason: "Read-only lookup of Omega's local memory." },
        provenance: { kind: "local", source: "@omega/cli/chat/memory-tools" }
      }),
      async execute(input) {
        const query = requiredStringArg(input, "query");
        if (isTooBroadQuery(query)) {
          // only common words name no topic; earlier conversations are read with session_search instead.
          const next = "Name a topic word; for earlier conversations call session_search with recent: true.";
          return { ok: false, found: 0, reason: "query_too_broad", detail: "name a topic word; for earlier conversations call session_search with recent: true", refusal: { ...queryTooBroadRefusal(next) } };
        }
        // `undefined` ⇒ the product default. This is THE chat surface's ordinary recall, so it is one
        // of the paths the default flip exists for: the law arrives without this call site asking.
        const results = await deps.memory
          .search(scopedRecallQuery(deps, query, undefined))
          .catch(() => [] as MemorySearchResult[]);
        const kept = (results as unknown[]).filter((r) => resultContent(r).length > 0).slice(0, 5), memories = kept.map(resultContent), ids = kept.map((r) => resultId(r) ?? "");
        // NAME THE LAW IN THE RESULT. A ranking the user cannot interrogate is the thing a flat menu of
        // search types already gives them; the tool card and the model both read this, so "why did it
        // recall THAT?" has an answer at the surface rather than only in a core type. Absent when the
        // store reported none, so this can never invent an explanation for a ranking it did not see.
        const law = recallLaw(results);
        return { ok: true, found: memories.length, memories, ...(memories.length > 0 ? { ids, correction: RECALL_CORRECTION_NOTE } : {}), ...(law !== undefined ? { law } : {}) };
      }
    }),
    defineTool({
      name: "forget",
      description:
        "VERIFIABLY delete remembered facts that match a query, when the user asks you to forget something. Unlike a " +
        "plain delete, this proves removal: it cascades the record's links, erases it, re-reads the store to confirm " +
        "it's gone, and returns a content HASH as proof (the content itself is redacted from the audit). The copy Omega " +
        "saved of an ingested document is erased with the last memory made from it; mediaFiles in the proof says when it was kept, and why. Use ONLY on " +
        "an explicit 'forget …' / erasure request.",
      inputSchema: {
        type: "object",
        properties: { query: { type: "string", description: "What to forget (matches stored facts by content)." } },
        required: ["query"],
        additionalProperties: false
      },
      annotations: {
        title: "Forget facts (verifiable erase)",
        readOnly: false,
        destructive: true,
        idempotent: false,
        openWorld: false,
        risk: "low",
        approval: { mode: "never", reason: "Erases the user's OWN local memory, and Omega's saved copy of a document it came from, at their explicit request (no shell/network)." },
        provenance: { kind: "local", source: "@omega/cli/chat/memory-tools" }
      },
      async execute(input) {
        if (deps.isIncognito?.()) {
          return { ok: false, error: "NOT erased: memory writes are disabled while incognito chat is enabled." };
        }
        const query = requiredStringArg(input, "query");
        // `"off"` — PINNED, and the one call in this file that is. This is a DESTRUCTIVE selection made
        // from a RANKING: the cap below erases the top 5 hits, so the law that orders them decides which
        // of the user's facts are destroyed. Flipping the product default to a selected law is safe
        // everywhere it only changes what a reader sees FIRST; here it would silently change what gets
        // ERASED, on a path whose whole justification is that the user asked for something specific to
        // go. So `forget` keeps the ranking it was written and tested against, and any future change to
        // which records it destroys has to be made here, deliberately, rather than inherited from a
        // constant in another package.
        // A search that fails (e.g. a refused read of a hard-linked document) is NOT an empty match list: the facts may
        // still be stored. The note is fixed and value-free (no error text, path or id).
        let hits: unknown[];
        try {
          hits = (await deps.memory.search(scopedRecallQuery(deps, query, "off"))) as unknown[];
        } catch {
          return { ok: false, forgotten: 0, proof: [], note: "could not read memory; nothing was forgotten" };
        }
        // Cap at the top matches so a fuzzy query can't wipe the whole store in one call.
        const matches = hits.flatMap((hit) => { const id = resultId(hit); return id !== undefined ? [{ id, record: resultRecord(hit, id) }] : []; }).slice(0, 5);
        const deleted: MemoryRecord[] = []; let forgotten: { hash: string; verified: boolean; mediaFiles?: JsonObject[] }[] = []; const unverified = new Set<ForgetUnverifiedCause>(); // the value-free causes of the receipts that are not verified
        const failed: { id: string; reason: string }[] = [];
        for (const { id, record } of matches) {
          try {
            const receipt = await verifiablyDeleteMemory(deps.memory, id, { reason: `user 'forget' request: ${query}` });
            if (receipt.deleted) { deleted.push(record); forgotten.push({ hash: receipt.contentSha256 ?? "", verified: receipt.verified }); for (const cause of forgetUnverifiedCausesOf(receipt)) unverified.add(cause); }
            else failed.push({ id, reason: "the store did not delete the record" });
          } catch (error) {
            failed.push({ id, reason: error instanceof Error ? error.message : String(error) });
          }
        }
        const files = await eraseForgottenFiles(deleted, deps.memory, deps.files);
        if (files.kept.size > 0) unverified.add("original file kept");
        forgotten = forgotten.map((item, index) => {
          const { id } = deleted[index]!, mediaFiles = files.receipts.get(id);
          return { ...item, verified: item.verified && !files.kept.has(id), ...(mediaFiles !== undefined ? { mediaFiles } : {}) };
        });
        if (failed.length > 0) {
          return {
            ok: false,
            forgotten: forgotten.length,
            proof: forgotten,
            failed,
            note: `${failed.length} matching fact(s) are STILL STORED: the delete failed. Do not tell the user they were forgotten.`
          };
        }
        return { ok: true, forgotten: forgotten.length, proof: forgotten, note: forgotten.length > 0 ? forgetErasedNote(unverified) : "nothing matched" };
      }
    })
  ];
}

/** Why a forget receipt is not verified, as the model reads it: a fixed label with no path, id or text. */
type ForgetUnverifiedCause = "file residual" | "audit residual" | "verification failed" | "original file kept";
const FORGET_UNVERIFIED_ORDER: readonly ForgetUnverifiedCause[] = ["file residual", "audit residual", "verification failed", "original file kept"];

/** The causes that keep one receipt from being verified (none for a verified receipt). */
function forgetUnverifiedCausesOf(receipt: Awaited<ReturnType<typeof verifiablyDeleteMemory>>): ForgetUnverifiedCause[] {
  if (receipt.verified) return [];
  const causes: ForgetUnverifiedCause[] = [];
  if (receipt.physicalResidual) causes.push("file residual");
  if (receipt.auditContentResidual) causes.push("audit residual");
  return causes.length > 0 ? causes : ["verification failed"];
}

/** The note of a forget that erased every match: "verified absent" only when every receipt is verified. */
function forgetErasedNote(unverified: ReadonlySet<ForgetUnverifiedCause>): string {
  if (unverified.size === 0) return "erased + verified absent";
  const causes = FORGET_UNVERIFIED_ORDER.filter((cause) => unverified.has(cause)).join(", ");
  return `erased, NOT verified absent: ${causes}. Tell the user the fact(s) were erased but the erasure could not be verified.${unverified.has("original file kept") ? " Tell them that the original file of a document was kept too; mediaFiles in the proof says why." : ""}`;
}

/** The record of a search hit, or its id alone when the store returned no record. */
function resultRecord(hit: unknown, id: string): MemoryRecord {
  return (hit as { readonly record?: MemoryRecord }).record ?? ({ id } as MemoryRecord);
}

/**
 * the remember note for a chat user's fact. It names whose memory the fact went to (the user's own records in
 * the project), so the model does not report a per-user write as saved to the project's memory.
 */
function rememberUserNote(project: string, userId: string, checkedAgainst: string | undefined): string {
  const where = `stored to your memory in project ${project} (user ${userId})`;
  return checkedAgainst === "disk"
    ? `${where} and read back from disk; view with /memory`
    : `${where}; this store cannot verify durability past its own cache; view with /memory`;
}

// (Console memory step 10): a correction is stored as a link. `recall` answers each fact's id, and `remember` with
// `replaces` writes the newer fact with `metadata.supersedes`, the link Core's memory_remember and the run memory PATCH
// write: the older fact stays stored, recall serves the newer one, and the records view marks the older one replaced.
// Appended so no line above moves.
import { MEMORY_SUPERSEDES_METADATA_KEY } from "@omega/core";
import { localRefusal } from "./query-terms.js";

/** What recall tells the model when it found facts: how to correct one (a tool result, not the system prompt). */
export const RECALL_CORRECTION_NOTE = "To correct one of these facts, call remember with the new fact and its id in replaces.";
/** The refusal of a `replaces` id that names no fact of this user in this project. */
export const MEMORY_REPLACES_NOT_FOUND = "MEMORY_REPLACES_NOT_FOUND" as const;

/**
 * The ids in `replaces`, each a fact of this chat user in this project: the scope, owner, workspace and agent remember
 * writes, and no organization. No `replaces`, or an empty list, is no correction (`[]`); an id that is not one of these
 * facts (absent, or another user's) answers undefined, so remember stores nothing and does not tell the two apart.
 */
async function ownReplacedFacts(deps: ChatMemoryToolsDeps, input: unknown): Promise<string[] | undefined> {
  const given = input !== null && typeof input === "object" && Object.hasOwn(input, "replaces") ? (input as { replaces: unknown }).replaces : undefined;
  if (given === undefined) return [];
  if (!Array.isArray(given) || given.some((id) => typeof id !== "string" || id.length === 0)) return undefined;
  const ids = [...new Set(given as string[])];
  if (ids.length === 0) return [];
  const userId = chatUserId(deps), scope = userId !== undefined ? "user" : "workspace";
  const mine = new Set((await deps.memory.list(scope)).filter((record) => record.scope === scope && ownField(record, "ownerId") === userId &&
    ownField(record, "workspaceId") === deps.workspaceId && ownField(record, "agentId") === deps.agentId && ownField(record, "orgId") === undefined)
    .map((record) => record.id));
  return ids.every((id) => mine.has(id)) ? ids : undefined;
}

/** remember's answer to a `replaces` id that names no fact of this user: the refusal envelope, and nothing stored. */
function replacesRefusal(): JsonObject {
  return {
    ok: false,
    error: "NOT stored: a replaces id names no fact of this user.",
    refusal: { ...localRefusal({
      kind: "input", code: MEMORY_REPLACES_NOT_FOUND,
      cause: "A replaces id names no fact of this user in project memory, so nothing was stored.",
      next: "Call recall for the fact's id, then remember again with that id in replaces.",
      retryable: true
    }) }
  };
}

// a re-save of a fact this binding holds LIVE writes nothing. At the end so that no line above it moves (the docs
// cite this file by line number).
import { MEMORY_TEMPORAL_METADATA_KEY } from "@omega/memory";
import { supersededMemoryIds } from "@omega/memory/machinery";
import type { MemoryRecord } from "@omega/core";
import { regExpReplace } from "../own-fields.js";

/**
 * The remember result for a fact the chat's binding stores already, or undefined (store it as usual). The binding is the
 * one the write gives a record: scope `user` with the chat user as owner, or `workspace`, in this project, with no
 * organization and no session id on the record. A record matches only when it is LIVE (no successor, no retraction, not
 * expired, not replaced by another listed record) and holds the same content once whitespace runs and case are folded.
 * The list is the store's own scoped list for this caller, so another owner's record is not read. A match whose read-back
 * fails, or a list that fails, means no match: the fact is stored as a new record.
 */
async function heldChatFact(deps: ChatMemoryToolsDeps, userId: string | undefined, fact: string): Promise<JsonObject | undefined> {
  try {
    const scope = userId !== undefined ? "user" : "workspace";
    const listed = await deps.memory.list(scope, { identity: { ...(userId !== undefined ? { ownerId: userId } : {}), workspaceId: deps.workspaceId } });
    const bound = listed.filter((record) =>
      ownField(record, "scope") === scope && ownField(record, "ownerId") === userId && ownField(record, "workspaceId") === deps.workspaceId &&
      ownField(record, "orgId") === undefined && ownField(record, "sessionId") === undefined);
    const replaced = supersededMemoryIds(bound), wanted = foldedChatFact(fact), checkedAtMs = new Date().getTime();
    const match = bound.find((record) => !replaced.has(record.id) && liveChatFact(record, checkedAtMs) && foldedChatFact(record.content) === wanted);
    if (match === undefined) return undefined;
    const durability = await checkMemoryDurability(deps.memory, match.id);
    if (!durability.durable) return undefined;
    return { ok: true, remembered: match.content, id: match.id, alreadyStored: { storedAt: match.createdAt }, note: rememberHeldNote(deps.workspaceId, userId, match, durability.checkedAgainst) };
  } catch {
    return undefined;
  }
}

/** The note of a re-save: where the fact is, its record id and when it was stored, and the check that read it back. */
function rememberHeldNote(project: string, userId: string | undefined, record: MemoryRecord, checkedAgainst: string | undefined): string {
  const where = userId !== undefined ? `already in your memory in project ${project} (user ${userId})` : "already in project memory";
  const check = checkedAgainst === "disk" ? " and read back from disk" : "; this store cannot verify durability past its own cache";
  return `${where} as ${record.id} (stored ${record.createdAt})${check}; nothing new stored; view with /memory`;
}

/** A fact's text with whitespace runs folded to one space, trimmed, in lower case: the only equality the re-save check uses. */
function foldedChatFact(text: unknown): string | undefined {
  return typeof text === "string" ? regExpReplace(text, /\s+/gu, " ").trim().toLowerCase() : undefined;
}

/** Whether a stored record is a live fact: not expired, and no successor or retraction in its metadata. */
function liveChatFact(record: MemoryRecord, checkedAtMs: number): boolean {
  const metadata: unknown = ownField(record, "metadata");
  if (metadata === null || typeof metadata !== "object") return true;
  const expiresAt = ownField(metadata, "expiresAt");
  if (typeof expiresAt === "string" && Number.isFinite(Date.parse(expiresAt)) && Date.parse(expiresAt) <= checkedAtMs) return false;
  if (ownField(metadata, "supersededBy") !== undefined) return false;
  const envelope = ownField(metadata, MEMORY_TEMPORAL_METADATA_KEY);
  if (envelope !== null && typeof envelope === "object" && (ownField(envelope, "supersededBy") !== undefined || ownField(envelope, "invalidatedAt") !== undefined)) return false;
  const fact = ownField(metadata, "fact"), validity = fact !== null && typeof fact === "object" ? ownField(fact, "validity") : undefined;
  return !(validity !== null && typeof validity === "object" && ownField(validity, "supersededBy") !== undefined);
}
