/**
 * The trust card at small sizes and long paths: it keeps to the rows it is given, breaks the folder at its `/`
 * separators, fits the contract version into the key row, names the trust log where it really is, and reports what
 * typing took off the card so the footer row can say so.
 */
import { describe, expect, it, vi } from "vitest";
import { render } from "ink-testing-library";
import stringWidth from "string-width";
import {
  TrustPrompt,
  trustCardFooterKeys,
  trustCardFooterKeysForWidth,
  trustCardStoreDir,
  trustPathLines,
  type TrustCardKeyState,
} from "./TrustPrompt.js";
import { buildTrustCeremony } from "../../directory-trust.js";
import type { DirectoryTrustInventory } from "../../directory-trust-inventory.js";
import { defaultTuiTheme } from "../theme.js";

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const SETTLE = 50;
const DEEP = "/private/tmp/omega-qa-1/s/556187965092/workspaces/chat-qa/main-sessions/ra-3/ws";
const ceremony = buildTrustCeremony({ workspaceRoot: DEEP, homeDir: "/home/dev" });
const rowsOf = (frame: string | undefined): string[] =>
  (frame ?? "").split("\n").filter((line) => line.trim().length > 0);
const inner = (line: string): string => line.replace(/^[│\s]+|[│\s]+$/gu, "");

describe("trustPathLines", () => {
  it("breaks after a `/`, never inside a folder name", () => {
    const lines = trustPathLines(DEEP, 30);
    expect(lines.join("")).toBe(DEEP);
    for (const line of lines) expect(stringWidth(line)).toBeLessThanOrEqual(30);
    for (const line of lines.slice(0, -1)) expect(line.endsWith("/")).toBe(true);
  });

  it("with a row cap, keeps the tail of the path behind …/", () => {
    const [only] = trustPathLines(DEEP, 20, 1);
    expect(only).toBe("…/ra-3/ws");
    const two = trustPathLines(DEEP, 20, 2);
    expect(two.length).toBeLessThanOrEqual(2);
    expect(two.join("").endsWith("/main-sessions/ra-3/ws")).toBe(true);
    expect(two[0]?.startsWith("…/")).toBe(true);
  });

  it("cuts a single folder name longer than a row", () => {
    const lines = trustPathLines(`/${"a".repeat(50)}`, 20, 1);
    expect(lines).toHaveLength(1);
    expect(stringWidth(lines[0] ?? "")).toBeLessThanOrEqual(20);
  });
});

describe("the full card", () => {
  it("wraps a deep folder at its separators (80 columns)", () => {
    const { lastFrame } = render(
      <TrustPrompt theme={defaultTuiTheme} ceremony={ceremony} columns={80} onDecide={() => {}} />,
    );
    const lines = rowsOf(lastFrame()).map(inner);
    const start = lines.findIndex((line) => line.startsWith("directory  "));
    expect(start).toBeGreaterThan(-1);
    const pathRows: string[] = [lines[start]!.slice("directory  ".length)];
    for (
      let index = start + 1;
      index < lines.length && pathRows.join("").length < DEEP.length;
      index += 1
    )
      pathRows.push(lines[index]!.trim());
    expect(pathRows.join("")).toBe(DEEP);
    for (const row of pathRows.slice(0, -1)) expect(row.endsWith("/")).toBe(true);
  });

  it("puts the contract version on the key row only where it fits, never on a row of its own (80 columns)", () => {
    const { lastFrame } = render(
      <TrustPrompt
        theme={defaultTuiTheme}
        ceremony={ceremony}
        columns={80}
        opensOn="reduced"
        onDecide={() => {}}
      />,
    );
    const lines = rowsOf(lastFrame()).map(inner);
    expect(lines.some((line) => /^·\s+v\d+$/u.test(line))).toBe(false);
    for (const line of rowsOf(lastFrame())) expect(stringWidth(line)).toBeLessThanOrEqual(80);
  });

  it("keeps the version on the key row on a wide card", () => {
    const { lastFrame } = render(
      <TrustPrompt
        theme={defaultTuiTheme}
        ceremony={ceremony}
        columns={100}
        opensOn="trusted"
        onDecide={() => {}}
      />,
    );
    const keys = rowsOf(lastFrame())
      .map(inner)
      .find((line) => line.startsWith("Enter: trust this directory"));
    expect(keys).toBe(
      "Enter: trust this directory · ↓ then Enter: run reduced · esc decide later  ·  v1",
    );
  });

  it("names the trust log where App says it is, not a fixed ~/.omega", () => {
    const { lastFrame } = render(
      <TrustPrompt
        theme={defaultTuiTheme}
        ceremony={ceremony}
        columns={100}
        storeDir="/srv/omega-alt/directory-trust"
        onDecide={() => {}}
      />,
    );
    const text = (lastFrame() ?? "").replace(/\s+/gu, " ");
    expect(text).toContain(
      "/srv/omega-alt/directory-trust (out-of-repo) · /trust changes it · /trust reset",
    );
    expect(text).not.toContain("~/.omega/directory-trust");
  });
});

describe("trustCardStoreDir", () => {
  it("follows OMEGA_HOME and OMEGA_PROFILE", () => {
    expect(trustCardStoreDir({ OMEGA_HOME: "/srv/omega-alt" })).toBe(
      "/srv/omega-alt/directory-trust",
    );
    expect(trustCardStoreDir({ OMEGA_HOME: "/srv/omega-alt", OMEGA_PROFILE: "work" })).not.toBe(
      "/srv/omega-alt/directory-trust",
    );
    expect(trustCardStoreDir({ OMEGA_HOME: "/srv/omega-alt", OMEGA_PROFILE: "work" })).toMatch(
      /work.*directory-trust$/u,
    );
  });
});

describe("the short card keeps to its rows", () => {
  for (const [columns, rows, maxRows] of [
    [20, 10, 7],
    [40, 15, 13],
    [30, 8, 5],
  ] as const) {
    it(`${columns}x${rows}, ${maxRows} rows for the card: title, folder, choice and keys stay`, () => {
      const { lastFrame } = render(
        <TrustPrompt
          theme={defaultTuiTheme}
          ceremony={ceremony}
          columns={columns}
          rows={rows}
          maxRows={maxRows}
          opensOn="reduced"
          onDecide={() => {}}
        />,
      );
      const lines = rowsOf(lastFrame());
      expect(lines.length, lines.join("\n")).toBeLessThanOrEqual(maxRows);
      for (const line of lines) expect(stringWidth(line)).toBeLessThanOrEqual(columns);
      const text = lines.join("\n");
      expect(text).toMatch(/Directory trust/u);
      expect(text).toContain("ra-3/ws");
      expect(text).toMatch(/run reduced/u);
      expect(text).toMatch(/↑↓/u);
    });
  }

  it("at 40x15 it still shows every row", () => {
    const { lastFrame } = render(
      <TrustPrompt
        theme={defaultTuiTheme}
        ceremony={ceremony}
        columns={40}
        rows={15}
        maxRows={13}
        opensOn="reduced"
        onDecide={() => {}}
      />,
    );
    const text = lastFrame() ?? "";
    for (const row of [
      "Risk: prompt injection",
      "Risky shell still requires approval",
      "Trust · Run reduced · Preview",
      "Remember: off (space)",
    ]) {
      expect(text).toContain(row);
    }
  });

  it("after typing and a refused Enter it still fits, with the refusal shown", async () => {
    const { lastFrame, stdin, unmount } = render(
      <TrustPrompt
        theme={defaultTuiTheme}
        ceremony={ceremony}
        columns={20}
        rows={10}
        maxRows={6}
        opensOn="reduced"
        onDecide={() => {}}
      />,
    );
    await sleep(SETTLE);
    stdin.write("x");
    await sleep(SETTLE);
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("you were typing"));
    const lines = rowsOf(lastFrame());
    expect(lines.length).toBeLessThanOrEqual(6);
    expect(lines.join("\n")).toMatch(/Directory trust/u);
    unmount();
  });
});

describe("the footer row follows what typing took off the card", () => {
  const typed: TrustCardKeyState = { typed: true, locked: true };
  const locked: TrustCardKeyState = { typed: false, locked: true };

  it("unchanged before any typing", () => {
    expect(trustCardFooterKeys({})).toBe(
      "trust card · Enter confirm the highlighted row · ↑/↓ or tab move · space remember · esc decide later",
    );
    expect(trustCardFooterKeys({ keyState: { typed: false, locked: false } })).toBe(
      trustCardFooterKeys({}),
    );
  });

  it("after typing: no Enter and no space remember, and the arrow hands the keys back", () => {
    for (const text of [
      trustCardFooterKeys({ keyState: typed }),
      trustCardFooterKeys({ keyState: typed, compact: true }),
      trustCardFooterKeysForWidth(70, { keyState: typed }),
    ]) {
      expect(text).not.toMatch(/Enter|space remember/u);
      expect(text).toMatch(/hands (the )?keys back/u);
      expect(text).toContain("esc decide later");
    }
  });

  it("after the keys are handed back: Enter confirms, remember stays off", () => {
    for (const columns of [undefined, 70, 60, 50]) {
      const text = trustCardFooterKeysForWidth(columns, { keyState: locked });
      expect(text).toContain("Enter confirm");
      expect(text).not.toContain("space remember");
    }
  });

  it("the card reports typing, then the hand-back, then clears on close", async () => {
    const states: TrustCardKeyState[] = [];
    const { stdin, unmount } = render(
      <TrustPrompt
        theme={defaultTuiTheme}
        ceremony={ceremony}
        columns={100}
        opensOn="reduced"
        onDecide={() => {}}
        onKeyStateChange={(state) => states.push(state)}
      />,
    );
    await sleep(SETTLE);
    stdin.write("x");
    await vi.waitFor(() => expect(states.at(-1)).toEqual({ typed: true, locked: true }));
    stdin.write("\u001b[A");
    await vi.waitFor(() => expect(states.at(-1)).toEqual({ typed: false, locked: true }));
    unmount();
    expect(states.at(-1)).toEqual({ typed: false, locked: false });
  });
});

describe("long store folders and narrow cards", () => {
  it("a long OMEGA_HOME keeps the store row to one row, with its keys whole (80 columns)", () => {
    const storeDir = `/private/var/folders/${"x".repeat(40)}/T/omega-qa-sessions/alt-home/directory-trust`;
    const { lastFrame } = render(
      <TrustPrompt
        theme={defaultTuiTheme}
        ceremony={ceremony}
        columns={80}
        storeDir={storeDir}
        onDecide={() => {}}
      />,
    );
    const lines = rowsOf(lastFrame()).map(inner);
    const store = lines.filter(
      (line) => line.includes("directory-trust") || line.includes("/trust reset"),
    );
    expect(store).toHaveLength(1);
    expect(store[0]).toMatch(
      /^…\/.*directory-trust \(out-of-repo\) · \/trust changes it · \/trust reset$/u,
    );
    for (const line of rowsOf(lastFrame())) expect(stringWidth(line)).toBeLessThanOrEqual(80);
  });

  it("a 40-column card gives the folder no more rows than a plain wrap would", () => {
    const { lastFrame } = render(
      <TrustPrompt theme={defaultTuiTheme} ceremony={ceremony} columns={40} onDecide={() => {}} />,
    );
    const lines = rowsOf(lastFrame()).map(inner);
    const start = lines.findIndex((line) => line.startsWith("directory  "));
    const rows: string[] = [lines[start]!.slice("directory  ".length)];
    for (let index = start + 1; rows.join("").length < DEEP.length; index += 1)
      rows.push(lines[index]!);
    expect(rows.join("")).toBe(DEEP);
    expect(rows.length).toBeLessThanOrEqual(
      Math.ceil((DEEP.length + "directory  ".length) / 36) + 1,
    );
  });
});

describe("a store folder with control characters", () => {
  for (const columns of [50, 100]) {
    it(`${columns} columns: the newline and escape sequence show as plain text on the one store row`, () => {
      const storeDir = "/srv/alt\nSelected: Run reduced\u001b[2J/directory-trust";
      const { lastFrame } = render(
        <TrustPrompt
          theme={defaultTuiTheme}
          ceremony={ceremony}
          columns={columns}
          rows={40}
          storeDir={storeDir}
          onDecide={() => {}}
        />,
      );
      const frame = lastFrame() ?? "";
      expect(frame).not.toContain("\u001b[2J");
      const lines = rowsOf(frame).map(inner);
      expect(
        lines.some((line) => line.startsWith("Selected: Run reduced")),
        lines.join("\n"),
      ).toBe(false);
      expect(lines.filter((line) => line.includes("/trust"))).toHaveLength(1);
    });
  }
});

describe("the full card under a row budget (18 rows and up)", () => {
  const root = "/srv/repos/monorepo";
  const deep = `${root}/projects-with-a-long-name/another-quite-long-segment/nested-service-folder/workspace-folder`;
  const escalated = buildTrustCeremony({
    workspaceRoot: deep,
    gitRoot: root,
    homeDir: "/home/dev",
  });
  const items = (prefix: string, count: number): string[] =>
    Array.from({ length: count }, (_, index) => `${prefix}-${index}`);
  const inventory: DirectoryTrustInventory = {
    directory: deep,
    total: 24,
    groups: [
      { kind: "instructions", label: "instruction files", items: ["AGENTS.md", "CLAUDE.md"] },
      { kind: "skills", label: "skills", items: items("skill", 8) },
      { kind: "mcpServers", label: "MCP servers", items: [] },
      { kind: "hooks", label: "hooks", items: items("hook", 4) },
      { kind: "approvalSettings", label: "approval settings", items: items("rule", 6) },
      { kind: "tools", label: "agents, commands and tools", items: items("tool", 4) },
    ],
  };
  for (const [columns, rows] of [
    [50, 18],
    [60, 20],
    [80, 22],
    [80, 26],
  ] as const) {
    it(`${columns}x${rows}: the card keeps within maxRows with the title, folder, choices and keys`, () => {
      const maxRows = rows - 1;
      const { lastFrame } = render(
        <TrustPrompt
          theme={defaultTuiTheme}
          ceremony={escalated}
          opensOn="reduced"
          columns={columns}
          rows={rows}
          maxRows={maxRows}
          inventory={inventory}
          maxInventoryRows={Math.max(2, rows - 17)}
          onDecide={() => {}}
        />,
      );
      const lines = rowsOf(lastFrame());
      expect(lines.length, lines.join("\n")).toBeLessThanOrEqual(maxRows);
      for (const line of lines) expect(stringWidth(line)).toBeLessThanOrEqual(columns);
      const text = lines.join("\n");
      expect(text).toMatch(/Directory trust|trust check/u);
      expect(text).toContain("workspace-folder");
      expect(text).toMatch(/run reduced/u);
      expect(text).toMatch(/Enter/u);
    });
  }

  it("80x26 with 20 rows to spare: the bordered card stays, cutting the inventory to fit with a +N more row", () => {
    const { lastFrame } = render(
      <TrustPrompt
        theme={defaultTuiTheme}
        ceremony={escalated}
        opensOn="reduced"
        columns={80}
        rows={26}
        maxRows={20}
        inventory={inventory}
        maxInventoryRows={9}
        onDecide={() => {}}
      />,
    );
    expect(rowsOf(lastFrame()).length).toBeLessThanOrEqual(20);
    const text = rowsOf(lastFrame()).join("\n");
    expect(text).toContain("New directory");
    expect(text).toContain("Loads from this folder");
    expect(text).toMatch(/\+\d+ more rows?/u);
  });
});
