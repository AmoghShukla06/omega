import { existsSync, readFileSync, realpathSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { cellsAtMost } from "ink";
import { approvalCellWidth, wrapApprovalPaint, wrapApprovalText } from "./tui/components/approval-card-text.js";
import stringWidth from "string-width";
import { styledCharsFromTokens, tokenize } from "@alcalzone/ansi-tokenize";
import { Box, Text } from "ink";
import { cleanup, render } from "ink-testing-library";
import { Profiler } from "react";
import { Terminal } from "@xterm/headless";
import { ApprovalOverlay } from "./tui/components/ApprovalOverlay.js";
import { defaultTuiTheme } from "./tui/theme.js";
import { afterEach, expect, it, vi } from "vitest";

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it("AS4-DEPS-IDENTITY", () => {
  const cli = createRequire(import.meta.url);
  const inkEntry = cli.resolve("ink");
  const ink = createRequire(inkEntry);
  const manifest = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as {
    dependencies: Record<string, string>;
  };
  const inkManifest = JSON.parse(readFileSync(join(dirname(inkEntry), "../package.json"), "utf8")) as { version: string };
  expect(inkManifest.version === "6.8.0", "AS4-DEPS-IDENTITY: renderer version is pinned").toBe(true);
  // Resolve under actual ESM import conditions from BOTH package contexts. The
  // tokenizer is import-only; createRequire.resolve would test the wrong branch.
  const dependencies = [["string-width", "8.2.1"], ["wrap-ansi", "9.0.2"], ["@alcalzone/ansi-tokenize", "0.2.5"]] as const;
  const resolution = spawnSync(process.execPath, ["--input-type=module", "--experimental-import-meta-resolve", "--eval",
    "const [names, parents] = JSON.parse(process.argv[1]); process.stdout.write(JSON.stringify(names.map(name => parents.map(parent => import.meta.resolve(name, parent)))));",
    JSON.stringify([dependencies.map(([name]) => name), [import.meta.url, pathToFileURL(inkEntry).href]])], { encoding: "utf8" });
  expect(resolution.status === 0, "AS4-DEPS-IDENTITY: native ESM resolution completes").toBe(true);
  const resolved = JSON.parse(resolution.stdout) as string[][];
  for (const [index, [name, version]] of dependencies.entries()) {
    const cliFile = realpathSync(fileURLToPath(resolved[index]![0]!));
    const inkFile = realpathSync(fileURLToPath(resolved[index]![1]!));
    let packageDirectory = dirname(inkFile);
    let dependency = { name: "", version: "" };
    for (;;) {
      const path = join(packageDirectory, "package.json");
      if (existsSync(path)) {
        const candidate = JSON.parse(readFileSync(path, "utf8")) as { name: string; version: string };
        if (candidate.name === name) { dependency = candidate; break; }
      }
      if (dirname(packageDirectory) === packageDirectory) break;
      packageDirectory = dirname(packageDirectory);
    }
    expect(manifest.dependencies[name] === version, "AS4-DEPS-IDENTITY: direct dependency uses the exact approved pin").toBe(true);
    expect(dependency.version === version, "AS4-DEPS-IDENTITY: installed renderer dependency has the approved version").toBe(true);
    expect(cliFile === inkFile, "AS4-DEPS-IDENTITY: CLI and renderer resolve the same module file").toBe(true);
  }
});

it("AS4-DEPS-WRAP-IDENTITY", async () => {
  const cli = createRequire(import.meta.url);
  const renderer = await import(pathToFileURL(join(dirname(cli.resolve("ink")), "wrap-text.js")).href) as {
    default: (text: string, width: number, mode: "wrap") => string;
  };
  for (const point of [0x61, 0x1100, 0x1112, 0x1f260, 0x754c, 0x1f600]) {
    const sample = "+" + String.fromCodePoint(point).repeat(100);
    for (const width of [1, 33, 113]) {
      expect(wrapApprovalText(sample, width).join("\n") === renderer.default(sample, width, "wrap"),
        "AS4-DEPS-WRAP-IDENTITY: approval wrapping equals the actual renderer function").toBe(true);
    }
  }
});


it("AS4-DEPS-WRAP-UNEVEN: the renderer keeps every card row whose width depends on the terminal", async () => {
  const cli = createRequire(import.meta.url);
  const build = dirname(cli.resolve("ink"));
  const wrap = await import(pathToFileURL(join(build, "wrap-text.js")).href) as {
    default: (text: string, width: number, mode: "wrap") => string;
  };
  for (const sample of ["नमस्ते दुनिया यह एक लंबी पंक्ति है ".repeat(6), "👨‍👩‍👧 ❤️ 👍🏽 👩🏽‍💻 ".repeat(12), "a\u00adb ก็ำ ".repeat(20)]) {
    for (const width of [20, 33, 113]) {
      const rows = wrapApprovalPaint(sample, width);
      expect(rows.join("")).toBe(sample);
      for (const row of rows) {
        expect(cellsAtMost(row)).toBeLessThanOrEqual(width);
        expect(wrap.default(row, width, "wrap")).toBe(row);
      }
    }
  }
});
it("AS4C-PAINT-UNITS", async () => {
  for (const point of [0x1100, 0x1112, 0xa960, 0xa97c, 0xac00]) {
    const glyph = String.fromCodePoint(point);
    const sample = "+" + glyph.repeat(100);
    const rows = wrapApprovalPaint(sample, 113);
    const view = render(<Box width={120} flexDirection="column">{rows.map((row, i) => <Text key={i}>{row}</Text>)}</Box>);
    const terminal = new Terminal({ cols: 120, rows: 80, scrollback: 0, convertEol: true, allowProposedApi: true });
    try {
      await new Promise<void>((resolve) => setTimeout(resolve, 50));
      const frame = view.lastFrame() ?? "";
      await new Promise<void>((resolve) => terminal.write(frame, resolve));
      const painted: number[] = [];
      for (let y = 0; y < terminal.rows; y += 1) {
        const line = terminal.buffer.active.getLine(y)?.translateToString() ?? "";
        const count = line.split(glyph).length - 1;
        if (count > 0) painted.push(count);
      }
      console.info("APPROVAL_SANITIZE_4C " + JSON.stringify({ id: "AS4C-PAINT-UNITS", point,
        wholeWidth: stringWidth(sample), unitCount: styledCharsFromTokens(tokenize(sample)).length,
        paintWidth: approvalCellWidth(sample), rows: rows.map((row) => ({ chars: row.length, wholeWidth: stringWidth(row), paintWidth: approvalCellWidth(row) })),
        nativeGlyphRows: frame.split("\n").filter((row) => row.includes(glyph)).length, terminalGlyphCounts: painted,
        idempotent: rows.join("\n") === rows.flatMap((row) => wrapApprovalPaint(row, 113)).join("\n") }));
      expect(painted.reduce((sum, count) => sum + count, 0) === 100,
        "AS4C-PAINT-UNITS: actual renderer preserves every source glyph").toBe(true);
      expect(rows.every((row) => approvalCellWidth(row) <= 113),
        "AS4C-PAINT-UNITS: renderer refinement fits every physical row").toBe(true);
    } finally { terminal.dispose(); view.unmount(); }
  }
});

it("AS4C-GESTURE-FRAME", async () => {
  const commits: Array<{ at: number; duration: number }> = [];
  const decided: string[] = [];
  const request = { id: "AS4C-GESTURE-FRAME", command: "edit fixture.js", risk: "high", factor: "file_edit", kind: "file_edit",
    detail: "@@ -1,1 +1,1 @@\n-old\n+new", allowedDecisions: ["deny", "once"] as const, workspaceContained: true, fromLocalGate: true };
  const view = render(<Profiler id="AS4C" onRender={(_id, _phase, duration) => { commits.push({ at: performance.now(), duration }); }}>
    <ApprovalOverlay theme={defaultTuiTheme} request={request} columns={100} rows={40} preempted onDecide={(value) => { decided.push(value); }} />
  </Profiler>);
  try {
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
    view.stdin.write(String.fromCodePoint(27));
    await vi.waitFor(() => expect((view.lastFrame() ?? "").includes("that key was not used"),
      "AS4C-GESTURE-FRAME: handover notice is painted").toBe(true));
    const at = performance.now(); const before = commits.length;
    view.stdin.write(String.fromCodePoint(27) + "[B");
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
    const onceAt50 = (view.lastFrame() ?? "").includes("⏎ once");
    await vi.waitFor(() => expect((view.lastFrame() ?? "").includes("⏎ once"),
      "AS4C-GESTURE-FRAME: chosen option reaches the footer").toBe(true));
    console.info("APPROVAL_SANITIZE_4C " + JSON.stringify({ id: "AS4C-GESTURE-FRAME", onceAt50,
      elapsed: performance.now() - at, commits: commits.slice(before).map((commit) => ({ msAfterKey: commit.at - at, duration: commit.duration })) }));
    view.stdin.write(String.fromCodePoint(13));
    await vi.waitFor(() => expect(decided.length === 1 && decided[0] === "once",
      "AS4C-GESTURE-FRAME: explicit chosen grant is preserved").toBe(true));
  } finally { view.unmount(); }
});

