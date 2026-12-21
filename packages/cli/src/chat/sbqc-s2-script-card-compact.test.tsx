/**
 * sbqc step 2: the approval card of `run_orchestration_script` is compact.
 *
 * - The card is the header (kind, bytes, lines, sha256), the first script lines and a "show all (v)" toggle, so the
 *   whole card is under 20 rows at 100x40 and fits at 80x24.
 * - The footer names the one-key choices "a approve · d deny · v view all"; Tab and Enter keep working.
 * - The letters follow the arming of the digit shortcuts (consent rule 9): before the card has been on screen
 *   CONSENT_SHORTCUT_ARM_MS, or after anything was typed at it, they are text and decide nothing. Deny stays the
 *   focused default. No model or provider is called; the card comes from the real chat approval gate.
 */
import { createHash } from "node:crypto";
import { render } from "ink-testing-library";
import { describe, expect, it, vi } from "vitest";
import { CONSENT_SHORTCUT_ARM_MS } from "./tui/consent-gesture.js";
import { ApprovalOverlay } from "./tui/components/ApprovalOverlay.js";
import { defaultTuiTheme } from "./tui/theme.js";
import type { TuiApprovalDecision } from "./tui/types.js";
import {
  overlayRequestFrom,
  raiseScriptCard,
  sleep,
} from "./orchestration-script-sbux2.test-helper.js";

/** The 20-primes script of script-run-recording.test.ts (nine lines). */
const SCRIPT = [
  "// Sum the first 20 primes, then ask two agents to check the sum",
  "const primes = [];",
  "for (let candidate = 2; primes.length < 20; candidate += 1) {",
  "  if (primes.every((prime) => candidate % prime !== 0)) primes.push(candidate);",
  "}",
  "const total = primes.reduce((sum, prime) => sum + prime, 0);",
  'log("primes-log-marker ✓", total);',
  'const checks = await parallel(["check-alpha", "check-beta"], (p) => agent(p + " " + args.note));',
  "return { total, checks };",
].join("\n");
const SHA = createHash("sha256").update(SCRIPT, "utf8").digest("hex");
const BYTES = Buffer.byteLength(SCRIPT, "utf8");
const FOOTER = "a approve · d deny · v view all";
const ESC = "\u001b";
const plain = (text: string): string => text.split(new RegExp(`${ESC}\\[[0-9;]*m`, "g")).join("");

async function mount(columns: number, rows: number) {
  const { request, decision } = await raiseScriptCard({ script: SCRIPT });
  if (request === undefined) throw new Error(`the gate raised no card: ${decision.reason}`);
  const decided: TuiApprovalDecision[] = [];
  const view = render(
    <ApprovalOverlay
      theme={defaultTuiTheme}
      request={overlayRequestFrom(request)}
      onDecide={(d) => {
        decided.push(d);
      }}
      columns={columns}
      rows={rows}
    />,
  );
  const frame = (): string => plain(view.lastFrame() ?? "");
  return { ...view, frame, decided };
}

const armed = async (): Promise<void> => {
  await sleep(CONSENT_SHORTCUT_ARM_MS + 150);
};

describe("sbqc s2: the script card is compact", () => {
  it("RED s2-rows-100x40: the whole card is under 20 rows and shows header, first lines and the show all toggle", async () => {
    const card = await mount(100, 40);
    try {
      await armed();
      const frame = card.frame();
      expect(frame.split("\n").length, frame).toBeLessThan(20);
      expect(frame).toContain(`Orchestration script · ${BYTES} bytes · 9 lines`);
      expect(frame).toContain(`sha256 ${SHA}`);
      expect(frame).toContain("1 │ // Sum the first 20 primes");
      expect(frame).toContain("show all (v)");
      expect(frame).not.toContain("9 │ return { total, checks };");
    } finally {
      card.unmount();
    }
  });

  it("RED s2-rows-80x24: the header, the sha256 and the footer line are fully visible at 80x24", async () => {
    const card = await mount(80, 24);
    try {
      await armed();
      const frame = card.frame();
      expect(frame.split("\n").length, frame).toBeLessThanOrEqual(22);
      expect(frame).toContain(`Orchestration script · ${BYTES} bytes · 9 lines`);
      expect(frame).toContain(`sha256 ${SHA}`);
      expect(frame).toContain(FOOTER);
    } finally {
      card.unmount();
    }
  });

  it("RED s2-footer: the one-key footer shows once the keys work, and not while they would be text", async () => {
    const card = await mount(100, 40);
    try {
      expect(card.frame()).not.toContain(FOOTER);
      await armed();
      expect(card.frame()).toContain(FOOTER);
    } finally {
      card.unmount();
    }
  });

  it("RED s2-view-all: v shows every numbered line of the script and v goes back to the card", async () => {
    const card = await mount(100, 40);
    try {
      await armed();
      card.stdin.write("v");
      await vi.waitFor(() => expect(card.frame()).toContain("9 │ return { total, checks };"));
      for (const [index, line] of SCRIPT.split("\n").entries())
        expect(card.frame()).toContain(`${index + 1} │ ${line.slice(0, 60)}`);
      card.stdin.write("v");
      await vi.waitFor(() => expect(card.frame()).toContain("show all (v)"));
      expect(card.decided).toEqual([]);
    } finally {
      card.unmount();
    }
  });
});

describe("sbqc s2: the one-key letters follow the arming of the digits", () => {
  it("RED s2-key-unarmed: a before the card is armed does not approve", async () => {
    const card = await mount(100, 40);
    try {
      card.stdin.write("a");
      await sleep(150);
      expect(card.decided).toEqual([]);
    } finally {
      card.unmount();
    }
  });

  it("RED s2-key-typed: text typed first, then an armed a, does not approve", async () => {
    const card = await mount(100, 40);
    try {
      await armed();
      card.stdin.write("x");
      await sleep(50);
      card.stdin.write("a");
      await sleep(100);
      card.stdin.write("d");
      await sleep(100);
      expect(card.decided).toEqual([]);
    } finally {
      card.unmount();
    }
  });

  it("RED s2-key-a: an armed a opens the whole script first; a second a once every line was on screen approves once", async () => {
    const card = await mount(100, 40);
    try {
      await armed();
      card.stdin.write("a");
      await vi.waitFor(() => expect(card.frame()).toContain("9 │ return { total, checks };"));
      expect(card.decided).toEqual([]);
      card.stdin.write("a");
      await vi.waitFor(() => expect(card.decided).toEqual(["once"]));
    } finally {
      card.unmount();
    }
  });

  it("RED s2-key-d: an armed d denies", async () => {
    const card = await mount(100, 40);
    try {
      await armed();
      card.stdin.write("d");
      await vi.waitFor(() => expect(card.decided).toEqual(["deny"]));
    } finally {
      card.unmount();
    }
  });

  it("GUARD s2-default-deny: Enter on the untouched card denies", async () => {
    const card = await mount(100, 40);
    try {
      await armed();
      card.stdin.write("\r");
      await vi.waitFor(() => expect(card.decided).toEqual(["deny"]));
    } finally {
      card.unmount();
    }
  });

  it("GUARD s2-tab-enter: after viewing the whole script, Tab then Enter approves once", async () => {
    const card = await mount(100, 40);
    try {
      await armed();
      card.stdin.write("v");
      await vi.waitFor(() => expect(card.frame()).toContain("9 │ return { total, checks };"));
      card.stdin.write("v");
      await vi.waitFor(() => expect(card.frame()).toContain("show all (v)"));
      card.stdin.write("\t");
      await sleep(100);
      card.stdin.write("\r");
      await vi.waitFor(() => expect(card.decided).toEqual(["once"]));
    } finally {
      card.unmount();
    }
  });
});
