import { describe, expect, it } from "vitest";
import { render } from "ink-testing-library";
import { ReceiptBlock } from "./ReceiptBlock.js";
import { plainTuiTheme } from "../theme.js";

/**
 * OMEGA-QA-001 / OMEGA-QA-009 / OMEGA-QA-010 — the receipt column rendered through Ink, at the two
 * widths the A.0 lane measured. `ink-testing-library` reports no `stdout.columns`, so every case
 * passes `columns` explicitly, exactly as the transcript does.
 */
const theme = plainTuiTheme;

const frameOf = (text: string, columns: number): string[] => {
  const { lastFrame } = render(<ReceiptBlock theme={theme} text={text} columns={columns} />);
  return (lastFrame() ?? "").split("\n");
};

const SETTINGS = [
  "",
  "  config:",
  "    operator           : effort=medium · raw=off · verbose=off · theme=auto · keymap=default",
  "    MCP                : 0 server(s), 0 bridged tool(s)"
].join("\n");

const AGENTS_JSON =
  '{"agents":{"model":"echo","roster":[{"id":"researcher","name":"Researcher","scope":"read-only","route":"/delegate researcher <task>"},{"id":"coder","name":"Coder","scope":"all","route":"/delegate coder <task>"}],"commandReference":{"validAgentIds":["researcher","coder"]}}}';

describe("ReceiptBlock — aligned rows", () => {
  it("hangs a wrapped receipt row under its value column at 80 (OMEGA-QA-001)", () => {
    const lines = frameOf(SETTINGS, 80);
    const tail = lines.find((line) => line.trim() === "keymap=default");
    expect(tail).toBeDefined();
    // 2 columns of transcript indent + the receipt's own 25-column value column.
    expect(tail!.length - tail!.trimStart().length).toBe(27);
    expect(lines.every((line) => line.length <= 80)).toBe(true);
  });

  it("leaves the same row on one line at 120", () => {
    const lines = frameOf(SETTINGS, 120);
    expect(lines.some((line) => line.includes("effort=medium") && line.includes("keymap=default"))).toBe(true);
  });

  it("never splits a key=value token", () => {
    const joined = frameOf(SETTINGS, 80).join("\n");
    for (const token of ["effort=medium", "raw=off", "verbose=off", "theme=auto", "keymap=default"]) {
      expect(joined).toContain(token);
    }
  });

  it("keeps the receipt's blank lines", () => {
    expect(frameOf(SETTINGS, 80)[0]!.trim()).toBe("");
  });
});

describe("ReceiptBlock — JSON receipts (OMEGA-QA-010)", () => {
  it("emits a whole-document JSON receipt as ONE logical line at 80", () => {
    const lines = frameOf(AGENTS_JSON, 80);
    const payload = lines.find((line) => line.includes('{"agents"'));
    expect(payload).toBeDefined();
    // The document survives intact on a single logical line — the terminal soft-wraps it, and a
    // copy of a soft wrap rejoins. If Ink ever implements `wrap="end"`, this fails loudly.
    expect(payload!.trim()).toBe(AGENTS_JSON);
    expect(JSON.parse(payload!.trim())).toMatchObject({ agents: { model: "echo" } });
  });

  it("puts no newline inside a JSON key or value", () => {
    const frame = frameOf(AGENTS_JSON, 80).join("\n");
    // The three keys/values the A.0 lane found split mid-token in the shipped build.
    for (const token of ['"researcher"', '"validAgentIds"', '"/delegate researcher <task>"']) {
      expect(frame).toContain(token);
    }
    expect(frame).not.toMatch(/"resear\s*\n/u);
    expect(frame).not.toMatch(/validAg\s*\n/u);
  });

  it("emits the JSON line of a prose+JSON receipt logically and wraps the prose", () => {
    const receipt = [
      "",
      '  Signed export — profile "qa-tenant" (HMAC-SHA256)',
      "    role: tenant   memory: profiles/qa-tenant/brain and a good deal of extra prose to force a wrap here",
      AGENTS_JSON
    ].join("\n");
    const lines = frameOf(receipt, 80);
    expect(lines.some((line) => line.trim() === AGENTS_JSON)).toBe(true);
    const prose = lines.filter((line) => !line.includes('{"agents"'));
    expect(prose.every((line) => line.length <= 80)).toBe(true);
  });

  it("wraps a receipt that only LOOKS like JSON as ordinary text", () => {
    const notJson = "  {this is not json but it opens with a brace and runs long enough that it must wrap somewhere}";
    const lines = frameOf(notJson, 80);
    expect(lines.length).toBeGreaterThan(1);
    expect(lines.every((line) => line.length <= 80)).toBe(true);
  });

  it("wraps long JSON receipts physically in fullscreen mode with a pager hint", () => {
    const { lastFrame } = render(<ReceiptBlock theme={theme} text={AGENTS_JSON} columns={80} fullscreen />);
    const lines = (lastFrame() ?? "").split("\n");
    expect(lines.length).toBeGreaterThan(2);
    expect(lines.every((line) => line.length <= 80)).toBe(true);
    expect(lines.join("\n")).toContain("Ctrl-T opens full pager");
  });
});
