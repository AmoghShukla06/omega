import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBaselineBashTools } from "./baseline-bash-tools.js";
import { allowedGrepOutput } from "./protected-search.js";
import { ProviderRegistry } from "./models.js";
import { createCorePersonalTools } from "./personal-tools.js";
import { OmegaRuntime } from "./runtime.js";
import { DockerSandbox, LocalSandbox, type LocalSandboxPolicy } from "./sandbox.js";
import { withSearchText, withoutSearchText } from "./sandbox-request.js";
import { ToolRegistry } from "./tools.js";
import type { JsonObject, ModelProvider, Sandbox, SandboxRunCommand } from "./types.js";

// Every case starts many real searches or git commands, which a busy machine runs slowly.
vi.setConfig({ testTimeout: 60_000 });

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-protected-search-"));
  dirs.push(dir);
  return dir;
}
function which(program: string): string | undefined {
  try {
    return execFileSync("which", [program], { encoding: "utf8" }).trim() || undefined;
  } catch {
    return undefined;
  }
}
const realRipgrep = which("rg");

/** A PATH with only the programs the search needs, and `rg` when given. */
function binDir(ripgrep?: string): string {
  const dir = tempDir();
  for (const program of ["bash", "sh", "find", "xargs", "grep", "head", "cat"]) {
    const found = which(program);
    if (found !== undefined) symlinkSync(found, path.join(dir, program));
  }
  if (ripgrep !== undefined) symlinkSync(ripgrep, path.join(dir, "rg"));
  return dir;
}

/** Files hold `NEEDLE <own path>`, so a shown line says which file it came from. */
function workspace(): { root: string; files: string[] } {
  const root = tempDir();
  const files = [
    ".env",
    ".ssh/id",
    "secrets/deep/key.txt",
    "vault/real.txt",
    ".omega/state.json", // protected
    ".env.example",
    "a.txt",
    "docs/secrets.md",
    "src/secrets/x.ts",
    "src/.env",
    "src/app.ts",
    ".github/ci.yml",
    "-dash/x.txt",
    "odd [name]*/f.txt",
  ];
  for (const file of files) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), `first\nNEEDLE ${file}\nlast {}\n`);
  }
  symlinkSync("vault/real.txt", path.join(root, "vault-link"));
  symlinkSync(".env", path.join(root, "env-link"));
  symlinkSync(".ssh", path.join(root, "ssh-link"));
  symlinkSync(".", path.join(root, "self-link"));
  return { root, files };
}
const PROTECTED = [".git", ".env", ".ssh", "secrets", ".omega", "vault-link"];
const ALL = { includeHidden: true, includeIgnored: true };

function sandboxFor(
  root: string,
  bin: string,
  policy: Partial<LocalSandboxPolicy> = {},
): LocalSandbox {
  return new LocalSandbox({
    mode: "local",
    root,
    env: { PATH: bin },
    antiLeak: { forbiddenPaths: PROTECTED },
    ...policy,
  });
}
type Search = {
  exitCode?: number;
  engine: string;
  matches?: string;
  matchCount?: number;
  paths?: string[];
  truncated: boolean;
  protectedPathsSkipped?: string[];
  stderr?: string;
};
async function search(
  name: "grep" | "find_files" | "shell" | "terminal_exec",
  input: JsonObject,
  sandbox: Sandbox,
): Promise<Search> {
  const tool = [
    ...createBaselineBashTools({ loginShell: false }),
    ...createCorePersonalTools(),
  ].find((candidate) => candidate.name === name)!;
  return (await tool.execute(input, { sandbox } as never)) as unknown as Search;
}
/** The files the lines of a content search came from, by what they hold. */
function filesShown(matches: string): string[] {
  return [...new Set([...matches.matchAll(/NEEDLE (.+)$/gmu)].map((match) => match[1]!))].sort();
}

for (const engine of ["ripgrep", "grep"] as const) {
  describe.skipIf(engine === "ripgrep" && realRipgrep === undefined)(
    `search with protected paths (${engine})`,
    () => {
      const bin = (): string => binDir(engine === "ripgrep" ? realRipgrep : undefined);

      it("shows exactly the files a file read allows, in every mode", async () => {
        const { root, files } = workspace();
        const sandbox = sandboxFor(root, bin());
        const readable: string[] = [];
        for (const file of files)
          if (
            await sandbox.readFileBytes(file).then(
              () => true,
              () => false,
            )
          )
            readable.push(file);
        expect(readable).not.toContain(".env");
        expect(readable).toContain("src/.env");
        readable.sort();

        const content = await search("grep", { pattern: "NEEDLE", ...ALL }, sandbox);
        expect(content.engine).toBe(engine);
        expect(content.exitCode).toBe(0);
        expect(filesShown(content.matches!)).toEqual(readable);
        expect(content.matchCount).toBe(readable.length);
        expect(content.matches).toContain("./a.txt:2:NEEDLE a.txt\n");
        expect(content.protectedPathsSkipped).toEqual([
          ".env",
          ".omega",
          ".ssh",
          "secrets",
          "vault-link",
        ]);

        const context = await search("grep", { pattern: "NEEDLE", context: 1, ...ALL }, sandbox);
        expect(filesShown(context.matches!)).toEqual(readable);
        expect(context.matches).toContain(
          "./a.txt-1-first\n./a.txt:2:NEEDLE a.txt\n./a.txt-3-last {}\n",
        );
        expect(context.matches!.split("\n").filter((line) => line === "--")).toHaveLength(
          readable.length - 1,
        );

        const listed = readable.map((file) => `./${file}`);
        expect(
          (await search("grep", { pattern: "NEEDLE", mode: "files", ...ALL }, sandbox))
            .matches!.trim()
            .split("\n")
            .sort(),
        ).toEqual([...listed].sort());
        expect(
          (await search("grep", { pattern: "NEEDLE", mode: "count", ...ALL }, sandbox))
            .matches!.trim()
            .split("\n")
            .sort(),
        ).toEqual(listed.map((file) => `${file}:1`).sort());

        const names = await search("find_files", { name: "*", ...ALL }, sandbox);
        expect([...names.paths!].sort()).toEqual([...listed].sort());
        expect(names.protectedPathsSkipped).toEqual([
          ".env",
          ".omega",
          ".ssh",
          "secrets",
          "vault-link",
        ]);
      });

      it("leaves out forbidden names at any depth, exactly as a file read refuses them", async () => {
        const { root, files } = workspace();
        const more = ["src/.env.example", "src/lib/.env/x.txt", "src/lib/secrets", "src/ok.ts"];
        for (const file of more) {
          mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
          writeFileSync(path.join(root, file), `first\nNEEDLE ${file}\nlast {}\n`);
        }
        // Enough protected lines to use up the line cap, were they searched.
        mkdirSync(path.join(root, "aaa/.ssh"), { recursive: true });
        writeFileSync(path.join(root, "aaa/.ssh/many"), "NEEDLE many\n".repeat(600));
        const forbiddenNames = [".git", ".env", ".ssh", "secrets", ".omega"];
        for (const forbiddenPaths of [PROTECTED, []]) {
          const sandbox = sandboxFor(root, bin(), { antiLeak: { forbiddenPaths, forbiddenNames } });
          const readable: string[] = [];
          for (const file of [...files, ...more])
            await sandbox.readFileBytes(file).then(
              () => readable.push(file),
              () => undefined,
            );
          readable.sort();
          expect(readable).toEqual(
            [
              ...["-dash/x.txt", ".env.example", ".github/ci.yml", "a.txt", "docs/secrets.md"],
              ...["odd [name]*/f.txt", "src/.env.example", "src/app.ts", "src/ok.ts"],
              ...(forbiddenPaths.length > 0 ? [] : ["vault/real.txt"]),
            ].sort(),
          );
          const content = await search("grep", { pattern: "NEEDLE", ...ALL }, sandbox);
          expect(content).toMatchObject({ engine, exitCode: 0, truncated: false });
          expect(filesShown(content.matches!)).toEqual(readable);
          const names = await search("find_files", { name: "*", ...ALL }, sandbox);
          expect([...names.paths!].sort()).toEqual(readable.map((file) => `./${file}`).sort());
          const below = await search("grep", { pattern: "NEEDLE", path: "src", ...ALL }, sandbox);
          expect(filesShown(below.matches!)).toEqual(readable.filter((file) => /^src/u.test(file)));
          for (const glob of ["*.env", "s*s", "*"])
            expect(
              filesShown(
                (await search("grep", { pattern: "NEEDLE", glob, ...ALL }, sandbox)).matches!,
              ),
              glob,
            ).toEqual(glob === "*" ? readable : []);
          for (const refused of ["src/.env", "src/secrets", "src/secrets/x.ts"])
            await expect(
              search("grep", { pattern: "NEEDLE", path: refused, ...ALL }, sandbox),
              refused,
            ).rejects.toThrow("protected path: src/");
        }
      });

      it("leaves out the variants of a forbidden name, and shows its templates", async () => {
        const root = tempDir();
        const templates = [".env.example", "src/.env.local.example", "src/.env.Sample"];
        const others = [".envrc", "src/.environment", "src/.env.dist", "a.txt"];
        const variants = [".env.local", "src/.env.production.local", "src/.env.d/x.txt"];
        for (const file of [".env", "src/.env", ...templates, ...others, ...variants]) {
          mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
          writeFileSync(path.join(root, file), `NEEDLE ${file}\n`);
        }
        const readable = [...templates, ...others].sort();
        const sandbox = sandboxFor(root, bin(), {
          antiLeak: { forbiddenNames: [".env", ".env.*"] },
        });
        const content = await search("grep", { pattern: "NEEDLE", ...ALL }, sandbox);
        expect(content.engine).toBe(engine);
        expect(filesShown(content.matches!)).toEqual(readable);
        expect(content.protectedPathsSkipped).toEqual(
          expect.arrayContaining([".env", ".env.local", "src/.env.production.local"]),
        );
        const wide = await search("grep", { pattern: "NEEDLE", glob: ".env.*", ...ALL }, sandbox);
        expect(filesShown(wide.matches!)).toEqual(readable.filter((file) => /\.env\./u.test(file)));
        // A protected name is text to look for here, and the files with such a name stay left out.
        const named = await search("grep", { pattern: ".env.local", ...ALL }, sandbox);
        expect(filesShown(named.matches!)).toEqual(["src/.env.local.example"]);
        for (const glob of [".env", ".env.local"]) {
          const found = await search("grep", { pattern: "NEEDLE", glob, ...ALL }, sandbox);
          expect(found, glob).toMatchObject({ exitCode: 0, matches: "" });
          expect((await search("find_files", { name: glob, ...ALL }, sandbox)).paths, glob).toEqual(
            [],
          );
        }
        const names = await search("find_files", { name: "*", ...ALL }, sandbox);
        expect([...names.paths!].sort()).toEqual(readable.map((file) => `./${file}`).sort());
        const below = await search("grep", { pattern: "NEEDLE", path: "src", ...ALL }, sandbox);
        expect(below.protectedPathsSkipped).toEqual([
          "src/.env",
          "src/.env.d",
          "src/.env.production.local",
        ]);
      });

      it("keeps the rule when a glob names the file, and under every spelling of the search path", async () => {
        const { root } = workspace();
        const sandbox = sandboxFor(root, bin());
        expect(
          filesShown(
            (await search("grep", { pattern: "NEEDLE", glob: "*.env", ...ALL }, sandbox)).matches!,
          ),
        ).toEqual(["src/.env"]);
        expect(
          filesShown(
            (await search("grep", { pattern: "NEEDLE", glob: "*.env" }, sandbox)).matches!,
          ),
        ).toEqual(["src/.env"]);
        expect((await search("find_files", { name: "*.env", ...ALL }, sandbox)).paths).toEqual([
          "./src/.env",
        ]);
        const whole = filesShown(
          (await search("grep", { pattern: "NEEDLE", ...ALL }, sandbox)).matches!,
        );
        for (const spelling of [
          "./",
          root,
          `${root}/`,
          "src/..",
          "self-link",
          "self-link/self-link/",
        ]) {
          expect(
            filesShown(
              (await search("grep", { pattern: "NEEDLE", path: spelling, ...ALL }, sandbox))
                .matches!,
            ),
            spelling,
          ).toEqual(whole);
        }
        // The target of a protected link is protected too, below any search path.
        const vault = await search("grep", { pattern: "NEEDLE", path: "vault", ...ALL }, sandbox);
        expect(vault.matches).toBe("");
        expect(vault.protectedPathsSkipped).toEqual(["vault-link"]);
      });

      it("refuses a search path that a file read refuses, with the same words", async () => {
        const { root } = workspace();
        const sandbox = sandboxFor(root, bin());
        for (const [target, name] of [
          [".env", ".env"],
          ["env-link", ".env"],
          [".ssh", ".ssh"],
          ["ssh-link", ".ssh"],
          ["ssh-link/id", ".ssh"],
          ["secrets/deep", "secrets"],
          ["self-link/.ssh", ".ssh"],
          ["vault/real.txt", "vault-link"],
          [`${root}/.env`, ".env"],
        ] as const) {
          const message = `Sandbox anti-leak policy forbids read of protected path: ${name}`;
          await expect(sandbox.readFileBytes(target), target).rejects.toThrow(message);
          await expect(
            search("grep", { pattern: "NEEDLE", path: target, ...ALL }, sandbox),
            target,
          ).rejects.toThrow(message);
          await expect(
            search("find_files", { name: "*", path: target, ...ALL }, sandbox),
            target,
          ).rejects.toThrow(message);
        }
      });

      it("runs under a policy that also refuses the protected names as command text", async () => {
        const { root } = workspace();
        const sandbox = sandboxFor(root, bin(), {
          antiLeak: { forbiddenPaths: PROTECTED, forbiddenCommandTokens: PROTECTED },
          commandApproval: {},
        });
        const found = await search("grep", { pattern: "NEEDLE", ...ALL }, sandbox);
        expect(filesShown(found.matches!)).toContain("a.txt");
        expect(filesShown(found.matches!)).not.toContain(".env");
        expect(
          (await search("find_files", { name: "*.ts", ...ALL }, sandbox)).paths!.sort(),
        ).toEqual(["./src/app.ts", "./src/secrets/x.ts"]);
      });

      it("searches for the name of a protected file as text, and leaves the file out", async () => {
        const { root } = workspace();
        const lines = [
          "see packages/api/.env",
          'open "packages/api/.env"',
          "curl -d @packages/api/.env",
          "config({ path:'.env' })",
          "readFileSync('.env','utf8')",
          "https://github.com/a/b.git",
        ];
        mkdirSync(path.join(root, "packages/api"), { recursive: true });
        writeFileSync(path.join(root, "docs/setup.md"), `${lines.join("\n")}\n`);
        writeFileSync(path.join(root, "packages/api/.env"), `HIDDEN ${lines.join("\nHIDDEN ")}\n`);
        const antiLeak = { forbiddenNames: [".git", ".env"], forbiddenPaths: ["secrets"] };
        const sandbox = sandboxFor(root, bin(), { antiLeak, commandApproval: {} });
        for (const [pattern, count] of [
          ["packages/api/.env", 3],
          ['"packages/api/.env"', 1],
          ["@packages/api/.env", 1],
          ["path:'.env'", 1],
          ["'.env','utf8'", 1],
          [".env", 5],
          ["-d @packages/api/.env", 1],
        ] as const) {
          for (const literal of [true, false]) {
            const found = await search("grep", { pattern, literal, path: "docs", ...ALL }, sandbox);
            expect(found, pattern).toMatchObject({ exitCode: 0, matchCount: count });
          }
          const whole = await search("grep", { pattern, literal: true, ...ALL }, sandbox);
          expect(whole.matches, pattern).toContain("docs/setup.md");
          expect(whole.matches, pattern).not.toContain("HIDDEN");
        }
        for (const glob of ["packages/api/.env", "**/.env", ".env", "'.env'"]) {
          const found = await search("grep", { pattern: "HIDDEN", glob, ...ALL }, sandbox);
          expect(found, glob).toMatchObject({ exitCode: 0, matches: "" });
          expect((await search("find_files", { name: glob, ...ALL }, sandbox)).paths, glob).toEqual(
            [],
          );
        }
      });

      it("takes a pattern and a glob that look like options as text", async () => {
        const { root } = workspace();
        mkdirSync(path.join(root, "packages/api"), { recursive: true });
        writeFileSync(path.join(root, "packages/api/.env"), "HIDDEN\n");
        const words = ["--file=packages/api/.env", "-fpackages/api/.env", "--pre=cat", "-e", "--"];
        writeFileSync(path.join(root, "docs/setup.md"), `HIDDEN\n${words.join("\n")}\n`);
        const antiLeak = { forbiddenNames: [".env"] };
        const sandbox = sandboxFor(root, bin(), { antiLeak, commandApproval: {} });
        for (const word of words) {
          const own = words.filter((other) => other.includes(word)).length;
          const found = await search("grep", { pattern: word, literal: true, ...ALL }, sandbox);
          expect(found, word).toMatchObject({ exitCode: 0, matchCount: own });
          const globbed = await search("grep", { pattern: "HIDDEN", glob: word, ...ALL }, sandbox);
          expect(globbed.matches, word).not.toContain("packages/api");
          expect((await search("find_files", { name: word, ...ALL }, sandbox)).paths, word).toEqual(
            [],
          );
        }
      });

      it("refuses the same words in a command that is not its own search", async () => {
        const { root } = workspace();
        const sandbox = sandboxFor(root, bin(), { antiLeak: { forbiddenNames: [".env"] } });
        mkdirSync(path.join(root, "packages/api"), { recursive: true });
        writeFileSync(path.join(root, "packages/api/.env"), "HIDDEN\n");
        const run = vi.spyOn(sandbox, "run");
        await search("grep", { pattern: "see 'packages/api/.env'" }, sandbox);
        await search("find_files", { name: "packages/api/.env" }, sandbox);
        const commands = run.mock.calls.map(([command]) => command);
        expect(commands.length).toBeGreaterThanOrEqual(2);
        for (const { command, args } of commands) {
          if (!args!.some((word) => word.includes("packages/api/.env"))) continue;
          await expect(sandbox.run({ command, args: [...args!] })).rejects.toThrow(
            "protected path",
          );
          await expect(
            search("terminal_exec", { command, args: [...args!] }, sandbox),
          ).rejects.toThrow("protected path");
        }
        for (const flag of ["--glob", "--regexp", "-e"])
          await expect(
            search("shell", { command: `cat ${flag} packages/api/.env` }, sandbox),
          ).rejects.toThrow("protected path");
      });

      it("refuses a pattern with text the policy forbids in commands", async () => {
        const { root } = workspace();
        const sandbox = sandboxFor(root, bin(), {
          antiLeak: { forbiddenPaths: PROTECTED, forbiddenCommandTokens: [".git", ".env"] },
        });
        await expect(search("grep", { pattern: "see .env" }, sandbox)).rejects.toThrow(
          "protected token: .env",
        );
        const address = { pattern: "https://github.com/a/b.git", literal: true };
        expect((await search("grep", address, sandbox)).matches).toBe("");
      });

      it("matches the case the disk matches", async () => {
        const { root } = workspace();
        const sandbox = sandboxFor(root, bin(), {
          antiLeak: { forbiddenPaths: [".ENV", "SECRETS"] },
        });
        const refused = await sandbox.readFileBytes(".env").then(
          () => false,
          () => true,
        );
        const shown = filesShown(
          (await search("grep", { pattern: "NEEDLE", ...ALL }, sandbox)).matches!,
        );
        expect(shown.includes(".env")).toBe(!refused);
        expect(shown.includes("secrets/deep/key.txt")).toBe(!refused);
      });

      it("does not spend the line cap on protected files", async () => {
        const { root } = workspace();
        writeFileSync(path.join(root, ".omega/state.json"), "NEEDLE noise\n".repeat(5_000));
        const found = await search(
          "grep",
          { pattern: "NEEDLE", maxMatches: 50, ...ALL },
          sandboxFor(root, bin()),
        );
        expect(filesShown(found.matches!)).toContain("src/app.ts");
        expect(found.truncated).toBe(false);
      });

      it("keeps what a search prints for one file, a literal with braces, a miss, a cap, an odd name and a bad pattern", async () => {
        const { root } = workspace();
        const sandbox = sandboxFor(root, bin());
        const plain = new LocalSandbox({ mode: "local", root, env: { PATH: bin() } });
        for (const input of [
          { pattern: "NEEDLE", path: "a.txt" },
          { pattern: "NEEDLE", path: "a.txt", context: 1 },
          { pattern: "NEEDLE", path: "a.txt", mode: "count" },
          { pattern: "last {}", literal: true, path: "a.txt" },
          { pattern: "NEEDLE", path: "src/secrets", glob: "*.ts" },
          { pattern: "NEEDLE", path: "odd [name]*" },
          { pattern: "absent-everywhere", path: "src" },
        ]) {
          const [guarded, unguarded] = [
            await search("grep", input, sandbox),
            await search("grep", input, plain),
          ];
          expect(
            { matches: guarded.matches, count: guarded.matchCount, exit: guarded.exitCode },
            JSON.stringify(input),
          ).toEqual({
            matches: unguarded.matches,
            count: unguarded.matchCount,
            exit: unguarded.exitCode,
          });
        }
        const capped = await search("grep", { pattern: "NEEDLE", maxMatches: 2, ...ALL }, sandbox);
        expect(capped).toMatchObject({ exitCode: 0, truncated: true, matchCount: 2 });
        const bad = await search("grep", { pattern: "\\(", ...ALL }, sandbox);
        const badPlain = await search("grep", { pattern: "\\(", ...ALL }, plain);
        expect(bad.exitCode).toBe(badPlain.exitCode);
        expect((bad.stderr ?? "") === "").toBe((badPlain.stderr ?? "") === "");
        writeFileSync(path.join(root, "two\nlines.txt"), "NEEDLE two lines\n");
        expect((await search("grep", { pattern: "two lines", ...ALL }, sandbox)).matches).toBe(
          "./two\nlines.txt:1:NEEDLE two lines\n",
        );
      });

      it("searches a sandbox without protected paths as before", async () => {
        const { root, files } = workspace();
        const found = await search(
          "grep",
          { pattern: "NEEDLE", ...ALL },
          new LocalSandbox({ mode: "local", root, env: { PATH: bin() } }),
        );
        expect(filesShown(found.matches!)).toEqual([...files].sort());
        expect(found).not.toHaveProperty("protectedPathsSkipped");
      });
    },
  );
}

describe("the check of each result", () => {
  it("drops a protected result an engine prints anyway", async () => {
    const { root } = workspace();
    const bin = binDir();
    // An engine that ignores every exclusion, as a config file with `--follow` or a wrapper script could make it.
    writeFileSync(
      path.join(bin, "rg"),
      `#!/bin/sh
case " $* " in
  *" --files "*|*" --files-with-matches "*) printf './.env\\n./env-link\\nself-link/.ssh/id\\n./a.txt\\n' ;;
  *) printf './.env\\0002:NEEDLE .env\\n--\\n./env-link\\0002:NEEDLE .env\\n--\\nself-link/.ssh/id\\0002:NEEDLE .ssh/id\\n./.env: binary file matches (found "\\\\0" byte around offset 1)\\n./a.txt\\0002:NEEDLE a.txt\\n' ;;
esac
`,
    );
    chmodSync(path.join(bin, "rg"), 0o755);
    const sandbox = sandboxFor(root, bin);
    const content = await search("grep", { pattern: "NEEDLE" }, sandbox);
    expect(content.engine).toBe("ripgrep");
    expect(content.matches).toBe("./a.txt:2:NEEDLE a.txt\n");
    expect((await search("grep", { pattern: "NEEDLE", mode: "files" }, sandbox)).matches).toBe(
      "./a.txt\n",
    );
    expect((await search("find_files", { name: "*", ...ALL }, sandbox)).paths).toEqual(["./a.txt"]);
  });

  it("drops text whose file cannot be told", async () => {
    const seen: string[] = [];
    const allows = async (file: string): Promise<boolean> => {
      seen.push(file);
      return file !== "p";
    };
    const shown = (output: string, cut = false): Promise<string> =>
      allowedGrepOutput(output, "content", ".", allows, cut);
    expect(await shown("a\x001:x\nno name here\n")).toBe("a:1:x\n");
    expect(
      await shown("p\x001:hidden\n…dropped…\nrest of a hidden line\nb\x002:y\nc\x003:z\n", true),
    ).toBe("c:3:z\n");
    expect(await shown("p\x001:hidden\n--\np\x002:hidden\n--\na\x001:x\n--\nb\x001:y\n")).toBe(
      "a:1:x\n--\nb:1:y\n",
    );
    expect(await shown("a:b\x001:12:x\n")).toBe("a:b:1:12:x\n");
    expect(seen).not.toContain(".");
  });
});

describe("Sandbox.searchProtection", () => {
  it("answers for a Docker sandbox from its host workspace, and is absent of rules without protected paths", async () => {
    const { root } = workspace();
    const docker = new DockerSandbox({
      mode: "docker",
      image: "unused:test",
      root,
      dockerExecutable: process.execPath,
      antiLeak: { forbiddenPaths: PROTECTED },
    });
    const protection = await docker.searchProtection("src/..");
    expect(protection!.excluded.map((entry) => entry.fromRoot).sort()).toEqual([
      ".env",
      ".omega",
      ".ssh",
      "secrets",
      "vault-link",
      "vault/real.txt",
    ]);
    expect(await protection!.protectedPathOf("env-link")).toBe(".env");
    expect(await protection!.protectedPathOf("src/.env")).toBeUndefined();
    await expect(docker.searchProtection("secrets")).rejects.toThrow("protected path: secrets");
    expect(await new LocalSandbox(root).searchProtection(".")).toBeUndefined();
  });
});

describe("the mark on the text of a search", () => {
  const args = ["-c", "script", "grep", "9"];
  const shown = (words: string[]) =>
    withoutSearchText({ command: "bash", args: withSearchText([...args, ...words]) }, undefined)!
      .slice(1 + args.length)
      .join(" ");

  it("covers the value of a pattern or glob option, and never a path", () => {
    expect(shown(["--glob", "a", "--regexp", "b", "--", "c"])).toBe("--glob  --regexp  -- c");
    expect(shown(["--include=a", "-e", "b", "--", "--include=c"])).toBe(" -e  -- --include=c");
    expect(shown(["-e", "-e", "--", "c"])).toBe("-e  -- c");
    expect(shown(["--regexp", "--", "--", "--glob", "c"])).toBe("--regexp  -- --glob c");
    expect(shown(["-f", "a", "--file=b", "c"])).toBe("-f a --file=b c");
  });

  it("is set by the built-in search tools only, and is no part of the package", async () => {
    const folder = path.dirname(fileURLToPath(import.meta.url));
    const users = readdirSync(folder, { recursive: true, encoding: "utf8" }).filter(
      (file) =>
        file.endsWith(".ts") &&
        !file.endsWith(".test.ts") &&
        readFileSync(path.join(folder, file), "utf8").includes("withSearchText("),
    );
    expect(users.sort()).toEqual(["baseline-bash-tools.ts", "sandbox-request.ts"]);
    const manifest = readFileSync(path.join(folder, "../package.json"), "utf8");
    const exported = JSON.stringify((JSON.parse(manifest) as { exports: unknown }).exports);
    expect(exported).not.toMatch(/sandbox-request|\*/u);
    expect(Object.keys(await import("./index.js"))).not.toContain("withSearchText");
  });
});

describe("the command check of a Docker sandbox", () => {
  it.each([
    ["grep", { pattern: "read 'packages/api/.env'", glob: "packages/api/.env" }],
    ["find_files", { name: "packages/api/.env" }],
  ] as const)("lets %s look for a protected name", async (name, input) => {
    const { root } = workspace();
    mkdirSync(path.join(root, "packages/api"), { recursive: true });
    const docker = new DockerSandbox({
      mode: "docker",
      image: "unused:test",
      root,
      dockerExecutable: process.execPath,
      antiLeak: { forbiddenNames: [".env"] },
    });
    const run = vi.fn(async (_command: SandboxRunCommand) => ({
      exitCode: run.mock.calls.length === 1 ? 127 : 0,
      stdout: "",
      stderr: "",
      timedOut: false,
    }));
    const searchProtection = (target: string) => docker.searchProtection(target);
    await search(name, input, { run, searchProtection } as unknown as Sandbox);
    expect(run).toHaveBeenCalledTimes(2);
    for (const [command] of run.mock.calls)
      expect((await docker.inspectCommand(command)).refusal).toBeUndefined();
  });
});

describe("an agent run whose model asks for a search", () => {
  it.each(["grep", "find_files"])("sends %s results back without protected paths", async (name) => {
    const { root } = workspace();
    const sent: string[] = [];
    const provider: ModelProvider = {
      id: "search-model",
      supports: ["text"],
      async generate(request) {
        const results = request.messages.filter((message) => message.role === "tool");
        sent.push(...results.map((message) => String(message.content)));
        const input = name === "grep" ? { pattern: "NEEDLE", ...ALL } : { name: "*", ...ALL };
        return results.length === 0
          ? { content: "", toolCalls: [{ id: "c1", name, arguments: input }] }
          : { content: "Done." };
      },
    };
    const tools = new ToolRegistry();
    for (const tool of createBaselineBashTools({ loginShell: false })) tools.register(tool);
    const policy: LocalSandboxPolicy = {
      mode: "local",
      root,
      env: { PATH: binDir() },
      antiLeak: { forbiddenPaths: PROTECTED },
    };
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools,
      sandboxFactory: () => new LocalSandbox(policy),
    });
    const output = await runtime.run(
      { id: "a", name: "A", instructions: "Search.", model: provider.id, tools: [name] },
      { input: "Search." },
    );
    const shown = [...sent, JSON.stringify(output.toolResults)];
    expect(sent.join("")).toContain("src/app.ts");
    expect(sent.join("")).toContain("protectedPathsSkipped");
    for (const text of shown)
      expect(text).not.toMatch(/deep\/key|\.ssh\/id|NEEDLE \.env\b(?!\.example)|state\.json/u);
  });
});
