import { describe, expect, it } from "vitest";
import type { Message } from "@omega/core";
import { COMPACT_SUMMARY_HEADER } from "../auto-compaction.js";
import { createImplementationProgressGuard } from "./turn-progress-guard.js";
import {
  compactionSummaryLabel,
  isRuntimeSteeringText,
  resumedConversationMessages,
} from "./resumed-transcript.js";

describe("resumed transcript repaint", () => {
  it("drops the controller's steering rows that were stored as user messages", () => {
    const history: Message[] = [
      { role: "system", content: "system prompt" },
      { role: "user", content: "the test fails. fix it" },
      { role: "user", content: "[tool convergence guard]\nStop re-reading calc.js." },
      { role: "user", content: "[implementation completion gate]\nThe first successful workspace mutation followed 7 results." },
      { role: "user", content: "[implementation progress guard: escalation]\nStop inspecting." },
      { role: "user", content: "[context budget guard]\nThe context window is 91% used." },
      { role: "user", content: "[browser dashboard scope guard]\nread the full table" },
      { role: "user", content: "[structured-row retrieval progress]\n3 rows covered" },
      { role: "tool", content: "{\"ok\":true}" },
      { role: "assistant", content: "Fixed add in calc.js." },
    ];
    expect(resumedConversationMessages(history).map((message) => `${message.role}:${message.text}`)).toEqual([
      "user:the test fails. fix it",
      "assistant:Fixed add in calc.js.",
    ]);
  });

  it("recognizes every notice the real implementation progress guard writes", () => {
    const guard = createImplementationProgressGuard("fix the bug in calc.js so the failing test passes");
    const notices = [];
    for (let index = 0; index < 30; index += 1) notices.push(guard.observe({ name: "file_read", ok: true }));
    notices.push(guard.observe({ name: "edit_file", ok: true }));
    notices.push(guard.observe({ name: "terminal_exec", ok: true, detail: "npm test" }));
    const written = notices.filter((notice) => notice !== undefined);
    expect(written.map((notice) => notice.level)).toEqual(expect.arrayContaining(["nudge", "escalate", "completion", "verification"]));
    for (const notice of written) expect(isRuntimeSteeringText(notice.modelInstruction), notice.level).toBe(true);
  });

  it("keeps user messages that merely start with a bracket", () => {
    for (const text of ["[1] fix the parser", "[draft] notes for later", "[browser]", "[x] done\n[ ] todo", "[implementation] plan"]) {
      expect(isRuntimeSteeringText(text), text).toBe(false);
    }
  });

  it("repaints a compaction summary as a labelled summary row with its stored text", () => {
    const stored = `${COMPACT_SUMMARY_HEADER}\nThe user asked for X; we did Y.`;
    const resumed = resumedConversationMessages([
      { role: "user", content: stored },
      { role: "user", content: "next question" },
    ], [{ fromTurn: 1, toTurn: 3 }, {}]);
    expect(resumed.map((message) => `${message.role}:${message.text}`)).toEqual([
      `system:summary (turns 1–3)\n${stored}`,
      "user:next question",
    ]);
    expect(resumed[0]?.compactionSummary).toEqual({ label: "summary (turns 1–3)", text: stored });
  });

  it("labels a summary row by the turns it folded, or plainly when the count was not kept", () => {
    expect(compactionSummaryLabel({ fromTurn: 1, toTurn: 2 })).toBe("summary (turns 1–2)");
    expect(compactionSummaryLabel({ fromTurn: 4, toTurn: 4 })).toBe("summary (turn 4)");
    expect(compactionSummaryLabel({})).toBe("summary");
    expect(compactionSummaryLabel(undefined)).toBe("summary");
  });
});
