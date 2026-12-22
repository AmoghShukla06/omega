import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  agent,
  agentStep,
  createFrameworkBundle,
  defineWorkflow,
  frameworkBundleToFiles,
  outputStep,
} from "@omega/core";
import { describe, expect, it } from "vitest";
import {
  frameworkCommand,
  frameworkManifestPatternSegments,
  type FrameworkCommandIo,
} from "./framework-command.js";
import { isExpectedCliUserError } from "./telemetry/schema.js";

// Windows: `omega init` wrote `omega framework check .omega/framework/*/omega.framework.json --json` as the
// scaffold's `framework` script, and cmd.exe never expands the `*`. PATTERN is that argument as cmd.exe passes it:
// no shell expands it here either.
const PATTERN = ".omega/framework/*/omega.framework.json";

describe("framework check with a literal * or ? in the manifest path (Windows)", () => {
  it("checks the one manifest a literal * or ? matches", async () => {
    await inProject(async () => {
      await writeBundle("solo");

      const star = await runCheck([PATTERN, "--json"]);
      expect(star.code).toBe(0);
      expect(star.json).toMatchObject({
        action: "framework.check",
        manifestPath: path.join(".omega", "framework", "solo", "omega.framework.json"),
        result: { passed: true, errors: 0 },
      });

      const question = await runCheck([".omega/framework/s?l?/omega.framework.json", "--json"]);
      expect(question.code).toBe(0);
      expect(question.json.manifestPath).toBe(
        path.join(".omega", "framework", "solo", "omega.framework.json"),
      );
    });
  });

  it("fails with a named error, not a raw ENOENT, when a literal * matches no manifest", async () => {
    await inProject(async () => {
      // A stray file where a bundle folder would be matches the `*` but holds no manifest.
      await mkdir(path.join(".omega", "framework"), { recursive: true });
      await writeFile(path.join(".omega", "framework", "notes.txt"), "not a bundle\n", "utf8");

      const { error, stdout } = await rejectedCheck([PATTERN, "--json"]);

      expect(error).toBeInstanceOf(Error);
      expect(error).toMatchObject({
        name: "FrameworkManifestPatternError",
        pattern: PATTERN,
        matches: [],
      });
      expect(error).not.toHaveProperty("code");
      expect((error as Error).message).toContain(
        `Framework manifest file not found: nothing matches ${PATTERN}.`,
      );
      expect((error as Error).message).not.toContain("ENOENT");
      // A user's input error, so the CLI does not report it as a crash.
      expect(isExpectedCliUserError(error)).toBe(true);
      expect(stdout).toBe("");
    });
  });

  it("fails and lists every match when a literal * matches two manifests, never checking only the first", async () => {
    await inProject(async () => {
      await writeBundle("alpha");
      await writeBundle("beta");
      const alpha = path.join(".omega", "framework", "alpha", "omega.framework.json");
      const beta = path.join(".omega", "framework", "beta", "omega.framework.json");

      const { error, stdout } = await rejectedCheck([PATTERN, "--json"]);

      expect(error).toMatchObject({
        name: "FrameworkManifestPatternError",
        pattern: PATTERN,
        matches: [alpha, beta],
      });
      expect((error as Error).message).toContain(
        `Invalid argument: ${PATTERN} matches 2 framework manifests`,
      );
      expect((error as Error).message).toContain(`\n  ${alpha}\n  ${beta}`);
      expect(isExpectedCliUserError(error)).toBe(true);
      // Nothing was checked: no result for the first bundle on stdout.
      expect(stdout).toBe("");
    });
  });

  it("refuses several manifest paths (a POSIX shell's expansion of the old script) instead of checking only the first", async () => {
    await inProject(async () => {
      await writeBundle("alpha");
      await writeBundle("beta");
      const alpha = path.join(".omega", "framework", "alpha", "omega.framework.json");
      const beta = path.join(".omega", "framework", "beta", "omega.framework.json");

      const { error, stdout } = await rejectedCheck([alpha, beta, "--json"]);

      expect((error as Error).message).toBe(
        `Invalid argument: framework check reads one manifest and was given 2:\n  ${alpha}\n  ${beta}\nRun it once for each manifest.`,
      );
      expect(isExpectedCliUserError(error)).toBe(true);
      expect(stdout).toBe("");
    });
  });

  it("keeps a path without wildcards as it was: checked when it exists, the read's own ENOENT when it does not", async () => {
    await inProject(async () => {
      await writeBundle("concrete");
      const manifestPath = path.join(".omega", "framework", "concrete", "omega.framework.json");

      const checked = await runCheck([manifestPath, "--json"]);
      expect(checked.code).toBe(0);
      expect(checked.json).toMatchObject({ manifestPath, result: { passed: true } });

      const missing = await rejectedCheck([
        path.join(".omega", "framework", "absent", "omega.framework.json"),
        "--json",
      ]);
      expect(missing.error).toMatchObject({ code: "ENOENT" });
      expect(missing.error).not.toMatchObject({ name: "FrameworkManifestPatternError" });
    });
  });

  it.skipIf(process.platform === "win32")(
    "reads an existing path that holds a * as it is, without expanding it",
    async () => {
      await inProject(async () => {
        // A folder named `*` (allowed on POSIX) next to another bundle: expanding the path would match both.
        await writeBundle("*");
        await writeBundle("other");

        const checked = await runCheck([PATTERN, "--json"]);

        expect(checked.code).toBe(0);
        expect(checked.json).toMatchObject({ manifestPath: PATTERN, result: { passed: true } });
      });
    },
  );

  it("splits a pattern on / and \\ on Windows, and on / only elsewhere", () => {
    expect(frameworkManifestPatternSegments(PATTERN, "win32")).toEqual({
      root: "",
      segments: [".omega", "framework", "*", "omega.framework.json"],
    });
    expect(
      frameworkManifestPatternSegments(
        "C:\\Users\\dev\\app\\.omega\\framework\\*\\omega.framework.json",
        "win32",
      ),
    ).toEqual({
      root: "C:\\",
      segments: ["Users", "dev", "app", ".omega", "framework", "*", "omega.framework.json"],
    });
    expect(
      frameworkManifestPatternSegments(
        "C:/Users/dev/app/.omega/framework/*/omega.framework.json",
        "win32",
      ),
    ).toEqual({
      root: "C:/",
      segments: ["Users", "dev", "app", ".omega", "framework", "*", "omega.framework.json"],
    });
    expect(
      frameworkManifestPatternSegments(
        "/home/dev/app/.omega/framework/*/omega.framework.json",
        "linux",
      ),
    ).toEqual({
      root: "/",
      segments: ["home", "dev", "app", ".omega", "framework", "*", "omega.framework.json"],
    });
    expect(frameworkManifestPatternSegments("a\\b/*/omega.framework.json", "linux")).toEqual({
      root: "",
      segments: ["a\\b", "*", "omega.framework.json"],
    });
  });
});

/** Runs `body` with a new temporary project folder as the working directory, as `npm run framework` does. */
async function inProject(body: () => Promise<void>): Promise<void> {
  const tmp = await mkdtemp(path.join(tmpdir(), "omega-framework-wildcard-"));
  const cwd = process.cwd();
  try {
    process.chdir(tmp);
    await body();
  } finally {
    process.chdir(cwd);
    await rm(tmp, { recursive: true, force: true });
  }
}

/** A framework bundle at `.omega/framework/<folder>/`, where `omega init` writes one. */
async function writeBundle(folder: string): Promise<void> {
  const drafter = agent({
    id: "wildcard-drafter",
    name: "Wildcard Drafter",
    instructions: "Draft.",
    memory: false,
  });
  const reviewer = agent({
    id: "wildcard-reviewer",
    name: "Wildcard Reviewer",
    instructions: "Review.",
    memory: false,
  });
  const workflow = defineWorkflow({
    id: "wildcard-review-flow",
    name: "Wildcard Review Flow",
    steps: [
      agentStep("draft", drafter),
      agentStep("review", reviewer, { inputFrom: "nodes.draft.content" }),
      outputStep("final", { inputFrom: "nodes.review.content" }),
    ],
  });
  const bundle = createFrameworkBundle({
    id: "wildcard-bundle",
    name: "Wildcard Bundle",
    agents: [drafter, reviewer],
    workflows: [workflow],
    cases: [{ id: "smoke", input: "omega" }],
  });
  for (const file of frameworkBundleToFiles(bundle, { basePath: `.omega/framework/${folder}` })) {
    await mkdir(path.dirname(file.path), { recursive: true });
    await writeFile(file.path, `${JSON.stringify(file.content, null, 2)}\n`, "utf8");
  }
}

async function runCheck(args: string[]): Promise<{ readonly code: number; readonly json: any }> {
  const chunks: string[] = [];
  const code = await frameworkCommand(["check", ...args], outputTo(chunks));
  return { code, json: JSON.parse(chunks.join("")) };
}

async function rejectedCheck(
  args: string[],
): Promise<{ readonly error: unknown; readonly stdout: string }> {
  const chunks: string[] = [];
  const error = await frameworkCommand(["check", ...args], outputTo(chunks)).then(
    (code) =>
      new Error(`framework check resolved with exit code ${code}; a rejection was expected`),
    (caught: unknown) => caught,
  );
  return { error, stdout: chunks.join("") };
}

function outputTo(chunks: string[]): FrameworkCommandIo {
  return {
    stdout: {
      write(chunk: string): void {
        chunks.push(chunk);
      },
    },
  };
}
