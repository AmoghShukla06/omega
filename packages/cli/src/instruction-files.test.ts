import fs, { existsSync, mkdirSync, mkdtempSync, openSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("node:fs", async (actual) => {
  const fs = await actual<typeof import("node:fs")>();
  return { ...fs, existsSync: vi.fn(fs.existsSync), openSync: vi.fn(fs.openSync) };
});
import { loadInstructionFiles } from "./instruction-files.js";

describe("loadInstructionFiles", () => {
  let sandbox: string;
  let workspaceRoot: string;
  let homeDir: string;

  beforeEach(() => {
    sandbox = mkdtempSync(path.join(tmpdir(), "omega-layers-"));
    workspaceRoot = path.join(sandbox, "workspace");
    homeDir = path.join(sandbox, "home", ".omega");
    mkdirSync(workspaceRoot);
    mkdirSync(homeDir, { recursive: true });
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(sandbox, { recursive: true, force: true });
  });

  function put(file: string, text: string, root = workspaceRoot) {
    const target = path.join(root, file);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, text);
  }
  function load(options: Partial<Parameters<typeof loadInstructionFiles>[0]> = {}) {
    return loadInstructionFiles({ workspaceRoot, homeDir, cwd: workspaceRoot, trusted: true,
      maxFileChars: 8_000, maxTotalChars: 24_000, ...options });
  }

  it("orders user, git project, ancestor folders and local; chooses one file per folder", () => {
    mkdirSync(path.join(workspaceRoot, ".git"));
    put("AGENTS.md", "user", homeDir);
    put("AGENTS.md", "shadowed");
    put("AGENTS.override.md", "project");
    put("src/AGENTS.md", "src");
    put("src/app/AGENTS.md", "shadowed");
    put("src/app/AGENTS.override.md", "app");
    put("src/sibling/AGENTS.md", "sibling");
    put("AGENTS.local.md", "local");
    const { sources } = load({ cwd: path.join(workspaceRoot, "src/app") });
    expect(sources.filter(s => s.included).map(s => [s.layer, s.content])).toEqual([
      ["user", "user"], ["project", "project"], ["folder src", "src"], ["folder src/app", "app"], ["local", "local"]
    ]);
  });

  it("treats the workspace root as the project top when the git marker is above it", () => {
    mkdirSync(path.join(sandbox, ".git"));
    put("AGENTS.md", "above marker", sandbox);
    put("AGENTS.local.md", "above local", sandbox);
    put("AGENTS.md", "inside marker");
    put("CLAUDE.md", "inside claude");
    put("AGENTS.local.md", "inside local");
    const { sources } = load();
    expect(sources.filter(s => s.included).map(s => [s.layer, s.path, s.content])).toEqual([
      ["project", "AGENTS.md", "inside marker"], ["project", "CLAUDE.md", "inside claude"], ["local", "AGENTS.local.md", "inside local"]
    ]);
    expect(JSON.stringify(sources)).not.toContain("above");
  });

  it("falls back when the override link has no target", () => {
    put("AGENTS.md", "fallback");
    symlinkSync("missing.md", path.join(workspaceRoot, "AGENTS.override.md"));
    expect(load().sources[0]?.content).toBe("fallback");
  });

  it("loads AGENTS.md and every root compatibility file in order, and no compatibility file in subfolders", () => {
    put("AGENTS.md", "agents");
    put("CLAUDE.md", "claude");
    put("GEMINI.md", "gemini");
    put(".omega/team-policy.md", "policy");
    put("app/CLAUDE.md", "not a folder instruction");
    const { sources } = load({ cwd: path.join(workspaceRoot, "app") });
    expect(sources.filter(s => s.included).map(s => [s.layer, s.path, s.content])).toEqual([
      ["project", "AGENTS.md", "agents"], ["project", "CLAUDE.md", "claude"], ["project", "GEMINI.md", "gemini"],
      ["project", ".omega/team-policy.md", "policy"]
    ]);
  });

  it("does not let an empty AGENTS.md hide a non-empty CLAUDE.md", () => {
    put("AGENTS.md", " \n\n");
    put("CLAUDE.md", "claude");
    expect(load().sources.filter(s => s.included).map(s => [s.path, s.content])).toEqual([["CLAUDE.md", "claude"]]);
  });

  it("retains user instructions but withholds project, folder, local and rules when untrusted", () => {
    put("AGENTS.md", "user text", homeDir);
    put("AGENTS.md", "withheld project");
    put("app/AGENTS.md", "withheld folder");
    put("AGENTS.local.md", "withheld local");
    put(".omega/rules/all.md", "withheld rule");
    const result = load({ trusted: false, cwd: path.join(workspaceRoot, "app") });
    expect(result.sources.filter(s => s.included).map(s => s.content)).toEqual(["user text"]);
    for (const layer of ["project", "folder app", "local", "rule all.md"]) {
      expect(result.sources.find(s => s.layer === layer)).toMatchObject({ included: false, omittedReason: "not trusted" });
    }
    expect(result.rulesFor(["app/a.ts"])).toEqual([]);
    expect(JSON.stringify(result.sources)).not.toContain("withheld");
  });

  it("replaces standalone import lines relative to their file and charges the expanded text once", () => {
    put("AGENTS.md", "before @literal.md\n@docs/a.md\nafter");
    put("docs/a.md", "a\n@b.md");
    put("docs/b.md", "b");
    put("AGENTS.local.md", "local");
    const expanded = "before @literal.md\na\nb\nafter";
    const { sources } = load({ maxTotalChars: expanded.length + 5 });
    expect(sources.find(s => s.layer === "project")).toMatchObject({ content: expanded, included: true });
    expect(sources.find(s => s.layer === "import docs/a.md (from AGENTS.md)")).toBeDefined();
    expect(sources.find(s => s.layer === "local")).toMatchObject({ content: "local", included: true });
  });

  it("keeps fenced @ lines and @ lines without a target verbatim", () => {
    const text = [
      "Example:", "```python", "@dataclass", "class Point: ...", "@notes.md", "```",
      "~~~", "@notes.md", "~~~", "@alice owns releases", "end"
    ].join("\n");
    put("AGENTS.md", text);
    put("dataclass", "INLINED_DATACLASS");
    put("notes.md", "INLINED_NOTES");
    const { sources } = load();
    expect(sources.find(s => s.layer === "project")).toMatchObject({ content: text, included: true });
    expect(sources.filter(s => s.layer.startsWith("import "))).toEqual([]);
    expect(JSON.stringify(sources)).not.toContain("INLINED_");
  });

  it("refuses dotenv, .git and .omega imports with a receipt and opens none of them", () => {
    put(".env", "SYNTHETIC_DOTENV=marker-one");
    put("config/.env.local", "SYNTHETIC_DOTENV_LOCAL=marker-two");
    put(".git/config", "[core]\n\tSYNTHETIC_GIT_MARKER = 1");
    put(".omega/private.md", "SYNTHETIC_OMEGA_MARKER");
    put("AGENTS.md", "start\n@.env\n@config/.env.local\n@.git/config\n@.omega/private.md\nend");
    vi.mocked(openSync).mockClear();
    const { sources } = load();
    for (const file of [".env", "config/.env.local", ".git/config", ".omega/private.md"]) {
      expect(sources.find(s => s.path === file)).toMatchObject({ included: false, omittedReason: "secret or internal file" });
    }
    expect(JSON.stringify(sources)).not.toContain("SYNTHETIC_");
    const opened = vi.mocked(openSync).mock.calls.map(([file]) => String(file));
    expect(opened.filter(file => /\.env|\.git|\.omega/.test(file))).toEqual([]);
  });

  it("refuses an import from a folder named as a variant of .env, and not from a template's", () => {
    put(".env.local/notes.md", "SYNTHETIC_VARIANT_MARKER");
    put(".env.example/notes.md", "TEMPLATE_NOTES");
    put("AGENTS.md", "start\n@.env.local/notes.md\n@.env.example/notes.md\nend");
    const { sources } = load();
    expect(sources.find(s => s.path === ".env.local/notes.md")).toMatchObject({ included: false, omittedReason: "secret or internal file" });
    expect(JSON.stringify(sources)).not.toContain("SYNTHETIC_");
    expect(JSON.stringify(sources)).toContain("TEMPLATE_NOTES");
  });

  it("loads the files when HOME is a relative path", () => {
    vi.stubEnv("HOME", "relative/home");
    put("notes.md", "RELATIVE_HOME_NOTES");
    put("AGENTS.md", "@notes.md");
    expect(JSON.stringify(load().sources)).toContain("RELATIVE_HOME_NOTES");
  });

  it("refuses an import that is not a .md, .mdc or .txt file and keeps its line", () => {
    put("package.json", "{\"SYNTHETIC_JSON_MARKER\": 1}");
    put("AGENTS.md", "start\n@package.json\nend");
    const { sources } = load();
    expect(sources.find(s => s.layer === "project")?.content).toBe("start\n@package.json\nend");
    expect(sources.find(s => s.path === "package.json")).toMatchObject({ included: false, omittedReason: "not an instruction file" });
    expect(JSON.stringify(sources)).not.toContain("SYNTHETIC_");
  });

  it("imports a partly included file again in a later layer while total budget is left", () => {
    put("AGENTS.md", "@shared.md");
    put("shared.md", "0123456789ABCDEFGHIJ");
    put("AGENTS.local.md", "@shared.md");
    const { sources } = load({ maxFileChars: 10, maxTotalChars: 100 });
    expect(sources.find(s => s.layer === "project")).toMatchObject({ content: "0123456789", truncated: true });
    expect(sources.find(s => s.layer === "local")).toMatchObject({ content: "0123456789", included: true });
    expect(sources.some(s => s.omittedReason === "already imported")).toBe(false);
  });

  it.skipIf(process.platform === "win32")("escapes control characters in rule names and paths", () => {
    put(".omega/rules/a\u001b[2Jb\u009bc\u007f.md", "rule body");
    const [rule] = load().rulesFor([]);
    expect(rule).toMatchObject({ layer: "rule a\\x1b[2Jb\\x9bc\\x7f.md", path: ".omega/rules/a\\x1b[2Jb\\x9bc\\x7f.md", content: "rule body" });
  });

  it("parses fences as Markdown does: an inline code span opens none, and a closing line holds only the marker", () => {
    put("notes.md", "NOTES_MARKER");
    put("AGENTS.md", "```example```\n@notes.md\n~~~~\n@notes.md\n~~~~\u00a0\n@notes.md\n~~~~\nend");
    const content = load().sources.find(s => s.layer === "project")?.content;
    expect(content).toBe("```example```\nNOTES_MARKER\n~~~~\n@notes.md\n~~~~\u00a0\n@notes.md\n~~~~\nend");
  });

  it("keeps an @ line that points outside the workspace as text, with its receipt", () => {
    put("AGENTS.md", "start\n@../missing-outside.md\nend");
    const { sources } = load();
    expect(sources.find(s => s.layer === "project")?.content).toBe("start\n@../missing-outside.md\nend");
    expect(sources).toEqual(expect.arrayContaining([expect.objectContaining({ included: false, omittedReason: "outside the workspace" })]));
  });

  it("refuses imports from the paths chat file tools protect, such as secrets/", () => {
    put("secrets/service-token.txt", "SYNTHETIC_TOKEN_MARKER");
    put(".ssh/notes.md", "SYNTHETIC_SSH_MARKER");
    put("AGENTS.md", "@secrets/service-token.txt\n@.ssh/notes.md");
    const { sources } = load();
    for (const file of ["secrets/service-token.txt", ".ssh/notes.md"]) {
      expect(sources.find(s => s.path === file)).toMatchObject({ included: false, omittedReason: "secret or internal file" });
    }
    expect(JSON.stringify(sources)).not.toContain("SYNTHETIC_");
  });

  it("refuses a discovered rule or root file that is a link to a secret file", () => {
    put(".env", "SYNTHETIC_DOTENV=linked-marker");
    put("config/settings.json", "{\"SYNTHETIC_JSON\": true}");
    mkdirSync(path.join(workspaceRoot, ".omega/rules"), { recursive: true });
    symlinkSync("../../.env", path.join(workspaceRoot, ".omega/rules/review.md"));
    symlinkSync("../../config/settings.json", path.join(workspaceRoot, ".omega/rules/settings.md"));
    symlinkSync(".env", path.join(workspaceRoot, "CLAUDE.md"));
    const result = load();
    const rules = result.rulesFor([]);
    expect(rules.find(s => s.path === ".omega/rules/review.md")).toMatchObject({ included: false, omittedReason: "secret or internal file" });
    expect(rules.find(s => s.path === ".omega/rules/settings.md")).toMatchObject({ included: false, omittedReason: "not an instruction file" });
    expect(result.sources.find(s => s.path === "CLAUDE.md")).toMatchObject({ included: false, omittedReason: "secret or internal file" });
    expect(JSON.stringify([rules, result.sources])).not.toContain("SYNTHETIC_");
  });

  it("does not mark a file imported when a nested import inside it was skipped for budget", () => {
    put("AGENTS.md", "123456\n@middle.md");
    put("middle.md", "abcd\n@leaf.md");
    put("leaf.md", "LEAF");
    put("AGENTS.local.md", "@middle.md");
    const { sources } = load({ maxFileChars: 12, maxTotalChars: 100 });
    expect(sources.find(s => s.layer === "local")).toMatchObject({ content: "abcd\nLEAF", included: true });
  });

  it("allows four import edges, not five", () => {
    put("AGENTS.md", "@1.md");
    for (let i = 1; i <= 4; i++) put(`${i}.md`, `level ${i}\n@${i + 1}.md`);
    put("5.md", "unreachable content");
    const { sources } = load();
    expect(sources.find(s => s.layer === "project")?.content).toContain("level 4");
    expect(sources).toEqual(expect.arrayContaining([expect.objectContaining({ included: false, omittedReason: "imports deeper than 4 levels" })]));
    expect(JSON.stringify(sources)).not.toContain("unreachable content");
  });

  it("detects an import cycle and deduplicates aliases by real path", () => {
    put("AGENTS.md", "root marker\n@a.md\n@alias.md");
    put("a.md", "child marker\n@AGENTS.md");
    symlinkSync("a.md", path.join(workspaceRoot, "alias.md"));
    const { sources } = load();
    const text = sources.find(s => s.layer === "project")?.content ?? "";
    expect(text.match(/root marker/g)).toHaveLength(1);
    expect(text.match(/child marker/g)).toHaveLength(1);
    expect(sources.filter(s => !s.included && s.omittedReason === "already imported")).toHaveLength(2);
  });

  it("keeps both parent-relative imports and directory symlinks inside the workspace boundary", () => {
    put("workspace-neighbor/note.md", "outside marker", sandbox);
    symlinkSync(path.join(sandbox, "workspace-neighbor"), path.join(workspaceRoot, "linked"), "dir");
    put("AGENTS.md", "base\n@../workspace-neighbor/note.md\n@linked/note.md");
    const { sources } = load();
    expect(sources.filter(s => !s.included && s.omittedReason === "outside the workspace")).toHaveLength(2);
    expect(JSON.stringify(sources)).not.toContain("outside marker");
  });

  it("does not extend the user-file exception to its imports", () => {
    put("AGENTS.md", "user text\n@neighbor.md", homeDir);
    put("neighbor.md", "outside marker", homeDir);
    const { sources } = load();
    expect(sources.find(s => s.layer === "user")?.content).toContain("user text");
    expect(sources.some(s => !s.included && s.omittedReason === "outside the workspace")).toBe(true);
    expect(JSON.stringify(sources)).not.toContain("outside marker");
  });

  it("follows a configured home directory alias, but not a redirected AGENTS.md leaf", () => {
    const alias = path.join(sandbox, "alias");
    symlinkSync(homeDir, alias, "dir");
    put("AGENTS.md", "own file", homeDir);
    expect(load({ homeDir: alias }).sources[0]?.content).toBe("own file");
    rmSync(path.join(homeDir, "AGENTS.md"));
    put("other.md", "other file", homeDir);
    symlinkSync("other.md", path.join(homeDir, "AGENTS.md"));
    expect(load({ homeDir: alias }).sources[0]).toMatchObject({ included: false, omittedReason: "outside the workspace" });
  });

  it("charges previously imported top-level files only at the import site", () => {
    put("AGENTS.md", "@AGENTS.local.md");
    put("AGENTS.local.md", "local");
    expect(load().sources.map(s => [s.layer, s.content, s.omittedReason])).toEqual([
      ["project", "local", undefined], ["import AGENTS.local.md (from AGENTS.md)", undefined, undefined],
      ["local", undefined, "already imported"]
    ]);
  });

  it("recognizes directives before trimming the first rule body line", () => {
    put(".omega/rules/sample.md", '---\npaths: ["*.ts"]\n---\n    @../../docs/example.md\n@../../docs/actual.txt');
    put("docs/actual.txt", "actual");
    put("docs/example.md", "EXAMPLE_MARKER");
    const rules = load().rulesFor(["a.ts"]);
    expect(rules[0]?.content).toBe("@../../docs/example.md\nactual");
    expect(rules.filter(s => s.layer.startsWith("import "))).toHaveLength(1);
  });

  it("receipts an outside rules directory without listing its files", () => {
    put("elsewhere/file.md", "elsewhere", sandbox);
    mkdirSync(path.join(workspaceRoot, ".omega"));
    symlinkSync(path.join(sandbox, "elsewhere"), path.join(workspaceRoot, ".omega/rules"), "dir");
    expect(load().rulesFor([])).toEqual([{ path: ".omega/rules", layer: "rule .omega/rules", included: false, chars: 0, omittedReason: "outside the workspace" }]);
  });

  it.runIf(process.platform === "linux")("loads files and rules on Linux without procfs", () => {
    put("AGENTS.md", "project");
    put(".omega/rules/all.md", "rule");
    vi.mocked(existsSync).withImplementation(p => p !== "/proc/self/fd" && fs.existsSync(p), () => {
      const result = load();
      expect(result.sources[0]?.content).toBe("project");
      expect(result.rulesFor([])[0]?.content).toBe("rule");
    });
  });

  it("matches repeated wildcard runs and separated wildcard segments", () => {
    const header = (g: string) => `---\npaths: ${JSON.stringify([g])}\n---\nselected`;
    put(".omega/rules/mixed.md", header("src/*/pkg/**/*.{js,ts}"));
    put(".omega/rules/ambiguous.md", header("*a".repeat(20)));
    expect(load().rulesFor(["src/a/pkg/test.ts", "a".repeat(20)]).map(s => s.path)).toEqual([".omega/rules/ambiguous.md", ".omega/rules/mixed.md"]);
    expect(load().rulesFor(["a".repeat(19)])).toEqual([]);
    put(".omega/rules/brace.md", header("**/*-*.{ts,js}"));
    expect(load().rulesFor(["src/my-file.ts"]).map(s => s.path)).toEqual([".omega/rules/brace.md"]);
  });

  it("scopes a Cursor rule by its globs, honours alwaysApply and strips the frontmatter", () => {
    put(".cursor/rules/db.mdc", "---\ndescription: Database conventions\nglobs: migrations/**\nalwaysApply: false\n---\nDB_RULE");
    put(".cursor/rules/style.mdc", "---\ndescription: Style\nglobs:\nalwaysApply: true\n---\nSTYLE_RULE");
    put(".cursor/rules/web.mdc", "---\nglobs: src/**/*.ts, \"src/**/*.tsx\"\n---\nWEB_RULE");
    put(".cursor/rules/manual.mdc", "---\ndescription: Attach on request\nalwaysApply: false\n---\nMANUAL_RULE");
    const result = load();
    const applied = (paths: string[]) => result.rulesFor(paths).map(s => [s.layer, s.content]);
    expect(applied([])).toEqual([["rule style.mdc", "STYLE_RULE"]]);
    expect(applied(["src/app.sql"])).toEqual([["rule style.mdc", "STYLE_RULE"]]);
    expect(applied(["migrations/001_init.sql"])).toEqual([["rule db.mdc (paths: migrations/**)", "DB_RULE"], ["rule style.mdc", "STYLE_RULE"]]);
    expect(applied(["src/view.tsx"])).toEqual([["rule style.mdc", "STYLE_RULE"], ["rule web.mdc (paths: src/**/*.ts, src/**/*.tsx)", "WEB_RULE"]]);
    expect(JSON.stringify(result.rulesFor(["migrations/a.sql", "src/a.ts"]))).not.toMatch(/alwaysApply|description:|globs:|MANUAL_RULE/);
  });

  it("reads Cursor frontmatter with a BOM, comments, brace globs and block lists, and keeps plain Markdown rules whole", () => {
    put(".cursor/rules/bom.mdc", "\ufeff---\nglobs: migrations/**\n---\nBOM_RULE");
    put(".cursor/rules/manual.mdc", "---\ndescription: Attach on request\nalwaysApply: false # attach by hand\n---\nMANUAL_RULE");
    put(".cursor/rules/brace.mdc", "---\nglobs: \"src/**/*.{ts,tsx}\"\nalwaysApply: false\n---\nBRACE_RULE");
    put(".cursor/rules/list.mdc", "---\nglobs:\n  - docs/**\n  # documentation pages\n  - guides/**\n---\nLIST_RULE");
    put(".cursor/rules/plain.md", "---\nUse tabs for indentation.\n---\nOther instructions.");
    const result = load();
    const applied = (paths: string[]) => result.rulesFor(paths).map(s => s.content);
    expect(applied([])).toEqual(["---\nUse tabs for indentation.\n---\nOther instructions."]);
    expect(applied(["migrations/1.sql"])).toEqual(["BOM_RULE", "---\nUse tabs for indentation.\n---\nOther instructions."]);
    expect(applied(["src/app.tsx"])).toEqual(["BRACE_RULE", "---\nUse tabs for indentation.\n---\nOther instructions."]);
    expect(applied(["guides/start.md"])).toEqual(["LIST_RULE", "---\nUse tabs for indentation.\n---\nOther instructions."]);
  });

  it("selects unscoped and matching rules without treating * as a directory separator", () => {
    put(".omega/rules/ts.md", '---\npaths: ["src/**/*.ts", "types/*.d.ts"]\n---\nTypeScript rule');
    put(".omega/rules/all.md", "always");
    put(".cursor/rules/legacy.mdc", "cursor mdc");
    put(".cursor/rules/also.md", "cursor md");
    put(".omega/rules/ignored.txt", "wrong extension");
    const result = load();
    const names = (paths: string[]) => result.rulesFor(paths).map(s => path.basename(s.path ?? "")).sort();
    const always = ["all.md", "also.md", "legacy.mdc"];
    expect(names([])).toEqual(always);
    expect(names(["src/a.js", "types/nested/foo.d.ts", "lib/src/foo.ts"])).toEqual(always);
    for (const file of ["src/a.ts", "src/a/b/c.ts", "types/foo.d.ts"]) {
      expect(names([file])).toEqual([...always, "ts.md"]);
    }
  });

  it("refuses an import, root file or rule whose target has another hard link, with a receipt", () => {
    put(".env", "SYNTHETIC_HARDLINK_DOTENV_NOTE");
    put("outside.md", "SYNTHETIC_HARDLINK_OUTSIDE_NOTE", sandbox);
    fs.linkSync(path.join(workspaceRoot, ".env"), path.join(workspaceRoot, "notes.md"));
    fs.linkSync(path.join(sandbox, "outside.md"), path.join(workspaceRoot, "CLAUDE.md"));
    mkdirSync(path.join(workspaceRoot, ".omega/rules"), { recursive: true });
    fs.linkSync(path.join(sandbox, "outside.md"), path.join(workspaceRoot, ".omega/rules/linked.md"));
    put("AGENTS.md", "ROOT_NOTE\n@notes.md");
    const result = load();
    const rules = result.rulesFor([]);
    expect(result.sources.find(s => s.path === "AGENTS.md")?.content).toBe("ROOT_NOTE\n@notes.md");
    for (const file of ["notes.md", "CLAUDE.md"]) {
      expect(result.sources.find(s => s.path === file)).toMatchObject({ included: false, chars: 0, omittedReason: "hard-linked file" });
    }
    expect(rules.find(s => s.path === ".omega/rules/linked.md")).toMatchObject({ included: false, chars: 0, omittedReason: "hard-linked file" });
    expect(JSON.stringify([rules, result.sources])).not.toContain("SYNTHETIC_");
  });

  it("refuses imports and rules from the home credential stores chat file tools deny", () => {
    vi.stubEnv("HOME", workspaceRoot);
    try {
      put(".aws/notes.md", "SYNTHETIC_AWS_STORE_NOTE");
      put(".config/gh/notes.md", "SYNTHETIC_GH_STORE_NOTE");
      put(".kube/notes.md", "SYNTHETIC_KUBE_STORE_NOTE");
      mkdirSync(path.join(workspaceRoot, ".omega/rules"), { recursive: true });
      symlinkSync("../../.kube/notes.md", path.join(workspaceRoot, ".omega/rules/kube.md"));
      put("AGENTS.md", "ROOT_NOTE\n@.aws/notes.md\n@.config/gh/notes.md");
      const result = load();
      const rules = result.rulesFor([]);
      expect(result.sources.find(s => s.path === "AGENTS.md")?.content).toBe("ROOT_NOTE\n@.aws/notes.md\n@.config/gh/notes.md");
      for (const file of [".aws/notes.md", ".config/gh/notes.md"]) {
        expect(result.sources.find(s => s.path === file)).toMatchObject({ included: false, omittedReason: "secret or internal file" });
      }
      expect(rules.find(s => s.path === ".omega/rules/kube.md")).toMatchObject({ included: false, omittedReason: "secret or internal file" });
      expect(JSON.stringify([rules, result.sources])).not.toContain("SYNTHETIC_");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("escapes bidi, zero-width and line-separator characters in displayed names", () => {
    const hidden = /[\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/;
    put(".omega/rules/r\u202egnp.md", "RULE_NOTE");
    put(".omega/rules/a\u2028b\u2066.md", "RULE_NOTE");
    const reduced = load({ trusted: false });
    expect(reduced.sources.map(s => s.path)).toEqual(expect.arrayContaining([
      ".omega/rules/r\\u202egnp.md", ".omega/rules/a\\u2028b\\u2066.md"
    ]));
    put("no\u200btes.md", "IMPORTED_NOTE");
    put("AGENTS.md", "@no\u200btes.md");
    const trusted = load();
    const imported = trusted.sources.find(s => s.path === "no\\u200btes.md");
    expect(imported).toMatchObject({ included: true, layer: "import no\\u200btes.md (from AGENTS.md)" });
    for (const source of [...reduced.sources, ...trusted.sources, ...trusted.rulesFor([])]) {
      expect(source.path).not.toMatch(hidden);
      expect(source.layer).not.toMatch(hidden);
    }
  });
});
