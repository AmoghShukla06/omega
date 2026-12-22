/**
 * TUI micro-fortress — cheap pins for slash honesty, lying UI, theme constraint,
 * ask-user absence, and overlay copy. Deeper Ink journeys live in sibling stories
 * and the existing unit suites cited in TUI-MICRO-FINDINGS.md.
 */
import { describe, expect, it } from "vitest";
import { allSlashCommandEntries, renderTuiHelp, resolveTuiSlash, TUI_NATIVE_COMMANDS } from "../slash.js";
import { renderKeybindings } from "../keybindings.js";
import { formatRetiredChatCommandLine } from "../../command-retirement.js";
import { APPROVAL_OPTION_GLOSS, approvalQueueLabel, formatApprovalWait } from "../components/ApprovalOverlay.js";
import { AUTH_METHODS } from "../components/AuthOverlay.js";
import { defaultTuiTheme, iceTuiTheme, lightTuiTheme, matrixTuiTheme, nebulaTuiTheme, plainTuiTheme,
  forgeTuiTheme, TERMINAL_DEFAULT_FOREGROUND
} from "../theme.js";
import { splitStreamForRender } from "../stream-format.js";
import { reasoningStatusPhrase } from "../reasoning-status.js";
import { isConversationalTurn, societyFanOutPlan } from "../../../society/engagement-gate.js";
import { SLASH_ARG_COMMANDS, slashArgChoices } from "../slash-args.js";

describe("story: slash honesty — /yolo /sandbox /ask never fake a capability", () => {
  it("/yolo and /sandbox stay backend receipts (no TUI overlay that could weaken)", () => {
    expect(resolveTuiSlash("/yolo")).toEqual({ kind: "passthrough", text: "/yolo" });
    expect(resolveTuiSlash("/sandbox")).toEqual({ kind: "passthrough", text: "/sandbox" });
    expect(resolveTuiSlash("/sandbox off")).toEqual({ kind: "passthrough", text: "/sandbox off" });
  });

  it("/ask is a real model-turn slash, not an AskUser picker overlay", () => {
    expect(resolveTuiSlash("/ask what is 2+2")).toEqual({ kind: "passthrough", text: "/ask what is 2+2" });
    expect(TUI_NATIVE_COMMANDS.some((c) => c.name === "/ask")).toBe(false);
    expect(SLASH_ARG_COMMANDS).not.toContain("/ask");
    expect(slashArgChoices("/ask")).toEqual([]);
  });

  it("help, /keys, and native command list never advertise an ask-user picker", () => {
    const help = renderTuiHelp();
    const keys = renderKeybindings();
    const native = TUI_NATIVE_COMMANDS.map((c) => `${c.name} ${c.summary}`).join("\n");
    for (const surface of [help, keys, native]) {
      expect(surface.toLowerCase()).not.toMatch(/ask-user picker|askuserquestion|multiple.choice picker/);
    }
  });

  // The assertion is instant; the cost is `allSlashCommandEntries()`'s first call, which lazily
  // imports the ~250-command palette (~4s alone, more under a parallel run) and blew the default 5s
  // budget — the honesty pin went red for a reason that has nothing to do with /yolo's copy. Same
  // explicit budget the other palette-importing suites already use.
  // TUI-B09: /yolo is not offered; typed, its one line points at the real full-access mode.
  it("slash-menu does not offer /yolo, and its typed answer is not 'turn off confirmations'", async () => {
    expect((await allSlashCommandEntries()).find((e) => e.name === "/yolo")).toBeUndefined();
    const line = formatRetiredChatCommandLine("/yolo") ?? "";
    expect(line.toLowerCase()).not.toMatch(/turn off safety/);
    expect(line).toMatch(/^ {2}\/yolo → \/mode full-access lets Omega act without asking/);
  }, 20000);
});

describe("story: /keys tells the truth about approvals", () => {
  it("does not advertise inert o/s/a/d letters as approval hotkeys", () => {
    const card = renderKeybindings();
    expect(card).not.toMatch(/\bo s a d\b/);
    expect(card).toMatch(/second Enter/i);
    expect(card.toLowerCase()).toContain("deny");
  });
});

describe("story: auth overlay is OAuth/key/gateway only — email-code/password are named, not faked", () => {
  it("offers API key first, then Subscription/OAuth, Anthropic Console, and Future AGI AI Gateway", () => {
    expect(AUTH_METHODS.map((m) => m.method)).toEqual([
      "apikey",
      "oauth",
      "browser-anthropic",
      "gateway",
      "reuse"
    ]);
    expect(AUTH_METHODS.some((m) => /email|password|otp|magic/i.test(`${m.label} ${m.hint}`))).toBe(false);
  });
});

describe("story: approvals — HMAC always-rules, wait timer, one card", () => {
  it("always gloss names HMAC, revoke path, and that sandbox still applies", () => {
    expect(APPROVAL_OPTION_GLOSS.always).toMatch(/HMAC/i);
    expect(APPROVAL_OPTION_GLOSS.always).toContain("/permissions");
    expect(APPROVAL_OPTION_GLOSS.always.toLowerCase()).toContain("sandbox still applies");
  });

  it("wait copy is dim metadata, not a pressure clock under 1s", () => {
    expect(formatApprovalWait(0)).toBeUndefined();
    expect(formatApprovalWait(999)).toBeUndefined();
    expect(formatApprovalWait(12_000)).toBe("waiting 12s");
  });

  it("queue copy names the rest; a single card stays quiet (never a second command)", () => {
    expect(approvalQueueLabel(1)).toBeUndefined();
    expect(approvalQueueLabel(2)).toBe("1 of 2 · next waits");
  });
});

describe("story: streaming — reasoning as status, fence hold, no dump", () => {
  it("compact reasoning is a short phrase, not the full dump", () => {
    const dump = "**Mapping** lots of text\nmore dump\n**Auditing the server**";
    expect(reasoningStatusPhrase(dump)).toBe("Auditing the server");
    expect(reasoningStatusPhrase(dump).length).toBeLessThan(dump.length);
  });

  it("an unclosed markdown fence stays pending (no flicker as an empty card)", () => {
    const { stable, pending } = splitStreamForRender("intro\n```ts\nconst x = 1");
    expect(stable).toBe("intro");
    expect(pending).toContain("```ts");
  });
});

describe("story: society floor stays conversational; fan-out is for real work", () => {
  it("hi stays on the floor; a research task fans out", () => {
    expect(isConversationalTurn("hi")).toBe(true);
    expect(societyFanOutPlan({ text: "hi" }).floored).toBe(true);
    expect(societyFanOutPlan({ text: "research the competitive landscape for terminal agents" }).floored).toBe(false);
  });
});

describe("story: color/theme — default is NEUTRAL; forge keeps the copper; no green/teal anywhere", () => {
  it("pins the fortress palettes so teal/ops-green cannot drift back into the default", () => {
    // THE DEFAULT MOVED (2f7fd399). The console was rewritten to a greyscale ramp with a single
    // blue accent, which left the TUI as the only surface still carrying a hue — while the default
    // theme's own comment claimed it was "aligned with /app + /console". The copper was not
    // deleted: it is `/theme forge`, pinned below, so this story still owns it.
    // X02: the brand is the terminal's own foreground in every palette (a fixed #ececec was
    // invisible on a light terminal); the hues live in the accents.
    expect(defaultTuiTheme.brand).toBe(TERMINAL_DEFAULT_FOREGROUND);
    expect(defaultTuiTheme.accent.toLowerCase()).toBe("#4d9dff");
    expect(defaultTuiTheme.success.toLowerCase()).toBe(defaultTuiTheme.accent.toLowerCase());
    expect(defaultTuiTheme.panel?.toLowerCase()).toBe("#171717");
    // The copper palette under its own name: copper glow, ember mark, forge canvas.
    expect(forgeTuiTheme.glow.toLowerCase()).toBe("#d4a06a");
    expect(forgeTuiTheme.highlight.toLowerCase()).toBe("#c4844a");
    expect(forgeTuiTheme.panel?.toLowerCase()).toBe("#1a1612");
    // Unchanged, and the reason this story exists: the reflex palette stays out of every theme.
    expect(matrixTuiTheme.brand.toLowerCase()).not.toMatch(/22c55e|4ade80|2dd4bf|0d9488/);
    expect(plainTuiTheme.brand).toBe(TERMINAL_DEFAULT_FOREGROUND);
    expect(nebulaTuiTheme.glow.toLowerCase()).toBe("#d4a06a");
    expect(iceTuiTheme.brand.toLowerCase()).not.toMatch(/22c55e|4ade80|2dd4bf|22d3ee|38bdf8/);
    expect(lightTuiTheme.brand).toBe(TERMINAL_DEFAULT_FOREGROUND);
  });
});
