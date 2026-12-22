/**
 * The file a file-system call names, for a test that records or intercepts calls by path. A store replaces its files through a directory it holds open,
 * so a call may name `/proc/self/fd/<fd>/<name>`: this gives that directory's own path plus `<name>` (the directory itself for `/proc/self/fd/<fd>/.`).
 * Any other name comes back unchanged. Call it while the descriptor is open, that is, inside the wrapped call.
 */
import { createRequire } from "node:module";

const { readlinkSync } = createRequire(import.meta.url)("node:fs") as typeof import("node:fs"); // the real module, whatever a test mocks

export function storePathOf(name: unknown): string {
  return String(name)
    .replace(/^\/proc\/self\/fd\/\d+(?=\/)/, (held) => readlinkSync(held))
    .replace(/\/\.$/, "");
}
