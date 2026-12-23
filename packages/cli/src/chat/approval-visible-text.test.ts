import { describe, expect, it } from "vitest";
import { editApprovalPreview } from "./approval-edit-preview.js";
import { drawnApprovalText, hasUnseenText, sanitizeApprovalText } from "./approval-visible-text.js";
import { safeTuiHandlers } from "./tui/error-safety.js";
import type { TuiApprovalRequest, TuiEventHandlers } from "./tui/types.js";
import { emitWorkspaceTuiEventToHandlers } from "./tui/workspace-controller.js";
import { createWorkspaceTuiEventAdapter } from "./tui/workspace-events.js";

const point = (...points: number[]): string => String.fromCodePoint(...points);
const FILLER = point(0x3164);
const REVERSE = point(0x202e);
const ESC = point(0x1b);

/** The request a card gets, after everything that cleans it on the way there. */
function received(send: (handlers: TuiEventHandlers) => void): TuiApprovalRequest {
  let request: TuiApprovalRequest | undefined;
  send(
    safeTuiHandlers({
      onApproval: (value: TuiApprovalRequest) => {
        request = value;
      },
    } as unknown as TuiEventHandlers),
  );
  return request!;
}

describe("the text of a card", () => {
  it.each([
    ["Japanese", "echo '日本語の テスト。　次の行　です'"],
    ["Japanese edit", "+　吾輩は猫である"],
    ["Chinese", "echo '你好，世界：“测试”'"],
    ["Korean", "echo '안녕하세요 세계'"],
    ["Hindi", "echo 'नमस्ते दुनिया क्\u200dष'"],
    ["Arabic and Persian", "echo 'مرحبا بالعالم می\u200cخواهم'"],
    ["accents", "echo 'café naïve Ångström e\u0301 Ελλάδα Привет'"],
    ["emoji", "echo '❤️ 👨‍👩‍👧 👍🏽 1️⃣ 🇫🇷 ☎︎'"],
    ["a name with a variant", "echo '葛󠄀城'"],
  ])("leaves %s as it was written", (_, text) => {
    expect(drawnApprovalText(sanitizeApprovalText(text))).toBe(text);
    expect(hasUnseenText(text)).toBe(false);
  });

  it.each([
    [`rm${point(0xa0)}-rf`, "rm\\u00a0-rf"],
    [`rm${point(0x3000)}-rf`, "rm\\u3000-rf"],
    [`a${FILLER}b`, "a\\u3164b"],
    [`rm${point(0x200d)} x${point(0x200c)}y`, "rm\\u200d x\\u200cy"],
    [`x${point(0xfe0f)} ❤️${point(0xfe0f)}`, "x\\ufe0f ❤️\\ufe0f"],
    [`a${point(0xe0041)}`, "a\\u{e0041}"],
    [`a${point(0x2800)}\tb`, "a\\u2800  b"],
    ["a\ud800b", "a\\uD800b"],
  ])("writes out what cannot be seen (%#)", (text, shown) => {
    expect(drawnApprovalText(text)).toBe(shown);
    expect(hasUnseenText(text)).toBe(true);
    expect(drawnApprovalText(shown)).toBe(shown);
  });

  it("writes direction controls and line separators out, and drops terminal sequences", () => {
    expect(sanitizeApprovalText(`a${REVERSE}b${point(0x2028)}c${ESC}[31md${point(7)}`)).toBe(
      "a\\u202eb\\u2028cd",
    );
    expect(sanitizeApprovalText(`a${ESC}${REVERSE}b`)).toBe("a\\u202eb");
  });
});

describe("what a card is given", () => {
  const command = `cat a${REVERSE}b${FILLER}; rm x`;

  it("keeps direction controls visible, from this workspace and from another one", () => {
    const request = {
      id: "1",
      command,
      detail: `cwd: ${REVERSE}d`,
      origin: `lane${REVERSE}`,
      executionTarget: `host${REVERSE}`,
      risk: "high",
    };
    const local = received((handlers) => handlers.onApproval(request));
    expect([local.command, local.detail, local.origin, local.executionTarget]).toEqual([
      `cat a\\u202eb${FILLER}; rm x`,
      "cwd: \\u202ed",
      "lane\\u202e",
      "host\\u202e",
    ]);
    expect(local.hasHiddenControlCharacters).toBe(true);

    const [event] = createWorkspaceTuiEventAdapter().apply({
      schemaVersion: "omega-workspace/v1",
      seq: 1,
      conversationId: "c",
      at: "2026-01-01T00:00:00.000Z",
      type: "approval_request",
      approval: {
        id: "1",
        title: "t",
        risk: "high",
        detail: `see${FILLER}`,
        proposedAction: { kind: "command", summary: command },
      },
    });
    const remote = received((handlers) => emitWorkspaceTuiEventToHandlers(event!, handlers));
    expect(remote.command).toBe("cat a\\u202eb\\u3164; rm x");
    expect(remote.hasHiddenControlCharacters).toBe(true);
  });

  it("still masks a whole secret that has a direction control inside", () => {
    const secret = ["ghp", "0123456789abcdefghijABCDEFGHIJ012345"].join("_");
    const split = `${secret.slice(0, 20)}${REVERSE}${secret.slice(20)}`;
    const request = received((handlers) =>
      handlers.onApproval({ id: "1", command: `curl -H ${split} x`, risk: "high" }),
    );
    expect(request.command).not.toContain(secret.slice(0, 12));
    expect(request.command).not.toContain(secret.slice(-12));
    expect(request.hasHiddenControlCharacters).toBe(true);
    expect(request.maskedSpanCount).toBeGreaterThan(0);
  });

  it("writes direction controls out in the preview of an edit", () => {
    const preview = editApprovalPreview("a.ts", `x${REVERSE}1\n`, {
      oldString: `x${REVERSE}1`,
      newString: `y${REVERSE}2`,
    });
    expect(preview).toContain("-x\\u202e1");
    expect(preview).toContain("+y\\u202e2");
  });
});
