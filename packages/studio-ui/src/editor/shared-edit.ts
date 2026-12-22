// The source editor's live-read policy: one concern, pure. A second Studio window can save the same node while this
// window is open. Keep an unsaved draft tied to the hash it was based on, and make the person reread before applying it
// to a different file version; a draft must never be silently spliced into bytes it did not inspect.

export type SharedSourceRead = "initial" | "same" | "advanced" | "advanced-with-draft";

export function sharedSourceRead(
  currentHash: string | undefined,
  remoteHash: string,
  draftHash: string | undefined,
): SharedSourceRead {
  if (currentHash === undefined) return "initial";
  if (currentHash === remoteHash) return "same";
  return draftHash === currentHash ? "advanced-with-draft" : "advanced";
}
