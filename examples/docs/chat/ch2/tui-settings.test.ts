// The full-screen terminal's settings on the customize page, against the modules it runs: the names each
// display command accepts, the keymap rules, and the key tables, row by row.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { REPO } from "./chat-driver.ts";
import { describe, main, modules } from "./tui-settings.ts";

const PAGE = join(REPO, "docs/public-docs/chat/customize.md");

/** The rows of the table on the page whose header row is `header`: [keys, action] with code spans unwrapped. */
function table(page: string, header: string): [string, string][] {
  const lines = page.split("\n");
  const start = lines.indexOf(header);
  assert.ok(start >= 0, `the page has a table headed ${header}`);
  const rows: [string, string][] = [];
  for (let i = start + 2; i < lines.length && lines[i]!.startsWith("|"); i += 1) {
    const [keys, action] = lines[i]!.replace(/^\||\|$/g, "").split("|").map((cell) => cell.trim());
    rows.push([keys!.replace(/^`|`$/g, ""), action!]);
  }
  return rows;
}

test("the names, and what /keymap set does with a free, a reserved and a held chord", async () => {
  assert.deepEqual(describe(await main()), [
    "/theme      future-agi, midnight-obsidian, tokyo-night, catppuccin-mocha, nord-frost, solarized-light, paper-light, color, dark, auto, light, plain, forge, nebula, matrix, ice",
    "/skin       default, mono, neon, paper",
    "/indicator  braille, line, arc, circle, bounce, dots, pulse",
    "/motion     full, reduced, off",
    "/keymap set palette ctrl+o  ok: palette → ctrl+o",
    "/keymap set palette ctrl+t  refused: ctrl+t is reserved (transcript pager)",
    '/keymap set editor ctrl+x   refused: conflict: ctrl+x is bound to both "sessions" and "editor"',
    'tui-keymap.json             {"palette":"ctrl+o"}'
  ]);
});

test("the page names the seven rebindable actions", async () => {
  const { keymap } = await modules();
  const page = readFileSync(PAGE, "utf8");
  const listed = page.match(/rebinds one of seven actions \(([^)]*)\)/)?.[1] ?? "";
  assert.deepEqual([...listed.matchAll(/`([a-z-]+)`/g)].map((match) => match[1]), keymap.TUI_KEYMAP_ACTIONS.map((entry) => entry.action));
});

test("the key tables match KEYBINDINGS, group by group", async () => {
  const { keybindings } = await modules();
  const page = readFileSync(PAGE, "utf8");
  const group = (title: string) =>
    keybindings.KEYBINDINGS.find((entry) => entry.title === title)!.bindings.map((binding) => [binding.keys, binding.action]);
  assert.deepEqual(table(page, "| Keys | In the composer |"), group("composer"));
  assert.deepEqual(table(page, "| Keys | Anywhere |"), group("global"));
});
