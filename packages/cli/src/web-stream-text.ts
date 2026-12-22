import type { ContentPart, ModelStreamEvent } from "@omega/core";
import {
  createProvisionalStreamDraft,
  streamRetractionReason,
} from "./chat/tui/live-controller-stream-draft.js";

/** The text of a message's content; other parts (images, files) carry none. */
export function webTextOf(content: string | readonly ContentPart[]): string {
  return typeof content === "string"
    ? content
    : content.map((part) => (part.type === "text" ? part.text : "")).join("");
}

/** The text of one streamed turn, kept equal to what the reader of the stream shows. */
export interface WebStreamText {
  /** One model stream event: new text goes out as `{ delta }`; a draft the runtime withdrew goes out as `{ replace }`, the text that is left. */
  onEvent(event: ModelStreamEvent, context: { readonly provisional?: boolean } | undefined): void;
  /** The run delivered `accepted`: send whatever of it the reader does not show yet, and return the whole reply. */
  settle(accepted: string): string;
}

/**
 * `omega web` shows an answer while the model writes it, before the runtime has checked it, so a draft can still be
 * withdrawn: the check refuted it, or the call is made again. The reader then shows only the text that was not.
 */
export function createWebStreamText(
  send: (frame: { readonly delta: string } | { readonly replace: string }) => void,
): WebStreamText {
  const draft = createProvisionalStreamDraft();
  let shown = "";
  return {
    onEvent(event, context) {
      if (event.kind === "model.stream.delta" && event.content !== undefined) {
        const text = webTextOf(event.content);
        if (text.length === 0) return;
        draft.noteDelta(shown.length, context?.provisional === true, true);
        shown += text;
        send({ delta: text });
      } else if (event.kind === "model.stream.retracted") {
        const cut = draft.withdraw(streamRetractionReason(event.metadata), shown.length, 0);
        if (cut === undefined || cut.keepLength === shown.length) return;
        shown = shown.slice(0, cut.keepLength);
        send({ replace: shown });
      }
    },
    settle(accepted) {
      // The text before the answer is what the agent said between tool calls; it stays.
      if (accepted.trim().length === 0 || shown.trimEnd().endsWith(accepted.trimEnd()))
        return shown;
      send(shown.length === 0 ? { delta: accepted } : { replace: accepted });
      shown = accepted;
      return shown;
    },
  };
}
