import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

// One noun for a chat: the rail calls it a chat ("Chats", "Show chats", "Delete chats older than…", "No chats.
// Send a message to start one."), so a string a person reads anywhere in Studio says "chat" too, not "conversation" or
// "thread". The census reads every source file under src (tests aside) and lists each user-visible string — a quoted or
// template literal, or a line of JSX text — whose words say "conversation(s)" or "thread(s)". API names, routes, ids,
// types, CSS classes, test ids and comments are code, not words a person reads, so the census leaves them out.

const SRC = fileURLToPath(new URL("..", import.meta.url));

/** Entries keyed by where they stand and what they say ("file\u0000text"), so a pin on one site does not clear another. */
const places = (
  rows: ReadonlyArray<readonly [file: string, text: string, why: string]>,
): ReadonlyMap<string, string> =>
  new Map(rows.map(([file, text, why]) => [`${file}\u0000${text}`, why] as const));

/** Strings whose wording an existing test asserts, by source file and text: each is left for the lead's ruling (test file:line). */
const PINNED = places([
  [
    "src/connection/CallerPopover.tsx",
    "Start conversations",
    "src/connection/caller-groups.test.tsx:31",
  ],
  [
    "src/connection/CallerPopover.tsx",
    "Rename conversations and edit their metadata",
    "src/connection/caller-groups.test.tsx:31",
  ],
  [
    "src/connection/CallerPopover.tsx",
    "Open conversations",
    "src/connection/caller-groups.test.tsx:35",
  ],
  [
    "src/connection/CallerPopover.tsx",
    "Delete conversations",
    "src/connection/caller-groups.test.tsx:43",
  ],
  [
    "src/interrupts/WaitingBadge.tsx",
    "${pending.length} waiting for you in all conversations",
    "src/interrupts/waiting-badge-words.test.tsx:11",
  ],
  [
    "src/home/AgentCard.tsx",
    "Open ${entry.label} to read its conversations",
    "src/home/agent-card-viewer.test.tsx:37",
  ],
  [
    "src/home/start-conversation.ts",
    "Review the original conversation before sending again. Its delivery is not confirmed.",
    "src/home/home-site-words.test.tsx:73",
  ],
  ["src/threads/thread-words.ts", "New conversation", "src/threads/thread-title.test.tsx:64"],
  [
    "src/chat/viewer-words.ts",
    "You can read the conversations with ${agent} and their runs.",
    "src/chat/viewer-empty-chat.test.tsx:38",
  ],
  ["src/connection/caller-may.ts", "start conversations", "src/app/caller-gating.test.tsx:104"],
  ["src/connection/caller-may.ts", "delete conversations", "e2e/caller-r7-menus.spec.ts:19"],
  [
    "src/connection/caller-may.ts",
    "rename conversations or edit their metadata",
    "src/app/caller-gating-actions.test.tsx:68",
  ],
  [
    "src/chat/bridge-edit.ts",
    "That point is no longer on this thread.",
    "src/chat/bridge-edit.test.tsx:238",
  ],
  [
    "src/run-tree/run-tree.ts",
    "Copied from another thread",
    "src/compare/run-compare-view.test.tsx:204",
  ],
  [
    "src/fork/LineageNote.tsx",
    "Copied from another thread",
    "src/compare/run-compare-view.test.tsx:204",
  ],
  ["src/fork/lineage.ts", "a run no longer on this thread", "src/fork/lineage.test.ts:48"],
  [
    "src/graph/map-problem.tsx",
    "The map couldn't be drawn: ${reason}. The conversation still works.",
    "src/graph/canvas-problem.test.tsx:34",
  ],
  [
    "src/receipts/receipt-content.ts",
    "For an instruction or edited values already recorded: Delete run in Runs (or deleting its conversation,",
    "src/receipts/audit-drawer-copy-842r6b.test.tsx:64",
  ],
  [
    "src/receipts/receipt-content.ts",
    "conversation changes",
    "src/receipts/audit-drawer-disclosure-842r6.test.tsx:122",
  ],
  [
    "src/receipts/receipt-content.ts",
    "conversation changes (${others.conversations})",
    "src/receipts/audit-drawer-disclosure-842r6.test.tsx:114",
  ],
  [
    "src/input/Composer.tsx",
    "This run starts fresh: it does not see the conversation's earlier messages.",
    "src/threads/graph-message-history.test.tsx:12",
  ],
  [
    "src/memory/MemoryDrawer.tsx",
    "No memories for this conversation yet.",
    "src/memory/memory-drawer.test.tsx:23",
  ],
  [
    "src/projects/project-words.ts",
    "choose it in Project, in the toolbar above the conversation in a chat, or next to Run on a workflow",
    "src/projects/projects-screen.test.tsx:26",
  ],
  [
    "src/router/useScreen.ts",
    "This thread was deleted, with its runs.",
    "e2e/gone-and-cut.spec.ts:221",
  ],
  [
    "src/router/useScreen.ts",
    "This thread was deleted. Its runs were kept: they are in the workflow's own run store, which Studio does not delete from.",
    "e2e/gone-and-cut.spec.ts:221",
  ],
  [
    "src/run-options/run-options.ts",
    "Starts from this conversation's saved state",
    "src/run-options/thread-state-seed.test.tsx:20",
  ],
  [
    "src/subagents/SubagentsView.tsx",
    "None of the latest ${turns.length} turns of this conversation started a subagent.",
    "src/subagents/subagents-r7.test.tsx:232",
  ],
  [
    "src/subagents/SubagentsView.tsx",
    "No turn of this conversation started a subagent.",
    "src/subagents/subagents-r7.test.tsx:107",
  ],
  [
    "src/subagents/subagent-chip.tsx",
    "No subagents in this conversation",
    "src/subagents/subagents-keys-tr10.test.tsx:258",
  ],
  [
    "src/threads/DeleteThread.tsx",
    "A run of this thread is executing. Wait for it to end or stop it, then delete the thread.",
    "e2e/gone-and-cut.spec.ts:304",
  ],
  [
    "src/threads/DeleteThread.tsx",
    "Deleting it stops this conversation from continuing in Studio and erases the agent's saved transcript under .omega/agents/sessions.",
    "src/threads/delete-thread.test.tsx:91",
  ],
  [
    "src/threads/DeleteThread.tsx",
    "Notes the agent saved to memory under .omega/agents/memory stay; other conversations may share that memory scope. To erase a whole memory scope, for every conversation that uses it, run",
    "src/threads/delete-thread.test.tsx:92",
  ],
  [
    "src/chat/FreshNote.tsx",
    "Your next reply starts this conversation.",
    "src/chat/empty-after-graph.test.tsx:20",
  ],
  [
    "src/threads/ThreadHistoryDrawer.tsx",
    "Select a run with a thread to browse its history.",
    "src/threads/thread-history.test.tsx:233",
  ],
  [
    "src/receipts/AuditDrawer.tsx",
    "Whole conversation",
    "src/run/run-gateway-evidence.test.tsx:35",
  ],
  [
    "src/story/StopAllTurns.tsx",
    "{executing} turns are queued or running in this conversation.",
    "src/story/stop-all-turns.test.tsx:66",
  ],
  [
    "src/threads/ThreadHistoryDrawer.tsx",
    "Could not read thread history. Reopen {THREAD_HISTORY_FRAME.title} to try again.",
    "src/threads/thread-history.test.tsx:150",
  ],
  [
    "src/threads/ThreadHistoryDrawer.tsx",
    "Loading thread history…",
    "src/threads/thread-history.test.tsx:87",
  ],
  [
    "src/threads/ThreadHistoryDrawer.tsx",
    "No saved checkpoints on this thread yet.",
    "src/threads/thread-history.test.tsx:140",
  ],
  [
    "src/threads/ThreadMetadata.tsx",
    "No metadata on this conversation. Its first run was started with this metadata:",
    "src/threads/thread-metadata-reason.test.tsx:47",
  ],
  [
    "src/threads/history-words.ts",
    "this thread is still running",
    "src/threads/history-words.test.ts:34",
  ],
  [
    "src/threads/thread-history-frame.ts",
    "Thread state history",
    "src/threads/thread-history.test.tsx:62",
  ],
  ["src/app/asked-run.tsx", "Find conversations in Studio", "src/chat/chat-asked-run.test.tsx:157"],
  [
    "src/calls/ask-words.ts",
    "Nothing to collect · no open ask with that askId in this thread",
    "src/calls/ask-words-s45-refusal.test.ts:19",
  ],
  [
    "src/calls/ask-words.ts",
    "Nothing to collect · no open ask to ${asked(outcome)} in this thread",
    "src/calls/ask-words-s45-refusal.test.ts:13",
  ],
  [
    "src/calls/ask-words.ts",
    "Not collected · several asks are open in this thread; pick one by askId",
    "src/calls/ask-words-s45-refusal.test.ts (the ambiguous collect's refusal)",
  ],
]);

/**
 * Strings no test pins that are the twin of a pinned one in the same control, kept in the pinned twin's words so one
 * control does not say both nouns: each names the pinned string it follows. The lead rules on these with their twins.
 */
const TIED = places([
  [
    "src/connection/CallerPopover.tsx",
    "Rename conversations or edit their metadata",
    "Rename conversations and edit their metadata",
  ],
  [
    "src/run-options/run-options.ts",
    "Start from this conversation's saved state",
    "Starts from this conversation's saved state",
  ],
  [
    "src/threads/run-target.ts",
    'The last turn saved no step results to start from. Turn off \\"Start from this conversation\'s saved state\\" in Run settings, or send a turn that finishes a step first.',
    "Starts from this conversation's saved state",
  ],
  [
    "src/threads/DeleteThread.tsx",
    "Deleting it stops this conversation from continuing in Studio. The agent's saved transcript stays on disk under .omega/agents/sessions.",
    "Deleting it stops this conversation from continuing in Studio and erases the agent's saved transcript under .omega/agents/sessions.",
  ],
  [
    "src/interrupts/WaitingBadge.tsx",
    "{pending.length} waiting for you in all conversations",
    "${pending.length} waiting for you in all conversations",
  ],
]);

/** The noun as a word a person reads: not part of an identifier, a path, a key ("threads:create") or a class ("thread-row"). */
const NOUN = /(?<![\w$.\-/[{])(conversations?|threads?)(?![\w\-/(]|[.:][^\s"'`\\])/i;

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    return /\.tsx?$/.test(entry.name) &&
      !/\.(test|spec)\.tsx?$/.test(entry.name) &&
      !entry.name.endsWith(".d.ts")
      ? [path]
      : [];
  });
}

/** Whether a literal reads as words, not code: a CSS class list, a selector, a URL or a key is not. */
function readable(text: string): boolean {
  const words = text.replace(/\$?\{[^{}]*\}/g, "X").trim();
  if (!/\s/.test(words) && !/^[A-Z]/.test(words)) return false;
  if (
    /^[a-z0-9 _-]+$/.test(words) &&
    words.split(/\s+/).every((word) => /[-_]/.test(word) || /^[a-z]+$/.test(word)) &&
    words.split(/\s+/).some((word) => /[-_]/.test(word))
  )
    return false;
  return !/^[[/#.]|data-testid|=>/.test(words);
}

interface Found {
  readonly file: string;
  readonly line: number;
  readonly text: string;
}

/** Code with its interpolations and JSX expressions blanked: what is left is the words around them. */
const blank = (text: string): string => text.replace(/\$?\{[^{}]*\}/g, " ");

/** A line of JSX text standing alone between tags (a label's words under its checkbox, a paragraph's middle line). */
function jsxLine(trimmed: string): boolean {
  const words = blank(trimmed).trim();
  return (
    /^[A-Z]/.test(words) &&
    /\s/.test(words) &&
    !/[<>=;()"'`|&]|^(export|const|let|type|interface|return|function|readonly)\b/.test(words)
  );
}

function census(): Found[] {
  const found: Found[] = [];
  for (const path of sources(SRC)) {
    const file = relative(join(SRC, ".."), path);
    const jsx = path.endsWith(".tsx");
    readFileSync(path, "utf8")
      .split("\n")
      .forEach((raw, index) => {
        const trimmed = raw.trim();
        if (/^(\/\/|\/?\*|import\b|export \* from|\} from )/.test(trimmed)) return;
        const code = raw.replace(/\{?\/\*.*?\*\/\}?/g, "").replace(/(^|\s)\/\/\s.*$/, "");
        const texts: string[] = [];
        if (jsx && jsxLine(code.trim())) texts.push(code.trim());
        // A quoted or template literal, wherever it stands (a JSX expression's strings too).
        const literal = /"((?:[^"\\\n]|\\.)*)"|'((?:[^'\\\n]|\\.)*)'|`((?:[^`\\\n]|\\.)*)`/g;
        for (const match of code.matchAll(literal))
          texts.push((match[1] ?? match[2] ?? match[3] ?? "").trim());
        // JSX text between a tag's > and the next <, with its {expressions} kept as they stand.
        if (jsx)
          for (const match of code.matchAll(/>((?:[^<>{}]|\{[^{}]*\})+)</g))
            texts.push((match[1] ?? "").trim());
        for (const text of new Set(texts)) {
          if (text !== "" && NOUN.test(blank(text)) && readable(text))
            found.push({ file, line: index + 1, text });
        }
      });
  }
  return found;
}

it("says chat, the rail's noun, in every user-visible string an existing test does not pin", () => {
  const found = census();
  expect(found.length, "the census reads Studio's sources").toBeGreaterThan(0);
  const mismatched = found
    .filter(
      ({ file, text }) => !PINNED.has(`${file}\u0000${text}`) && !TIED.has(`${file}\u0000${text}`),
    )
    .map(({ file, line, text }) => `${file}:${line}: ${text}`);
  expect(mismatched).toEqual([]);
});

it("lists each pinned string where the source still says it, so a ruling on one has a place to land", () => {
  const places = new Set(census().map(({ file, text }) => `${file}\u0000${text}`));
  const missing = (keys: Iterable<string>) =>
    [...keys].filter((key) => !places.has(key)).map((key) => key.replace("\u0000", ": "));
  expect(missing(PINNED.keys()), "each pinned string is in the source").toEqual([]);
  expect(missing(TIED.keys()), "each tied string is in the source").toEqual([]);
  // A tied string follows a pinned string of its own file.
  const pinned = new Set([...PINNED.keys()].map((key) => key.split("\u0000")[1]));
  expect(
    [...TIED.values()].filter((twin) => !pinned.has(twin)),
    "each tied string follows a pinned one",
  ).toEqual([]);
});

it("finds the rail's noun in the rail it takes it from", () => {
  const rail = readFileSync(join(SRC, "threads/ThreadsRail.tsx"), "utf8");
  for (const text of [
    'aria-label="Chats"',
    "Show chats",
    "Hide chats",
    "Delete chats older than…",
    "No chats. Send a message to start one.",
  ]) {
    expect(rail, text).toContain(text);
  }
});
