/** edit-undo-copy.ts: what /undo and /redo say about a file that changed, and the copy `--force` keeps of it. */
import { mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

const COPIES_DIR = ".omega/undo-copies";

export const CHANGED_SINCE = "the file is not as Omega left it";
export const forceHint = (command: "undo" | "redo"): string =>
  `/${command} --force ${command === "undo" ? "undoes" : "redoes"} it anyway, and first keeps a copy of the file as it is now in ${COPIES_DIR}`;
export const keptCopyNote = (copies: readonly string[]): string =>
  `The file${copies.length === 1 ? "" : "s"} had changed. The text from before this is in ${copies.join(", ")}`;

/** Copies the file as it is now, and says where to. Throws, with a reason for the user, when it cannot. */
export function keepCopy(workspaceRoot: string, file: string): string {
  try {
    if (!statSync(file).isFile()) throw new Error("it is not a regular file");
    const directory = path.join(realpathSync(workspaceRoot), ...COPIES_DIR.split("/"));
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    if (realpathSync(directory) !== directory) throw new Error(`${COPIES_DIR} is a link`);
    const name = `${new Date().toISOString().replace(/[:.]/gu, "-")}-${path.basename(file)}`;
    writeFileSync(path.join(directory, name), readFileSync(file), { flag: "wx", mode: 0o600 });
    return `${COPIES_DIR}/${name}`;
  } catch (error) {
    throw new Error(
      `no copy of the file could be kept (${error instanceof Error ? error.message : String(error)})`,
    );
  }
}
