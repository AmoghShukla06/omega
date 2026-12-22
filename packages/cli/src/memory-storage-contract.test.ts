import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { INPUT_HISTORY_CAP, INPUT_HISTORY_MAX_ENTRY_BYTES, INPUT_HISTORY_MAX_FILE_BYTES } from "./chat/tui/input-history-store.js";

const read = (relative: string): string => readFileSync(new URL(`../../../${relative}`, import.meta.url), "utf8");

describe("memory storage documentation matches the retained conversation contract", () => {
  it("defines stored start in the docs and public TSDoc, not as an input span", () => {
    const docs = read("docs/public-docs/memory/write-guards-scanning.md");
    const tsdoc = read("packages/memory/src/guards/types.ts");
    expect(docs).toContain("where its `[REDACTED:<detector>]` label begins in the stored text");
    expect(docs).toContain("an offset in the original would give away the length of each value masked before it");
    expect(tsdoc).toContain("Stored `start` is the offset where the `[REDACTED:<detector>]` label begins in the stored text");
    expect(tsdoc).toContain("it reveals no earlier masked value's length");
  });

  it("keeps the GuardFinding invariant the memory book cites, scoped to secret and pii findings", () => {
    const tsdoc = read("packages/memory/src/guards/types.ts");
    // docs/memory/11-extending.md 11.6.6 cites this invariant at types.ts:48-51.
    expect(tsdoc.split("\n").slice(47, 51).join("\n")).toContain("INVARIANT: `redactedPreview` never contains the full matched value");
    expect(tsdoc).toContain("A write keeps a secret/PII finding as kind and location only");
    expect(tsdoc).toContain("poison and detector-error findings keep preview, span and message");
  });

  it("says TUI input history keeps the lines you submit, trimmed but otherwise as typed, secrets included", () => {
    const docs = read("docs/public-docs/get-started/project-structure-reference.md");
    expect(docs).toContain("`$OMEGA_HOME/chat-input-history.jsonl`");
    // App.tsx trims submitted lines before rememberInputLine, expands paste tokens, and saves
    // nonempty drafts untrimmed on clear/exit. Early returns exclude some submissions from history.
    // Pin the current prose without losing the old assertions' retention and memory-scope warnings.
    expect(docs).toContain("Unlike masked memory, its `text` entries retain secrets and personal data: submitted lines trimmed but otherwise as typed, full pastes, and drafts cleared with Ctrl-C or left on exit.");
    expect(docs).toContain("See [Sessions and context](../chat/sessions-and-context.md#input-history) for lines excluded from saving.");
    expect(docs).toContain("its masked-memory notice covers neither session records nor TUI history.");
  });

  it("says each open chat trims the TUI input history on its own line and byte count", () => {
    const docs = read("docs/public-docs/get-started/project-structure-reference.md");
    // Lead ruling 468 (c): each chat keeps its own line and byte counters (input-history-store.ts:83-84), read from the
    // file when it opens (:94-95, via load at App.tsx:476 and :1400) and grown by its own appends (:127-128); it trims
    // when either passes (:129), keeping the newest entries that fit both caps (:132, :135-143), so several open chats
    // can grow the file past them. The 4 MiB is not a whole-file limit, so the page no longer says "It keeps at most 4 MiB".
    expect(docs).toContain("Each chat trims history after its own count passes 1,064 lines or 4 MiB, keeping the newest entries fitting both 1,000 entries and 4 MiB. Concurrent chats can exceed these limits between trims.");
    // Entries over 64 KiB are neither appended nor recalled (input-history-store.ts:111, :64);
    // compaction is by count and bytes only, never age (:129, :138).
    expect(docs).toContain("Entries over 64 KiB are excluded; there is no age limit.");
    expect(docs).not.toContain("at most 4 MiB");
  });

  it("distinguishes session credential masking from the memory write gate and warns about retained secrets and personal data", () => {
    const docs = read("docs/public-docs/get-started/project-structure-reference.md");
    expect(docs).toContain("Workspace session records (`.omega/chat-sessions.v2/records/<run>.json`) keep replies and **what you typed** in `metadata.transcript[n].content`.");
    // session-store-v2.ts writeJsonAtomic calls stringifyRedacted with knownSecretValues;
    // redactSecretsInText masks held values, recognised shapes and secret-name assignments, not all PII.
    expect(docs).toContain("Saving masks only recognised key shapes (`ghp_...`, `sk-...`), values beside secret-like names and keys Omega holds.");
    expect(docs).toContain("Other secrets and personal data remain and can reappear on resume.");
    expect(docs).toContain("The memory write gate does not redact conversation records on save this release; its masked-memory notice covers neither session records nor TUI history.");
  });

  it("the chat page says where the input history is, what it keeps, its limits, how to clear it and that no switch exists", () => {
    const docs = read("docs/public-docs/chat/sessions-and-context.md");
    expect(docs).not.toContain("nothing under your home directory");
    expect(docs).toContain("also keeps your typed input in `$OMEGA_HOME/chat-input-history.jsonl` (`~/.omega/` by default)");
    expect(docs).toContain("### Input history");
    expect(docs).toContain("a paste in full, a draft you clear with Ctrl-C, and a draft still in the composer when you exit");
    expect(docs).toContain("Nothing masks this file.");
    // The limits the page states are the store's own.
    expect(INPUT_HISTORY_CAP).toBe(1000);
    expect(INPUT_HISTORY_MAX_ENTRY_BYTES).toBe(64 * 1024);
    expect(INPUT_HISTORY_MAX_FILE_BYTES).toBe(4 * 1024 * 1024);
    // Lead ruling 468 (a): the sentences on what is saved and what is not, split after "/attach" as wired
    // (App.tsx:2195, the early returns at :2202-2273 before :2281).
    expect(docs).toContain("The full-screen chat saves the lines you submit to `chat-input-history.jsonl`, with surrounding whitespace trimmed and nothing else changed, secrets included. It does not save an answer to an open slash-command question or `/attach`. It also skips an answer to an MCP bridge offer, a line you send with Ctrl+S while a turn is running, and `/pause` and `/resume` while chat is driving a managed task.");
    // Lead ruling 468 (c): the trim is per chat, by lines and by bytes (input-history-store.ts:83-84, :94-95, :127-129),
    // and keeps the newest entries within both caps (:132, :135-143), in place of "It keeps the newest 1,000 entries and
    // at most 4 MiB: once the file passes 1,064 lines or 4 MiB, it is rewritten to the newest entries within both limits."
    expect(docs).toContain("Each open chat trims the file once its own running count passes 1,064 lines or 4 MiB. A trim keeps the newest entries that fit within both 1,000 entries and 4 MiB. With several chats open at once, the file can grow past these limits before one of them trims it.");
    expect(docs).not.toContain("at most 4 MiB");
    expect(docs).toContain("An entry over 64 KiB is not stored");
    expect(docs).toContain("nothing removes an entry by age");
    expect(docs).toContain("To clear it, delete the file while no full-screen chat is running; `/clear`, `/new` and `/delete confirm` do not touch it.");
    expect(docs).toContain("There is no setting to turn it off in this release.");
  });

  it("the chat page says what a session record keeps, its limits, how to clear it and that no switch exists", () => {
    const docs = read("docs/public-docs/chat/sessions-and-context.md");
    expect(docs).toContain("A session record keeps your messages and replies, including personal data as typed.");
    // The c2.1 CREDSTORE delta-2 site row (0dfe011568) replaced the lead ruling 488 (d) key-shape sentence: it masks by shape
    // and by knownSecretValues (environmentSecretValues plus the connect store, connect/known-secret-values.ts), and
    // redactSecretsInText (packages/core/src/secret-redaction.ts) keeps only exact values of 8+ characters.
    expect(docs).toContain("On save, the session store masks known credential patterns and selected credential values of at least eight characters from its environment and connect store. Unknown credentials can remain as typed.");
    expect(docs).toContain("a masked-memory notice does not mean a session record was redacted");
    expect(docs).toContain("Records have no size or age limit and stay unless you delete them: `/delete confirm` empties the current session's stored transcript");
    expect(docs).toContain("There is no setting to turn session saving off");
  });

  it("the file table and the key reference point at the input history", () => {
    // Lead ruling 423: the row used to say "as typed" (the line is trimmed, App.tsx:2195) and "(the newest 1,000)" as
    // the file's size, while one chat lets the file reach 1,064 entries before it rewrites it (input-history-store.ts:129).
    // Lead ruling 468: the parenthesis says what a trim does, not what the file holds between trims: each open chat
    // trims it on its own count (:83-84, :127-129) back to at most the newest 1,000 entries (:138, :144-145).
    // The integrated inventory also names drafts, omitted lines, the byte cap, and the closed-chat deletion condition.
    // Keep those stronger qualifications; restoring the old "Every line" text would contradict the storage contract.
    const installation = read("docs/public-docs/get-started/installation.md");
    expect(installation).toContain("| `~/.omega/chat-input-history.jsonl` | full-screen `omega chat` | Lines you submit, trimmed, and drafts as typed; some lines are not saved. Secrets are included, without masking. When a chat trims the file, it keeps at most 1,000 entries and 4 MiB. Delete it with every chat closed to clear it. See [Input history](../chat/sessions-and-context.md#input-history) |");
    expect(installation).not.toContain("Every line you submit, trimmed, secrets included");
    // Lead ruling 488 (c): project-structure's ~/.omega/ row said "(input as typed, like shell history)"; the line is
    // trimmed (App.tsx:2195) and some lines are never saved (the early returns at App.tsx:2202-2273, before :2281).
    // Lead ruling 508 (c): the row also names the drafts, which are stored untrimmed, as typed (a draft cleared with
    // Ctrl-C at App.tsx:1951-1955, the draft left at exit at :1501-1509). This pin replaces the 488 row pin.
    expect(read("docs/public-docs/get-started/project-structure.md")).toContain("| `~/.omega/` (or `OMEGA_HOME`) | Your credentials from `omega login`, user configuration, caches and the TUI's `chat-input-history.jsonl` (the lines you submit, trimmed, and drafts as typed; some lines are not saved) |");
    expect(read("docs/public-docs/chat/customize.md")).toContain("[Input history](sessions-and-context.md#input-history)");
  });
});
