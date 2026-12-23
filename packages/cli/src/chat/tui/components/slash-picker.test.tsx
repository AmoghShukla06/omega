import { useState, type ReactElement } from "react";
import { describe, expect, it, vi } from "vitest";
import { render } from "ink-testing-library";
import { Composer, type ComposerSubmitOptions } from "./Composer.js";
import {
  SLASH_MENU_RECENT_MAX,
  SLASH_PANEL_ROWS,
  SlashMenu,
  filterSlashEntries,
  highlightMatches,
  slashMenuAction,
  slashMenuArgHint,
  slashMenuCategoryTabs,
  slashMenuHiddenCount,
  slashMenuStripFits,
  type SlashMenuEntry,
} from "./SlashMenu.js";
import { defaultTuiTheme, plainTuiTheme } from "../theme.js";
import { allSlashCommandEntries, unlistedSlashTokens } from "../slash.js";
// Loaded here, because the command list loads them on first use and a test's time limit should not cover that.
import "../../command-palette.js";
import "../../external-platform-surface.js";
import { resolveSlashMenuEnter } from "../slash-menu-enter.js";
import { slashRecency } from "../slash-fuzzy.js";
import { slashDiscoveryVisibility } from "../slash-discovery.js";
import { computeSlashMenus } from "../slash-menu-state.js";
import type { SlashArgSources } from "../slash-args.js";

/**
 * The slash-command picker: fuzzy search with highlighted matches, recent-first ranking, argument hints and
 * value completion, one steady height, and keys that mean one thing each (Tab completes, Enter runs, Esc
 * closes) — including when the keys arrive faster than the screen repaints.
 */

const ESC = String.fromCharCode(27);
const DOWN = `${ESC}[B`;
const LEFT = `${ESC}[D`;
const RIGHT = `${ESC}[C`;
const plain = (frame: string | undefined): string => (frame ?? "").replace(/\x1b\[[0-9;]*m/g, "");
const settle = (ms = 40): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Shaped like the live catalog where it matters: command-center seeds, hyphenated names, aliases, usages. */
const CATALOG: readonly SlashMenuEntry[] = [
  { name: "/help", summary: "see what you can do here", category: "core" },
  { name: "/home", summary: "command center", category: "core" },
  {
    name: "/model",
    summary: "choose which AI model to use",
    aliases: ["/models"],
    usage: "/model [model]",
    category: "core",
  },
  { name: "/models", summary: "alias for /model", isAlias: true, category: "core" },
  {
    name: "/mode",
    summary: "permission mode",
    usage: "/mode [default|auto-edit|plan|full-access]",
    category: "operator",
  },
  { name: "/motion", summary: "animation motion", category: "operator" },
  { name: "/code-review", summary: "review the uncommitted diff", category: "workflow" },
  { name: "/review", summary: "review a diff", category: "workflow", turnEffect: "model-turn" },
  { name: "/society-mode", summary: "agent team routing", category: "team" },
  { name: "/status", summary: "where things stand", category: "core" },
  { name: "/stop", summary: "stop the current response", category: "core" },
  { name: "/exit", summary: "leave the chat", category: "session" },
  { name: "/export", summary: "write the transcript to a file", category: "session" },
  { name: "/effort", summary: "reasoning effort", category: "operator" },
  {
    name: "/background",
    summary: "start an agent in the background",
    usage: "/background <agent> <task>",
    category: "team",
  },
  { name: "/memory", summary: "project memory", category: "memory" },
  { name: "/login", summary: "connect a provider", category: "setup" },
  { name: "/new", summary: "start a fresh chat", category: "session" },
];

describe("filterSlashEntries — fuzzy, highlighted, recent-aware", () => {
  it("finds a command by its letters when no name starts with the query, and says which letters matched", () => {
    const [first] = filterSlashEntries("/mdl", CATALOG);
    expect(first?.name).toBe("/model");
    expect(first?.matchKind).toBe("fuzzy");
    expect(first?.matchPositions).toEqual([1, 3, 5]);
    expect(filterSlashEntries("/cr", CATALOG).map((entry) => entry.name)[0]).toBe("/code-review");
  });

  it("a name prefix narrows the list: letter matches never pad a prefix result", () => {
    const names = filterSlashEntries("/mo", CATALOG).map((entry) => entry.name);
    expect(names).toEqual(expect.arrayContaining(["/model", "/mode", "/motion"]));
    expect(names).not.toContain("/society-mode");
    const [model] = filterSlashEntries("/mo", CATALOG);
    expect(model?.matchKind).toBe("prefix");
    expect(model?.matchPositions).toEqual([1, 2]);
  });

  it("orders ties by recent use, and an empty history keeps the catalog order", () => {
    const before = filterSlashEntries("/mo", CATALOG).map((entry) => entry.name);
    expect(
      filterSlashEntries("/mo", CATALOG, { recency: slashRecency([]) }).map((entry) => entry.name),
    ).toEqual(before);
    const recency = slashRecency(["/motion reduced", "/motion off"]);
    expect(filterSlashEntries("/mo", CATALOG, { recency })[0]?.name).toBe("/motion");
  });

  it("bare / lists the recently used commands first, then the core tier, and still counts what it holds back", () => {
    const plainView = filterSlashEntries("/", CATALOG);
    expect(plainView.some((entry) => entry.recent === true)).toBe(false);
    const recency = slashRecency(["/code-review", "/status", "/code-review", "/review"]);
    const view = filterSlashEntries("/", CATALOG, { recency });
    const recent = view.filter((entry) => entry.recent === true).map((entry) => entry.name);
    expect(recent).toEqual(["/code-review", "/review", "/status"]);
    expect(recent.length).toBeLessThanOrEqual(SLASH_MENU_RECENT_MAX);
    expect(view.slice(0, 3).map((entry) => entry.name)).toEqual(recent);
    // Nothing is listed twice, and the held-back count covers exactly what is not on the list.
    expect(new Set(view.map((entry) => entry.name)).size).toBe(view.length);
    const canonical = CATALOG.filter((entry) => entry.isAlias !== true).length;
    expect(view.length + slashMenuHiddenCount(view)).toBe(canonical);
  });
});

describe("Enter never swaps a command typed in full for another (live catalog)", () => {
  it("every listed name, alias and maintainer token, typed whole, runs itself", async () => {
    const catalog = await allSlashCommandEntries();
    const known = new Set<string>(
      [
        ...catalog.flatMap((entry) => [entry.name, ...(entry.aliases ?? [])]),
        ...(await unlistedSlashTokens()),
      ].map((token) => token.toLowerCase()),
    );
    const offenders: string[] = [];
    for (const token of known) {
      if (!/^\/\S+$/u.test(token)) continue;
      const [top] = filterSlashEntries(token, catalog);
      if (top === undefined) continue;
      const outcome = resolveSlashMenuEnter({
        typed: token,
        picked: top,
        fromEnter: true,
        navigated: false,
        knownTokens: known,
      });
      const ranItself =
        outcome.kind === "run" &&
        (outcome.text.toLowerCase() === token || top.name.toLowerCase() === token);
      if (!ranItself) offenders.push(`${token} → ${JSON.stringify(outcome)}`);
    }
    expect(offenders).toEqual([]);
  }, 30_000);
});

describe("SlashMenu rows — argument hints and highlighted matches", () => {
  it("shows each command's argument hint in its own column", () => {
    expect(slashMenuArgHint({ name: "/model", summary: "", usage: "/model [model]" })).toBe(
      "[model]",
    );
    expect(
      slashMenuArgHint({ name: "/background", summary: "", usage: "/background <agent> <task>" }),
    ).toBe("<agent> <task>");
    expect(slashMenuArgHint({ name: "/effort", summary: "" })).toBe("<off|low|medium|high|xhigh|max>");
    expect(slashMenuArgHint({ name: "/help", summary: "" })).toBeUndefined();
    const frame = plain(
      render(
        <SlashMenu
          theme={defaultTuiTheme}
          entries={filterSlashEntries("/m", CATALOG)}
          selected={0}
          columns={100}
        />,
      ).lastFrame(),
    );
    expect(frame).toMatch(/\/model\s+\[model\]\s+.*choose which AI model to use/u);
  });

  it("marks the matched letters bold and underlined without changing the row's text", () => {
    const nodes = highlightMatches("/model", [1, 3, 5], defaultTuiTheme) as readonly (
      | string
      | ReactElement<{ underline?: boolean; bold?: boolean; children?: string }>
    )[];
    const marked = nodes.filter(
      (node): node is ReactElement<{ underline?: boolean; bold?: boolean; children?: string }> =>
        typeof node !== "string",
    );
    expect(marked.map((node) => node.props.children)).toEqual(["m", "d", "l"]);
    expect(marked.every((node) => node.props.underline === true && node.props.bold === true)).toBe(
      true,
    );
    expect(
      nodes.map((node) => (typeof node === "string" ? node : node.props.children)).join(""),
    ).toBe("/model");
    expect(highlightMatches("/model", [], defaultTuiTheme)).toBe("/model");
    // Under NO_COLOR (the plain theme has no hues) the matched letters are still marked: by weight and
    // underline, not by colour alone.
    const mono = highlightMatches("/model", [1, 3, 5], plainTuiTheme) as readonly (
      | string
      | ReactElement<{ underline?: boolean; bold?: boolean; children?: string }>
    )[];
    const monoMarked = mono.filter(
      (node): node is ReactElement<{ underline?: boolean; bold?: boolean; children?: string }> =>
        typeof node !== "string",
    );
    expect(monoMarked.map((node) => node.props.children)).toEqual(["m", "d", "l"]);
    expect(monoMarked.every((node) => node.props.underline === true)).toBe(true);
    const entries = filterSlashEntries("/mdl", CATALOG);
    const frame =
      render(
        <SlashMenu theme={defaultTuiTheme} entries={entries} selected={0} columns={100} />,
      ).lastFrame() ?? "";
    expect(plain(frame)).toContain("▸ /model");
  });

  it("holds the card at the locked height whatever the number of rows", () => {
    for (const count of [1, 3, 8, 20]) {
      const entries = Array.from({ length: count }, (_, i) => ({
        name: `/cmd${i}`,
        summary: `summary ${i}`,
      }));
      const frame = plain(
        render(
          <SlashMenu
            theme={defaultTuiTheme}
            entries={entries}
            selected={0}
            columns={80}
            lockedRows={SLASH_PANEL_ROWS}
          />,
        ).lastFrame(),
      );
      expect(frame.split("\n").length, frame).toBe(SLASH_PANEL_ROWS);
    }
  });

  it("a value row shows a long id whole, so ids that share a prefix stay apart", () => {
    const ids = ["anthropic/claude-opus-4-5-20251101", "anthropic/claude-sonnet-4-5-20250929"];
    for (const columns of [80, 200]) {
      const frame = plain(
        render(
          <SlashMenu
            theme={defaultTuiTheme}
            entries={ids.map((name) => ({
              name,
              summary: "Anthropic · switches provider",
              digitsOff: true,
            }))}
            selected={0}
            surface="value"
            columns={columns}
            lockedRows={SLASH_PANEL_ROWS}
          />,
        ).lastFrame(),
      );
      for (const id of ids) expect(frame, frame).toContain(id);
    }
  });

  it("a held value card on a short terminal keeps its header on one row and every row it lists intact", () => {
    const context = {
      name: "/mode",
      summary: "what Omega can do without asking — default | auto-edit | plan | full-access",
    };
    const values = [
      { name: "default", summary: "balanced permissions" },
      { name: "auto-edit", summary: "edit autonomously within normal gates" },
      { name: "plan", summary: "plan before taking actions" },
      { name: "full-access", summary: "maximum local autonomy under configured safety" },
    ];
    for (const maxRows of [6, 7, 8, 9]) {
      const frame = plain(
        render(
          <SlashMenu
            theme={defaultTuiTheme}
            entries={values}
            selected={0}
            surface="value"
            columns={80}
            maxRows={maxRows}
            lockedRows={SLASH_PANEL_ROWS}
            contextEntry={context}
            contextLabel="choose"
          />,
        ).lastFrame(),
      );
      const lines = frame.split("\n");
      expect(lines.length, frame).toBe(maxRows);
      expect(lines.filter((line) => line.includes("choose /mode value")).length, frame).toBe(1);
      expect(frame, frame).toContain("▸ default");
      // A row is drawn whole or not at all: no row shows another's summary, and no count line sits on a row.
      for (const value of values) {
        const row = lines.find(
          (line) => line.startsWith(`│ ▸ ${value.name} `) || line.startsWith(`│   ${value.name} `),
        );
        if (row !== undefined) expect(row, frame).toContain(value.summary.slice(0, 12));
      }
      expect(
        lines.some((line) => /more\s+\d\s/u.test(line)),
        frame,
      ).toBe(false);
    }
  });

  it("a single digit quick-picks only when digits are allowed, and a digit-led chunk is never a pick", () => {
    expect(slashMenuAction("2", {}, 0, 3)).toEqual({ kind: "apply", index: 1 });
    expect(slashMenuAction("2", {}, 0, 3, { digits: false })).toEqual({ kind: "none" });
    expect(slashMenuAction("2x", {}, 0, 3)).toEqual({ kind: "none" });
  });
});

interface HarnessProps {
  readonly onSubmit?: (v: string, options?: ComposerSubmitOptions) => void;
  readonly commandEntries?: readonly SlashMenuEntry[];
  readonly history?: readonly string[];
  readonly argumentChoices?: SlashArgSources;
  readonly columns?: number;
}

/** Controlled wrapper — the draft lives in the parent and is echoed back, exactly as App wires it. */
function Harness(props: HarnessProps) {
  const [value, setValue] = useState("");
  return (
    <Composer
      theme={defaultTuiTheme}
      value={value}
      onChange={setValue}
      onSubmit={(text, options) => {
        props.onSubmit?.(text, options);
      }}
      columns={props.columns ?? 100}
      commandEntries={props.commandEntries ?? CATALOG}
      {...(props.history !== undefined ? { history: props.history } : {})}
      {...(props.argumentChoices !== undefined ? { argumentChoices: props.argumentChoices } : {})}
    />
  );
}

/** The draft line inside the composer box. */
function draftLine(frame: string | undefined): string {
  const lines = plain(frame).split("\n");
  const prompt = [...lines].reverse().find((line) => line.includes("› "));
  return (prompt ?? "").replace(/^.*› /u, "").replace(/[▍│\s]+$/u, "");
}

describe("Composer slash picker — keys outrun frames", () => {
  it("`/mo` + Tab in ONE chunk completes the command the keys name (not the stale bare-/ list)", async () => {
    const { stdin, lastFrame } = render(<Harness />);
    await settle();
    stdin.write("/mo\t");
    await vi.waitFor(() => expect(draftLine(lastFrame())).toBe("/model"));
    expect(plain(lastFrame())).not.toContain("/help ");
  });

  it("`/mo` + Enter in one chunk runs /model — Enter runs the highlighted command", async () => {
    const onSubmit = vi.fn();
    const { stdin } = render(<Harness onSubmit={onSubmit} />);
    await settle();
    stdin.write("/mo\r");
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledWith("/model", undefined));
  });

  it("per-character typing with no pause, then Enter, runs the letter match (`/mdl` → /model)", async () => {
    const onSubmit = vi.fn();
    const { stdin } = render(<Harness onSubmit={onSubmit} />);
    await settle();
    for (const ch of ["/", "m", "d", "l", "\r"]) stdin.write(ch);
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledWith("/model", undefined));
  });

  it("`/eff` Tab `hi` Enter in one chunk sets /effort high: Tab completes, the value list narrows, Enter runs", async () => {
    const onSubmit = vi.fn();
    const { stdin } = render(<Harness onSubmit={onSubmit} />);
    await settle();
    stdin.write("/eff\thi\r");
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledWith("/effort high", undefined));
  });

  it("↓ inside the same burst moves the highlight, and Enter runs the row moved to", async () => {
    const onSubmit = vi.fn();
    const { stdin } = render(<Harness onSubmit={onSubmit} />);
    await settle();
    expect(filterSlashEntries("/st", CATALOG).map((entry) => entry.name)).toEqual([
      "/stop",
      "/status",
    ]);
    stdin.write(`/st${DOWN}\r`);
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledWith("/status", undefined));
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });
});

describe("Composer slash picker — what each key does", () => {
  it("Enter on a partial query never quits: `/ex` highlighting /exit fills it and waits", async () => {
    const onSubmit = vi.fn();
    const { stdin, lastFrame } = render(
      <Harness
        onSubmit={onSubmit}
        commandEntries={CATALOG.filter((entry) => entry.name !== "/export")}
      />,
    );
    await settle();
    stdin.write("/ex");
    await vi.waitFor(() => expect(plain(lastFrame())).toContain("⏎ fill /exit"));
    stdin.write("\r");
    await vi.waitFor(() => expect(draftLine(lastFrame())).toBe("/exit"));
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("Enter on a command that needs an argument fills it and opens that step", async () => {
    const onSubmit = vi.fn();
    const { stdin, lastFrame } = render(<Harness onSubmit={onSubmit} />);
    await settle();
    stdin.write("/backg");
    await vi.waitFor(() => expect(plain(lastFrame())).toContain("⏎ add arguments to /background"));
    stdin.write("\r");
    await vi.waitFor(() => expect(draftLine(lastFrame())).toBe("/background"));
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("on a bare / Enter fills the highlighted command; it runs only a row the arrows chose", async () => {
    const onSubmit = vi.fn();
    const { stdin, lastFrame } = render(<Harness onSubmit={onSubmit} history={["/status"]} />);
    await settle();
    stdin.write("/");
    await vi.waitFor(() => expect(plain(lastFrame())).toContain("▸ /status"));
    expect(plain(lastFrame())).toContain("⏎ fill /status");
    stdin.write("\r");
    await vi.waitFor(() => expect(draftLine(lastFrame())).toBe("/status"));
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("from a partial name, a command that asks the AI is filled in, never run", async () => {
    const onSubmit = vi.fn();
    const { stdin, lastFrame } = render(<Harness onSubmit={onSubmit} />);
    await settle();
    stdin.write("/revi");
    await vi.waitFor(() => expect(plain(lastFrame())).toContain("⏎ fill /review"));
    stdin.write("\r");
    await vi.waitFor(() => expect(draftLine(lastFrame())).toBe("/review"));
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("a hidden name the chat answers (`/profile`) runs itself, not the listed command it prefixes", async () => {
    const onSubmit = vi.fn();
    const catalog = [
      ...CATALOG,
      { name: "/profiles", summary: "list profiles", category: "setup" },
    ];
    const { stdin } = render(
      <Composer
        theme={defaultTuiTheme}
        value="/profile"
        onChange={() => {}}
        onSubmit={onSubmit}
        commandEntries={catalog}
        unlistedCommandTokens={await unlistedSlashTokens()}
        columns={100}
      />,
    );
    await settle();
    stdin.write("\r");
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledWith("/profile"));
  });

  it("the hint line names what Enter will run before it is pressed", async () => {
    const { stdin, lastFrame } = render(<Harness />);
    await settle();
    stdin.write("/stat");
    await vi.waitFor(() => expect(plain(lastFrame())).toContain("⏎ run /status"));
    expect(plain(lastFrame())).toContain("⇥ complete");
    expect(plain(lastFrame())).toContain("esc dismiss");
  });

  it("←/→ move the cursor once a query is typed (they browse group tabs only on a bare /)", async () => {
    const { stdin, lastFrame } = render(<Harness />);
    await settle();
    stdin.write("/mo");
    await settle();
    stdin.write(LEFT);
    await settle();
    stdin.write("d");
    // The caret sits between `d` and `o` now (drawn as ▍ or, mid-blink, a space).
    await vi.waitFor(() => expect(draftLine(lastFrame()).replace(/[▍ ]/gu, "")).toBe("/mdo"));
  });

  it("Esc closes the menu and keeps the text", async () => {
    const { stdin, lastFrame } = render(<Harness />);
    await settle();
    stdin.write("/mo");
    await vi.waitFor(() => expect(plain(lastFrame())).toContain("▸ /model"));
    stdin.write(ESC);
    await vi.waitFor(() => expect(plain(lastFrame())).not.toContain("▸ /model"));
    expect(draftLine(lastFrame())).toBe("/mo");
  });
});

describe("Composer slash picker — value completion", () => {
  const IDS = [
    { value: "gpt-5", summary: "OpenAI · current model" },
    { value: "gpt-5-mini", summary: "OpenAI" },
    { value: "claude-opus-5", summary: "Anthropic" },
  ];
  const MODELS: SlashArgSources = (command) => (command === "/model" ? IDS : undefined);

  it("`/model ` lists the ids; typing filters them fuzzily with the matched letters marked", async () => {
    const { stdin, lastFrame } = render(<Harness argumentChoices={MODELS} />);
    await settle();
    stdin.write("/model ");
    await vi.waitFor(() => expect(plain(lastFrame())).toContain("claude-opus-5"));
    stdin.write("opus");
    await vi.waitFor(() => expect(plain(lastFrame())).toContain("▸ claude-opus-5"));
    expect(plain(lastFrame())).not.toContain("gpt-5-mini");
    // `/model` takes any id, alias or shorthand, so Enter runs what was typed; the arrows or ⇥ pick a row.
    expect(plain(lastFrame())).toContain("⏎ run /model opus");
  });

  it("in the open `/model` list, Enter runs the typed id, ↓ then Enter runs the row, ⇥ fills it", async () => {
    const onSubmit = vi.fn();
    const { stdin, lastFrame } = render(<Harness argumentChoices={MODELS} onSubmit={onSubmit} />);
    await settle();
    stdin.write("/model o3");
    await settle();
    stdin.write("\r");
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledWith("/model o3", undefined));
    stdin.write("/model gpt");
    await vi.waitFor(() => expect(plain(lastFrame())).toContain("▸ gpt-5"));
    stdin.write(DOWN);
    await vi.waitFor(() => expect(plain(lastFrame())).toContain("⏎ run /model gpt-5-mini"));
    stdin.write("\r");
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledWith("/model gpt-5-mini", undefined));
    stdin.write("/model clau\t");
    await vi.waitFor(() => expect(draftLine(lastFrame())).toBe("/model claude-opus-5"));
  });

  it("digits are typed into a model id, never taken as a 1-9 pick", async () => {
    const onSubmit = vi.fn();
    const { stdin, lastFrame } = render(<Harness argumentChoices={MODELS} onSubmit={onSubmit} />);
    await settle();
    stdin.write("/model gpt-");
    await settle();
    stdin.write("5");
    await vi.waitFor(() => expect(draftLine(lastFrame())).toBe("/model gpt-5"));
    stdin.write("\r");
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledWith("/model gpt-5", undefined));
  });

  it("an arrow pressed before typing does not choose the value the typing narrows to: `/mode ` ↓ `fu` ⏎ fills", async () => {
    const onSubmit = vi.fn();
    const { stdin, lastFrame } = render(<Harness onSubmit={onSubmit} />);
    await settle();
    stdin.write("/mode ");
    await vi.waitFor(() => expect(plain(lastFrame())).toContain("▸ default"));
    stdin.write(DOWN);
    await vi.waitFor(() => expect(plain(lastFrame())).toContain("▸ auto-edit"));
    stdin.write("fu");
    await vi.waitFor(() => expect(plain(lastFrame())).toContain("⏎ fill /mode full-access"));
    stdin.write("\r");
    await vi.waitFor(() => expect(draftLine(lastFrame())).toBe("/mode full-access"));
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("a digit on a value that discards something fills it and waits: `/clear ` then `2`", async () => {
    const onSubmit = vi.fn();
    const { stdin, lastFrame } = render(<Harness onSubmit={onSubmit} />);
    await settle();
    stdin.write("/clear ");
    await vi.waitFor(() => expect(plain(lastFrame())).toContain("context"));
    stdin.write("2");
    await vi.waitFor(() => expect(draftLine(lastFrame())).toBe("/clear context"));
    expect(onSubmit).not.toHaveBeenCalled();
    stdin.write("\r");
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledWith("/clear context", undefined));
  });

  it("an untouched, empty value runs the bare command (the current setting), never row 0", async () => {
    const onSubmit = vi.fn();
    const { stdin } = render(<Harness onSubmit={onSubmit} />);
    await settle();
    stdin.write("/effort ");
    await settle();
    stdin.write("\r");
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledWith("/effort", undefined));
  });
});

describe("Composer slash picker — one steady height (no jumping as the list narrows)", () => {
  it("every card of a line being picked holds the same height: bare /, each narrowing step, a value list and a typo", async () => {
    const catalog = await allSlashCommandEntries();
    const heights = new Map<string, number>();
    for (const draft of ["/", "/m", "/mo", "/mod", "/model", "/effort ", "/zzqx"]) {
      const frame = plain(
        render(
          <Composer
            theme={defaultTuiTheme}
            value={draft}
            onChange={() => {}}
            onSubmit={() => {}}
            commandEntries={catalog}
            columns={80}
          />,
        ).lastFrame(),
      );
      heights.set(draft, frame.split("\n").length);
    }
    expect(new Set(heights.values()).size, JSON.stringify([...heights])).toBe(1);
    // The arguments card of a chosen command keeps its own (smaller) height: no blank box while typing args.
    const args = plain(
      render(
        <Composer
          theme={defaultTuiTheme}
          value="/review "
          onChange={() => {}}
          onSubmit={() => {}}
          commandEntries={catalog}
          columns={80}
        />,
      ).lastFrame(),
    );
    expect(args.split("\n").length).toBeLessThan(heights.get("/")!);
  }, 30_000);

  it("at 80 and at 40 columns every line of every card fits the width", async () => {
    const catalog = await allSlashCommandEntries();
    for (const columns of [80, 40]) {
      for (const draft of ["/", "/mo", "/mdl", "/effort ", "/zzqx"]) {
        const frame = plain(
          render(
            <Composer
              theme={defaultTuiTheme}
              value={draft}
              onChange={() => {}}
              onSubmit={() => {}}
              commandEntries={catalog}
              columns={columns}
            />,
          ).lastFrame(),
        );
        for (const line of frame.split("\n"))
          expect([...line].length, `${columns} ${draft}: ${line}`).toBeLessThanOrEqual(columns);
      }
    }
  }, 30_000);
});

/** The bare-"/" menu over the live catalog, as the composer computes it, and its tabs in order. */
async function bareSlashMenus() {
  const catalog = await allSlashCommandEntries();
  const menus = computeSlashMenus({
    value: "/",
    commandEntries: catalog,
    knownCommandTokens: new Set<string>(),
    menuDismissed: false,
    slashCategory: undefined,
    slashArgDismissed: false,
  });
  const tabs = slashMenuCategoryTabs(menus.rawMenuMatches, undefined, menus.activeSlashCategory);
  return { catalog, menus, tabs };
}

describe("Composer slash picker — group tabs on a bare / (live catalog)", () => {
  it("a bare / opens on Essentials, and the group tabs after it hold every command the menu offers", async () => {
    const { catalog, menus, tabs } = await bareSlashMenus();
    expect(tabs.length).toBeGreaterThan(1);
    expect(tabs[0]).toMatchObject({ label: "Essentials", active: true });
    // Essentials is the curated list itself, which still counts the commands it holds back.
    expect(menus.menuMatches.length).toBeGreaterThan(0);
    expect(menus.menuMatches.every((entry) => entry.coreTier === true)).toBe(true);
    expect(slashMenuHiddenCount(menus.menuMatches)).toBeGreaterThan(0);
    const browsed = menus.rawMenuMatches.filter((entry) => entry.coreTier !== true);
    const offered = catalog.filter(
      (entry) => entry.isAlias !== true && slashDiscoveryVisibility(entry) !== "advanced",
    );
    expect(new Set(browsed.map((entry) => entry.name))).toEqual(
      new Set(offered.map((entry) => entry.name)),
    );
    expect(browsed.every((entry) => entry.matchKind === "browse")).toBe(true);
  }, 30_000);

  it("→ and ← switch the tabs, and a tab switch alone runs nothing: Enter fills every group's first row", async () => {
    const { catalog, tabs } = await bareSlashMenus();
    const onSubmit = vi.fn();
    const { stdin, lastFrame } = render(<Harness commandEntries={catalog} onSubmit={onSubmit} />);
    const label = (index: number): string => `[${tabs[index]!.label} ${tabs[index]!.count}]`;
    await settle();
    stdin.write("/");
    await vi.waitFor(() => expect(plain(lastFrame())).toContain(label(0)));
    expect(plain(lastFrame())).toContain("←/→ tabs");
    // Round the strip once with →, back to Essentials.
    for (const index of [...tabs.keys()].slice(1).concat(0)) {
      stdin.write(RIGHT);
      await vi.waitFor(() => expect(plain(lastFrame())).toContain(label(index)));
      expect(plain(lastFrame())).toMatch(/⏎ (fill|add arguments to) \//u);
      expect(plain(lastFrame())).not.toContain("⏎ run");
    }
    // ← from Essentials wraps to the last group; Enter there fills its first row and sends nothing.
    stdin.write(LEFT);
    await vi.waitFor(() => expect(plain(lastFrame())).toContain(label(tabs.length - 1)));
    stdin.write("\r");
    await vi.waitFor(() => expect(draftLine(lastFrame())).toMatch(/^\/[a-z]/u));
    expect(plain(lastFrame())).not.toContain(label(tabs.length - 1));
    expect(onSubmit).not.toHaveBeenCalled();
  }, 30_000);

  it("typing after a tab switch searches every command again: the strip goes and ←/→ move the cursor", async () => {
    const { catalog } = await bareSlashMenus();
    const { stdin, lastFrame } = render(<Harness commandEntries={catalog} />);
    await settle();
    stdin.write("/");
    await vi.waitFor(() => expect(plain(lastFrame())).toContain("[Essentials"));
    stdin.write(RIGHT);
    await vi.waitFor(() => expect(plain(lastFrame())).not.toContain("[Essentials"));
    stdin.write("mo");
    await vi.waitFor(() => expect(plain(lastFrame())).toContain("▸ /mo"));
    // No key would change a strip here, so none is drawn, and the hint line offers no tabs.
    expect(plain(lastFrame())).not.toMatch(/\[[A-Z][A-Za-z &]+ \d+\]/u);
    expect(plain(lastFrame())).not.toContain("←/→ tabs");
    stdin.write(LEFT);
    await settle();
    stdin.write("d");
    await vi.waitFor(() => expect(draftLine(lastFrame()).replace(/[▍ ]/gu, "")).toBe("/mdo"));
  }, 30_000);
});

describe("Composer slash picker — recent use never arms a restart (live catalog)", () => {
  it("after /continue, `/co` highlights it, and Enter fills it instead of re-running cancelled work", async () => {
    const catalog = await allSlashCommandEntries();
    const onSubmit = vi.fn();
    const { stdin, lastFrame } = render(
      <Harness commandEntries={catalog} history={["/continue"]} onSubmit={onSubmit} />,
    );
    await settle();
    stdin.write("/co");
    await vi.waitFor(() => expect(plain(lastFrame())).toContain("▸ /continue"));
    expect(plain(lastFrame())).toContain("⏎ fill /continue");
    stdin.write("\r");
    await vi.waitFor(() => expect(draftLine(lastFrame())).toBe("/continue"));
    expect(onSubmit).not.toHaveBeenCalled();
  }, 30_000);
});

describe("SlashMenu group tabs on a short terminal (live catalog)", () => {
  it("the strip gives way before a scrolled row loses its ↑ and ↓ lines; at one row more it is back", async () => {
    const catalog = await allSlashCommandEntries();
    const menus = computeSlashMenus({
      value: "/",
      commandEntries: catalog,
      knownCommandTokens: new Set<string>(),
      menuDismissed: false,
      slashCategory: "basics",
      slashArgDismissed: false,
    });
    const third = menus.menuMatches[2]!.name;
    // 80x12 leaves the card six rows; ↓ twice on the Basics tab puts the highlight between two more-lines.
    for (const budget of [6, 7]) {
      const frame = plain(
        render(
          <SlashMenu
            theme={defaultTuiTheme}
            entries={menus.menuMatches}
            tabEntries={menus.rawMenuMatches}
            activeCategory="basics"
            selected={2}
            columns={80}
            maxRows={budget}
            lockedRows={budget}
          />,
        ).lastFrame(),
      );
      const lines = frame.split("\n");
      expect(lines.length, frame).toBeLessThanOrEqual(budget);
      expect(
        lines.some((line) => line.includes(`▸ ${third} `)),
        frame,
      ).toBe(true);
      expect(
        lines.some((line) => /^│ +↑ \d+ more +│$/u.test(line)),
        frame,
      ).toBe(true);
      expect(
        lines.some((line) => /^│ +↓ \d+ more +│$/u.test(line)),
        frame,
      ).toBe(true);
      expect(frame.includes("[Basics "), frame).toBe(budget === 7);
    }
    // A context line (a value card's header) takes the strip's row first.
    expect(slashMenuStripFits(6, SLASH_PANEL_ROWS, false)).toBe(false);
    expect(slashMenuStripFits(7, SLASH_PANEL_ROWS, false)).toBe(true);
    expect(slashMenuStripFits(7, SLASH_PANEL_ROWS, true)).toBe(false);
  }, 30_000);
});
