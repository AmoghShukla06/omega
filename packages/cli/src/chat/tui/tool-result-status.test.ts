import { describe, expect, it } from "vitest";
import { deriveToolResultState, deriveTuiToolState } from "./tool-result-status.js";
import type { TuiToolCard } from "./types.js";

describe("deriveToolResultState", () => {
  it("treats a non-throwing curl payload with ok:false as failed", () => {
    expect(deriveToolResultState({
      name: "web_fetch",
      ok: true,
      content: { ok: false, status: "curl exit 22", body: "" },
    })).toBe("failed");
  });

  it("treats nonzero shell exits as failed and exit zero as successful", () => {
    expect(deriveToolResultState({ name: "terminal_exec", ok: true, content: { exitCode: 1 } })).toBe("failed");
    expect(deriveToolResultState({
      name: "terminal_exec",
      ok: true,
      content: { exitCode: 0, stdout: "the docs mention exit 1" },
    })).toBe("ok");
  });

  it("treats a memory-unavailable recall as a failed lookup", () => {
    expect(deriveToolResultState({
      name: "recall",
      ok: true,
      content: { ok: false, found: 0, status: "error", reason: "memory_unavailable", note: "memory search failed; do not say the fact is absent" },
    })).toBe("failed");
  });

  it("requires runtime ok=true even when the payload looks successful", () => {
    expect(deriveToolResultState({ name: "file_read", ok: false, content: { ok: true } })).toBe("failed");
    expect(deriveToolResultState({ name: "file_read", ok: true, content: { ok: true } })).toBe("ok");
  });
});

describe("DX8-REVIEW-COR-01 structured receipt authority", () => {
  it.each(["shell", "terminal_exec", "mcp__shell"])("uses the %s exit code, not quoted stdout or its summary", (name) => {
    const tool: TuiToolCard = {
      name,
      state: "ok",
      summary: "exit 0 · example: exit 1",
      output: "example: exit 1 is used in this script",
      raw: JSON.stringify({ exitCode: 0, timedOut: false, stdout: "example: exit 1", stderr: "" }),
    };
    expect(deriveTuiToolState(tool)).toBe("ok");
    expect(deriveTuiToolState({ ...tool, summary: "", output: JSON.stringify({ exitCode: 7 }) })).toBe("ok");
  });

  it.each(["exitCode", "exit_code", "code", "status"])("preserves numeric %s receipt status, including string codes", (key) => {
    for (const code of [0, "0", 7, "7"]) {
      const tool: TuiToolCard = {
        name: "terminal_exec",
        state: "ok",
        summary: "exit 0",
        output: "example: exit 1",
        raw: JSON.stringify({ [key]: code }),
      };
      expect(deriveTuiToolState(tool)).toBe(Number(code) === 0 ? "ok" : "failed");
    }
  });

  it("does not turn an explicit runtime or payload failure into success", () => {
    const tool: TuiToolCard = {
      name: "shell",
      state: "failed",
      raw: JSON.stringify({ exitCode: 0 }),
    };
    expect(deriveTuiToolState(tool)).toBe("failed");
    const failedPayload: TuiToolCard = { ...tool, state: "ok", raw: JSON.stringify({ ok: false, exitCode: 0 }) };
    const running: TuiToolCard = { ...tool, state: "running", raw: JSON.stringify({ exitCode: 7 }) };
    expect(deriveTuiToolState(failedPayload)).toBe("failed");
    expect(deriveTuiToolState(running)).toBe("running");
  });

  it.each(["{broken", "{}", "[]", JSON.stringify({ stdout: "hello" }), JSON.stringify({ exitCode: "unknown" })])("keeps the legacy failure fallback for a receipt without an authoritative status: %s", (raw) => {
    const tool: TuiToolCard = { name: "shell", state: "ok", raw, output: "exit 7" };
    expect(deriveTuiToolState(tool)).toBe("failed");
    expect(deriveTuiToolState({ ...tool, output: "", summary: "exit 7" })).toBe("failed");
  });
});

describe("deriveTuiToolState", () => {
  it("recovers nonzero shell and curl failures from compact summaries", () => {
    expect(deriveTuiToolState({ name: "terminal_exec", state: "ok", summary: "exit 1" })).toBe("failed");
    expect(deriveTuiToolState({ name: "web_fetch", state: "ok", summary: "curl exit 22" })).toBe("failed");
  });

  it("recovers semantic failure from a structured expanded-card body", () => {
    expect(deriveTuiToolState({
      name: "web_fetch",
      state: "ok",
      output: JSON.stringify({ ok: false, status: "curl exit 3" }),
    })).toBe("failed");
    expect(deriveTuiToolState({
      name: "terminal_exec",
      state: "ok",
      output: JSON.stringify({ exitCode: 7, stderr: "command failed" }),
    })).toBe("failed");
  });

  it("does not infer failure from unrelated output or a running card", () => {
    expect(deriveTuiToolState({ name: "file_read", state: "ok", summary: "documents exit 1 behavior" })).toBe("ok");
    expect(deriveTuiToolState({ name: "terminal_exec", state: "running", summary: "exit 1" })).toBe("running");
  });
});

describe("DX8-REVIEW-COR-02 curl exit inference belongs to fetch tools", () => {
  const quoted = "example: curl exit 22 means HTTP failure";
  it.each(["file_read", "workspace_search", "mcp__docs__read"])("does not read a quoted curl exit in %s content as a failure", (name) => {
    expect(deriveTuiToolState({ name, state: "ok", output: quoted })).toBe("ok");
    expect(deriveTuiToolState({ name, state: "ok", summary: quoted })).toBe("ok");
    expect(deriveTuiToolState({ name, state: "ok", output: quoted, raw: JSON.stringify({ path: "logs/diagnostic.log", content: quoted }) })).toBe("ok");
    expect(deriveToolResultState({ name, ok: true, content: { path: "logs/diagnostic.log", content: quoted, status: quoted } })).toBe("ok");
  });

  it.each(["fetch_url", "web_fetch", "mcp__web__fetch_url"])("still reads a %s curl failure from its status, summary or body", (name) => {
    expect(deriveToolResultState({ name, ok: true, content: { status: "curl exit 6", body: "" } })).toBe("failed");
    expect(deriveTuiToolState({ name, state: "ok", summary: "curl exit 22" })).toBe("failed");
    expect(deriveTuiToolState({ name, state: "ok", output: JSON.stringify({ status: "curl exit 7" }) })).toBe("failed");
    expect(deriveTuiToolState({ name, state: "ok", summary: "curl exit 0" })).toBe("ok");
  });
});

describe("DX8-REVIEW-COR-03 non-shell receipt authority", () => {
  it.each(["web_fetch", "fetch_url", "mcp__web__fetch_url"])("trusts %s operation success over quoted failure prose or JSON", (name) => {
    for (const output of ["example: curl exit 22 means HTTP failure", JSON.stringify({ ok: false, response: "example" })]) {
      const content = { ok: true, url: "https://example.test/docs", text: output };
      expect(deriveToolResultState({ name, ok: true, content })).toBe("ok");
      expect(deriveTuiToolState({ name, state: "ok", summary: "failed is an example label", output, raw: JSON.stringify(content) })).toBe("ok");
    }
  });

  it.each(["file_read", "read_file", "mcp__files__file_read"])("recognizes a %s path/content receipt without an ok field", (name) => {
    const output = JSON.stringify({ ok: false, response: "x".repeat(4900) });
    const content = { path: "fixtures/failure.json", content: output };
    expect(deriveToolResultState({ name, ok: true, content })).toBe("ok");
    expect(deriveTuiToolState({ name, state: "ok", output, raw: JSON.stringify(content) })).toBe("ok");
  });

  it("keeps explicit runtime, payload, curl-status and process failures authoritative", () => {
    for (const [name, content] of [
      ["file_read", { ok: false, path: "missing.txt", content: "" }],
      ["web_fetch", { ok: false, text: "partial response" }],
      ["fetch_url", { ok: true, status: "curl exit 22", body: "partial response" }],
      ["shell", { ok: true, exitCode: 7, stdout: "partial response" }],
    ] as const) {
      expect(deriveToolResultState({ name, ok: true, content })).toBe("failed");
      expect(deriveTuiToolState({ name, state: "ok", output: "done", raw: JSON.stringify(content) })).toBe("failed");
    }
    for (const name of ["file_read", "web_fetch"]) {
      const content = { ok: true, path: "fixtures/example.txt", content: "done" };
      expect(deriveToolResultState({ name, ok: false, content })).toBe("failed");
      expect(deriveTuiToolState({ name, state: "failed", raw: JSON.stringify(content) })).toBe("failed");
    }
  });

  it("retains legacy failure recovery when the receipt has no recognized outcome", () => {
    for (const raw of [undefined, "{broken", "{}", "[]", JSON.stringify({ path: "fixture.json" }), JSON.stringify({ content: "example" })]) {
      const receipt = raw === undefined ? {} : { raw };
      expect(deriveTuiToolState({ name: "file_read", state: "ok", output: JSON.stringify({ ok: false }), ...receipt })).toBe("failed");
      expect(deriveTuiToolState({ name: "web_fetch", state: "ok", output: "curl exit 22", ...receipt })).toBe("failed");
    }
    expect(deriveTuiToolState({
      name: "other_tool", state: "ok", output: JSON.stringify({ ok: false }),
      raw: JSON.stringify({ path: "fixture.json", content: "example" }),
    })).toBe("failed");
  });
});
