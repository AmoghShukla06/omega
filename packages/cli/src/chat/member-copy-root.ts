/**
 * The directory a society member works in when it has its own copy of the workspace. All members share one
 * runtime and one approval gate, which are built for the user's workspace, so the member's run carries its
 * copy here for the policy rules that read its calls.
 */
import { AsyncLocalStorage } from "node:async_hooks";

const copyRoot = new AsyncLocalStorage<string | undefined>();

/** Runs a member whose tools work in `root`; undefined for one that works in the workspace itself. */
export function inMemberCopy<T>(root: string | undefined, run: () => T): T {
  return copyRoot.run(root, run);
}

export function memberCopyRoot(): string | undefined {
  return copyRoot.getStore();
}
