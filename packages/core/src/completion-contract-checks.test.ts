import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { claimedFileReferences } from "./completion-claimed-files.js";
import {
  RuntimeCompletionContract,
  completionContractContinuationMessage,
  normalizeCompletionContract
} from "./runtime-completion-contract.js";
import { createSandbox } from "./sandbox.js";
import type { Sandbox } from "./types.js";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "omega-completion-checks-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function put(path: string, content = "x"): void {
  const full = join(root, path);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, content);
}

function gate(
  contract: Parameters<typeof normalizeCompletionContract>[0],
  sandbox?: Sandbox,
  checkBudgetMs?: number
): RuntimeCompletionContract {
  return new RuntimeCompletionContract(
    normalizeCompletionContract(contract),
    sandbox ?? createSandbox({ mode: "local", root }),
    checkBudgetMs
  );
}

/** `local` as a remote sandbox that lists names only (no `listEntries`), like the managed runtime sandbox. */
function namesOnly(local: Sandbox, listFiles: (path: string) => Promise<string[]> = (path) => local.listFiles(path)): Sandbox {
  return {
    mode: "remote",
    run: (command) => local.run(command),
    readFile: (path) => local.readFile(path),
    writeFile: (path, content) => local.writeFile(path, content),
    listFiles
  };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("claimedFileReferences: which strings in an answer are file references", () => {
  it("reads relative paths with an extension from inline code, normalised and without duplicates", () => {
    expect(claimedFileReferences(
      "Wrote `memo.docx`, `output/memo.docx` and `./output/annex.pdf`; see `memo.docx` again.",
      []
    )).toEqual(["memo.docx", "output/memo.docx", "output/annex.pdf"]);
  });

  it("ignores URLs, e-mail, absolute and home paths, .., dotfiles, versions, commands and fenced blocks", () => {
    const text = [
      "`https://example.com/a.md` `a@b.com` `/etc/hosts.txt` `~/notes.md` `../up.md`",
      "`.env` `v1.2` `3.5` `python3 scripts/read_doc.py memo.docx`",
      "```bash",
      "cat `inside.md` > output/fenced.md",
      "```"
    ].join("\n");
    expect(claimedFileReferences(text, ["output"])).toEqual([]);
  });

  it("reads bare prose paths only under a declared output folder", () => {
    const text = "Saved to output/memo.docx. Read docs/guide.md and https://example.com/output/x.docx.";
    expect(claimedFileReferences(text, ["output"])).toEqual(["output/memo.docx"]);
    expect(claimedFileReferences(text, [])).toEqual([]);
  });
});

describe("claimedFileReferences: code, package, provider and domain notation is not a file", () => {
  const notation = [
    // member access and API calls
    "`console.log`", "`JSON.parse`", "`JSON.stringify`", "`Object.keys`", "`Promise.all`", "`Math.max`",
    "`RunOutput.metadata`", "`OmegaRuntimeRunOptions.completionContract`", "`result.status`", "`os.path.join`",
    "`os.environ`", "`sys.argv`", "`np.array`", "`pd.read_csv`", "`df.to_csv`", "`torch.nn`", "`tf.keras`",
    "`requests.get`", "`threading.Lock`", "`self.cfg`", "`self.db`", "`process.env`", "`module.exports`",
    "`window.location`", "`asyncio.run`", "`logging.info`", "`chat.completions.create`", "`client.messages.create`",
    "`anthropic.Anthropic`", "`openai.OpenAI`", "`genai.Client`", "`response.json()`",
    // HTTP body accessors
    "`request.json`", "`response.json`", "`req.json`", "`res.json`", "`resp.json`",
    // libraries named after their language
    "`Node.js`", "`Vue.js`", "`Next.js`", "`D3.js`", "`Three.js`", "`Express.js`",
    // domains, and links without their scheme
    "`example.com`", "`api.openai.com`", "`generativelanguage.googleapis.com`", "`huggingface.co`",
    "`example.com/report.pdf`", "`docs.anthropic.com/en/api/messages`",
    // model ids, versions, abbreviations and tool names
    "`gemini-2.5-flash`", "`gpt-4.1`", "`claude-opus-4.5`", "`text-embedding-3-large`", "`v1.2.3`", "`3.11`",
    "`e.g`", "`i.e`", "`a.m`", "`U.S`", "`No.5`", "`file_read`", "`web_search`", "`find_files`"
  ];

  it("reads genuine file names and any path with a folder, and none of the notation", () => {
    const named = [
      "memo.docx", "dpia-gap-analysis-memo.docx", "coverage-review.md", "analysis.xlsx", "deck.pptx", "report.pdf",
      "data.json", "results.csv", "notes.txt", "chart.png", "fix.py", "index.ts", "App.tsx", "Main.java", "README.md",
      "output/memo.docx", "scripts/validate.py", "src/app.js", "skills/docx/SKILL.md"
    ];
    const text = `Wrote ${named.map((name) => `\`${name}\``).join(" and ")}. The fix uses ${notation.join(", ")}.`;
    expect(claimedFileReferences(text, ["output"])).toEqual(named);
  });

  it("leaves log and lock files unchecked: they are not deliverables, and `log` is also a method", () => {
    expect(claimedFileReferences("See `server.log`, `yarn.lock`, `poetry.lock` and `.env`.", [])).toEqual([]);
  });

  it("reads a path under an output folder whose name has a dot, though a host name is not a folder", () => {
    const text = "Wrote `out.v2/memo.docx`; the template came from `templates.example.com/memo.docx`.";
    expect(claimedFileReferences(text, ["out.v2"])).toEqual(["out.v2/memo.docx"]);
    expect(claimedFileReferences("Saved to out.v2/memo.docx.", ["out.v2"])).toEqual(["out.v2/memo.docx"]);
  });
});

describe("normalizeCompletionContract", () => {
  it("normalises paths, folders and defaults", () => {
    const normalized = normalizeCompletionContract({ requiredOutputs: ["./output/", "output/*", "reports/q3.md", "notes.md"] });
    expect(normalized.requiredOutputs.map((pattern) => pattern.display)).toEqual(["output/*", "reports/q3.md", "notes.md"]);
    expect(normalized.outputFolders).toEqual(["output", "reports", "reports/q3.md", "notes.md"]);
    expect(normalized.checkClaimedFiles).toBe(true);
    expect(normalized.maxContinuations).toBe(1);
    expect(normalizeCompletionContract({}).requiredOutputs).toEqual([]);
  });

  it("refuses what it cannot check inside the sandbox", () => {
    for (const bad of ["", ".", "/abs.md", "~/home.md", "C:/win.md", "a\\b.md", "a/../b.md", "*/memo.md"]) {
      expect(() => normalizeCompletionContract({ requiredOutputs: [bad] })).toThrow(RangeError);
    }
    expect(() => normalizeCompletionContract({ maxContinuations: -1 })).toThrow(RangeError);
    expect(() => normalizeCompletionContract({ checkClaimedFiles: "yes" as unknown as boolean })).toThrow(RangeError);
  });
});

describe("RuntimeCompletionContract.evaluate against a real sandbox", () => {
  it("matches a glob in the last segment against regular, non-empty files", async () => {
    put("output/memo.md");
    put("output/empty.docx", "");
    const contract = gate({ requiredOutputs: ["output/*.docx"] });
    expect((await contract.evaluate()).missingOutputs).toEqual(["output/*.docx"]);
    put("output/memo.docx");
    expect((await contract.evaluate()).missingOutputs).toEqual([]);
  });

  it("treats a named folder as any file directly in it, and walks nested paths", async () => {
    put("output/drafts/a.md");
    const contract = gate({ requiredOutputs: ["output", "reports/2026/q3.md"] });
    expect((await contract.evaluate()).missingOutputs).toEqual(["output", "reports/2026/q3.md"]);
    put("output/a.md");
    put("reports/2026/q3.md");
    expect((await contract.evaluate()).missingOutputs).toEqual([]);
  });

  it("finds a bare claimed name anywhere in the tree, and flags it only after seeing the whole tree", async () => {
    put("documents/source.docx");
    const contract = gate({});
    const found = await contract.evaluate("I read `source.docx` and wrote `summary.pdf`.");
    expect(found.missingClaimedFiles).toEqual(["summary.pdf"]);

    // Past the search bound (200 directories) a bare name is unchecked, never missing.
    for (let index = 0; index < 205; index += 1) mkdirSync(join(root, `d${String(index).padStart(3, "0")}`));
    const bounded = await contract.evaluate("I wrote `summary.pdf`.");
    expect(bounded.missingClaimedFiles).toEqual([]);
    expect(bounded.uncheckedPaths).toEqual(["summary.pdf"]);
  });

  it("on a sandbox that lists names only, finds absence but never counts a listed name as a file", async () => {
    put("report.md");
    put("empty.md", "");
    put("output/a.md");
    mkdirSync(join(root, "drafts"));
    const evaluation = await gate(
      { requiredOutputs: ["report.md", "empty.md", "missing.md", "output", "drafts/"] },
      namesOnly(createSandbox({ mode: "local", root }))
    ).evaluate("Wrote `report.md` and `elsewhere.md`.");
    // Absent from a complete listing is missing; an empty folder holds no file.
    expect(evaluation.missingOutputs).toEqual(["missing.md", "drafts/*"]);
    expect(evaluation.missingClaimedFiles).toEqual([]);
    // A name without kind or size may be an empty file or a folder: unchecked, never present.
    expect(evaluation.uncheckedPaths).toEqual(["report.md", "empty.md", "output", "elsewhere.md"]);
  });

  it("accepts a shortened mention of a file elsewhere, but holds a deliverable path to its exact place", async () => {
    put("skills/docx/scripts/validate.py");
    put("drafts/output/memo.docx");
    put("output/notes.md");
    const evaluation = await gate({ requiredOutputs: ["output/"] }).evaluate(
      "Validated via `scripts/validate.py` and `validate.py`; the memo is `output/memo.docx`."
    );
    expect(evaluation.missingOutputs).toEqual([]);
    expect(evaluation.missingClaimedFiles).toEqual(["output/memo.docx"]);
  });

  it("does not list a missing required output again as a claimed file", async () => {
    const evaluation = await gate({ requiredOutputs: ["output/memo.docx"] }).evaluate("Saved output/memo.docx.");
    expect(evaluation.missingOutputs).toEqual(["output/memo.docx"]);
    expect(evaluation.missingClaimedFiles).toEqual([]);
  });
});

describe("a file counts only when the sandbox shows a non-empty regular file", () => {
  /** 2,100 non-empty files `f0000.md`..`f2099.md` at the root: more than one listing keeps. */
  function crowdRoot(): void {
    for (let index = 0; index < 2_100; index += 1) put(`f${String(index).padStart(4, "0")}.md`);
  }

  it("leaves a file past the listing's entry cap unchecked, never present or missing", async () => {
    crowdRoot();
    put("aa-full.md");
    put("zz-full.md");
    put("zz-empty.md", "");
    const evaluation = await gate({ requiredOutputs: ["aa-full.md", "zz-full.md", "zz-empty.md", "zz-absent.md"] }).evaluate();
    expect(evaluation.missingOutputs).toEqual([]);
    expect(evaluation.uncheckedPaths).toEqual(["zz-full.md", "zz-empty.md", "zz-absent.md"]);
  });

  it("leaves a file whose size the sandbox did not load unchecked (listEntries without a bound)", async () => {
    crowdRoot();
    put("zz-empty.md", "");
    const local = createSandbox({ mode: "local", root });
    const unbounded: Sandbox = {
      ...namesOnly(local),
      listEntries: (path, options) => local.listEntries!(path, options)
    };
    const evaluation = await gate({ requiredOutputs: ["f0001.md", "zz-empty.md", "zz-absent.md"] }, unbounded).evaluate();
    // Sizes are loaded for the lexical first 2,000 files only; past them an empty file cannot be told apart.
    expect(evaluation.missingOutputs).toEqual(["zz-absent.md"]);
    expect(evaluation.uncheckedPaths).toEqual(["zz-empty.md"]);
  });

  it("never counts a symlink, dangling, pointing outside, or at a file inside", async () => {
    const outside = mkdtempSync(join(tmpdir(), "omega-completion-outside-"));
    try {
      writeFileSync(join(outside, "secret.md"), "outside");
      put("real.md");
      symlinkSync(join(root, "nope.md"), join(root, "dangling.md"));
      symlinkSync(join(outside, "secret.md"), join(root, "external.md"));
      symlinkSync(join(root, "real.md"), join(root, "inner.md"));
      mkdirSync(join(root, "output"));
      symlinkSync(join(root, "real.md"), join(root, "output", "memo.docx"));
      symlinkSync(outside, join(root, "linked-out"));
      const contract = gate({ requiredOutputs: ["dangling.md", "external.md", "inner.md", "output/", "linked-out/secret.md"] });
      const receipt = await contract.receipt();
      expect(receipt.status).toBe("unchecked");
      expect(receipt.missingOutputs).toEqual([]);
      expect(receipt.uncheckedPaths).toEqual(["dangling.md", "external.md", "inner.md", "output/*", "linked-out/secret.md"]);

      // A regular file in a folder reached through a symlink counts as far as the sandbox itself lists that
      // folder, under its own confinement (the link above that leaves the root does not list).
      put("real/a.md");
      symlinkSync(join(root, "real"), join(root, "linked"));
      const linked = await gate({ requiredOutputs: ["linked/a.md", "linked/b.md"] }).evaluate();
      expect(linked.missingOutputs).toEqual(["linked/b.md"]);
      expect(linked.uncheckedPaths).toEqual([]);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe("every listing is bounded", () => {
  it("lists each directory with listEntriesBounded, within the entry cap and the check's deadline", async () => {
    put("output/memo.docx");
    put("documents/source.docx");
    const local = createSandbox({ mode: "local", root });
    const calls: { readonly method: string; readonly maxEntries?: number; readonly deadlineAtMs?: number }[] = [];
    const recording: Sandbox = {
      ...namesOnly(local, async (path) => {
        calls.push({ method: "listFiles" });
        return local.listFiles(path);
      }),
      listEntries: async (path, options) => {
        calls.push({ method: "listEntries" });
        return local.listEntries!(path, options);
      },
      listEntriesBounded: async (path, options) => {
        calls.push({ method: "listEntriesBounded", maxEntries: options.maxEntries, deadlineAtMs: options.deadlineAtMs });
        return local.listEntriesBounded!(path, options);
      }
    };
    const started = Date.now();
    await gate({ requiredOutputs: ["output/", "report.md"] }, recording, 1_000)
      .evaluate("Read `source.docx`, wrote `output/memo.docx` and `summary.pdf`.");
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) {
      expect(call.method).toBe("listEntriesBounded");
      expect(call.maxEntries).toBeLessThanOrEqual(2_000);
      expect(call.deadlineAtMs).toBeGreaterThan(started);
      expect(call.deadlineAtMs).toBeLessThanOrEqual(Date.now() + 1_000);
    }
  });

  it("answers a search that would pass the entry cap as unchecked", async () => {
    for (let index = 0; index < 2_100; index += 1) put(`d/f${String(index).padStart(4, "0")}.md`);
    const evaluation = await gate({}).evaluate("I wrote `summary.pdf`.");
    expect(evaluation.missingClaimedFiles).toEqual([]);
    expect(evaluation.uncheckedPaths).toEqual(["summary.pdf"]);
  });

  it("spends the check's budget on a slow sandbox, not the sandbox's time, and asks nothing after it", async () => {
    put("a/x.md");
    put("b/y.md");
    put("report.md");
    const local = createSandbox({ mode: "local", root });
    const listed: string[] = [];
    const slow = namesOnly(local, async (path) => {
      listed.push(path);
      if (path === "a") await delay(1_500);
      return local.listFiles(path);
    });
    const started = Date.now();
    const evaluation = await gate({ requiredOutputs: ["a/x.md", "b/y.md", "report.md", "missing.md"] }, slow, 300)
      .evaluate("Wrote `report.md` and `summary.pdf`.");
    expect(Date.now() - started).toBeLessThan(1_000);
    // The root, then the slow folder; once its budget is spent the check lists nothing more.
    expect(listed).toEqual([".", "a"]);
    // The root was listed in time, so an absent name there is still missing.
    expect(evaluation.missingOutputs).toEqual(["missing.md"]);
    expect(evaluation.missingClaimedFiles).toEqual([]);
    expect(evaluation.uncheckedPaths).toEqual(["a/x.md", "b/y.md", "report.md", "summary.pdf"]);
  });

  it("asks nothing more once the deadline timer fires, even while the clock reads a little short of the deadline", async () => {
    put("a/x.md");
    put("b/y.md");
    const local = createSandbox({ mode: "local", root });
    const listed: string[] = [];
    const realNow = Date.now.bind(Date);
    let lagMs = 0;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => realNow() - lagMs);
    try {
      const slow = namesOnly(local, async (path) => {
        listed.push(path);
        if (path === "a") {
          // Node fires a timer on the event loop's own millisecond clock, so the deadline timer can fire while
          // Date.now() still reads short of the deadline. Open that gap once the timer is set.
          setTimeout(() => { lagMs = 50; }, 0);
          await delay(1_500);
        }
        return local.listFiles(path);
      });
      const evaluation = await gate({ requiredOutputs: ["a/x.md", "b/y.md"] }, slow, 300).evaluate();
      expect(listed).toEqual([".", "a"]);
      expect(evaluation.uncheckedPaths).toEqual(["a/x.md", "b/y.md"]);
    } finally {
      clock.mockRestore();
    }
  });

  it("stops waiting for the sandbox when the run aborts", async () => {
    const local = createSandbox({ mode: "local", root });
    const slow = namesOnly(local, async (path) => {
      await delay(1_500);
      return local.listFiles(path);
    });
    const abort = new AbortController();
    setTimeout(() => abort.abort(), 50);
    const started = Date.now();
    const evaluation = await gate({ requiredOutputs: ["report.md"] }, slow).evaluate(undefined, abort.signal);
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(evaluation.uncheckedPaths).toEqual(["report.md"]);
  });
});

describe("completionContractContinuationMessage", () => {
  it("names what is missing, caps long lists, and allows correcting a mention", () => {
    const many = Array.from({ length: 12 }, (_, index) => `f${index}.md`);
    const message = completionContractContinuationMessage({ missingOutputs: many, missingClaimedFiles: [], uncheckedPaths: [] });
    expect(message).toContain("f0.md, f1.md");
    expect(message).toContain("f9.md and 2 more.");
    expect(message).not.toContain("f10.md");
    expect(message).not.toContain("instead of creating it");
    expect(completionContractContinuationMessage({ missingOutputs: [], missingClaimedFiles: ["a.pdf"], uncheckedPaths: [] }))
      .toContain("If you named a file only as a mention and did not write it, say so in your answer instead of creating it.");
  });
});
