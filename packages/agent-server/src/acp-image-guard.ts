import { modelErrorHttpStatus, type ContentPart } from "@omega/core";
import type { AcpPromptContext, AcpSessionRecord } from "./acp-server.js";

type AcpHistoryTurn = AcpSessionRecord["history"][number];
type AcpContent = string | ContentPart[];

/**
 * Whether the provider refused a request in a way its image can explain: 400, 413, 415 or 422, or an error that speaks
 * of images and is a 404 (OpenRouter's "No endpoints found that support image input") or came inside a started stream,
 * where there is no status. A wrong key, a rate limit, a server error, a missing model or a lost connection says
 * nothing about the image.
 */
function mayRefuseImages(error: unknown): boolean {
  const status = modelErrorHttpStatus(error);
  if (status === undefined || status === 404)
    return error instanceof Error && /\bimages?\b/iu.test(error.message);
  return status === 400 || status === 413 || status === 415 || status === 422;
}

/**
 * Keeps an image the model cannot read from breaking the rest of an ACP session. The session sends its history with
 * every prompt, so an image that stays there after a refusal would fail each later prompt too.
 */
export function createAcpImageGuard(withoutImages: (content: AcpContent) => AcpContent) {
  /** Turns whose images were in a request the model answered. */
  const read = new WeakSet<AcpHistoryTurn>();

  /** Take the images out of the session's turns, except the turns in `keep`. Returns how many images were removed. */
  const remove = (session: AcpSessionRecord, keep?: WeakSet<AcpHistoryTurn>): number => {
    let removed = 0;
    session.history.forEach((turn, index) => {
      if (!Array.isArray(turn.content) || keep?.has(turn) === true) return;
      const count = turn.content.filter((part) => part.type === "image").length;
      if (count === 0) return;
      removed += count;
      session.history[index] = { ...turn, content: withoutImages(turn.content) };
    });
    return removed;
  };

  return {
    remove,
    /**
     * Await a prompt's first model call, whose request carries images. When the provider refuses it, the images leave
     * the session and the error says so. An image the model read before stays, unless there is no other. The request is
     * not sent again: the caller sees the error and decides.
     */
    async guard<T>(ctx: AcpPromptContext, call: Promise<T>): Promise<T> {
      const sent = [...ctx.session.history];
      let response: T;
      try {
        response = await call;
      } catch (error) {
        if (ctx.signal.aborted || !mayRefuseImages(error)) throw error;
        const removed = remove(ctx.session, read) || remove(ctx.session);
        if (removed === 0) throw error;
        throw new Error(
          `${error instanceof Error ? error.message : String(error)}\n` +
            `${removed} image${removed === 1 ? " was" : "s were"} removed from this session, because the model may not ` +
            "accept images. Your next prompt continues without them; the refused request was not sent again.",
          { cause: error },
        );
      }
      if (response !== undefined && !ctx.signal.aborted) for (const turn of sent) read.add(turn);
      return response;
    },
  };
}
