/**
 * The line shown under an answer that an independent check refuted or could not confirm. It is kept as metadata of the
 * answer's own message: the transcript has no extra row, the saved text stays as the model wrote it, and both a resumed
 * chat and the next model request still say the answer was not confirmed.
 */
import type { Message } from "@omega/core";
import { ownField } from "../own-fields.js";

const ANSWER_CAVEAT_METADATA_KEY = "omegaAnswerCaveat";
const ANSWER_CAVEAT_MAX_CHARS = 1_000;

export function withAnswerCaveat(message: Message, caveat: string | undefined): Message {
  return caveat === undefined || caveat.trim().length === 0
    ? message
    : {
        ...message,
        metadata: {
          ...(message.metadata ?? {}),
          [ANSWER_CAVEAT_METADATA_KEY]: caveat.slice(0, ANSWER_CAVEAT_MAX_CHARS),
        },
      };
}

/** A caveat read from a message or a saved row; undefined for anything but a bounded string. */
export function validAnswerCaveat(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= ANSWER_CAVEAT_MAX_CHARS
    ? value
    : undefined;
}

export function answerCaveatOf(message: Message): string | undefined {
  const metadata = message.metadata;
  return metadata === undefined ||
    metadata === null ||
    typeof metadata !== "object" ||
    Array.isArray(metadata)
    ? undefined
    : validAnswerCaveat(ownField(metadata, ANSWER_CAVEAT_METADATA_KEY));
}

/** The conversation as a model reads it: an answer with a caveat says so. */
export function withCaveatsForModel(history: readonly Message[]): Message[] {
  return history.map((message) => {
    const caveat = answerCaveatOf(message);
    if (caveat === undefined || typeof message.content !== "string") return message;
    const { [ANSWER_CAVEAT_METADATA_KEY]: _shown, ...metadata } = message.metadata ?? {};
    return {
      ...message,
      content: `${message.content}\n\n[shown to the user with this answer: ${caveat} Check again before relying on it.]`,
      metadata,
    };
  });
}
