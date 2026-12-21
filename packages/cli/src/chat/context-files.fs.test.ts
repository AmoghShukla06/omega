import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { LocalSandbox } from "@omega/core";
import { ReadRootSandbox } from "./read-root-sandbox.js";
import {
  LOAD_PROMPT_MAX_CHARS,
  applyPinnedContext,
  buildWorkspaceMap,
  formatWorkspaceMap,
  handleDropPinnedContext,
  handleListCommand,
  handlePinCommand,
  handleSaveLatestAssistant,
  loadPromptFromFile,
  type ChatPinnedContext
} from "./context-files.js";

/** context-files.ts against a REAL directory and the real LocalSandbox (no fake file system). */
function workspace(): { root: string; sandbox: LocalSandbox } {
  const root = mkdtempSync(path.join(tmpdir(), "omega-ctx-files-"));
  mkdirSync(path.join(root, "src"), { recursive: true });
  writeFileSync(path.join(root, "src", "app.ts"), "export function startServer() {}\nexport class Router {}\nexport interface Config {}\n");
  writeFileSync(path.join(root, "src", "util.py"), "def parse_args():\n    pass\nclass Loader:\n    pass\n");
  writeFileSync(path.join(root, "src", "main.go"), "package main\nfunc Serve() {}\nfunc (s *Srv) Handle() {}\ntype Srv struct{}\n");
  writeFileSync(path.join(root, "src", "lib.rs"), "pub fn run() {}\npub struct Engine {}\n");
  writeFileSync(path.join(root, "README.md"), "# readme\n");
  return { root, sandbox: new LocalSandbox(root) };
}
const sink = () => { const out: string[] = []; return { io: { stdout: { write: (s: string) => (out.push(s), true) } } as never, text: () => out.join("") }; };

describe("context files on a real workspace", () => {
  it("builds a workspace map with symbols from ts, python, go and rust, and ranks by a query", async () => {
    const { sandbox } = workspace();
    const map = await buildWorkspaceMap(sandbox);
    const names = map.symbols.map((s) => s.name);
    expect(names).toEqual(expect.arrayContaining(["startServer", "Router", "parse_args", "Loader", "Serve", "Handle", "Srv", "run", "Engine"]));
    const handle = map.symbols.find((s) => s.name === "Handle");
    expect(handle?.kind).toBe("method"); // a Go receiver func is a method, a plain func a function
    expect(map.symbols.find((s) => s.name === "Serve")?.kind).toBe("function");
    const filtered = await buildWorkspaceMap(sandbox, "router");
    expect(filtered.symbols.map((s) => s.name)).toContain("Router");
    expect(filtered.query?.matchedSymbols).toBeGreaterThan(0);
    expect(formatWorkspaceMap(filtered, false)).toContain("src/app.ts");
    expect(JSON.parse(formatWorkspaceMap(filtered, true)).map.protocol).toBe("omega-chat-workspace-map/v0");
  });

  it("pins files, reports a missing path, injects pinned content into the turn, and drops pins", async () => {
    const { sandbox } = workspace();
    const pins: ChatPinnedContext[] = [];
    const out = sink();
    await handlePinCommand(["src/app.ts", "nope.txt"], "read-only", pins, sandbox, out.io, false);
    expect(pins.map((p) => p.path)).toEqual(["src/app.ts"]);
    expect(out.text()).toContain("nope.txt");
    const empty = sink();
    await handlePinCommand([], "editable" as never, pins, sandbox, empty.io, true);
    expect(JSON.parse(empty.text()).pin.reason).toBe("missing_path");

    const applied = await applyPinnedContext("explain", pins, sandbox);
    expect(applied.input).toContain("Pinned context:");
    expect(applied.input).toContain("startServer");
    expect(applied.notices[0]).toContain("1 item");

    expect(handleDropPinnedContext("", pins, true)).toContain("missing_target");
    expect(handleDropPinnedContext("src/app.ts", pins, false)).toContain("src/app.ts");
    expect(pins).toHaveLength(0);
    await handlePinCommand(["README.md", "src/lib.rs"], "read-only", pins, sandbox, sink().io, true);
    expect(JSON.parse(handleDropPinnedContext("all", pins, true)).drop.removed).toBe(2);
  });

  it("lists, loads and saves through the sandbox and refuses an oversize prompt or an escaping path", async () => {
    const { root, sandbox } = workspace();
    const ls = sink();
    await handleListCommand("src", sandbox, ls.io, false);
    expect(ls.text()).toContain("app.ts");
    const bad = sink();
    await handleListCommand("missing-dir", sandbox, bad.io, true);
    expect(JSON.parse(bad.text()).ls.error).toBeTruthy();

    const loaded = await loadPromptFromFile("README.md", sandbox);
    expect(loaded).toMatchObject({ ok: true, prompt: "# readme\n" });
    writeFileSync(path.join(root, "huge.txt"), "x".repeat(LOAD_PROMPT_MAX_CHARS + 1));
    expect(await loadPromptFromFile("huge.txt", sandbox)).toMatchObject({ ok: false, reason: "prompt_too_large" });
    expect(await loadPromptFromFile("", sandbox)).toMatchObject({ ok: false });

    const save = sink();
    await handleSaveLatestAssistant("out/reply.md", "the answer", sandbox, save.io, false);
    expect(readFileSync(path.join(root, "out", "reply.md"), "utf8")).toBe("the answer");
    const escaped = sink();
    await handleSaveLatestAssistant("../escape.md", "nope", sandbox, escaped.io, true);
    expect(JSON.parse(escaped.text()).save.ok).toBe(false);
    const none = sink();
    await handleSaveLatestAssistant("a.md", "", sandbox, none.io, true);
    expect(JSON.parse(none.text()).save.reason).toBe("no_assistant_reply");
  });

  it("downgrades /add pins on extraReadDirs siblings outside writableRoots to read-only", async () => {
    const { root } = workspace();
    const sibling = mkdtempSync(path.join(tmpdir(), "omega-sibling-ro-"));
    try {
      writeFileSync(path.join(sibling, "shared.txt"), "read-only sibling content\n");
      const relToSibling = path.relative(root, path.join(sibling, "shared.txt"));
      const sandbox = new ReadRootSandbox({ primaryRoot: root, getExtraReadDirs: () => [sibling] });
      const pins: ChatPinnedContext[] = [];
      const out = sink();

      await handlePinCommand(["src/app.ts", relToSibling], "editable", pins, sandbox, out.io, false);
      expect(pins).toEqual([
        expect.objectContaining({ path: "src/app.ts", mode: "editable" }),
        expect.objectContaining({ path: relToSibling, mode: "read-only" })
      ]);
      expect(out.text()).toContain("read-only: /add-dir grants read access only");
    } finally {
      rmSync(sibling, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  });
});
