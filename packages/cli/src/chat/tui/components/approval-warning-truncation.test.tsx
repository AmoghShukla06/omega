import { cleanup, render } from "ink-testing-library";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApprovalOverlay } from "./ApprovalOverlay.js";
import * as layout from "./approval-card-layout.js";
import { defaultTuiTheme } from "../theme.js";
import type { TuiApprovalRequest } from "../types.js";

const ESC = String.fromCodePoint(27);
const CTRL_O = String.fromCodePoint(15);
const WARNING = "Hidden characters found. View hides unsafe types; you approve the original.";
const pause = () => new Promise<void>((resolve) => setTimeout(resolve, 50));
const rowsOf = (frame: string): string[] => frame
  .split(new RegExp(`${ESC}\\[[0-9;]*m`, "g")).join("")
  .split("\n").map((row) => row.replace(/^[\s║]+|[\s║]+$/gu, ""));
const prose = (frame: string) => rowsOf(frame).join(" ").replace(/\s+/gu, " ");

beforeEach(() => {
  vi.stubEnv("OMEGA_OFFLINE", "1");
  vi.stubEnv("NO_COLOR", "1");
  vi.stubEnv("FORCE_COLOR", undefined);
  vi.stubGlobal("fetch", async () => { throw new Error("ASWT: network forbidden"); });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

// The first eleven source rows are known without consulting the layout planner.
// One warning originates in the very twelfth row that the cap must displace;
// the other originates in the visible prefix. Both requests need multiple pages.
const probes = [
  { id: "HIDDEN-TAIL", point: 0x200b, line: 11 },
  { id: "UNSAFE-PREFIX", point: 0x202e, line: 0 }
] as const;
function fixture(probe: (typeof probes)[number]) {
  const plainLines = Array.from({ length: 60 }, (_, index) => `/bin/echo w${String(index).padStart(4, "0")}`);
  const point = String.fromCodePoint(probe.point);
  const lines = plainLines.map((line, index) => line + (index === probe.line ? point : ""));
  const command = lines.join("\n");
  const total = Buffer.byteLength(command, "utf8");
  const hidden = total - Buffer.byteLength(lines.slice(0, 11).join("\n"), "utf8");
  return { plainLines, point, command, total, hidden };
}
const request = (command: string): TuiApprovalRequest => ({
  id: "ASWT", command, risk: "high", kind: "command", allowedDecisions: ["once", "session", "deny"]
});
function lastPlan(plans: { mock: { results: readonly { type: string; value?: unknown }[] } }): layout.ApprovalCardPlan {
  const result = plans.mock.results.at(-1);
  expect(result?.type).toBe("return");
  return result!.value as layout.ApprovalCardPlan;
}

// K1 (c2.5) retains the lossless expectation below; c2.4 does not claim it.
// A lossless, terminal-safe escaped representation is acceptable; silently
// deleting the fixture code point is not. Do not use the production sanitizer
// to construct the expected command: that would bless the very byte loss at issue.
function decodeFixturePoint(text: string, point: number): string {
  const slash = String.fromCodePoint(92);
  for (const hex of [point.toString(16), point.toString(16).toUpperCase()]) {
    for (const spelling of [`${slash}u${hex.padStart(4, "0")}`, `${slash}u{${hex}}`]) {
      text = text.split(spelling).join(String.fromCodePoint(point));
    }
  }
  return text;
}

function assertRemovalDisclosure(warning: string, surface: string): void {
  // Check existing rendered copy; do not inject replacement UI text. Soft so
  // the other c2.4 safety checks still run when the current wording is deficient.
  expect(warning.slice(0, WARNING.length), `c2.4 FS-R2 ${surface}: the site-approved removal-disclosure warning appears exactly`)
    .toBe(WARNING);
}

async function readEveryPage(view: ReturnType<typeof render>, onDecide: ReturnType<typeof vi.fn>, rows: number,
  checkRemovalDisclosure = false): Promise<string> {
  view.stdin.write(CTRL_O);
  await pause();
  const seen = new Map<number, string>();
  let pages = 0;
  let reachedEnd = false;
  for (; pages < 20; pages += 1) {
    const frame = view.lastFrame() ?? "";
    expect(frame.split("\n").length).toBeLessThanOrEqual(rows - 2);
    expect(prose(frame), `warning remains visible on pager page ${pages + 1}`).toContain(WARNING);
    const painted = rowsOf(frame);
    let position = painted.findIndex((row) => row.startsWith("the whole request"));
    expect(position).toBeGreaterThan(0);
    if (checkRemovalDisclosure) {
      const chrome = painted.slice(0, position).join(" ");
      assertRemovalDisclosure(chrome.slice(chrome.indexOf(WARNING)), `pager page ${pages + 1}`);
    }
    // At 40 columns the position label wraps. Consume only its physical rows
    // before slicing the command body; do not mistake its continuation for data.
    const header = [painted[position]!];
    const headerPattern = /^the whole request · lines (\d+)–(\d+) of (\d+)$/u;
    let match = headerPattern.exec(header.join(" "));
    while (match === null && header.length < 3 && position + 1 < painted.length) {
      position += 1;
      header.push(painted[position]!);
      match = headerPattern.exec(header.join(" "));
    }
    expect(match).not.toBeNull();
    const first = Number(match![1]);
    const last = Number(match![2]);
    const total = Number(match![3]);
    expect(total).toBe(61); // body label plus sixty independently specified, short command rows
    expect(first).toBeGreaterThanOrEqual(1);
    expect(last).toBeGreaterThanOrEqual(first);
    expect(last).toBeLessThanOrEqual(total);
    const body = painted.slice(position + 1, position + 1 + last - first + 1);
    expect(body).toHaveLength(last - first + 1);
    for (const [offset, line] of body.entries()) {
      const index = first - 1 + offset;
      if (seen.has(index)) expect(line).toBe(seen.get(index));
      seen.set(index, line);
    }
    expect(prose(frame)).not.toContain("more bytes not shown");
    // These are viewer keys, not consent, even after the arming delay passed.
    for (const key of ["\r", "1", "2"]) {
      view.stdin.write(key);
      await pause();
      expect(onDecide).not.toHaveBeenCalled();
    }
    if (last === total) { reachedEnd = true; break; }
    view.stdin.write(" ");
    await pause();
  }
  expect(reachedEnd).toBe(true);
  expect(pages).toBeGreaterThan(0);
  expect(pages).toBeLessThan(20);
  expect(seen.size).toBe(61);
  expect(seen.get(0)).toBe("command");
  return Array.from({ length: 60 }, (_, index) => seen.get(index + 1)!).join("\n");
}

// FS-R3's new warning-plus-truncation spec. The approved wrapper runs this beside
// the byte-unchanged ruling-226 and restore-11row specs; that is not certification.
describe("warning-plus-truncation retains disclosure before consent", () => {
  for (const probe of probes) {
    it(`ASWT-PREVIEW-${probe.id}: c2.4 warning discloses removal and survives the eleven-row cap with FS-R2 byte notice`, async () => {
      const input = fixture(probe);
      const plans = vi.spyOn(layout, "planApprovalCard");
      const onDecide = vi.fn();
      const view = render(<ApprovalOverlay theme={defaultTuiTheme} request={request(input.command)}
        columns={100} rows={40} onDecide={onDecide} />);
      try {
        await pause();
        const frame = view.lastFrame() ?? "";
        const plan = lastPlan(plans);
        expect(input.total).toBe(962);
        expect(plan.shown).toHaveLength(11);
        expect(plan.overflow).toBe(49);
        expect(plan.chrome.warning).toBe(WARNING);
        expect(plan.warningVisible).toBe(true);
        expect(plan.paintFits).toBe(true);
        expect(frame.split("\n").length).toBeLessThanOrEqual(38);
        expect(prose(frame)).toContain(WARNING);
        assertRemovalDisclosure(plan.chrome.warning!, `card ${probe.id}`);
        const sourceRows = rowsOf(frame).filter((row) => row.startsWith("/bin/echo w"));
        expect(sourceRows.map((row) => decodeFixturePoint(row, probe.point).split(input.point).join("")))
          .toEqual(input.plainLines.slice(0, 11));
        expect(frame).not.toContain("w0011");
        const notices = plan.body.filter((row) => row.tone === "muted");
        expect(notices).toHaveLength(1);
        expect(plan.shown.length + notices.length).toBe(12);
        expect(prose(frame)).toContain("… +49 more lines");
        expect(prose(frame)).toContain(`${input.hidden} more bytes not shown (the command is 962 bytes)`);
        expect(prose(frame)).toContain("ctrl-o shows the whole command");
        expect(prose(frame)).toContain("once · runs full command");
        expect(prose(frame)).toContain("session · runs full command");
        expect(prose(frame)).not.toContain("deny · runs full command");
        expect(onDecide).not.toHaveBeenCalled();
      } finally { view.unmount(); }
    });

    it(`ASWT-PAGES-${probe.id}: c2.4 every safe byte is reachable with removal disclosure on every page before a full-command grant`, async () => {
      const input = fixture(probe);
      // Independent fixture oracle: the pinned sanitizer drops U+202E but keeps
      // U+200B. Drop only that known removed code point, not arbitrary hidden text.
      const safeCommand = probe.point === 0x202e ? input.command.split(input.point).join("") : input.command;
      expect(Buffer.byteLength(safeCommand, "utf8")).toBe(probe.point === 0x202e ? 959 : 962);
      const onDecide = vi.fn();
      const view = render(<ApprovalOverlay theme={defaultTuiTheme} request={request(input.command)}
        columns={100} rows={40} onDecide={onDecide} />);
      try {
        await pause();
        vi.spyOn(Date, "now").mockReturnValue(Date.now() + 2_000);
        view.stdin.write("1"); await pause();
        expect(onDecide).not.toHaveBeenCalled();
        expect(prose(view.lastFrame() ?? "")).toContain(WARNING);
        const complete = decodeFixturePoint(await readEveryPage(view, onDecide, 40, true), probe.point);
        expect(Buffer.from(complete, "utf8"), "c2.4 FS-R2: every safe byte is reachable before a grant; only sanitizer-removed code points may be dropped")
          .toEqual(Buffer.from(safeCommand, "utf8"));
        expect(onDecide).not.toHaveBeenCalled();
        view.stdin.write(CTRL_O); await pause();
        const returned = prose(view.lastFrame() ?? "");
        expect(returned).toContain(WARNING);
        expect(returned).toContain(`${input.hidden} more bytes not shown (the command is 962 bytes)`);
        expect(returned).toContain("once · runs full command");
        expect(returned).toContain("session · runs full command");
        expect(returned).not.toContain("deny · runs full command");
        view.stdin.write(`${ESC}[B`); await pause();
        const selected = prose(view.lastFrame() ?? "");
        expect(selected).toContain(`once · runs full command: runs the full 962-byte command, the ${input.hidden} bytes not shown included ·`);
        expect(selected).toContain(WARNING);
        expect((view.lastFrame() ?? "").split("\n").length).toBeLessThanOrEqual(38);
        expect(onDecide).not.toHaveBeenCalled();
        view.stdin.write("\r"); await pause();
        expect(onDecide).toHaveBeenCalledTimes(1);
        expect(onDecide).toHaveBeenCalledWith("once");
      } finally { view.unmount(); }
    });

    it.skip(`K1 (c2.5) ASWT-PAGES-${probe.id}: every original code point is reachable losslessly before a grant`, async () => {
      const input = fixture(probe);
      const onDecide = vi.fn();
      const view = render(<ApprovalOverlay theme={defaultTuiTheme} request={request(input.command)}
        columns={100} rows={40} onDecide={onDecide} />);
      try {
        await pause();
        vi.spyOn(Date, "now").mockReturnValue(Date.now() + 2_000);
        // A shortcut may not bypass the still-unseen command tail.
        view.stdin.write("1"); await pause();
        expect(onDecide).not.toHaveBeenCalled();
        expect(prose(view.lastFrame() ?? "")).toContain(WARNING);
        const complete = decodeFixturePoint(await readEveryPage(view, onDecide, 40), probe.point);
        // Soft only so the same failing case still exercises the subsequent grant
        // and records whether a lossy review was treated as sufficient consent.
        expect.soft(Buffer.from(complete, "utf8"), "FS-R2: all original command bytes, including the hidden code point, must be reachable")
          .toEqual(Buffer.from(input.command, "utf8"));
        expect(onDecide).not.toHaveBeenCalled();
        view.stdin.write(CTRL_O); await pause();
        const returned = prose(view.lastFrame() ?? "");
        expect(returned).toContain(WARNING);
        expect(returned).toContain(`${input.hidden} more bytes not shown (the command is 962 bytes)`);
        expect(returned).toContain("once · runs full command");
        expect(returned).toContain("session · runs full command");
        expect(returned).not.toContain("deny · runs full command");
        view.stdin.write(`${ESC}[B`); await pause();
        const selected = prose(view.lastFrame() ?? "");
        expect(selected).toContain(`once · runs full command: runs the full 962-byte command, the ${input.hidden} bytes not shown included ·`);
        expect(selected).toContain(WARNING);
        expect((view.lastFrame() ?? "").split("\n").length).toBeLessThanOrEqual(38);
        expect(onDecide).not.toHaveBeenCalled();
        view.stdin.write("\r"); await pause();
        expect(onDecide).toHaveBeenCalledTimes(1);
        expect(onDecide).toHaveBeenCalledWith("once");
      } finally { view.unmount(); }
    });
  }

  it("ASWT-NARROW: FS-R1/FS-R2 an already-reviewed command cannot receive a grant when its warning-bearing card no longer fits", async () => {
    const input = fixture(probes[0]);
    const approval = request(input.command);
    const plans = vi.spyOn(layout, "planApprovalCard");
    const onDecide = vi.fn();
    const card = (rows: number) => <ApprovalOverlay theme={defaultTuiTheme} request={approval}
      columns={40} rows={rows} onDecide={onDecide} />;
    const view = render(card(40));
    try {
      await pause();
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + 2_000);
      await readEveryPage(view, onDecide, 40);
      view.stdin.write(CTRL_O); await pause();
      expect(lastPlan(plans).paintFits).toBe(true);
      // Keep id, command and width fixed: the review ledger cannot explain the
      // refusal just by resetting on a different request or a different wrapping.
      view.rerender(card(8)); await pause();
      expect(lastPlan(plans).paintFits).toBe(false);
      expect(lastPlan(plans).warningVisible).toBe(false);
      expect(lastPlan(plans).chrome.warning).toBe(WARNING);
      expect(prose(view.lastFrame() ?? "")).toContain(WARNING);
      for (const key of ["1", "2"]) {
        view.stdin.write(key); await pause();
        expect(onDecide).not.toHaveBeenCalled();
      }
      view.stdin.write(`${ESC}[B`); await pause();
      view.stdin.write("\r"); await pause();
      expect(onDecide).not.toHaveBeenCalled();
      // Non-vacuous positive control: the same reviewed request becomes
      // explicitly approvable once its complete warning-bearing card fits again.
      view.rerender(card(40)); await pause();
      expect(lastPlan(plans).paintFits).toBe(true);
      expect(prose(view.lastFrame() ?? "")).toContain(WARNING);
      view.stdin.write("1"); await pause();
      expect(onDecide).toHaveBeenCalledTimes(1);
      expect(onDecide).toHaveBeenCalledWith("once");
    } finally { view.unmount(); }
  });
});
describe("a command with tabs", () => {
  it("counts the real command's bytes, and shows every line in the full view before a grant", async () => {
    const lines = Array.from({ length: 60 }, (_, i) => `\t/bin/echo t${String(i).padStart(4, "0")}\t# step`);
    const command = lines.join("\n");
    const total = Buffer.byteLength(command, "utf8");
    const hiddenBytes = total - Buffer.byteLength(lines.slice(0, 11).join("\n"), "utf8");
    const drawn = lines.map((line) => line.replaceAll("\t", "  "));
    const onDecide = vi.fn();
    const view = render(<ApprovalOverlay theme={defaultTuiTheme} request={request(command)} columns={100} rows={40} onDecide={onDecide} />);
    const body = (): string[] => (view.lastFrame() ?? "").split("\n").map((row) => row.replace(/^║ ?| *║$/gu, ""));
    try {
      await pause();
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + 2_000);
      const card = prose(view.lastFrame() ?? "");
      expect(card).toContain("… +49 more lines");
      expect(card).toContain(`${hiddenBytes.toLocaleString("en-US")} more bytes not shown (the command is ${total.toLocaleString("en-US")} bytes)`);
      expect(body().filter((row) => row.includes("/bin/echo")).map((row) => row.trim())).toEqual(drawn.slice(0, 11).map((row) => row.trim()));
      view.stdin.write(CTRL_O); await pause();
      const seen = new Set<string>();
      for (let page = 0; page < 20 && seen.size < 60; page += 1) {
        for (const row of body()) if (row.includes("/bin/echo")) seen.add(row.trim());
        view.stdin.write(" "); await pause();
      }
      expect([...seen]).toEqual(drawn.map((row) => row.trim()));
      expect(onDecide).not.toHaveBeenCalled();
      view.stdin.write(CTRL_O); await pause();
      view.stdin.write(`${ESC}[B`); await pause();
      view.stdin.write("\r"); await pause();
      expect(onDecide.mock.calls).toEqual([["once"]]);
    } finally { view.unmount(); }
  });
});
