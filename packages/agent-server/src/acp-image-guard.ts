import { modelErrorHttpStatus, type ContentPart } from "@omega/core";
import type { AcpPromptContext, AcpSessionRecord } from "./acp-server.js";

type AcpHistoryTurn = AcpSessionRecord["history"][number];
type AcpContent = string | ContentPart[];

/** Words about an image or a kind of content, but not a part of a name such as `gemini-2.5-flash-image`. */
const IMAGE_TEXT =
  /(?<![\w./:-])(?:images?|image_urls?|vision|(?:content|media|mime) types?)(?![\w-])|\bcontent\b.{0,60}\b(?:must|should) be a (?:valid )?string\b/iu;
/** A request that is too long can count its images' tokens in the error, and a wrong key is no refusal of the content. */
const OTHER_CAUSE_TEXT = /\bcontext (?:length|window)\b|\bapi[ _-]?key\b/iu;

/**
 * What a failed request says about the images in it.
 * - `images`: the provider refused them. It answered 415, or its error speaks of images or of the kind of content. That
 *   can also be a 404 (OpenRouter's "No endpoints found that support image input"), or come inside a started stream,
 *   where there is no status.
 * - `unclear`: another 400, 413 or 422, which an image can cause and many other things too.
 * - `other`: a rate limit, a server error, a missing model or a lost connection.
 */
function refusalOf(error: unknown): "images" | "unclear" | "other" {
  const status = modelErrorHttpStatus(error);
  if (status === 415) return "images";
  const refused = status === 400 || status === 413 || status === 422;
  if (!refused && status !== undefined && status !== 404) return "other";
  const message = error instanceof Error ? error.message : "";
  if (IMAGE_TEXT.test(message) && !OTHER_CAUSE_TEXT.test(message)) return "images";
  return refused ? "unclear" : "other";
}

/**
 * Keeps an image the model cannot read from breaking the rest of an ACP session. The session sends its history with
 * every prompt, so an image that stays there after a refusal would fail each later prompt too.
 */
export function createAcpImageGuard(withoutImages: (content: AcpContent) => AcpContent) {
  /** Turns whose images were in a request the model answered. */
  const read = new WeakSet<AcpHistoryTurn>();
  /** Sessions whose last request with images was refused. */
  const refused = new WeakSet<AcpSessionRecord>();

  const imagesIn = (turn: AcpHistoryTurn): number =>
    Array.isArray(turn.content) ? turn.content.filter((part) => part.type === "image").length : 0;

  /** Take the images out of the session's turns, except the turns in `keep`. Returns how many images were removed. */
  const remove = (session: AcpSessionRecord, keep?: WeakSet<AcpHistoryTurn>): number => {
    let removed = 0;
    session.history.forEach((turn, index) => {
      const count = imagesIn(turn);
      if (count === 0 || turn.content === undefined || keep?.has(turn) === true) return;
      removed += count;
      session.history[index] = { ...turn, content: withoutImages(turn.content) };
    });
    return removed;
  };

  return {
    remove,
    /**
     * Await a prompt's first model call, whose request carries images. When the provider refuses the images, they leave
     * the session and the error says so. A refusal with an unclear cause leaves them in; when the next request with
     * images is refused too, they leave then. An image the model read before stays, unless there is no other. The request
     * is not sent again: the caller sees the error and decides.
     */
    async guard<T>(ctx: AcpPromptContext, call: Promise<T>): Promise<T> {
      const sent = [...ctx.session.history];
      let response: T;
      try {
        response = await call;
      } catch (error) {
        const refusal = ctx.signal.aborted ? "other" : refusalOf(error);
        if (refusal === "other") throw error;
        const first = !refused.has(ctx.session);
        refused.add(ctx.session);
        if (refusal === "unclear" && first) throw error;
        const removed = remove(ctx.session, read) || remove(ctx.session);
        // With no image left, the next refusal of one is a first one again.
        if (!ctx.session.history.some(imagesIn)) refused.delete(ctx.session);
        if (removed === 0) throw error;
        throw new Error(
          `${error instanceof Error ? error.message : String(error)}\n` +
            `${removed} image${removed === 1 ? " was" : "s were"} removed from this session, because the request ` +
            "was refused. Your next prompt continues without them; the refused request was not sent again.",
          { cause: error },
        );
      }
      if (response !== undefined && !ctx.signal.aborted) {
        refused.delete(ctx.session);
        for (const turn of sent) read.add(turn);
      }
      return response;
    },
  };
}
