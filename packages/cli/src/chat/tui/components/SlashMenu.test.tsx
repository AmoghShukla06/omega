import { describe, expect, it, vi } from "vitest";
import { render } from "ink-testing-library";
import {
  SlashMenu,
  SlashCommandHint,
  SlashNoMatchesHint,
  activeSlashCommandHint,
  filterSlashEntries,
  slashMenuAction,
  slashMenuCategoryIds,
  slashMenuDetailRows,
  slashMenuEntryTabId,
  slashMenuHiddenCount,
  slashMenuNextCategory,
  slashMenuNoMatchSuggestions,
  slashMenuVisibleTabs,
  slashMenuWindow,
  slashMenuRowBudget,
  slashMenuRowPlan,
  truncatePathMiddle,
  SLASH_MENU_MAX,
  SLASH_MENU_RESERVED_ROWS,
  type SlashMenuCategoryTab,
  type SlashMenuEntry
} from "./SlashMenu.js";
import { SLASH_CORE_TIER } from "../slash-discovery.js";
import { Composer } from "./Composer.js";
import { defaultTuiTheme } from "../theme.js";
import { allSlashCommandEntries } from "../slash.js";
import { slashCommandOpensArgumentComposer } from "../slash-command-preview.js";

const settleInkInput = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

const entries: readonly SlashMenuEntry[] = [
  {
    name: "/model",
    summary: "switch the model",
    category: "core",
    categoryLabel: "Core",
    usage: "/model [model]",
    acceptsArgs: true,
    effectLabel: "instant — nothing sent to the AI",
    safetyLabel: "No model turn",
    examples: ["/model claude-opus"],
    safeNext: ["/models --json"]
  },
  { name: "/models", summary: "list models", category: "core", categoryLabel: "Core" },
  { name: "/memory", summary: "governed memory", aliases: ["/memories"], category: "memory", categoryLabel: "Memory" },
  { name: "/mcp", summary: "manage MCP servers", category: "capabilities", categoryLabel: "Capabilities" },
  { name: "/clear", summary: "clear the transcript", category: "session", categoryLabel: "Sessions" }
];

describe("filterSlashEntries", () => {
  it("returns [] when the value is not a sole slash token", () => {
    expect(filterSlashEntries("hello", entries)).toEqual([]);
    expect(filterSlashEntries("/model foo", entries)).toEqual([]); // space → command chosen
  });
  it("returns all entries for a bare '/'", () => {
    expect(filterSlashEntries("/", entries)).toHaveLength(entries.length);
  });
  it("turns the full catalog's bare '/' view into the curated core tier with a hidden-count", () => {
    const catalog: readonly SlashMenuEntry[] = [
      { name: "/zebra", summary: "extension command", category: "extension" },
      { name: "/help", summary: "show commands", category: "core" },
      { name: "/permissions", summary: "safety settings", category: "operator" },
      { name: "/memory", summary: "inspect memory", category: "memory" },
      { name: "/home", summary: "command center", category: "core" },
      { name: "/model", summary: "switch the model", category: "core" },
      { name: "/login", summary: "log in", category: "setup" },
      { name: "/stop", summary: "stop", category: "core" },
      { name: "/exit", summary: "quit", category: "session" },
      { name: "/heapdump", summary: "heap snapshot", category: "operator" },
      { name: "/models", summary: "alias for /model", isAlias: true, category: "core" },
    ];
    const shown = filterSlashEntries("/", catalog);
    // Core tier only, in curated rank order, with the curated plain-language one-liners.
    expect(shown.map((entry) => entry.name)).toEqual(["/help", "/model", "/login", "/memory", "/stop", "/exit"]);
    expect(shown[0]?.summary).toBe(SLASH_CORE_TIER[0]?.summary);
    expect(shown.every((entry) => entry.coreTier === true)).toBe(true);
    // Alias stubs are not counted or listed; the rest of the catalog is one muted row away.
    expect(slashMenuHiddenCount(shown)).toBe(4); // /zebra /permissions /home /heapdump
  });
  it("prefix-matches the typed token", () => {
    expect(filterSlashEntries("/mo", entries).map((e) => e.name)).toEqual(["/model", "/models"]);
    expect(filterSlashEntries("/mem", entries).map((e) => e.name)).toEqual(["/memory"]);
    expect(filterSlashEntries("/zzz", entries)).toEqual([]);
  });
  it("never lists alias stubs; typing the alias surfaces the canonical command", () => {
    const withAlias: readonly SlashMenuEntry[] = [
      { name: "/workflow", summary: "choose how tasks run", aliases: ["/route"], category: "workflow" },
      { name: "/route", summary: "alias for /workflow", isAlias: true, category: "workflow" },
    ];
    expect(filterSlashEntries("/rou", withAlias).map((e) => e.name)).toEqual(["/workflow"]);
    expect(filterSlashEntries("/w", withAlias).map((e) => e.name)).toEqual(["/workflow"]);
  });
  it("hides advanced commands behind typing: shown only when nothing else matches or the exact name is typed", () => {
    const tiered: readonly SlashMenuEntry[] = [
      { name: "/release", summary: "ship checklist (maintainers)", category: "core" },
      { name: "/resume", summary: "pick up a past conversation", category: "session" },
      { name: "/heapdump", summary: "heap snapshot", category: "operator" },
    ];
    expect(filterSlashEntries("/re", tiered).map((e) => e.name)).toEqual(["/resume"]);
    expect(filterSlashEntries("/release", tiered).map((e) => e.name)).toContain("/release");
    expect(filterSlashEntries("/heapd", tiered).map((e) => e.name)).toEqual(["/heapdump"]);
  });
  it("narrows as the query lengthens: a name match never falls back to the full catalog", () => {
    // Regression: every command's helper metadata mentions "/help <name>", so the old filter let
    // "/hel"/"/help" substring-match the ENTIRE catalog (145 rows) while "/he" matched 2.
    const catalog: readonly SlashMenuEntry[] = [
      { name: "/help", summary: "see what you can do here", category: "core", categoryLabel: "Core" },
      { name: "/health", summary: "runtime health", category: "operator", categoryLabel: "Operator Controls" },
      { name: "/model", summary: "switch the model", category: "core", categoryLabel: "Core" },
      { name: "/diff", summary: "see changes", category: "workflow", categoryLabel: "Workflow and Code" },
      { name: "/sessions", summary: "list sessions", category: "session", categoryLabel: "Sessions" },
      { name: "/memory", summary: "governed memory", category: "memory", categoryLabel: "Memory" },
    ];
    expect(filterSlashEntries("/he", catalog).map((e) => e.name)).toEqual(["/help", "/health"]);
    expect(filterSlashEntries("/hel", catalog).map((e) => e.name)).toEqual(["/help"]);
    expect(filterSlashEntries("/help", catalog).map((e) => e.name)).toEqual(["/help"]);
  });
  it("exact /continue is the continue verb — not /handoff (continuation) or /resume (alias)", () => {
    const catalog: readonly SlashMenuEntry[] = [
      { name: "/continue", summary: "resume cancelled work, or pick a past conversation", category: "session", categoryLabel: "Sessions" },
      { name: "/resume", summary: "pick up a past conversation", aliases: ["/continue"], category: "session", categoryLabel: "Sessions" },
      { name: "/handoff", summary: "package this session for another person or later pickup", category: "session", categoryLabel: "Sessions" },
      { name: "/help", summary: "see what you can do here", category: "core", categoryLabel: "Core" },
    ];
    expect(filterSlashEntries("/continue", catalog).map((e) => e.name)).toEqual(["/continue"]);
    const contPrefix = filterSlashEntries("/cont", catalog).map((e) => e.name);
    expect(contPrefix[0]).toBe("/continue");
    expect(contPrefix).not.toContain("/handoff");
    expect(filterSlashEntries("/handoff", catalog).map((e) => e.name)).toEqual(["/handoff"]);
  });
  it("live catalog: typing /continue is the continue verb, not /handoff args", async () => {
    const catalog = await allSlashCommandEntries();
    expect(filterSlashEntries("/continue", catalog).map((e) => e.name)).toEqual(["/continue"]);
    const cont = catalog.find((e) => e.name === "/continue");
    expect(cont).toBeDefined();
    expect(cont?.isAlias).not.toBe(true);
    expect(slashCommandOpensArgumentComposer(cont!)).toBe(false);
    expect(catalog.find((e) => e.name === "/handoff")?.summary.toLowerCase()).not.toContain("continue");
    // `allSlashCommandEntries()` loads the LIVE catalog: measured 4.2-4.5s on a machine at load
    // average ~14, against vitest's 5s default. That margin makes this test fail intermittently
    // whenever the box is busy — a false red that costs more than the wait it saves.
  }, 30_000);
  it("matches aliases, summary text, and helper metadata so users can search by intent", () => {
    expect(filterSlashEntries("/memories", entries).map((e) => e.name)).toEqual(["/memory"]);
    expect(filterSlashEntries("/server", entries).map((e) => e.name)).toEqual(["/mcp"]);
    expect(filterSlashEntries("/claude", entries).map((e) => e.name)).toEqual(["/model"]);
    expect(filterSlashEntries("/team", [
      { name: "/home", summary: "command center", category: "core", categoryLabel: "Core" },
      { name: "/agents", summary: "agent roster", category: "team", categoryLabel: "Agents and Background" },
    ]).map((e) => e.name)).toEqual(["/agents"]);
    expect(filterSlashEntries("/organism", [
      { name: "/home", summary: "command center", category: "core", categoryLabel: "Core" },
      { name: "/workflow", summary: "choose route", category: "workflow", categoryLabel: "Workflow and Code" },
    ]).map((e) => e.name)).toEqual(["/workflow"]);
    expect(filterSlashEntries("/safety", [
      { name: "/home", summary: "command center", category: "core", categoryLabel: "Core" },
      { name: "/permissions", summary: "permission posture", category: "operator", categoryLabel: "Operator Controls" },
    ]).map((e) => e.name)).toEqual(["/permissions"]);
    expect(filterSlashEntries("/connector", [
      { name: "/home", summary: "command center", category: "core", categoryLabel: "Core" },
      { name: "/connect", summary: "connection handoff", category: "setup", categoryLabel: "Setup and Safety" },
    ]).map((e) => e.name)).toEqual(["/connect"]);
    expect(filterSlashEntries("/whatsapp", [
      { name: "/home", summary: "command center", category: "core", categoryLabel: "Core" },
      { name: "/platforms", summary: "platform parity and integrations", category: "capabilities", categoryLabel: "Capabilities and MCP" },
    ]).map((e) => e.name)).toEqual(["/platforms"]);
    expect(filterSlashEntries("/live", [
      { name: "/home", summary: "command center", category: "core", categoryLabel: "Core" },
      { name: "/realtime", summary: "session continuity", category: "capabilities", categoryLabel: "Capabilities and MCP" },
    ]).map((e) => e.name)).toEqual(["/realtime"]);
  });
});

describe("activeSlashCommandHint", () => {
  it("finds the chosen command after whitespace so argument help can stay visible", () => {
    expect(activeSlashCommandHint("/model ", entries)?.name).toBe("/model");
    expect(activeSlashCommandHint("/memories exact", entries)?.name).toBe("/memory");
    expect(activeSlashCommandHint("/model", entries)).toBeUndefined();
    expect(activeSlashCommandHint("plain text", entries)).toBeUndefined();
  });
});

describe("slashMenuAction (pure)", () => {
  it("↓/↑ move within bounds", () => {
    expect(slashMenuAction("", { downArrow: true }, 0, 3)).toEqual({ kind: "move", index: 1 });
    expect(slashMenuAction("", { downArrow: true }, 2, 3)).toEqual({ kind: "move", index: 2 });
    expect(slashMenuAction("", { upArrow: true }, 0, 3)).toEqual({ kind: "move", index: 0 });
  });
  it("Tab/Enter apply the highlighted row", () => {
    expect(slashMenuAction("", { tab: true }, 1, 3)).toEqual({ kind: "apply", index: 1 });
    expect(slashMenuAction("", { return: true }, 2, 3)).toEqual({ kind: "apply", index: 2 });
  });
  it("digits 1-9 quick-pick when the whole list is visible", () => {
    expect(slashMenuAction("2", {}, 0, 5)).toEqual({ kind: "apply", index: 1 });
  });
  it("digit quick-pick is DISABLED once the list scrolls (would pick an off-screen row)", () => {
    // count > SLASH_MENU_MAX (8) ⇒ scrolling window ⇒ absolute 1-9 is ambiguous, so a digit is a no-op.
    expect(slashMenuAction("2", {}, 0, 20)).toEqual({ kind: "none" });
    // ↑/↓ still navigate the scrolled list.
    expect(slashMenuAction("", { downArrow: true }, 0, 20)).toEqual({ kind: "move", index: 1 });
  });
  it("Esc dismisses; unrelated keys are none", () => {
    expect(slashMenuAction("", { escape: true }, 0, 3)).toEqual({ kind: "dismiss" });
    expect(slashMenuAction("x", {}, 0, 3)).toEqual({ kind: "none" });
  });
  it("does nothing when the menu is closed (count 0)", () => {
    expect(slashMenuAction("", { return: true }, 0, 0)).toEqual({ kind: "none" });
  });
});

describe("SlashMenu group tabs (pure)", () => {
  it("maps entries to the single 7-group taxonomy and orders tabs by it", () => {
    // /model,/clear → Basics (both on the curated list, TUI-B09); /mcp → Apps & tools; /memory → Session (memory
    // lives with session state); /models → Settings.
    expect(slashMenuCategoryIds(entries)).toEqual(["basics", "apps", "session", "settings"]);
    expect(slashMenuEntryTabId(entries[0]!, entries)).toBe("basics");
    expect(slashMenuEntryTabId(entries[3]!, entries)).toBe("apps");
  });

  it("maps a full command-center menu to outcome groups, never internal category labels", () => {
    const commandCenterEntries: readonly SlashMenuEntry[] = [
      { name: "/home", summary: "command center", category: "core", categoryLabel: "Core" },
      { name: "/workflow", summary: "choose route", category: "workflow", categoryLabel: "Workflow and Code" },
      { name: "/society", summary: "agent teams", category: "team", categoryLabel: "Agents and Background" },
      { name: "/tasks", summary: "background work", category: "team", categoryLabel: "Agents and Background" },
      { name: "/memory", summary: "governed memory", category: "memory", categoryLabel: "Memory and Attribution" },
      { name: "/connect", summary: "connection handoff", category: "setup", categoryLabel: "Setup and Safety" },
      { name: "/realtime", summary: "session continuity", category: "capabilities", categoryLabel: "Capabilities and MCP" },
    ];
    // TUI-B09: /home left Basics (a curated twelve) for Session.
    expect(slashMenuCategoryIds(commandCenterEntries)).toEqual(["agents", "apps", "session"]);
    expect(slashMenuEntryTabId(commandCenterEntries[1]!, commandCenterEntries)).toBe("agents");
    // Core-tier rows collapse to one tab so the curated bare-"/" view renders whole.
    expect(slashMenuEntryTabId({ name: "/model", summary: "", coreTier: true }, commandCenterEntries)).toBe("core");
  });

  it("caps the rendered tab strip to the terminal width with overflow markers (80 and 100 cols)", () => {
    const tabs: readonly SlashMenuCategoryTab[] = [
      { id: "basics", label: "Basics", count: 14, active: false },
      { id: "files", label: "Files", count: 12, active: false },
      { id: "coding", label: "Coding", count: 19, active: true },
      { id: "agents", label: "Agents", count: 17, active: false },
      { id: "apps", label: "Apps & tools", count: 21, active: false },
      { id: "session", label: "Session", count: 28, active: false },
      { id: "settings", label: "Settings", count: 33, active: false },
      { id: "more", label: "More", count: 31, active: false },
    ];
    const at80 = slashMenuVisibleTabs(tabs, 80);
    expect(at80.tabs.some((tab) => tab.active)).toBe(true);
    expect(at80.tabs.length).toBeLessThan(tabs.length);
    expect(at80.leftHidden + at80.tabs.length + at80.rightHidden).toBe(tabs.length);
    const at100 = slashMenuVisibleTabs(tabs, 100);
    expect(at100.tabs.length).toBeGreaterThanOrEqual(at80.tabs.length);
    expect(at100.tabs.some((tab) => tab.active)).toBe(true);
    // Rendered width never exceeds the terminal budget.
    const rendered = at80.tabs.map((tab) => `${tab.active ? `[${tab.label} ${tab.count}]` : `${tab.label} ${tab.count}`}`).join("  ");
    expect(rendered.length).toBeLessThanOrEqual(80);
  });

  it("suggests likely commands for typo-heavy no-match tokens", () => {
    const commandCenterEntries: readonly SlashMenuEntry[] = [
      { name: "/home", summary: "command center", category: "core", categoryLabel: "Core" },
      { name: "/workflow", summary: "choose route", category: "workflow", categoryLabel: "Workflow and Code" },
      { name: "/connect", summary: "connection handoff", category: "setup", categoryLabel: "Setup and Safety" },
      { name: "/platforms", summary: "platform parity and integrations", category: "capabilities", categoryLabel: "Capabilities and MCP" },
      { name: "/channels", summary: "local messaging channels", category: "capabilities", categoryLabel: "Capabilities and MCP" },
    ];
    expect(slashMenuNoMatchSuggestions("/worflow", commandCenterEntries).map((entry) => entry.name)).toEqual(["/workflow"]);
    expect(slashMenuNoMatchSuggestions("/watsap", commandCenterEntries).map((entry) => entry.name)).toEqual([
      "/connect",
      "/platforms",
      "/channels",
    ]);
  });

  it("cycles group tabs in both directions", () => {
    expect(slashMenuNextCategory(entries, "basics", 1)).toBe("apps");
    expect(slashMenuNextCategory(entries, "basics", -1)).toBe("settings");
    expect(slashMenuNextCategory(entries, "settings", 1)).toBe("basics");
  });
});

describe("slashMenuDetailRows", () => {
  it("turns command metadata into readable detail rows", () => {
    expect(slashMenuDetailRows(entries[0]!)).toEqual([
      { label: "for", value: "Start: good first commands and session overview" },
      { label: "press", value: "choose it; keep typing the values it asks for" },
      { label: "type", value: "/model [model]" },
      { label: "does", value: "instant — nothing sent to the AI" },
      { label: "safe", value: "No model turn" },
      { label: "args", value: "optional model" },
      { label: "try", value: "/model claude-opus" },
      { label: "next", value: "/models --json" },
    ]);
  });

  it("uses discovery guidance when command-specific examples are absent", () => {
    expect(slashMenuDetailRows({ name: "/workflow", summary: "choose route" })).toEqual([
      { label: "for", value: "Route: direct answer, full Omega task tree, fixed society, or elastic society execution" },
      { label: "press", value: "run it now when the typed command is exact" },
      { label: "type", value: "/workflow" },
      { label: "try", value: "/workflow elastic | /workflow organism" },
      { label: "next", value: "/task-tree --json | /route last --json" },
    ]);
  });
});

describe("SlashMenu (render)", () => {
  it("renders a vertical list with the selected row marked, summaries, and a compact detail card", () => {
    const { lastFrame } = render(<SlashMenu theme={defaultTuiTheme} entries={entries.slice(0, 3)} selected={0} columns={60} />);
    const frame = lastFrame() ?? "";
    expect(frame).toContain("/model");
    expect(frame).toContain("switch the model");
    expect(frame).toContain("/models");
    expect(frame).toContain("▸"); // highlight marker
    expect(frame).toContain("[Basics 1]");
    expect(frame).toContain("Session 1");
    expect(frame).toContain("Settings 1");
    const flattened = frame.replace(/[│╭╮╰╯─]/g, " ").replace(/\s+/g, " ");
    // The detail card is compact: usage + example + next + one plain-words meta line.
    expect(flattened).toContain("learn /model");
    // …and it does NOT re-print the summary the highlighted row already shows one line above.
    // Two copies of the same sentence, truncated at two different columns, was the card's own
    // contribution to the redundancy this surface is meant to remove.
    expect(flattened).not.toContain("learn /model switch the model");
    expect(flattened.match(/switch the model/g)?.length ?? 0).toBe(1);
    expect(flattened).toContain("usage /model [model]");
    expect(flattened).toContain("try /model claude-opus");
    expect(flattened).toContain("next /models --json");
    expect(flattened).toContain("instant — nothing sent to the AI");
    // The old wall of duplicated coach rows is gone.
    expect(flattened).not.toContain("goal ");
    expect(flattened).not.toContain("press ");
    expect(flattened).not.toContain("No model turn");
    expect(frame).toContain("←→ groups");
    // vertical: each command on its own line
    const lines = frame.split("\n");
    expect(lines.some((l) => l.includes("/model") && !l.includes("/models"))).toBe(true);
  });

  it("keeps the detail card within six lines", () => {
    const frame = render(<SlashMenu theme={defaultTuiTheme} entries={entries.slice(0, 1)} selected={0} columns={70} />).lastFrame() ?? "";
    const lines = frame.split("\n");
    const cardStart = lines.findIndex((line) => line.includes("learn /model"));
    const footer = lines.findIndex((line) => line.includes("↑↓ choose"));
    expect(cardStart).toBeGreaterThan(-1);
    expect(footer - cardStart).toBeLessThanOrEqual(6);
  });

  it("can render a filtered group while keeping all tab counts visible", () => {
    const apps = entries.filter((entry) => entry.name === "/mcp");
    const frame = render(
      <SlashMenu
        theme={defaultTuiTheme}
        entries={apps}
        tabEntries={entries}
        activeCategory="apps"
        selected={0}
        columns={80}
      />
    ).lastFrame() ?? "";
    expect(frame).toContain("Basics 2");
    expect(frame).toContain("[Apps & tools 1]");
    expect(frame).toContain("/mcp");
    expect(frame).toContain("←→ groups");
    expect(frame).not.toContain("/model");
  });

  it("renders plain outcome-group labels, never internal category labels", () => {
    const frame = render(
      <SlashMenu
        theme={defaultTuiTheme}
        entries={[
          { name: "/tools", summary: "inspect tools", category: "capabilities" },
          { name: "/memory", summary: "inspect memory", category: "memory" },
        ]}
        selected={0}
        columns={80}
      />
    ).lastFrame() ?? "";
    expect(frame).toContain("Apps & tools 1");
    expect(frame).toContain("Session 1");
    expect(frame).not.toContain("Capabilities and MCP");
    expect(frame).not.toContain("Memory and Attribution");
  });

  it("renders the curated core-tier view: no tab strip, no guides, one muted more-row", () => {
    const catalog: readonly SlashMenuEntry[] = [
      { name: "/help", summary: "show commands", category: "core" },
      { name: "/model", summary: "switch the model", category: "core" },
      { name: "/login", summary: "log in", category: "setup" },
      { name: "/exit", summary: "quit", category: "session" },
      { name: "/heapdump", summary: "heap snapshot", category: "operator" },
      { name: "/components", summary: "component wiring", category: "operator" },
    ];
    const core = filterSlashEntries("/", catalog);
    const frame = render(<SlashMenu theme={defaultTuiTheme} entries={core} selected={0} columns={80} />).lastFrame() ?? "";
    const flattened = frame.replace(/[│╭╮╰╯─]/g, " ").replace(/\s+/g, " ");
    expect(frame).toContain("/help");
    expect(frame).toContain("/model");
    expect(flattened).toContain("… 2 more — keep typing to search, or /help all");
    // The heavy chrome is gone: no tab strip, no journey/flow guides, no learn card on the core view.
    expect(frame).not.toContain("outcomes");
    expect(frame).not.toContain("pick an outcome");
    expect(frame).not.toContain("plain ");
    expect(frame).not.toContain("learn /help");
    expect(frame).not.toContain("/heapdump");
    // The footer may only name `1-9 jump` when the ordinals are really on screen AND the key really
    // fires. `slashMenuAction` disables the digit once the list scrolls, and the rows drop their
    // ordinal at the same threshold — so the two must agree, whichever side of it this fixture is on.
    // (The shipped bare-"/" view is on the scrolling side: 14 entries, 8 rows, and pressing "3"
    // there typed "/3" while an earlier draft of this footer still advertised the jump.)
    const hasOrdinals = /\/help\s+1\b/.test(frame);
    expect(frame).toContain("↑↓ choose");
    // Enter runs a command typed in full but only completes a prefix or a chosen row (sl-B11).
    expect(frame).toContain("Enter run/complete · Esc close · /help all");
    expect(frame).not.toContain("Enter run ·");
    expect(frame.includes("1-9 jump")).toBe(hasOrdinals);
  });

  // The `@`-file list is the same widget, but `mention-menu.ts` deliberately has no digit branch
  // (digits are path characters: `@v2`, `@file1.ts`). Rendering the ordinal there advertised a key
  // that typed a literal "1" into the path and closed the menu, and the footer promised "Enter run"
  // for a list where Enter inserts a reference and nothing runs.
  it("the file surface shows no ordinal column and names what Enter actually does", () => {
    const files: readonly SlashMenuEntry[] = [
      { name: "@api.ts", summary: "" },
      { name: "@notes.txt", summary: "" },
      { name: "@src/", summary: "dir" },
    ];
    const frame = render(<SlashMenu theme={defaultTuiTheme} entries={files} selected={0} columns={80} surface="file" />).lastFrame() ?? "";
    expect(frame).toContain("@api.ts");
    expect(frame).toContain("insert the file");
    expect(frame).not.toContain("Enter run");
    expect(frame).not.toContain("/help all"); // browses slash commands, not the file list on screen
    // No bare ordinals next to the rows.
    expect(frame).not.toMatch(/@api\.ts\s+1\b/);
    expect(frame).not.toMatch(/@notes\.txt\s+2\b/);
  });

  // The value picker DOES implement 1-9 (`slashMenuAction`), so it keeps the ordinals — and the
  // footer names them rather than leaving a numeric column unexplained.
  it("the value surface keeps the ordinals and labels them, and says Enter uses a CHOSEN value", () => {
    const values: readonly SlashMenuEntry[] = [
      { name: "low", summary: "least native reasoning" },
      { name: "medium", summary: "default native reasoning" },
    ];
    const frame = render(<SlashMenu theme={defaultTuiTheme} entries={values} selected={0} columns={80} surface="value" />).lastFrame() ?? "";
    expect(frame).toMatch(/low\s+1\b/);
    expect(frame).toContain("1-9 jump");
    // …and a scrolling list drops BOTH the ordinals and the footer that names them, together.
    const many = Array.from({ length: 20 }, (_unused, i) => ({ name: `v${i}`, summary: `value ${i}` }));
    const scrolled = render(<SlashMenu theme={defaultTuiTheme} entries={many} selected={0} columns={80} surface="value" />).lastFrame() ?? "";
    expect(scrolled).not.toContain("1-9 jump");
    expect(scrolled).not.toMatch(/v0\s+1\b/);
    expect(frame).toContain("↑↓ + Enter use a value");
    expect(frame).toContain("⇥ fill in");
    expect(frame).not.toContain("Enter run");
  });

  it("renders passive argument help for a chosen slash command", () => {
    const frame = render(<SlashCommandHint theme={defaultTuiTheme} entry={entries[0]!} columns={80} />).lastFrame() ?? "";
    const flattened = frame.replace(/[│╭╮╰╯─]/g, " ").replace(/\s+/g, " ");
    expect(frame).toContain("args");
    expect(frame).toContain("/model");
    expect(flattened).toContain("keep typing values; Enter sends");
    expect(flattened).toContain("usage /model [model]");
    expect(flattened).toContain("try /model claude-opus");
    expect(flattened).toContain("instant — nothing sent to the AI");
  });

  it("BLOCKER 2 — the passive argument-help header never shreds its own copy mid-token (RELEASE-READINESS-200.md §3)", () => {
    // The exact /memory entry and width class from probe-two-enter-decisive.out: the OLD
    // implementation packed label + name + suffix + summary into one flex row of sibling Text
    // nodes with no width budget. Ink wraps each sibling independently and interleaves the
    // wrapped lines by screen position rather than reflowing the row as one paragraph, so this
    // exact copy rendered as "args/memo" / "y" / "sends" — the panel that exists to explain the
    // behaviour was itself unreadable.
    const memoryEntry: SlashMenuEntry = {
      name: "/memory",
      summary: "project memory — facts, conventions, session notes — /memory search <q>",
      usage: "/memory | /memory search <query>",
      acceptsArgs: true,
      category: "memory",
      categoryLabel: "Memory",
    };
    const frame = render(<SlashCommandHint theme={defaultTuiTheme} entry={memoryEntry} columns={100} />).lastFrame() ?? "";
    const lines = frame.split("\n");
    expect(lines.some((line) => line.includes("— keep typing values; Enter sends"))).toBe(true);
    expect(frame).not.toMatch(/args\/memo\b/); // the exact shredded fragment from the verdict repro
    for (const line of lines) {
      expect(line).not.toMatch(/^\s*y\s*$/); // the orphaned "y" fragment split off "/memory"
    }
  });

  it("renders one-line command context above fixed-value pickers", () => {
    const frame = render(
      <SlashMenu
        theme={defaultTuiTheme}
        entries={[
          { name: "auto", summary: "let Omega decide" },
          { name: "direct", summary: "answer directly" }
        ]}
        selected={0}
        contextEntry={entries[0]!}
        columns={80}
      />
    ).lastFrame() ?? "";
    const flattened = frame.replace(/[│╭╮╰╯─]/g, " ").replace(/\s+/g, " ");
    expect(flattened).toContain("choose /model value — switch the model");
    expect(frame).toContain("auto");
    expect(frame).toContain("let Omega decide");
  });

  it("renders a light did-you-mean card when a slash token has no matches", () => {
    const frame = render(
      <SlashNoMatchesHint
        theme={defaultTuiTheme}
        token="/watsap"
        suggestions={[
          { name: "/connect", summary: "connect apps and tools" },
          { name: "/platforms", summary: "platform parity" },
        ]}
        columns={80}
      />
    ).lastFrame() ?? "";
    const flattened = frame.replace(/[│╭╮╰╯─]/g, " ").replace(/\s+/g, " ");
    expect(flattened).toContain("No command /watsap — did you mean:");
    expect(flattened).toContain("/connect connect apps and tools");
    expect(flattened).toContain("/platforms platform parity");
    // GATE-TUI-001..004 — the hint said `Enter accept` while Enter silently replaced the typed
    // token. Enter now runs what was typed; ⇥ applies a suggestion.
    expect(flattened).toContain("⏎ run typed · ⇥ use suggestion · Esc dismiss · /help to browse");
    // The heavy recovery apparatus is gone.
    expect(flattened).not.toContain("command recovery");
    expect(flattened).not.toContain("suggest /connect");
    expect(frame.split("\n").length).toBeLessThanOrEqual(8);
  });

  it("caps at SLASH_MENU_MAX rows and shows an overflow hint", () => {
    const many: SlashMenuEntry[] = Array.from({ length: SLASH_MENU_MAX + 4 }, (_, i) => ({ name: `/cmd${i}`, summary: `s${i}` }));
    const { lastFrame } = render(<SlashMenu theme={defaultTuiTheme} entries={many} selected={0} columns={60} />);
    expect(lastFrame() ?? "").toContain("4 more");
  });

  // QA #16 — narrow terminals used to wrap command names/summaries mid-word into the arrow column.
  const ESC = String.fromCharCode(27);
  const stripAnsi = (text: string): string => text.split(new RegExp(`${ESC}\\[[0-9;]*m`, "g")).join("");
  const narrowEntries: readonly SlashMenuEntry[] = [
    { name: "/permissions", summary: "what Omega can do without asking — plus extra words to force overflow", category: "operator", categoryLabel: "Operator" },
    { name: "/getstarted", summary: "set up omega — pick your AI, add its key, learn your project", category: "setup", categoryLabel: "Setup" },
    { name: "/memory", summary: "governed memory", category: "memory", categoryLabel: "Memory" }
  ];

  it("QA #16 — at 40 cols every line fits the menu width and names stay whole", () => {
    const frame = render(<SlashMenu theme={defaultTuiTheme} entries={narrowEntries} selected={0} columns={40} />).lastFrame() ?? "";
    const lines = stripAnsi(frame).split("\n");
    for (const line of lines) {
      expect(line.length, `line overflows 40 cols: ${JSON.stringify(line)}`).toBeLessThanOrEqual(40);
    }
    // A long summary truncates with an ellipsis onto ONE row — it never wraps under the name column.
    expect(lines.filter((line) => line.includes("/getstarted"))).toHaveLength(1);
    expect(stripAnsi(frame)).toContain("…");
    // The footer swaps to its compact variant instead of wrapping.
    expect(frame).toContain("↑↓ · Enter · Esc close");
  });

  it("QA #16 — at 60 cols rows stay one line each and the footer never wraps", () => {
    const frame = render(<SlashMenu theme={defaultTuiTheme} entries={narrowEntries} selected={0} columns={60} />).lastFrame() ?? "";
    const lines = stripAnsi(frame).split("\n");
    for (const line of lines) {
      expect(line.length, `line overflows 60 cols: ${JSON.stringify(line)}`).toBeLessThanOrEqual(60);
    }
    expect(lines.filter((line) => line.includes("/getstarted"))).toHaveLength(1);
    // With a tab strip present, 60 cols fits the terse footer — every affordance still on ONE line.
    expect(frame).toContain("↑↓ · Enter · ←→ groups · Esc · /help all");
  });

  it("QA #16 — the curated bare-'/' more-row shortens at narrow widths", () => {
    const core: SlashMenuEntry[] = [
      { name: "/help", summary: "see what Omega can do", coreTier: true, category: "core", categoryLabel: "Core" }
    ];
    (core as SlashMenuEntry[] & { hiddenCount?: number }).hiddenCount = 12;
    const frame = render(<SlashMenu theme={defaultTuiTheme} entries={core} selected={0} columns={40} />).lastFrame() ?? "";
    expect(frame).toContain("… 12 more — /help all");
    expect(frame).not.toContain("keep typing to search");
  });
});

describe("Composer slash dropdown (integration)", () => {
  const noop = { onChange: () => {}, onSubmit: () => {} };

  it("shows the vertical menu when typing a slash token", () => {
    const { lastFrame } = render(
      <Composer theme={defaultTuiTheme} value="/mo" {...noop} commandEntries={entries} columns={60} />
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("/model");
    expect(frame).toContain("/models");
    expect(frame).toContain("list models");
    // The menu-mode hint row names what Enter will do on the highlighted row. ←/→ browse the group tabs
    // only on a bare "/", so a typed query's row does not offer them (they move the cursor).
    expect(frame).toContain("↑/↓ select · ⇥ complete · ⏎ run /model · esc dismiss");
  });

  it("Enter runs the highlighted command (Tab is the key that completes)", async () => {
    const onChange = vi.fn();
    const onSubmit = vi.fn();
    const { stdin } = render(
      <Composer theme={defaultTuiTheme} value="/mo" onChange={onChange} onSubmit={onSubmit} commandEntries={entries} columns={60} />
    );
    stdin.write("\r"); // Enter while menu open
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledWith("/model"));
    expect(onChange).toHaveBeenCalledWith("");
  });

  it("Enter runs an exact no-argument slash command instead of requiring a second Enter", async () => {
    const onChange = vi.fn();
    const onSubmit = vi.fn();
    const { stdin } = render(
      <Composer
        theme={defaultTuiTheme}
        value="/help"
        onChange={onChange}
        onSubmit={onSubmit}
        commandEntries={[
          { name: "/help", summary: "show commands", acceptsArgs: false, category: "core", categoryLabel: "Core" },
          { name: "/helpful", summary: "nearby command", acceptsArgs: false, category: "core", categoryLabel: "Core" },
        ]}
        columns={70}
      />
    );
    stdin.write("\r");
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledWith("/help"));
    expect(onChange).toHaveBeenCalledWith("");
  });

  // BLOCKER 2 (RELEASE-READINESS-200.md §3) — Enter used to mean two different things depending on
  // whether the exact-typed command was classified as argument-taking: a no-argument command (the
  // test above) ran on the first Enter, while an argument-taking command instead completed the
  // composer to `/name ` and swallowed the keystroke, requiring a SECOND identical Enter to actually
  // run. Nothing on screen distinguished the two classes before the keystroke — the decisive repro
  // was `/memory`, sitting unrun under a hint panel whose own footer read "⏎ run command". Both
  // classes must now submit on the SAME first Enter; Tab is the only "complete without submitting"
  // gesture (tested below).
  it("BLOCKER 2 — Enter runs an exact argument-taking slash command on the FIRST press, same as a no-argument one", async () => {
    const onChange = vi.fn();
    const onSubmit = vi.fn();
    const { stdin } = render(
      <Composer theme={defaultTuiTheme} value="/model" onChange={onChange} onSubmit={onSubmit} commandEntries={entries} columns={70} />
    );
    stdin.write("\r");
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledWith("/model"));
    expect(onChange).toHaveBeenCalledWith("");
  });

  it("BLOCKER 2 — Enter runs an exact usage-only argument command on the FIRST press", async () => {
    const onChange = vi.fn();
    const onSubmit = vi.fn();
    const { stdin } = render(
      <Composer
        theme={defaultTuiTheme}
        value="/review"
        onChange={onChange}
        onSubmit={onSubmit}
        commandEntries={[
          {
            name: "/review",
            summary: "review a diff",
            usage: "/review [--uncommitted|--staged|scope]",
            category: "workflow",
            categoryLabel: "Workflow and Code",
          }
        ]}
        columns={70}
      />
    );
    stdin.write("\r");
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledWith("/review"));
    expect(onChange).toHaveBeenCalledWith("");
  });

  it("BLOCKER 2 — the decisive repro: /memory runs on the FIRST Enter, no second press needed", async () => {
    const onChange = vi.fn();
    const onSubmit = vi.fn();
    const memoryEntry: SlashMenuEntry = {
      name: "/memory",
      summary: "project memory — facts, conventions, session notes — /memory search <q>",
      usage: "/memory | /memory search <query>",
      acceptsArgs: true,
      category: "memory",
      categoryLabel: "Memory",
    };
    const { stdin } = render(
      <Composer theme={defaultTuiTheme} value="/memory" onChange={onChange} onSubmit={onSubmit} commandEntries={[memoryEntry]} columns={70} />
    );
    stdin.write("\r"); // ONE Enter — not two.
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledWith("/memory"));
    expect(onChange).toHaveBeenCalledWith("");
  });

  it("Tab still completes an exact argument-taking command WITHOUT submitting (the one true 'accept, keep typing' gesture)", async () => {
    const onChange = vi.fn();
    const onSubmit = vi.fn();
    const { stdin } = render(
      <Composer theme={defaultTuiTheme} value="/model" onChange={onChange} onSubmit={onSubmit} commandEntries={entries} columns={70} />
    );
    stdin.write("\t");
    await vi.waitFor(() => expect(onChange).toHaveBeenCalledWith("/model "));
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("right arrow switches slash category tabs on a bare / and Enter runs the row it lands on", async () => {
    const onChange = vi.fn();
    const onSubmit = vi.fn();
    const { lastFrame, stdin } = render(
      <Composer theme={defaultTuiTheme} value="/" onChange={onChange} onSubmit={onSubmit} commandEntries={entries} columns={80} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("▸ /model"));
    await settleInkInput();
    stdin.write("\x1B[C"); // right arrow: Core -> Capabilities
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("▸ /mcp"));
    await settleInkInput();
    stdin.write("\r");
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledWith("/mcp"));
  });

  it("opens bare slash on the first group tab instead of dumping every command at once", () => {
    const frame = render(
      <Composer theme={defaultTuiTheme} value="/" onChange={() => {}} onSubmit={() => {}} commandEntries={entries} columns={80} />
    ).lastFrame() ?? "";
    // TUI-B09: Basics is the curated list, so /model and /clear open it and /models waits under Settings.
    expect(frame).toContain("[Basics 2]");
    expect(frame).toContain("/model");
    expect(frame).toContain("/clear");
    expect(frame).not.toContain("list models");
    expect(frame).not.toContain("/memory");
    expect(frame).not.toContain("/mcp");
  });

  it("bare slash over the real catalog shows the ranked core tier whole, with a muted more-row", () => {
    const catalog: readonly SlashMenuEntry[] = [
      { name: "/help", summary: "show commands", category: "core" },
      { name: "/model", summary: "switch the model", category: "core" },
      { name: "/login", summary: "log in", category: "setup" },
      { name: "/exit", summary: "quit", category: "session" },
      { name: "/heapdump", summary: "heap snapshot", category: "operator" },
    ];
    const frame = render(
      <Composer theme={defaultTuiTheme} value="/" onChange={() => {}} onSubmit={() => {}} commandEntries={catalog} columns={80} />
    ).lastFrame() ?? "";
    const flattened = frame.replace(/[│╭╮╰╯─]/g, " ").replace(/\s+/g, " ");
    expect(frame).toContain("/help");
    expect(frame).toContain("/model");
    expect(frame).toContain("/login");
    expect(frame).toContain("/exit");
    expect(frame).not.toContain("/heapdump");
    expect(flattened).toContain("… 1 more — keep typing to search, or /help all");
  });

  it("right arrow switches group tabs in the command-center slash menu", async () => {
    const onChange = vi.fn();
    const onSubmit = vi.fn();
    const commandCenterEntries: readonly SlashMenuEntry[] = [
      { name: "/home", summary: "command center", category: "core", categoryLabel: "Core" },
      { name: "/workflow", summary: "choose route", category: "workflow", categoryLabel: "Workflow and Code" },
      { name: "/society", summary: "agent teams", category: "team", categoryLabel: "Agents and Background" },
      { name: "/tasks", summary: "background work", category: "team", categoryLabel: "Agents and Background" },
    ];
    const { lastFrame, stdin } = render(
      <Composer theme={defaultTuiTheme} value="/" onChange={onChange} onSubmit={onSubmit} commandEntries={commandCenterEntries} columns={80} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("▸ /home"));
    await settleInkInput();
    stdin.write("\x1B[C");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("▸ /workflow"));
    const frame = lastFrame() ?? "";
    expect(frame).toContain("[Agents 3]");
    await settleInkInput();
    stdin.write("\r");
    await vi.waitFor(() => expect(onChange).toHaveBeenCalledWith("/workflow "));
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("no menu for plain text", () => {
    const { lastFrame } = render(
      <Composer theme={defaultTuiTheme} value="hello world" {...noop} commandEntries={entries} columns={60} />
    );
    expect(lastFrame() ?? "").not.toContain("list models");
  });

  it("keeps recovery visible when the typed slash token has no matches", () => {
    const frame = render(
      <Composer theme={defaultTuiTheme} value="/watsap" {...noop} commandEntries={entries} columns={80} />
    ).lastFrame() ?? "";
    const flattened = frame.replace(/[│╭╮╰╯─]/g, " ").replace(/\s+/g, " ");
    expect(flattened).toContain("No command /watsap");
    expect(frame).toContain("⌫ edit · /commands search · esc dismiss");
    expect(frame).not.toContain("list models");
  });

  it("suggests and applies the best slash typo recovery with Enter", async () => {
    const onChange = vi.fn();
    const onSubmit = vi.fn();
    const commandEntries: readonly SlashMenuEntry[] = [
      { name: "/home", summary: "command center", category: "core", categoryLabel: "Core" },
      { name: "/workflow", summary: "choose route", category: "workflow", categoryLabel: "Workflow and Code" },
      { name: "/connect", summary: "connection handoff", category: "setup", categoryLabel: "Setup and Safety" },
    ];
    const { lastFrame, stdin } = render(
      <Composer theme={defaultTuiTheme} value="/wrokflow" onChange={onChange} onSubmit={onSubmit} commandEntries={commandEntries} columns={80} />
    );
    const flattened = (lastFrame() ?? "").replace(/[│╭╮╰╯─]/g, " ").replace(/\s+/g, " ");
    // A transposition is a typo, not a letter match (the picker finds `/worflow` by its letters; the
    // did-you-mean card is for what the letters cannot reach).
    expect(flattened).toContain("No command /wrokflow — did you mean:");
    expect(flattened).toContain("/workflow choose route");
    expect(lastFrame() ?? "").toContain("↑/↓ pick suggestion");
    // GATE-TUI-001..004 — Enter used to APPLY the suggestion here, rewriting the composer to
    // `/workflow ` in argument mode. The menu cannot tell a typo from a real command it simply does
    // not list, and it was wrong about the second: `/changelog`, `/offload`, `/privacy` and
    // `/profiles` all run, and typing any of them had the user's NEXT line swallowed as an argument
    // to a command they never chose. So Enter runs what was typed and the layer that knows answers:
    // a genuine typo gets the unknown-command card naming the suggestion, one keystroke away.
    stdin.write("\r");
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledWith("/wrokflow"));
    expect(onChange).not.toHaveBeenCalledWith("/workflow ");
  });

  it("Tab still applies the suggestion in one keystroke", async () => {
    // The affordance is not removed, only moved to the gesture that means "I chose this".
    const onChange = vi.fn();
    const onSubmit = vi.fn();
    const commandEntries: readonly SlashMenuEntry[] = [
      { name: "/home", summary: "command center", category: "core", categoryLabel: "Core" },
      { name: "/workflow", summary: "choose route", category: "workflow", categoryLabel: "Workflow and Code" },
      { name: "/connect", summary: "connection handoff", category: "setup", categoryLabel: "Setup and Safety" },
    ];
    const { stdin } = render(
      <Composer theme={defaultTuiTheme} value="/wrokflow" onChange={onChange} onSubmit={onSubmit} commandEntries={commandEntries} columns={80} />
    );
    stdin.write("\t");
    await vi.waitFor(() => expect(onChange).toHaveBeenCalledWith("/workflow "));
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("suggests connector commands for WhatsApp typos in one light card", () => {
    const commandEntries: readonly SlashMenuEntry[] = [
      { name: "/home", summary: "command center", category: "core", categoryLabel: "Core" },
      { name: "/connect", summary: "connect apps and tools", category: "setup", categoryLabel: "Setup and Safety" },
      { name: "/platforms", summary: "platform parity and integrations", category: "capabilities", categoryLabel: "Capabilities and MCP" },
      { name: "/channels", summary: "local messaging channels", category: "capabilities", categoryLabel: "Capabilities and MCP" },
    ];
    const frame = render(
      <Composer theme={defaultTuiTheme} value="/watsap" onChange={() => {}} onSubmit={() => {}} commandEntries={commandEntries} columns={80} />
    ).lastFrame() ?? "";
    const flattened = frame.replace(/[│╭╮╰╯─]/g, " ").replace(/\s+/g, " ");
    expect(flattened).toContain("No command /watsap — did you mean:");
    expect(flattened).toContain("/connect connect apps and tools");
    expect(flattened).toContain("/channels local messaging channels");
    expect(flattened).toContain("/platforms platform parity and integrations");
  });

  it("lets arrow keys choose among no-match suggestions before applying", async () => {
    const onChange = vi.fn();
    const onSubmit = vi.fn();
    const commandEntries: readonly SlashMenuEntry[] = [
      { name: "/home", summary: "command center", category: "core", categoryLabel: "Core" },
      { name: "/connect", summary: "connect apps and tools", category: "setup", categoryLabel: "Setup and Safety" },
      { name: "/platforms", summary: "platform parity and integrations", category: "capabilities", categoryLabel: "Capabilities and MCP" },
      { name: "/channels", summary: "local messaging channels", category: "capabilities", categoryLabel: "Capabilities and MCP" },
    ];
    const { lastFrame, stdin } = render(
      <Composer theme={defaultTuiTheme} value="/watsap" onChange={onChange} onSubmit={onSubmit} commandEntries={commandEntries} columns={80} />
    );
    stdin.write("\x1B[B");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("▸ /platforms"));
    stdin.write("\r");
    await vi.waitFor(() => expect(onChange).toHaveBeenCalledWith("/platforms "));
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("shows passive argument help after a free-form command is chosen", () => {
    const commandEntries: readonly SlashMenuEntry[] = [
      {
        name: "/review",
        summary: "code-review a diff",
        usage: "/review [--uncommitted|--staged|scope]",
        category: "workflow",
        categoryLabel: "Workflow and Code",
        effectLabel: "asks the AI",
        safetyLabel: "Starts a model turn",
        examples: ["/review --staged"],
        safeNext: ["/diff --json"]
      }
    ];
    const frame = render(
      <Composer theme={defaultTuiTheme} value="/review " onChange={() => {}} onSubmit={() => {}} commandEntries={commandEntries} columns={80} />
    ).lastFrame() ?? "";
    const flattened = frame.replace(/[│╭╮╰╯─]/g, " ").replace(/\s+/g, " ");
    expect(frame).toContain("args");
    expect(frame).toContain("/review");
    expect(flattened).toContain("usage /review [--uncommitted|--staged|scope]");
    expect(flattened).toContain("asks the AI");
    expect(flattened).toContain("try /review --staged");
    expect(frame).toContain("⏎ run command");
  });
});

describe("slashMenuWindow (scrolling — fixes 'can't scroll the / list past row N')", () => {
  it("shows everything when the list fits", () => {
    expect(slashMenuWindow(5, 0, 8)).toEqual({ start: 0, count: 5 });
    expect(slashMenuWindow(8, 7, 8)).toEqual({ start: 0, count: 8 });
  });

  it("keeps start at 0 while the selection is near the top", () => {
    expect(slashMenuWindow(20, 0, 8).start).toBe(0);
    expect(slashMenuWindow(20, 3, 8).start).toBe(0); // 3 - 4 clamps to 0
  });

  it("centers the selection in the middle of a long list", () => {
    expect(slashMenuWindow(20, 10, 8).start).toBe(6); // 10 - floor(8/2)
  });

  it("clamps the window at the bottom so the last rows stay visible", () => {
    expect(slashMenuWindow(20, 19, 8)).toEqual({ start: 12, count: 8 }); // 20 - 8
    expect(slashMenuWindow(20, 17, 8).start).toBe(12);
  });
});

describe("SlashMenu scrolling render", () => {
  const many: readonly SlashMenuEntry[] = Array.from({ length: 20 }, (_, i) => ({ name: `/cmd${i}`, summary: `summary ${i}` }));

  it("a selection past the visible window scrolls it into view (the reported bug)", () => {
    // With the OLD fixed first-8 window, selecting row 15 showed nothing highlighted and /cmd15 was absent.
    const frame = render(<SlashMenu theme={defaultTuiTheme} entries={many} selected={15} columns={60} />).lastFrame() ?? "";
    expect(frame).toContain("/cmd15");           // the selected row is now visible
    expect(frame).toContain("▸ ");               // and highlighted
    expect(frame).not.toContain("/cmd0");        // the top rows scrolled off
  });

  it("shows ↑/↓ more indicators reflecting scroll position", () => {
    const frame = render(<SlashMenu theme={defaultTuiTheme} entries={many} selected={10} columns={60} />).lastFrame() ?? "";
    expect(frame).toMatch(/↑ \d+ more/);
    expect(frame).toMatch(/↓ \d+ more/);
  });

  it("no indicators when the whole list fits", () => {
    const frame = render(<SlashMenu theme={defaultTuiTheme} entries={many.slice(0, 5)} selected={0} columns={60} />).lastFrame() ?? "";
    expect(frame).not.toMatch(/more/);
  });
});

describe("SlashMenu — long-name truncation (S8)", () => {
  it("truncates a name wider than the column so every summary starts at the same x", () => {
    const entries = [
      { name: "/a-very-long-command-name-here", summary: "long one" },
      { name: "/x", summary: "short one" },
    ];
    const frame = (render(<SlashMenu theme={defaultTuiTheme} entries={entries} selected={0} columns={100} />).lastFrame() ?? "").replace(/\x1b\[[0-9;]*m/g, "");
    expect(frame).toContain("…");                                   // long name was truncated
    expect(frame).toContain("learn /a-very-long-command-name-here"); // preview keeps the exact command visible
    expect(frame).toContain("▸ /a-very-long-co…");                    // list row stays aligned
    expect(frame).toContain("short one");
  });
});

const plainFrame = (frame: string | undefined): string => (frame ?? "").replace(/\x1b\[[0-9;]*m/g, "");

describe("SlashMenu fits the terminal height (X01: ROB-04)", () => {
  it("budgets the rows the composer, its hint, the status bar and Ink's last row leave", () => {
    expect(SLASH_MENU_RESERVED_ROWS).toBe(6);
    expect(slashMenuRowBudget(18)).toBe(12);
    expect(slashMenuRowBudget(24)).toBe(18);
    expect(slashMenuRowBudget(undefined)).toBe(Number.POSITIVE_INFINITY);
    expect(slashMenuRowBudget(4)).toBe(1);
  });

  it("plans entries first, then the '… N more' line, then the detail card, then the rest of the entries", () => {
    // Unbounded: everything, as before.
    expect(slashMenuRowPlan({ total: 14, selected: 0, budget: Number.POSITIVE_INFINITY, fixedRows: 3, hiddenLine: true, previewRows: 0 }))
      .toEqual({ rows: SLASH_MENU_MAX, hiddenLine: true, previewRows: 0 });
    // 100x18, bare "/": 12 rows = border 2 + footer 1 + hidden 1 + 7 rows + "↓ 7 more".
    expect(slashMenuRowPlan({ total: 14, selected: 0, budget: 12, fixedRows: 3, hiddenLine: true, previewRows: 0 }))
      .toEqual({ rows: 7, hiddenLine: true, previewRows: 0 });
    // A typed filter of 8 or fewer (the digits pick from it) stays whole while it fits: the card gives way first.
    expect(slashMenuRowPlan({ total: 6, selected: 0, budget: 9, fixedRows: 3, hiddenLine: false, previewRows: 5 }))
      .toEqual({ rows: 6, hiddenLine: false, previewRows: 0 });
    expect(slashMenuRowPlan({ total: 6, selected: 0, budget: 11, fixedRows: 3, hiddenLine: false, previewRows: 5 }))
      .toEqual({ rows: 6, hiddenLine: false, previewRows: 2 });
    // A longer list: the card is trimmed before the list shrinks below three.
    expect(slashMenuRowPlan({ total: 12, selected: 0, budget: 9, fixedRows: 3, hiddenLine: false, previewRows: 5 }))
      .toEqual({ rows: 3, hiddenLine: false, previewRows: 2 });
    // A short list the room cannot hold whole is windowed like a long one.
    expect(slashMenuRowPlan({ total: 6, selected: 0, budget: 8, fixedRows: 3, hiddenLine: false, previewRows: 5 }))
      .toEqual({ rows: 4, hiddenLine: false, previewRows: 0 });
    // No room for a card's header plus a row: it is dropped, not shown as a lone header.
    expect(slashMenuRowPlan({ total: 6, selected: 0, budget: 7, fixedRows: 3, hiddenLine: false, previewRows: 5 }))
      .toEqual({ rows: 3, hiddenLine: false, previewRows: 0 });
    // A tiny terminal still shows one entry.
    expect(slashMenuRowPlan({ total: 14, selected: 5, budget: 2, fixedRows: 3, hiddenLine: true, previewRows: 5 }).rows).toBe(1);
  });

  it("a capped menu scrolls inside itself with '↓ N more' and never paints more rows than its budget", () => {
    const many: readonly SlashMenuEntry[] = Array.from({ length: 14 }, (_, i) => ({ name: `/cmd${i}`, summary: `summary ${i}` }));
    for (const budget of [12, 9, 6]) {
      const frame = plainFrame(render(<SlashMenu theme={defaultTuiTheme} entries={many} selected={0} columns={100} maxRows={budget} />).lastFrame());
      expect(frame.split("\n").length, frame).toBeLessThanOrEqual(budget);
      expect(frame).toMatch(/↓ \d+ more/);
      expect(frame).toContain("▸ /cmd0");
    }
    const scrolled = plainFrame(render(<SlashMenu theme={defaultTuiTheme} entries={many} selected={9} columns={100} maxRows={8} />).lastFrame());
    expect(scrolled).toContain("▸ /cmd9");
    expect(scrolled).toMatch(/↑ \d+ more/);
  });

  it("a list of 8 or fewer stays whole at 100x18 (ordinals 1 to 7, nothing scrolled away): a digit picks a row on screen", () => {
    const seven: readonly SlashMenuEntry[] = Array.from({ length: 7 }, (_, i) => ({ name: `/me${i + 1}`, summary: `memory ${i + 1}`, usage: `/me${i + 1} <arg>`, examples: [`/me${i + 1} one`], safeNext: ["/help"] }));
    const frame = plainFrame(render(<SlashMenu theme={defaultTuiTheme} entries={seven} selected={0} columns={100} maxRows={slashMenuRowBudget(18)} />).lastFrame());
    expect(frame.split("\n").length, frame).toBeLessThanOrEqual(slashMenuRowBudget(18));
    // Each row: the name, its argument hint, then the ordinal the digit picks.
    for (let i = 1; i <= 7; i += 1) expect(frame).toMatch(new RegExp(`/me${i}\\s+<arg>\\s+${i}\\s`));
    expect(frame).not.toMatch(/↓ \d+ more/);
    expect(frame).toContain("1-9 jump");
  });

  it("trims the detail card before it drops it, keeping its header and usage", () => {
    const full = plainFrame(render(<SlashMenu theme={defaultTuiTheme} entries={entries} selected={0} columns={100} />).lastFrame());
    expect(full).toContain("learn /model");
    // Border 2, the tab strip, the five entries and the footer: two rows left for the card.
    const trimmed = plainFrame(render(<SlashMenu theme={defaultTuiTheme} entries={entries} selected={0} columns={100} maxRows={entries.length + 6} />).lastFrame());
    expect(trimmed.split("\n").length, trimmed).toBeLessThanOrEqual(entries.length + 6);
    expect(trimmed).toContain("learn /model");
    expect(trimmed).toContain("usage");
    // One row left: the card is dropped, and every entry is still on screen.
    const dropped = plainFrame(render(<SlashMenu theme={defaultTuiTheme} entries={entries} selected={0} columns={100} maxRows={entries.length + 5} />).lastFrame());
    expect(dropped).not.toContain("learn /model");
    expect(dropped).toContain("▸ /model");
    expect(dropped).toContain("/clear");
  });
});

describe("SlashMenu file rows use the width and keep the file name (X30: PAR-03)", () => {
  it("cuts a path in the middle and keeps its last segment", () => {
    expect(truncatePathMiddle("@tests/sub/deep/test_case_12.py", 24)).toBe("@tests/…/test_case_12.py");
    expect(truncatePathMiddle("@tests/test_case_12.py", 20)).toBe("@te…/test_case_12.py");
    expect(truncatePathMiddle("@src/components/forms/", 16)).toBe("@src/com…/forms/");
    expect(truncatePathMiddle("@a-very-long-file-name.ts", 12)).toBe("…ile-name.ts");
    expect(truncatePathMiddle("@short.ts", 20)).toBe("@short.ts");
    expect(truncatePathMiddle("@x", 0)).toBe("");
  });

  it("shows whole file names across the panel where the command column used to cut them at 16", () => {
    const files: readonly SlashMenuEntry[] = Array.from({ length: 8 }, (_, i) => ({ name: `@tests/test_case_${i + 1}.py`, summary: "" }));
    const frame = plainFrame(render(<SlashMenu theme={defaultTuiTheme} entries={files} selected={0} columns={120} surface="file" />).lastFrame());
    for (let i = 1; i <= 8; i += 1) expect(frame).toContain(`@tests/test_case_${i}.py`);
    expect(frame).not.toContain("@tests/test_cas…");
  });

  it("a path wider than the panel keeps its file name, and a folder row keeps its 'dir'", () => {
    const files: readonly SlashMenuEntry[] = [
      { name: "@packages/cli/src/chat/tui/components/deeply/nested/retry_policy.ts", summary: "" },
      { name: "@packages/cli/src/chat/tui/components/deeply/nested/", summary: "dir" },
    ];
    const frame = plainFrame(render(<SlashMenu theme={defaultTuiTheme} entries={files} selected={0} columns={50} surface="file" />).lastFrame());
    expect(frame).toMatch(/…\/retry_policy\.ts/);
    expect(frame).toMatch(/…\/nested\/\s+dir/);
    for (const line of frame.split("\n")) expect([...line].length, line).toBeLessThanOrEqual(50);
  });
});
