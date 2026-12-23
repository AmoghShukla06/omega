import type { JsonObject, RunOutput, ToolResult } from "@omega/core";
import { describe, expect, it } from "vitest";
import { commandsAfterLastEdit, formatCommandsAfterEdit } from "./commands-after-edit.js";
import { renderSuccessfulTurnOutput } from "./turn-output.js";
import type { ChatToolCallRecord } from "./types.js";

function call(id: string, name: string, args?: JsonObject): ChatToolCallRecord {
  return {
    id,
    name,
    argumentKeys: Object.keys(args ?? {}),
    argumentDigest: `d-${id}`,
    ...(args !== undefined ? { arguments: args } : {}),
  };
}

function result(id: string, name: string, content: JsonObject, ok = true): ToolResult {
  return { id, name, ok, content, ...(ok ? {} : { error: "refused" }) };
}

// A turn that typechecks, then edits a file, then stops: the check it would cite ran before the change.
const checkThenEdit = {
  calls: [
    call("c1", "edit_file", { path: "src/a.ts", oldString: "x", newString: "y" }),
    call("c2", "shell", { command: "pnpm exec tsc --noEmit" }),
    call("c3", "edit_file", { path: "src/b.ts", oldString: "p", newString: "q" }),
  ],
  results: [
    result("c1", "edit_file", { ok: true, replacements: 1 }),
    result("c2", "shell", { exitCode: 0, stdout: "", stderr: "" }),
    result("c3", "edit_file", { ok: true, replacements: 1 }),
  ],
};

describe("commands run after the last file edit", () => {
  it("lists none when the only check ran before the last edit", () => {
    const record = commandsAfterLastEdit(checkThenEdit.results, checkThenEdit.calls);
    expect(record).toEqual({ lastEdit: { tool: "edit_file", path: "src/b.ts" }, commands: [] });
    expect(formatCommandsAfterEdit(record!)).toBe("Commands run after the last file edit: none");
  });

  it("keeps each command's real exit code, a timeout and a refused call", () => {
    const calls = [
      call("e", "file_write", { path: "src/new.ts", content: "export {};" }),
      call("t", "shell", { command: "pnpm vitest run src/new.test.ts" }),
      call("s", "terminal_exec", { command: "pnpm", args: ["exec", "tsc", "--noEmit"] }),
      call("r", "shell", { command: "rm -rf dist" }),
    ];
    const results = [
      result("e", "file_write", { ok: true, bytes: 10 }),
      result("t", "shell", { exitCode: 1, stdout: "1 failed" }),
      result("s", "terminal_exec", { exitCode: 1, timedOut: true }),
      result("r", "shell", {}, false),
    ];
    const record = commandsAfterLastEdit(results, calls)!;
    expect(record.commands).toEqual([
      { command: "pnpm vitest run src/new.test.ts", exitCode: 1 },
      { command: "pnpm exec tsc --noEmit", exitCode: 1, timedOut: true },
      { command: "rm -rf dist", notRun: true },
    ]);
    expect(formatCommandsAfterEdit(record)).toBe(
      "Commands run after the last file edit: pnpm vitest run src/new.test.ts (exit 1); pnpm exec tsc --noEmit (timed out); rm -rf dist (not run)",
    );
  });

  it("is absent when the turn changed no file, and a refused edit is not a change", () => {
    expect(
      commandsAfterLastEdit(
        [result("c2", "shell", { exitCode: 0 })],
        [call("c2", "shell", { command: "ls" })],
      ),
    ).toBeUndefined();
    const refused = [
      result("w", "file_write", { ok: false, error: "exists" }),
      result("x", "shell", { exitCode: 0 }),
    ];
    expect(
      commandsAfterLastEdit(refused, [
        call("w", "file_write", { path: "a" }),
        call("x", "shell", { command: "ls" }),
      ]),
    ).toBeUndefined();
  });

  it("shows no command text when arguments were not recorded", () => {
    const record = commandsAfterLastEdit(
      [result("e", "edit_file", { ok: true }), result("s", "shell", { exitCode: 0 })],
      [call("e", "edit_file"), call("s", "shell")],
    )!;
    expect(record).toEqual({
      lastEdit: { tool: "edit_file" },
      commands: [{ command: "shell #d-s", exitCode: 0 }],
    });
  });

  it("keeps the last 10 commands and counts the earlier ones", () => {
    const calls = [
      call("e", "edit_file", { path: "a.ts" }),
      ...Array.from({ length: 12 }, (_, i) => call(`s${i}`, "shell", { command: `step ${i}` })),
    ];
    const results = [
      result("e", "edit_file", { ok: true }),
      ...Array.from({ length: 12 }, (_, i) => result(`s${i}`, "shell", { exitCode: 0 })),
    ];
    const record = commandsAfterLastEdit(results, calls)!;
    expect(record.omitted).toBe(2);
    expect(record.commands.map((command) => command.command)).toEqual(
      Array.from({ length: 10 }, (_, i) => `step ${i + 2}`),
    );
  });

  it("puts the record on the --json turn record and one line on one-shot text output", () => {
    const run: RunOutput = {
      id: "run-1",
      agentId: "omega-chat",
      sessionId: "session-1",
      content: "Done, tsc passed.",
      messages: [],
      toolResults: checkThenEdit.results,
      learningItems: [],
      memoriesWritten: [],
      traceId: "trace-1",
    };
    const render = (json: boolean): string => {
      let text = "";
      renderSuccessfulTurnOutput({
        io: {
          stdout: {
            write: (chunk: string) => {
              text += chunk;
              return true;
            },
          },
          color: false,
          oneShot: true,
        } as never,
        json,
        isTty: false,
        turnRich: false,
        turnLiveStream: false,
        streamed: "",
        turn: 1,
        line: "fix it",
        events: [],
        run,
        content: "Done, tsc passed.",
        toolCalls: checkThenEdit.calls,
        attempt: 1,
        sessionCost: { priced: false, usd: 0 },
      });
      return text;
    };
    expect(JSON.parse(render(true)).commandsAfterLastEdit).toEqual({
      lastEdit: { tool: "edit_file", path: "src/b.ts" },
      commands: [],
    });
    expect(render(false)).toContain("Commands run after the last file edit: none");
  });
});
