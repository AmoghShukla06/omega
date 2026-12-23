/**
 * S4 — the OPTIONAL model stage, behind a one-function port.
 *
 * ## Why the port is `(prompt) => Promise<string>` and not a `ModelProvider`
 *
 * The memory layer must not acquire a dependency on the provider stack. A one-function port means:
 * the live path can hand it a real OAuth-backed provider; a test can hand it a fixture; an air-gapped
 * deployment simply never sets it and the cascade stays fully deterministic. It also makes the trust
 * boundary obvious — everything crossing it is a `string`, and every `string` is untrusted.
 *
 * ## The prompt states the schema, and the parser assumes it was ignored
 *
 * `buildExtractionPrompt` renders the ontology's actual entity types and relation types, with their
 * declared domains and ranges, into the instruction. That is the honest version of "ontology-guided
 * extraction": the model is told the schema it must satisfy rather than being asked to invent one.
 *
 * `parseExtractionProposal` then assumes none of it was honoured. It accepts a fenced or bare JSON
 * object, tolerates a leading prose preamble, and discards every malformed member individually rather
 * than failing the whole proposal — one bad relation must not cost the run every good entity. What it
 * returns is still only a PROPOSAL: `cascade.ts` applies grounding and conformance afterwards, and
 * that is where the actual safety lives. This file's job is to fail softly and never throw into the
 * ingest path.
 */

import type { MemoryOntology } from "../ontology/types.js";
import type {
  MemoryExtractionModelStage,
  MemoryExtractionProposal,
  ProposedEntity,
  ProposedRelation
} from "./types.js";

/** The untrusted text channel into the memory layer. */
export type MemoryExtractionCompletion = (prompt: string) => Promise<string>;

/** Completion callback and stage identity, with an optional advisory entity cap in the prompt. */
export interface ModelExtractionStageOptions {
  /** Stable identity recorded on everything this stage proposes (e.g. the model id). */
  readonly id: string;
  /**
   * The model call: takes a prompt, returns the raw reply. The reply is untrusted text and is parsed
   * and validated against the ontology before anything is believed.
   */
  readonly complete: MemoryExtractionCompletion;
  /**
   * Cap on entities requested. Advisory in the prompt; the cascade's own cap is what actually binds.
   * When omitted, the prompt states no cap.
   */
  readonly maxEntities?: number;
}

/** Wrap a completion function as a validated {@link MemoryExtractionModelStage}. */
export function createModelExtractionStage(options: ModelExtractionStageOptions): MemoryExtractionModelStage {
  return {
    id: options.id,
    async propose(input) {
      const prompt = buildExtractionPrompt({
        text: input.text,
        ontology: input.ontology,
        known: input.known.map((entity) => entity.name),
        ...(options.maxEntities !== undefined ? { maxEntities: options.maxEntities } : {})
      });
      let raw: string;
      try {
        raw = await options.complete(prompt);
      } catch {
        // A model failure must degrade the cascade to its deterministic result, never fail an ingest.
        // Losing S4 loses enrichment; throwing here would lose the memory itself.
        return { entities: [], relations: [] };
      }
      return parseExtractionProposal(raw);
    }
  };
}

/** Source text, ontology, known surface forms and optional requested entity cap for an extraction prompt. */
export interface ExtractionPromptInput {
  /** The source text being extracted from. */
  readonly text: string;
  /** The ontology the proposals must fit; its type ids are rendered into the prompt. */
  readonly ontology: MemoryOntology;
  /** Surface forms the deterministic stages already found, so the model spends its attention elsewhere. */
  readonly known: readonly string[];
  /** Cap stated in the prompt ("Emit at most N entities"). When omitted, no cap is stated. */
  readonly maxEntities?: number;
}

/** Render the ontology into an instruction. Pure — the same ontology and text give the same prompt. */
export function buildExtractionPrompt(input: ExtractionPromptInput): string {
  const types = input.ontology.entityTypeIds
    .map((typeId) => {
      const spec = input.ontology.entityType(typeId);
      return spec === undefined ? undefined : `- ${spec.id}: ${spec.description}`;
    })
    .filter((line): line is string => line !== undefined)
    .join("\n");
  const relations = input.ontology.relationTypeIds
    .map((relationId) => {
      const spec = input.ontology.relationType(relationId);
      return spec === undefined
        ? undefined
        : `- ${spec.id}: ${spec.description} (subject must be one of [${spec.domain.join(", ")}]; object must be one of [${spec.range.join(", ")}])`;
    })
    .filter((line): line is string => line !== undefined)
    .join("\n");
  const known = input.known.length === 0 ? "(none)" : input.known.map((name) => `- ${name}`).join("\n");

  return [
    "You are an extraction stage in a governed memory pipeline. Extract entities and relations from",
    "the SOURCE TEXT below, conforming to the ONTOLOGY.",
    "",
    "Hard rules:",
    "1. Every entity `name` you emit MUST appear VERBATIM in the SOURCE TEXT. Anything that does not",
    "   appear verbatim is discarded downstream, so emitting it only wastes your output.",
    "2. Use only the entity type ids and relation ids listed. Never invent a type.",
    "3. A relation is only useful if its subject type is in that relation's domain and its object type",
    "   is in its range. A non-conforming relation is downgraded to a plain co-occurrence downstream.",
    "4. The ALREADY FOUND list has been extracted deterministically. Do not restate those entities;",
    "   spend your output on what a pattern matcher cannot see (roles, organizations, policies,",
    "   and the relations between them).",
    "5. Reply with ONE JSON object and nothing else.",
    "",
    "ENTITY TYPES:",
    types,
    "",
    "RELATION TYPES:",
    relations,
    "",
    "ALREADY FOUND (do not restate):",
    known,
    "",
    "SOURCE TEXT:",
    "---",
    input.text,
    "---",
    "",
    "Reply with exactly this JSON shape:",
    '{"entities":[{"name":"<verbatim span>","typeId":"<entity type id>"}],',
    ' "relations":[{"subject":"<entity name>","predicate":"<relation id>","object":"<entity name>"}]}',
    input.maxEntities === undefined ? "" : `Emit at most ${input.maxEntities} entities.`
  ]
    .filter((line) => line.length > 0 || line === "")
    .join("\n");
}

/**
 * Parse an untrusted completion into a proposal. Never throws; every malformed member is dropped
 * individually so one bad relation cannot cost the run every good entity.
 */
export function parseExtractionProposal(raw: string): MemoryExtractionProposal {
  const parsed = firstJsonObject(raw);
  if (parsed === undefined) {
    return { entities: [], relations: [] };
  }
  const entities: ProposedEntity[] = [];
  const relations: ProposedRelation[] = [];
  const rawEntities = (parsed as { entities?: unknown }).entities;
  if (Array.isArray(rawEntities)) {
    for (const candidate of rawEntities) {
      if (typeof candidate !== "object" || candidate === null) {
        continue;
      }
      const name = (candidate as { name?: unknown }).name;
      if (typeof name !== "string" || name.trim().length < 2) {
        continue;
      }
      const typeId = (candidate as { typeId?: unknown }).typeId;
      const confidence = (candidate as { confidence?: unknown }).confidence;
      entities.push({
        name: name.trim(),
        ...(typeof typeId === "string" && typeId.length > 0 ? { typeId } : {}),
        ...(typeof confidence === "number" && Number.isFinite(confidence) ? { confidence } : {})
      });
    }
  }
  const rawRelations = (parsed as { relations?: unknown }).relations;
  if (Array.isArray(rawRelations)) {
    for (const candidate of rawRelations) {
      if (typeof candidate !== "object" || candidate === null) {
        continue;
      }
      const subject = (candidate as { subject?: unknown }).subject;
      const predicate = (candidate as { predicate?: unknown }).predicate;
      const object = (candidate as { object?: unknown }).object;
      if (typeof subject !== "string" || typeof predicate !== "string" || typeof object !== "string") {
        continue;
      }
      if (subject.trim().length === 0 || predicate.trim().length === 0 || object.trim().length === 0) {
        continue;
      }
      const confidence = (candidate as { confidence?: unknown }).confidence;
      relations.push({
        subject: subject.trim(),
        predicate: predicate.trim(),
        object: object.trim(),
        ...(typeof confidence === "number" && Number.isFinite(confidence) ? { confidence } : {})
      });
    }
  }
  return { entities, relations };
}

/**
 * Find the first balanced JSON object in a completion, tolerating a fence and a prose preamble.
 * Brace counting is done outside string literals so a `{` inside a quoted value cannot unbalance it.
 *
 * Exported because `model-passes.ts` parses three different shapes out of the same untrusted channel.
 * One extractor for all four parsers means a completion that one of them can read is readable by all
 * of them — two implementations would diverge on exactly the malformed output that matters.
 */
export function firstJsonObject(raw: string): Record<string, unknown> | undefined {
  if (typeof raw !== "string") {
    return undefined;
  }
  const text = raw.replace(/^\s*```(?:json)?\s*/i, "").replace(/(?<!\s)\s*```\s*$/i, "");
  const start = text.indexOf("{");
  if (start < 0) {
    return undefined;
  }
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }
    if (char === '"') {
      inString = true;
    } else if (char === "{") {
      depth += 1;
    } else if (char === "}") {
      depth -= 1;
      if (depth === 0) {
        try {
          const value: unknown = JSON.parse(text.slice(start, index + 1));
          return typeof value === "object" && value !== null && !Array.isArray(value)
            ? (value as Record<string, unknown>)
            : undefined;
        } catch {
          return undefined;
        }
      }
    }
  }
  return undefined;
}
