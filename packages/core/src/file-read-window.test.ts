import { describe, expect, it } from "vitest";
import { FILE_READ_HARD_CHAR_CAP, windowFileContent } from "./file-read-window.js";
import { filterPathsByGlob, normalizeSearchGlob, ripgrepFileListArgs } from "./file-glob.js";
import { buildGrepArgs } from "./file-grep-args.js";
import { withFileMutationLock, inFlightFileMutationCount } from "./file-mutation-queue.js";

const bigFile = Array.from({ length: 60_000 }, (_, index) => `line ${index + 1} of the file`).join("\n");

describe("windowFileContent — paging a large file", () => {
  it("never cuts mid-line and says exactly how to continue", () => {
    const window = windowFileContent(bigFile, { maxChars: 400 });
    expect(window.truncated).toBe(true);
    expect(window.text.endsWith("\n")).toBe(false);
    // The last returned line is whole, not a fragment.
    const last = window.text.slice(window.text.lastIndexOf("\n") + 1);
    expect(last).toBe(`line ${window.endLine} of the file`);
    expect(window.nextOffset).toBe(window.endLine + 1);
    expect(window.notice).toContain(`Use offset=${window.endLine + 1} to continue.`);
    expect(window.totalLines).toBe(60_000);
  });

  it("reaches the far end of the file through offset — the 98% that used to be unreachable", () => {
    const window = windowFileContent(bigFile, { offset: 59_990, maxChars: 40_000 });
    expect(window.startLine).toBe(59_990);
    expect(window.endLine).toBe(60_000);
    expect(window.truncated).toBe(false);
    expect(window.nextOffset).toBeUndefined();
    expect(window.text.split("\n")).toHaveLength(11);
    // This fixture has no final newline, so none is invented.
    expect(window.text.endsWith("line 60000 of the file")).toBe(true);
  });

  it("clamps a caller-chosen maxChars instead of returning the whole file", () => {
    const window = windowFileContent(bigFile, { maxChars: 5_000_000 });
    expect(window.text.length).toBeLessThanOrEqual(FILE_READ_HARD_CHAR_CAP);
    expect(window.truncated).toBe(true);
  });

  it("numbers lines with their true source numbers, not window-relative ones", () => {
    const window = windowFileContent("a\nb\nc\nd\n", { offset: 3, maxChars: 1_000, lineNumbers: true });
    expect(window.text).toBe("3: c\n4: d\n");
  });

  it("gives a working shell fallback when one line is bigger than the whole window", () => {
    const window = windowFileContent(`${"x".repeat(5_000)}\nshort\n`, { maxChars: 100, path: "big.txt" });
    expect(window.truncated).toBe(true);
    expect(window.text).toHaveLength(100);
    expect(window.notice).toContain("sed -n '1p' 'big.txt'");
    expect(window.notice).toContain("cut -c101-5000");
  });

  it("reports an offset past the end instead of pretending the file is empty", () => {
    const window = windowFileContent("a\nb\n", { offset: 99, maxChars: 1_000 });
    expect(window.text).toBe("");
    expect(window.notice).toContain("past the end of the file (2 lines)");
  });

  it("honours a line limit and points at the next line", () => {
    const window = windowFileContent(bigFile, { limit: 5, maxChars: 100_000 });
    expect(window.endLine).toBe(5);
    expect(window.nextOffset).toBe(6);
    expect(window.notice).toContain("5-line limit");
  });
});

describe("file globs — path semantics, not basenames", () => {
  const tree = ["./a.ts", "./src/b.ts", "./src/deep/c.ts", "./src/deep/d.js", "./readme.md"];

  it("matches a recursive glob that `find -name` returned zero for", () => {
    expect(filterPathsByGlob(tree, "**/*.ts", ".")).toEqual(["./a.ts", "./src/b.ts", "./src/deep/c.ts"]);
  });

  it("treats a bare pattern as a basename at any depth, like ripgrep", () => {
    expect(normalizeSearchGlob("*.ts")).toBe("**/*.ts");
    expect(filterPathsByGlob(tree, "*.ts", ".")).toEqual(["./a.ts", "./src/b.ts", "./src/deep/c.ts"]);
  });

  it("anchors a pattern that contains a separator", () => {
    expect(filterPathsByGlob(tree, "src/**/*.ts", ".")).toEqual(["./src/b.ts", "./src/deep/c.ts"]);
    expect(filterPathsByGlob(tree, "src/*.ts", ".")).toEqual(["./src/b.ts"]);
    // leading `./` and trailing `/` on searchPath (and BSD find double slashes) still strip cleanly.
    expect(filterPathsByGlob(["./src/b.ts", "./src/deep/c.ts"], "deep/*.ts", "./src")).toEqual(["./src/deep/c.ts"]);
    expect(filterPathsByGlob(["src//b.ts", "src//deep/c.ts"], "deep/*.ts", "src/")).toEqual(["src//deep/c.ts"]);
  });

  it("excludes dotfiles and dot-directories unless includeHidden is set (ripgrep parity)", () => {
    const withHidden = ["./src/b.ts", "./.env", "./.hidden/secret.ts"];
    expect(filterPathsByGlob(withHidden, "*", ".")).toEqual(["./src/b.ts"]);
    expect(filterPathsByGlob(withHidden, "*", ".", { includeHidden: true })).toEqual(withHidden);
  });

  it("supports brace alternation", () => {
    expect(filterPathsByGlob(tree, "**/*.{js,md}", ".")).toEqual(["./src/deep/d.js", "./readme.md"]);
  });

  it("asks ripgrep for gitignore-aware listing by default and opts out explicitly", () => {
    expect(ripgrepFileListArgs("**/*.ts", "src")).toEqual(["--files", "--glob", "**/*.ts", "--", "src"]);
    expect(ripgrepFileListArgs("*.ts", ".", { includeIgnored: true, includeHidden: true })).toContain("--no-ignore");
    expect(ripgrepFileListArgs("*.ts", ".", { includeIgnored: true, includeHidden: true })).toContain("--hidden");
  });
});

describe("grep arguments", () => {
  it("passes glob, literal, context and a column cap to ripgrep", () => {
    const plan = buildGrepArgs({ pattern: "a.b(", path: "src", literal: true, glob: "*.ts", context: 2, ignoreCase: true });
    expect(plan.ripgrep).toContain("--fixed-strings");
    expect(plan.ripgrep).toContain("--ignore-case");
    expect(plan.ripgrep).toEqual(expect.arrayContaining(["--glob", "*.ts"]));
    expect(plan.ripgrep).toEqual(expect.arrayContaining(["--context", "2"]));
    expect(plan.ripgrep).toEqual(expect.arrayContaining(["--max-columns", "400"]));
    // The pattern is always the last flag value, never spliced into a shell string.
    expect(plan.ripgrep.slice(-4)).toEqual(["--regexp", "a.b(", "--", "src"]);
  });

  it("declares what the POSIX fallback could not honour rather than searching more weakly in silence", () => {
    const plan = buildGrepArgs({ pattern: "x", path: ".", glob: "src/**/*.ts" });
    expect(plan.posix).not.toContain("--include=src/**/*.ts");
    expect(plan.posixDropped.join(" ")).toContain("grep matches basenames only");
    expect(plan.posixDropped.join(" ")).toContain(".gitignore filtering");
  });

  it("runs the grep fallback in the extended dialect ripgrep uses, and fixed-string for literals", () => {
    expect(buildGrepArgs({ pattern: "a|b", path: "." }).posix).toContain("-E");
    const literal = buildGrepArgs({ pattern: "a|b", path: ".", literal: true }).posix;
    expect(literal).toContain("-F");
    expect(literal).not.toContain("-E");
    expect(buildGrepArgs({ pattern: "id=\\d+", path: "." }).posixDropped.join(" ")).toContain("Perl-style regex syntax");
    expect(buildGrepArgs({ pattern: "id=[0-9]+", path: "." }).posixDropped.join(" ")).not.toContain("Perl-style");
    expect(buildGrepArgs({ pattern: "\\d", path: ".", literal: true }).posixDropped.join(" ")).not.toContain("Perl-style");
  });

  it("selects file-name and count modes", () => {
    expect(buildGrepArgs({ pattern: "x", path: ".", mode: "files" }).ripgrep).toContain("--files-with-matches");
    expect(buildGrepArgs({ pattern: "x", path: ".", mode: "count" }).ripgrep).toContain("--count-matches");
  });
});

describe("file mutation lock", () => {
  it("serializes work on one key and keeps different keys parallel", async () => {
    const order: string[] = [];
    const slow = async (tag: string, delay: number) =>
      withFileMutationLock("same", async () => {
        await new Promise((resolve) => setTimeout(resolve, delay));
        order.push(tag);
      });
    await Promise.all([slow("first", 20), slow("second", 1)]);
    expect(order).toEqual(["first", "second"]);

    const parallel: string[] = [];
    await Promise.all([
      withFileMutationLock("a", async () => {
        await new Promise((resolve) => setTimeout(resolve, 15));
        parallel.push("a");
      }),
      withFileMutationLock("b", async () => {
        parallel.push("b");
      })
    ]);
    expect(parallel).toEqual(["b", "a"]);
  });

  it("does not poison the queue when one holder throws, and drains its bookkeeping", async () => {
    const failure = withFileMutationLock("poison", async () => {
      throw new Error("boom");
    });
    await expect(failure).rejects.toThrow("boom");
    await expect(withFileMutationLock("poison", async () => "fine")).resolves.toBe("fine");
    expect(inFlightFileMutationCount()).toBe(0);
  });
});
