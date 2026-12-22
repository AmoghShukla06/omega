/**
 * slice 1: the full-screen approval overlay for an orchestration-script card. The card has its own headline,
 * shows its detail under a `script` label, and offers deny and once only. A script taller than the card is not cut
 * with a "+N more" line: `v` scrolls through every line, and "once" can be chosen only after every row was on screen.
 */
import { describe, expect, it, vi } from "vitest";
import { render } from "ink-testing-library";
import { ApprovalOverlay } from "./tui/components/ApprovalOverlay.js";
import { defaultTuiTheme } from "./tui/theme.js";
import type { TuiApprovalRequest } from "./tui/types.js";

const ESC = "\u001b";
const DOWN = `${ESC}[B`;
const ENTER = "\r";
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const readable = (text: string): string =>
  text.split(new RegExp(`${ESC}\\[[0-9;]*m`, "g")).join("").replace(/[║╔╗╚╝═]/g, " ").split("\n").map((line) => line.trim()).join("\n");

async function scriptRequest(lines: number): Promise<{ readonly request: TuiApprovalRequest; readonly script: string }> {
  const { buildOrchestrationScriptCard } = await import("./orchestration-script-card.js");
  const script = [...Array.from({ length: lines - 1 }, (_, i) => `const v${i + 1} = await agent("step ${i + 1}");`), "return 1;"].join("\n");
  const card = buildOrchestrationScriptCard({ script }, { env: {} });
  if (!card.ok) throw new Error(card.error);
  return {
    script,
    request: {
      id: "orch-script", command: "run_orchestration_script", risk: "high", factor: "orchestration_script",
      kind: "orchestration-script", detail: card.text, allowedDecisions: ["deny", "once"], allowPermanent: false,
      requestedAt: new Date().toISOString()
    }
  };
}

describe("orchestration-script card in the approval overlay", () => {
  it("shows its headline and script label, scrolls to every line with v, and allows once only after that", async () => {
    const { request } = await scriptRequest(40);
    const onDecide = vi.fn();
    const { lastFrame, stdin } = render(<ApprovalOverlay theme={defaultTuiTheme} request={request} onDecide={onDecide} columns={120} rows={40} />);
    await sleep(700);
    const card = readable(lastFrame() ?? "");
    expect(card).toContain("⚠ Omega wants to run an orchestration script");
    expect(card).toMatch(/sha256 [0-9a-f]{64}/u);
    expect(card).toContain("show all (v)");
    expect(card).not.toContain("Limits if it starts agents");
    expect(card).not.toMatch(/always/u);
    expect(card).not.toMatch(/session/u);
    expect(card).not.toContain("  40 │ return 1;");
    // Not every row was on screen: moving to once snaps back to deny.
    stdin.write(DOWN);
    await sleep(80);
    expect(readable(lastFrame() ?? "")).toContain("⏎ deny");
    stdin.write("v");
    await vi.waitFor(() => expect(readable(lastFrame() ?? "")).toMatch(/the whole request · lines 1–\d+ of \d+/u), { timeout: 5_000 });
    expect(readable(lastFrame() ?? "")).toContain("script");
    expect(readable(lastFrame() ?? "")).toContain("run_orchestration_script");
    const seen = new Set<number>();
    for (let page = 0; page < 40; page += 1) {
      const frame = readable(lastFrame() ?? "");
      for (const match of frame.matchAll(/^\s*(\d+) │ /gmu)) seen.add(Number(match[1]));
      const position = /lines (\d+)–(\d+) of (\d+)/u.exec(frame);
      if (position !== null && position[2] === position[3]) break;
      stdin.write(" ");
      await sleep(60);
    }
    expect([...Array.from({ length: 40 }, (_, i) => i + 1)].every((line) => seen.has(line))).toBe(true);
    expect(readable(lastFrame() ?? "")).toContain("40 │ return 1;");
    expect(onDecide).not.toHaveBeenCalled();
    stdin.write("q");
    await sleep(80);
    stdin.write(DOWN);
    await sleep(80);
    stdin.write(ENTER);
    await sleep(80);
    stdin.write(ENTER);
    await vi.waitFor(() => expect(onDecide).toHaveBeenCalledWith("once"), { timeout: 5_000 });
  }, 30_000);
});
