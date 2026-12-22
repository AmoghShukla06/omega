/**
 * sandbox journey, step 2 (ome74sbux2): the approval card for `run_orchestration_script`.
 *
 * - (a) The headline says what this script does: a script that names no agent does not claim it starts sub-agent
 *   lanes, and it says the script runs in the sandbox. Checked on the full-screen overlay and on the line-mode card.
 * - (b) The rows under the headline explain themselves in plain words: no bare "Caps:", "Lanes:" or
 *   "Read-only roster" label, and the limit row says what the number counts (helpers or agents).
 * - (c) GUARD: the card still shows every script line, the byte count, the line count and the full sha256.
 *
 * Each card comes from the real chat approval gate (parser loaded, test roster). No model or provider is called.
 */
import { createHash } from "node:crypto";
import { render } from "ink-testing-library";
import { describe, expect, it } from "vitest";
import { renderConfirmGate } from "./approval-gate.js";
import { ApprovalOverlay } from "./tui/components/ApprovalOverlay.js";
import { defaultTuiTheme } from "./tui/theme.js";
import {
  PRIMES_SCRIPT,
  SCOUT_SCRIPT,
  overlayRequestFrom,
  raiseScriptCard,
  readableFrame,
  sleep,
} from "./orchestration-script-sbux2.test-helper.js";

/** Claims about starting lanes or sub-agents, in any wording close to the current gloss. */
const CLAIMS_LANES = /\bstart(?:s|ing)?\b[^·\n]{0,40}\b(?:lanes?|sub-?agents?)\b/iu;

async function cardRequest(script: string) {
  const { request, decision } = await raiseScriptCard({ script });
  if (request === undefined) throw new Error(`the gate raised no card: ${decision.reason}`);
  return request;
}

/** The overlay's headline: the line with the ⚠ mark and any wrapped lines up to the first blank line. */
async function overlayHeadline(
  script: string,
): Promise<{ readonly headline: string; readonly frame: string }> {
  const request = await cardRequest(script);
  const { lastFrame, unmount } = render(
    <ApprovalOverlay
      theme={defaultTuiTheme}
      request={overlayRequestFrom(request)}
      onDecide={() => undefined}
      columns={160}
      rows={60}
    />,
  );
  try {
    await sleep(400);
    const frame = readableFrame(lastFrame() ?? "");
    const lines = frame.split("\n");
    const start = lines.findIndex((line) => line.includes("⚠"));
    if (start < 0) throw new Error(`no headline in frame:\n${frame}`);
    const end = lines.findIndex((line, index) => index > start && line.length === 0);
    return { headline: lines.slice(start, end < 0 ? undefined : end).join(" "), frame };
  } finally {
    unmount();
  }
}

/** The card rows above the numbered script: the summary rows the operator reads first. */
function headerRows(detail: string): readonly string[] {
  const lines = detail.split("\n");
  const scriptAt = lines.findIndex((line) => /^\s*1 │ /u.test(line));
  return lines.slice(0, scriptAt < 0 ? lines.length : scriptAt);
}

describe("s2 (a): the card headline matches what the script does", () => {
  it("RED s2a-overlay: a script that names no agent is not said to start sub-agent lanes, and is said to run in the sandbox", async () => {
    const { headline } = await overlayHeadline(PRIMES_SCRIPT);
    expect(headline).toContain("⚠");
    expect(headline).not.toMatch(CLAIMS_LANES);
    expect(headline).not.toMatch(/sub-?agent lanes/iu);
    expect(headline).toMatch(/\bsandbox/iu);
  });

  it("RED s2a-line-mode: the line-mode card's reason for the same script does not claim lanes and names the sandbox", async () => {
    const request = await cardRequest(PRIMES_SCRIPT);
    const card = renderConfirmGate(request);
    const reason = card
      .split("\n")
      .filter((line) => /^\s*\| reason\s*:/u.test(line))
      .join(" ");
    expect(reason.length).toBeGreaterThan(0);
    expect(reason).not.toMatch(CLAIMS_LANES);
    expect(reason).not.toMatch(/sub-?agent lanes/iu);
    expect(reason).toMatch(/\bsandbox/iu);
  });

  it("GUARD s2a-agents: a script that names a read-only agent still raises a card that names that agent", async () => {
    const request = await cardRequest(SCOUT_SCRIPT);
    expect(request.kind).toBe("orchestration-script");
    expect(headerRows(request.detail ?? "").join("\n")).toContain("scout");
  });
});

describe("s2 (b): the summary rows explain themselves in plain words", () => {
  it("RED s2b-labels: the rows do not show the bare jargon labels Caps:, Lanes: or Read-only roster", async () => {
    const request = await cardRequest(PRIMES_SCRIPT);
    const rows = headerRows(request.detail ?? "");
    for (const row of rows) {
      expect(row, `row: ${row}`).not.toMatch(/^\s*Caps:/u);
      expect(row, `row: ${row}`).not.toMatch(/^\s*Lanes:/u);
      expect(row, `row: ${row}`).not.toMatch(/^\s*Read-only roster\b/u);
    }
  });

  it("RED s2b-limit-row: the row with the lane limit (100 in total) says it counts helpers or agents", async () => {
    const request = await cardRequest(PRIMES_SCRIPT);
    const rows = headerRows(request.detail ?? "");
    const limitRow = rows.find((row) => /\b100\b/u.test(row));
    expect(limitRow, rows.join("\n")).toBeDefined();
    expect(limitRow).toMatch(/\b(?:helper|agent)s?\b/iu);
  });
});

describe("s2 (c): the card keeps every byte", () => {
  it("GUARD s2c: every script line, the byte count, the line count and the full sha256 are on the card", async () => {
    const request = await cardRequest(PRIMES_SCRIPT);
    const detail = request.detail ?? "";
    const bytes = Buffer.byteLength(PRIMES_SCRIPT, "utf8");
    const lines = PRIMES_SCRIPT.split("\n");
    const sha = createHash("sha256").update(PRIMES_SCRIPT, "utf8").digest("hex");
    expect(detail).toContain(`${bytes} bytes`);
    expect(detail).toContain(`${lines.length} lines`);
    expect(detail).toContain(sha);
    for (const [index, line] of lines.entries())
      expect(detail).toContain(`${String(index + 1).padStart(4)} │ ${line}`);
    expect(request.grants).toEqual([]);
  });

  it("GUARD s2c-overlay: the overlay card shows the full sha256, and v shows every numbered line of the script", async () => {
    const request = await cardRequest(PRIMES_SCRIPT);
    const { lastFrame, stdin, unmount } = render(
      <ApprovalOverlay
        theme={defaultTuiTheme}
        request={overlayRequestFrom(request)}
        onDecide={() => undefined}
        columns={160}
        rows={60}
      />,
    );
    try {
      await sleep(700);
      const sha = createHash("sha256").update(PRIMES_SCRIPT, "utf8").digest("hex");
      expect(readableFrame(lastFrame() ?? "")).toContain(sha);
      stdin.write("v");
      await sleep(400);
      const frame = readableFrame(lastFrame() ?? "");
      for (const [index, line] of PRIMES_SCRIPT.split("\n").entries())
        expect(frame).toContain(`${index + 1} │ ${line}`);
    } finally {
      unmount();
    }
  });
});
