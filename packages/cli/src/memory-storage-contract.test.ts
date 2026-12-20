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

  it("says TUI input history trims submitted lines and masks secret-looking text", () => {
    const docs = read("docs/public-docs/get-started/project-structure-reference.md");
    expect(docs).toContain("`$OMEGA_HOME/chat-input-history.jsonl`");
    // App.tsx trims submitted lines before rememberInputLine, expands paste tokens, and saves
    // nonempty drafts untrimmed on clear/exit. The store masks secret-shaped text before persistence.
    expect(docs).toContain("Its `text` entries are submitted lines, full pastes, and drafts cleared with Ctrl-C or left on exit; secret-looking strings are masked by default with the shared detector.");
    expect(docs).toContain("See [Sessions and context](../chat/sessions-and-context.md#input-history) for lines excluded from saving.");
    expect(docs).toContain("its masked-memory notice covers neither session records nor TUI history.");
  });

  it("says TUI input history supports retention and atomic clearing", () => {
    const docs = read("docs/public-docs/get-started/project-structure-reference.md");
    expect(docs).toContain("History defaults to the newest 1,000 entries and 4 MiB. Set `chat.inputHistory.retention` in `~/.omega/config.json` to `{ \"days\": 30 }`, `{ \"count\": 200 }`, or `\"off\"`; `maskSecrets` defaults to true.");
    expect(docs).toContain("Entries over 64 KiB are excluded, and file replacements are atomic so concurrent chats do not restore cleared lines.");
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

  it("the chat page says where the input history is, what it keeps, its limits, how to clear it and its settings", () => {
    const docs = read("docs/public-docs/chat/sessions-and-context.md");
    expect(docs).not.toContain("nothing under your home directory");
    expect(docs).toContain("also keeps your typed input in `$OMEGA_HOME/chat-input-history.jsonl` (`~/.omega/` by default)");
    expect(docs).toContain("### Input history");
    expect(docs).toContain("a paste in full, a draft you clear with Ctrl-C, and a draft still in the composer when you exit");
    expect(docs).toContain("Secret-looking strings are masked before they are written, using Omega's shared secret detector.");
    // The limits the page states are the store's own.
    expect(INPUT_HISTORY_CAP).toBe(1000);
    expect(INPUT_HISTORY_MAX_ENTRY_BYTES).toBe(64 * 1024);
    expect(INPUT_HISTORY_MAX_FILE_BYTES).toBe(4 * 1024 * 1024);
    expect(docs).toContain("The full-screen chat saves the lines you submit to `chat-input-history.jsonl`, with surrounding whitespace trimmed. Secret-looking strings are masked before they are written, using Omega's shared secret detector. It does not save an answer to an open slash-command question or `/attach`. It also skips an answer to an MCP bridge offer, a line you send with Ctrl+S while a turn is running, and `/pause` and `/resume` while chat is driving a managed task.");
    expect(docs).toContain("Each open chat trims the file to the newest 1,000 entries and 4 MiB. Configure retention in `~/.omega/config.json` under `chat.inputHistory`");
    expect(docs).toContain("Ctrl-D removes the selected entry; `/history prompts` lists entries, `/history prompts --delete <number>` removes one (newest first), and `/history prompts --clear` removes all entries.");
    expect(docs).toContain("The file replacements are atomic, so clearing from one chat does not resurrect an older snapshot from another chat.");
    expect(docs).toContain("An entry over 64 KiB is not stored");
  });

  it("the chat page says what a session record keeps, its limits, how to clear it and that no switch exists", () => {
    const docs = read("docs/public-docs/chat/sessions-and-context.md");
    expect(docs).toContain("A session record keeps your messages and replies, including personal data as typed.");
    // The c2.1 CREDSTORE delta-2 site row (0dfe011568) replaced the lead ruling 488 (d) key-shape sentence: it masks by shape
    // and by knownSecretValues (environmentSecretValues plus the connect store, connect/known-secret-values.ts), and
    // redactSecretsInText (packages/core/src/secret-redaction.ts) keeps only exact values of 8+ characters.
    expect(docs).toContain("On save, the session store masks known credential patterns and selected credential values of at least eight characters from its environment and connect store. Unknown credentials can remain as typed.");
    expect(docs).toContain("a masked-memory notice does not mean a session record was redacted");
    expect(docs).toContain("Saved sessions use automatic retention: by default, records older than 90 days, beyond 100 sessions, or beyond 50 MiB are pruned at chat launch.");
    expect(docs).toContain("`/delete confirm` permanently removes the current session record and its prompts from input history.");
    expect(docs).toContain("There is no setting to turn session saving off");
  });

  it("the file table and the key reference point at the input history", () => {
    const installation = read("docs/public-docs/get-started/installation.md");
    expect(installation).toContain("| `~/.omega/chat-input-history.jsonl` | full-screen `omega chat` | Lines you submit, trimmed; secret-looking strings are masked by default and some lines are not saved. Retention defaults to 1,000 entries and 4 MiB and can be set to off, days or a count in `chat.inputHistory`. Use `/history prompts --clear` to clear it while chats run. See [Input history](../chat/sessions-and-context.md#input-history) |");
    expect(installation).not.toContain("Every line you submit, trimmed, secrets included");
    // Lead ruling 488 (c): project-structure's ~/.omega/ row said "(input as typed, like shell history)"; the line is
    // trimmed (App.tsx:2195) and some lines are never saved (the early returns at App.tsx:2202-2273, before :2281).
    // Lead ruling 508 (c): the row also names the drafts, which are stored untrimmed, as typed (a draft cleared with
    // Ctrl-C at App.tsx:1951-1955, the draft left at exit at :1501-1509). This pin replaces the 488 row pin.
    expect(read("docs/public-docs/get-started/project-structure.md")).toContain("| `~/.omega/` (or `OMEGA_HOME`) | Your credentials from `omega login`, user configuration, caches and the TUI's `chat-input-history.jsonl` (the lines you submit, trimmed, and drafts as typed; some lines are not saved) |");
    expect(read("docs/public-docs/chat/customize.md")).toContain("[Input history](sessions-and-context.md#input-history)");
  });
});
