import { describe, expect, it } from "vitest";
import {
  busyComposerHint,
  busyComposerPlaceholder,
  formatSteerEmptyNotice,
  formatSteerQueuedInsteadReceipt,
  resolveSteerDisposition,
} from "./busy-input-policy.js";
import { tuiSteerOf } from "../steer-delivery.js";

describe("resolveSteerDisposition", () => {
  it("steers when a model turn is in flight", () => {
    expect(resolveSteerDisposition({ busy: true, modelTurnSteerable: true })).toBe("steer");
  });

  // The defect's state: the HUD says working (a shell command), so the footer promised ⌃S, but
  // nothing could absorb a steer and the handler dropped the text.
  it("queues when busy with work that cannot absorb a steer", () => {
    expect(resolveSteerDisposition({ busy: true, modelTurnSteerable: false })).toBe("queue");
  });

  it("sends as an ordinary message when nothing is running", () => {
    expect(resolveSteerDisposition({ busy: false, modelTurnSteerable: false })).toBe("send");
  });

  it("steers a model turn that has not yet flipped the HUD", () => {
    expect(resolveSteerDisposition({ busy: false, modelTurnSteerable: true })).toBe("steer");
  });

  // The property the P0 violated: there is no input state whose outcome is "nothing".
  it("is total — every combination resolves to a disposition that produces an outcome", () => {
    const outcomes = new Set(["steer", "queue", "send"]);
    for (const busy of [true, false]) {
      for (const modelTurnSteerable of [true, false]) {
        expect(outcomes.has(resolveSteerDisposition({ busy, modelTurnSteerable }))).toBe(true);
      }
    }
  });
});

describe("queued-instead receipt", () => {
  it("names the running work, where the text went and when it runs", () => {
    const text = formatSteerQueuedInsteadReceipt("shell: sleep 20s");
    expect(text).toContain("shell: sleep 20s");
    expect(text).toContain("queued as your next turn");
    expect(text).toContain("⌃C");
  });

  it("stays honest without a label", () => {
    expect(formatSteerQueuedInsteadReceipt()).toContain("cannot take a mid-turn steer");
    expect(formatSteerQueuedInsteadReceipt("   ")).toContain("cannot take a mid-turn steer");
  });

  it("never claims the steer reached the running work", () => {
    const text = formatSteerQueuedInsteadReceipt("running /setup").toLowerCase();
    expect(text).not.toContain("folds into this turn");
    expect(text).not.toContain("delivered");
  });
});

describe("busyComposerHint", () => {
  it("advertises steering only when a steer would register", () => {
    expect(busyComposerHint({ busy: true, modelTurnSteerable: true })).toContain("⌃S steer now");
    expect(busyComposerHint({ busy: true, modelTurnSteerable: false })).not.toContain("⌃S steer now");
    expect(busyComposerHint({ busy: true, modelTurnSteerable: false })).toContain("⌃S queue now");
  });

  it("keeps stop and queue reachable in both states", () => {
    for (const modelTurnSteerable of [true, false]) {
      const hint = busyComposerHint({ busy: true, modelTurnSteerable });
      expect(hint).toContain("⌃C stop");
      expect(hint).toContain("⏎ queue next turn");
    }
  });
});

describe("empty-composer notice", () => {
  it("points at both the key and the keyboard-independent command", () => {
    expect(formatSteerEmptyNotice()).toContain("⌃S");
    expect(formatSteerEmptyNotice()).toContain("/steer");
  });
});

describe("tuiSteerOf", () => {
  // `canSteerNow` must stay OPTIONAL. Requiring it un-narrows every controller that predates it
  // (mock, demo, the App's own test doubles), which silently disables steering AND the Esc flush
  // that restores held work into the composer — a worse regression than a missing footer hint.
  it("still narrows a controller that predates canSteerNow", () => {
    const withoutPredicate = {
      steer: () => ({ registered: false, receipt: "" }),
      steerMember: () => ({ registered: false, receipt: "" }),
      takePendingSteers: () => [],
    };
    expect(tuiSteerOf(withoutPredicate)).toBeDefined();
    expect(tuiSteerOf({ ...withoutPredicate, canSteerNow: () => true })).toBeDefined();
    expect(tuiSteerOf({ steer: () => undefined })).toBeUndefined();
  });

  it("absence of the predicate reads as steerable, the behaviour before it existed", () => {
    const controller = tuiSteerOf({
      steer: () => ({ registered: false, receipt: "" }),
      steerMember: () => ({ registered: false, receipt: "" }),
      takePendingSteers: () => [],
    });
    expect(controller?.canSteerNow?.() ?? true).toBe(true);
  });
});

import { formatSessionMutationRefusedReceipt, resolveSessionMutationDisposition } from "./busy-input-policy.js";

describe("session-mutating commands while busy", () => {
  it("refuse while anything holds the HUD, run when idle", () => {
    expect(resolveSessionMutationDisposition({ busy: true })).toBe("refuse");
    expect(resolveSessionMutationDisposition({ busy: false })).toBe("run");
  });

  it("the refusal names the command, what is running, that nothing changed, and the way through", () => {
    const text = formatSessionMutationRefusedReceipt("/new", "thinking");
    expect(text).toContain("/new not run");
    expect(text).toContain("thinking is still running");
    expect(text).toContain("Nothing was changed");
    expect(text).toContain("Esc (or /stop)");
    expect(formatSessionMutationRefusedReceipt("/clear")).toContain("work is still running");
    expect(formatSessionMutationRefusedReceipt("/clear", "ready")).toContain("work is still running");
  });

  it("a view-only clear says it would drop the live output, not change the session", () => {
    for (const command of ["/clear", "/cls"]) {
      const text = formatSessionMutationRefusedReceipt(command, "thinking");
      expect(text).toContain(`${command} would drop the live output`);
      expect(text).not.toContain("change the session");
    }
    expect(formatSessionMutationRefusedReceipt("/new", "thinking")).toContain("/new would change the session under it");
  });
});

import { isHistoryRewritingSlash } from "./busy-input-policy.js";

describe("isHistoryRewritingSlash", () => {
  it("/compact rewrites history; its preview and opt-in forms do not", () => {
    expect(isHistoryRewritingSlash("/compact")).toBe(true);
    expect(isHistoryRewritingSlash("/compact keep the API decisions")).toBe(true);
    expect(isHistoryRewritingSlash("/compact --dry-run")).toBe(false);
    expect(isHistoryRewritingSlash("/compact --auto on")).toBe(false);
    expect(isHistoryRewritingSlash("/status")).toBe(false);
    expect(isHistoryRewritingSlash("/compactor")).toBe(false);
  });
});

import { isSessionSwitchingSlash, sessionMutatingBackendSlash } from "./busy-input-policy.js";

describe("backend slashes under the session-mutation rule", () => {
  it("/fork switches the live session in every form; its lookalikes do not", () => {
    expect(isSessionSwitchingSlash("/fork")).toBe(true);
    expect(isSessionSwitchingSlash("/fork release-branch --json")).toBe(true);
    expect(isSessionSwitchingSlash("/FORK")).toBe(true);
    expect(isSessionSwitchingSlash("/forks")).toBe(false);
    expect(isSessionSwitchingSlash("/status")).toBe(false);
  });

  it("names the command a refusal must quote; read-only forms fall through", () => {
    expect(sessionMutatingBackendSlash("/fork")).toBe("/fork");
    expect(sessionMutatingBackendSlash("/compact keep the API decisions")).toBe("/compact");
    expect(sessionMutatingBackendSlash("/compact --dry-run")).toBeUndefined();
    expect(sessionMutatingBackendSlash("/status --json")).toBeUndefined();
  });
});

describe("the startup refusal", () => {
  it("says to wait for the ready prompt, not to press Esc (Esc does not end startup)", () => {
    const text = formatSessionMutationRefusedReceipt("/new", "starting");
    expect(text).toContain("/new not run");
    expect(text).toContain("still starting");
    expect(text).toContain("Wait for the ready prompt");
    expect(text).toContain("Nothing was changed");
    expect(text).not.toContain("Esc");
    expect(text).not.toContain("starting is still running");
  });
});

describe("busyComposerPlaceholder", () => {
  it("says Esc or Ctrl-C interrupts, and that vim INSERT needs Esc twice", () => {
    expect(busyComposerPlaceholder({ queuedCount: 0, vimEnabled: false })).toBe("working… Esc or Ctrl-C to interrupt");
    expect(busyComposerPlaceholder({ queuedCount: 2, vimEnabled: false })).toBe("working… (2 queued) Esc or Ctrl-C to interrupt");
    expect(busyComposerPlaceholder({ queuedCount: 0, vimEnabled: true })).toBe("working… Esc or Ctrl-C to interrupt (vim INSERT: Esc twice)");
  });
});
