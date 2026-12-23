/**
 * The run side of tool-media eviction. A run's media budget (`createToolMediaAdmissionBudget` with
 * `onEvict`) releases the oldest media of tools whose `resultMediaRetention` is `"recent"` when newer
 * media needs the room; this window owns that budget, remembers exactly which part objects were
 * released and takes them out of the run's transcript, so no later model request carries them.
 *
 * Each evicted part becomes a text placeholder in its tool message, `[image:image/png omitted: moved
 * out of the model's context to make room for newer tool media]`, and the message keeps its JSON
 * result text, so the model still reads what the call did. A message is replaced, never mutated:
 * requests already sent, checkpoints and hooks that hold the old message object keep what they saw.
 *
 * The window follows the call, not the part object: when an `afterTool` middleware returns a result
 * whose media is not the parts the registry admitted, `readmit` gives the call's room back and admits
 * the replacement in its place, so the transcript's parts are always the ones the budget holds.
 */
import { toolResultMediaPlaceholder } from "./model-provider-media.js";
import {
  OMEGA_TOOL_MEDIA_MAX_ENCODED_BYTES_PER_RUN,
  OMEGA_TOOL_MEDIA_MAX_PARTS_PER_RUN,
  createToolMediaAdmissionBudget,
  type ToolMediaAdmissionBudget,
  type ToolMediaAdmissionLimits
} from "./tools.js";
import type { ContentPart, JsonObject, Message, ToolAnnotations, ToolResult } from "./types.js";

/** The reason an evicted part's placeholder gives. */
export const OMEGA_TOOL_MEDIA_EVICTED_REASON = "moved out of the model's context to make room for newer tool media";

/** One run's tool-media budget and its record of evicted media. */
export interface RunToolMediaWindow {
  /** The run's budget: pass it as `ToolRegistry.execute`'s `mediaAdmission`. */
  readonly admission: ToolMediaAdmissionBudget;
  /**
   * Call after a call's result was rewritten (an `afterTool` middleware) with the registry's result
   * and the rewrite. When the rewrite carries other media than the parts the registry admitted, the
   * call's reservation is released and the rewrite's media is admitted in its place, replaceable when
   * the tool is `"recent"` (as fresh frozen part objects, so the window can name them). Media that does
   * not fit is left out, as the registry leaves out an emission: the result says so in its metadata,
   * and fails when the tool's `resultMedia` requires it. If a newer call already evicted the call's own
   * media, the replacement leaves the view with it. Returns the result to keep.
   */
  readmit(executed: ToolResult, rewritten: ToolResult): ToolResult;
  /**
   * Replaces every remembered part in `messages` with its placeholder, in place in the array (each
   * changed message is a new object), and returns how many messages changed. A no-op until a part is
   * evicted.
   */
  prune(messages: Message[]): number;
  /** How many parts have been evicted so far in this run. */
  evictedParts(): number;
}

/**
 * Creates one run's budget (`limits`, from the runtime's `toolMediaBudget`) and its eviction record.
 * `annotationsOf` names a tool's annotations, for `readmit`.
 */
export function createRunToolMediaWindow(
  limits: ToolMediaAdmissionLimits = resolveToolMediaBudget(undefined),
  annotationsOf: (toolName: string) => ToolAnnotations | undefined = () => undefined
): RunToolMediaWindow {
  const evicted = new WeakSet<ContentPart>();
  // The parts arrays the budget released, and how to release each array still held: the registry's
  // final reservation is the very array a result's `media` holds.
  const evictedArrays = new WeakSet<readonly ContentPart[]>();
  const releases = new WeakMap<readonly ContentPart[], () => void>();
  let evictedCount = 0;
  let unpruned = false;
  const remember = (parts: readonly ContentPart[], counted = true): void => {
    for (const part of parts) {
      if (evicted.has(part)) continue;
      evicted.add(part);
      if (counted) evictedCount += 1;
    }
    unpruned = unpruned || parts.length > 0;
  };
  const budget = createToolMediaAdmissionBudget(limits, {
    onEvict(parts) {
      evictedArrays.add(parts);
      remember(parts);
    }
  });
  const admission: ToolMediaAdmissionBudget = {
    reserve(parts, options) {
      const reservation = budget.reserve(parts, options);
      if (reservation.accepted) releases.set(parts, reservation.release);
      return reservation;
    },
    snapshot: () => budget.snapshot()
  };
  return {
    admission,
    readmit(executed, rewritten) {
      // Only a successful result's media reaches the transcript (the runtime's tool message).
      const before = executed.ok ? executed.media ?? [] : [];
      const after = rewritten.ok ? rewritten.media ?? [] : [];
      if (before.length === after.length && before.every((part, index) => part === after[index])) return rewritten;
      const ownMediaEvicted = executed.media !== undefined && evictedArrays.has(executed.media);
      if (executed.media !== undefined) releases.get(executed.media)?.();
      if (after.length === 0) return rewritten;
      // Fresh frozen objects: a middleware may return the same part object for many calls (a constant
      // "redacted" image), and evicting one call's must not take another call's out of the transcript.
      // The middleware is host code, so its parts are measured as returned, without the registry's
      // deep detach of tool-owned objects.
      const media = Object.freeze(after.map((part) => Object.freeze({ ...part }) as ContentPart));
      if (ownMediaEvicted) {
        remember(media, false); // the call's parts were counted when they were evicted
        return { ...rewritten, media };
      }
      const annotations = annotationsOf(rewritten.name);
      const reservation = admission.reserve(
        media,
        annotations?.resultMediaRetention === "recent" ? { replaceable: true } : undefined
      );
      if (reservation.accepted) return { ...rewritten, media };
      const metadata: JsonObject = rewritten.metadata ?? {};
      const count = (key: string): number => (typeof metadata[key] === "number" ? metadata[key] as number : 0);
      const required = new Set<string>(annotations?.resultMedia ?? []);
      if (media.some((part) => required.has(part.type))) {
        return {
          id: rewritten.id,
          name: rewritten.name,
          ok: false,
          content: null,
          error: reservation.reason,
          metadata: {
            ...metadata,
            mediaAdmissionRejected: true,
            mediaAdmissionRejectionReason: "budget_exceeded",
            emittedMediaParts: reservation.parts,
            ...(reservation.encodedBytes !== undefined ? { emittedMediaEncodedBytes: reservation.encodedBytes } : {})
          }
        };
      }
      // Counted on top of what the registry already left out of this call; like the registry's, the
      // byte total is given only while the bytes of every omitted part are known.
      const { media: _omitted, ...kept } = rewritten;
      const { omittedMediaEncodedBytes: _bytes, ...rest } = metadata;
      const priorParts = count("omittedMediaParts");
      const bytesKnown = reservation.encodedBytes !== undefined &&
        (priorParts === 0 || typeof metadata.omittedMediaEncodedBytes === "number");
      return {
        ...kept,
        metadata: {
          ...rest,
          mediaAdmissionOmitted: true,
          omittedMediaParts: priorParts + reservation.parts,
          mediaAdmissionOmissionReason: "budget_exceeded",
          ...(bytesKnown ? { omittedMediaEncodedBytes: count("omittedMediaEncodedBytes") + reservation.encodedBytes! } : {})
        }
      };
    },
    prune(messages) {
      if (!unpruned) return 0;
      unpruned = false;
      let changed = 0;
      for (let index = 0; index < messages.length; index += 1) {
        const message = messages[index]!;
        if (message.role !== "tool" || typeof message.content === "string") continue;
        if (!message.content.some((part) => evicted.has(part))) continue;
        messages[index] = {
          ...message,
          content: message.content.map((part): ContentPart =>
            part.type !== "text" && evicted.has(part)
              ? { type: "text", text: toolResultMediaPlaceholder(part, OMEGA_TOOL_MEDIA_EVICTED_REASON) }
              : part
          )
        };
        changed += 1;
      }
      return changed;
    },
    evictedParts: () => evictedCount
  };
}

/**
 * The runtime's `toolMediaBudget` option with its defaults filled in: 16 parts and 16 MiB, and
 * one-at-a-time eviction unless `evictToParts` is set. Each limit must be a whole number of 0 or more;
 * 0 parts lets no tool media reach the model. `evictToParts` must also be at most `maxParts`.
 *
 * @throws Error naming the bad field when a limit is not a non-negative safe integer, or when
 * `evictToParts` is over `maxParts`.
 */
export function resolveToolMediaBudget(option: Partial<ToolMediaAdmissionLimits> | undefined): ToolMediaAdmissionLimits {
  const limit = (name: keyof ToolMediaAdmissionLimits, fallback: number): number => {
    const value = option?.[name];
    if (value === undefined) return fallback;
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
      throw new Error(`toolMediaBudget.${name} must be a whole number of 0 or more, got ${String(value)}.`);
    }
    return value;
  };
  const maxParts = limit("maxParts", OMEGA_TOOL_MEDIA_MAX_PARTS_PER_RUN);
  const maxEncodedBytes = limit("maxEncodedBytes", OMEGA_TOOL_MEDIA_MAX_ENCODED_BYTES_PER_RUN);
  // Left out unless set, so the resolved default stays the two ceilings alone.
  if (option?.evictToParts === undefined) return { maxParts, maxEncodedBytes };
  const evictToParts = limit("evictToParts", maxParts);
  if (evictToParts > maxParts) {
    throw new Error(`toolMediaBudget.evictToParts must be at most maxParts (${maxParts}), got ${evictToParts}.`);
  }
  return { maxParts, maxEncodedBytes, evictToParts };
}
