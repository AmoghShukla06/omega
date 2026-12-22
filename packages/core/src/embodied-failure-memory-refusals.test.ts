import { describe, expect, it } from "vitest";
import { failureMemoryFromToolResult } from "./embodied-failure-memory.js";
import type { ToolResult } from "./types.js";

const failed = (name: string, error: string): ToolResult => ({
  id: `${name}-1`,
  name,
  ok: false,
  content: null,
  error,
});

describe("failure lessons skip refusals that say nothing about the tool", () => {
  it("records no lesson for arguments the tool refused", () => {
    expect(
      failureMemoryFromToolResult(
        failed(
          "file_read",
          "Invalid input for file_read: /startLine must be integer. Fix the arguments and call the tool again.",
        ),
      ),
    ).toBeUndefined();
    expect(
      failureMemoryFromToolResult(
        failed(
          "shell",
          "Invalid input for shell: Unexpected end of JSON input. Re-send the call with its arguments as one JSON object.",
        ),
      ),
    ).toBeUndefined();
  });

  it("records no lesson for a path the sandbox refused", () => {
    expect(
      failureMemoryFromToolResult(
        failed("file_write", "Sandbox path escapes root: ../outside.txt"),
      ),
    ).toBeUndefined();
    expect(
      failureMemoryFromToolResult(
        failed("file_read", "Sandbox path escapes root through symlink: link/secret"),
      ),
    ).toBeUndefined();
  });

  it("judges the same text the lesson would quote when the refusal is in the content", () => {
    for (const error of [undefined, "", "   "]) {
      expect(
        failureMemoryFromToolResult({
          id: "file_read-2",
          name: "file_read",
          ok: false,
          content:
            "Invalid input for file_read: input.startLine is not an allowed property. Fix the arguments and call the tool again.",
          ...(error !== undefined ? { error } : {}),
        }),
      ).toBeUndefined();
    }
    expect(
      failureMemoryFromToolResult({
        id: "file_write-2",
        name: "file_write",
        ok: false,
        content: "Sandbox path escapes root: ../outside.txt",
      }),
    ).toBeUndefined();
  });

  it("still records a lesson for a tool that ran and failed", () => {
    const lesson = failureMemoryFromToolResult(
      failed("file_read", "ENOENT: no such file or directory, open 'missing.md'"),
    );
    expect(lesson?.content).toMatch(/^AVOID: .*file_read.* FAILED with error `ENOENT/u);
  });
});
