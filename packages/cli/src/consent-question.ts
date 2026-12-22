/** Asks a yes-or-no question about a list of commands on the terminal, and keeps both right when the window changes size. */
import { createInterface, type Interface } from "node:readline/promises";
import { CONSENT_ANSWERS, type ConsentCommandList, consentQuestion } from "./consent-text.js";

/** How long the window must keep its size before the list is printed again: dragging an edge sends many changes. */
const RESIZE_SETTLES_MS = 300;

/**
 * Prints the list and asks. A window that changes size while the question is open may have dropped, cut or redrawn rows in a
 * way Omega cannot see, so the question is withdrawn, what was typed is discarded, and the list is printed and asked again
 * for the new size.
 */
export async function askAboutCommands(
  list: ConsentCommandList,
  question: string,
  input: NodeJS.ReadableStream,
  output: NodeJS.WriteStream,
): Promise<boolean> {
  const rl = createInterface({ input, output, prompt: "" });
  let closed = false;
  rl.once("close", () => {
    closed = true;
  });
  try {
    while (!closed) {
      const { columns, rows } = output;
      const asked = consentQuestion(list, question, { columns, rows });
      output.write(asked.above);
      const resized = new AbortController();
      const onResize = (): void => {
        if (output.columns !== columns || output.rows !== rows) resized.abort();
      };
      output.on("resize", onResize);
      try {
        const answer = await rl.question(`${asked.question}${CONSENT_ANSWERS}`, {
          signal: resized.signal,
        });
        return /^\s*y(?:es)?\s*$/iu.test(answer);
      } catch (error) {
        if (!resized.signal.aborted) throw error;
      } finally {
        output.off("resize", onResize);
      }
      await sizeSettled(output, rl);
      // What was typed while the size settled was typed at the old list. Read what is waiting, then empty the line.
      await new Promise((resolve) => setImmediate(resolve));
      // Ctrl-C and Ctrl-D close the reader. Writing to it then would open the input again, and the command would not end.
      if (closed) break;
      rl.write(null, { ctrl: true, name: "e" });
      rl.write(null, { ctrl: true, name: "u" });
    }
    return false;
  } finally {
    rl.close();
  }
}

/** Waits until the window has kept its size, or the reader is closed. */
function sizeSettled(output: NodeJS.WriteStream, rl: Interface): Promise<void> {
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      output.off("resize", again);
      rl.off("close", done);
      resolve();
    };
    let timer = setTimeout(done, RESIZE_SETTLES_MS);
    function again(): void {
      clearTimeout(timer);
      timer = setTimeout(done, RESIZE_SETTLES_MS);
    }
    output.on("resize", again);
    rl.once("close", done);
  });
}
