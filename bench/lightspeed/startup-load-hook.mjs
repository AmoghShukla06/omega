// ESM load hook used only by startup-syscalls.mjs. Node runs it in the loader worker, so it writes one
// event per unique file module to the inherited fd 3; the parent folds those events into a module count.
import { writeSync } from "node:fs";

const seen = new Set();

export async function load(url, context, nextLoad) {
  if (url.startsWith("file:") && !seen.has(url)) {
    seen.add(url);
    try {
      writeSync(3, `${JSON.stringify({ kind: "module-load", url })}\n`);
    } catch {
      // The parent may have closed fd 3 after a timeout.
    }
  }
  return nextLoad(url, context);
}
