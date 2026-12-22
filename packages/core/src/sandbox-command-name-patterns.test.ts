import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LocalSandbox } from "./sandbox.js";

let root = "";
let sandbox: LocalSandbox;
beforeAll(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-name-patterns-"));
  for (const file of [".env", "pkg/.env", ".ssh/id", ".git/config", "secrets/key", "app.js"]) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), file.endsWith(".env") ? "marker of a protected file\n" : "text\n");
  }
  sandbox = new LocalSandbox({
    mode: "local",
    root,
    antiLeak: {
      forbiddenPaths: [".git", ".env", ".ssh", "secrets"],
      forbiddenNames: [".git", ".env", ".env.*", ".ssh"],
    },
  });
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const refusal = async (text: string) =>
  (await sandbox.inspectCommand({ command: "bash", args: ["-c", text] })).refusal;

describe("a protected name that a quoted pattern reaches", () => {
  it.each([
    ["find . -name '.env*'", ".env"],
    ["find . -name '.env.*' -exec cat {} +", ".env"],
    ["find . -name '.env.local*'", ".env.local"],
    ['find . -type f -iname ".env?*" -print0', ".env"],
    ["find . -path './pkg/.env*'", "pkg/.env"],
    ["cd pkg && find . -name '.env*'", ".env"],
    ["find . -name '.ssh*'", ".ssh"],
    ["rg KEY -g '.env*'", ".env"],
    ["rg KEY --glob='.env.*'", ".env"],
    ["find . -name '.env.l*' -exec cat {} +", ".env.local"],
    ["find . -path '*/.env.[lp]*'", ".env.local"],
    ["find . -path './pkg/.env.p*'", "pkg/.env.pr"],
    ["find . -path '*/.env.local' -exec cat {} +", ".env.local"],
    ["find . -path '*/.ssh/*'", ".ssh"],
    ["find . -path '*/.git/config' -exec cat {} +", ".git"],
    ["rg --hidden KEY -g '.env.p*' .", ".env.pr"],
    ["rg --hidden KEY -g '**/secrets/*' .", "secrets"],
    ["rg --hidden KEY -g 'secrets*' .", "secrets"],
    ["cd pkg && git grep KEY -- ':/pkg/*/.env'", "pkg/.env"],
    ["rg -uuu KEY -g '**/.env.local' .", ".env.local"],
    ["rg -uuu KEY -g'**/.env' .", ".env"],
    ["rg KEY -g '.env{,.local}'", ".env"],
    ["rg KEY -g '.env.{local,test}'", ".env.local"],
    ["rg KEY -g '{app.js,.env}'", ".env"],
    ["rg KEY -g '{src/*,pkg/.env}'", "pkg/.env"],
    ["rg KEY -g '*.{js,ts}' -g '.{npmrc,env{,.local}}'", ".env"],
    ["git grep KEY -- '.env.loca?'", ".env.local"],
    ["git grep KEY -- 'pkg/*/.env.local'", "pkg/.env.local"],
    ["git log -p -- 'pkg/*/.env'", "pkg/.env"],
    ["git grep KEY -- ':(glob)**/.env.l*'", ".env.local"],
  ])("is refused: %s", async (text, matched) => {
    expect(await refusal(text)).toContain(`protected path: ${matched}`);
  });

  it.each([
    "find . -not -name '.env*'",
    "find . -name '.env*' -prune -o -name '*.js' -print",
    "grep -rn KEY . --exclude='.env*'",
    "grep -rn KEY . --exclude='.env.*' --include='*.js'",
    "rg KEY -g '!.env*'",
    "find . -name '.git*'",
    "find . -name '.gitignore*'",
    "find . -name '.envrc*'",
    "find . -name '.environment*'",
    "find . -name '*.env.js'",
    "find . -name '*.js'",
    "find . -name '.env.example*'",
    "find . -name '.env.ex*'",
    "find . -path '*/.env.example'",
    "find . -path '*/.git' -type d",
    "rg KEY -g '**/.env.{example,sample}'",
    "rg KEY -g '.env.{example,sample}'",
    "rg KEY -g '!**/.env'",
    "rg KEY -g '!.env.l*'",
    "git grep KEY -- ':!**/.env.local'",
    "git grep KEY -- ':(exclude)*/.env'",
    "grep -rn 'secrets.*key' .",
    "echo 'secrets? yes'",
    "find pkg -path 'pkg/*/secrets/*'",
    "rg 'config/.*json' .",
    "sed -n 's/.env*//p' app.js",
    "jq '{env:.env}' app.js",
    "awk '{print $1, $2}' app.js",
    "grep -rn 'process.env.*' .",
  ])("is not refused: %s", async (text) => {
    expect(await refusal(text)).toBeUndefined();
  });
});

const outcome = async (text: string) => {
  const { refusal, unresolved } = await sandbox.inspectCommand({ command: "bash", args: ["-c", text] });
  return refusal !== undefined ? "refused" : unresolved.length > 0 ? "asked" : "runs";
};

it.each(["find . -name '*.env.local'", "rg KEY -g '*env*'", "find . -name '[.]env'"])(
  "a pattern that starts with a wildcard and can match a protected name is asked about: %s",
  async (text) => expect(await outcome(text)).toBe("asked"),
);

it.each(["find . -name '*'", "find . -name '*.local'", "eslint '**/*.test.*'", "find . -name '*dev*'", "find . -path '*/src/*'", "rg '.*' app.js", "rg '[a-z]*' app.js", "find . -name '*.example'"])(
  "a pattern for files in general, or one that matches no protected name, runs: %s",
  async (text) => expect(await outcome(text)).toBe("runs"),
);

/** The same numbers in every run. */
const numbers = (seed: number) => () => (seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648) / 2_147_483_648;

describe("generated", () => {
  const next = numbers(7);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)]!;

  /** A pattern that matches `name`, for certain (each change only widens it), and the same as a regular expression. */
  const patternFor = (name: string): { readonly glob: string; readonly regex: RegExp } => {
    const same = (letter: string) => [letter, letter === "." ? "\\." : letter] as const;
    const letters = [...name].map((letter) => {
      const [glob, regex] = same(letter);
      return next() < 0.75
        ? [glob, regex]
        : pick([["?", "."], [`[${glob}]`, `[${glob}]`], ["*", ".*"], [`${glob}*`, `${regex}.*`], [`*${glob}`, `.*${regex}`], [`{${glob},x}`, `(?:${regex}|x)`], ["[!/]", "."]]);
    });
    if (next() < 0.4) letters.splice(Math.floor(next() * name.length), letters.length, ["*", ".*"]);
    return { glob: letters.map(([glob]) => glob).join(""), regex: new RegExp(`^${letters.map(([, regex]) => regex).join("")}$`, "i") };
  };

  it("no pattern that matches a protected name, and not files in general, runs without a question", async () => {
    const missed: string[] = [];
    let checked = 0;
    for (let round = 0; round < 1_500; round += 1) {
      const name = pick([".env", ".env.local", ".env.production", ".env.test.local", ".ssh"]);
      const { glob, regex } = patternFor(name);
      if (!/[*?[{]/.test(glob) || (/^.?[*?[{]/.test(glob) && regex.test(name.replace(/[a-z]+/, (stem) => "z".repeat(stem.length))))) continue;
      const placed = `${pick(["", "", "./", "*/", "**/", "pkg/", "pkg/*/", "pkg/**/"])}${glob}`;
      const text = pick([
        `find . -path '${placed}' -exec cat {} +`,
        `find . -type f -name '${glob}' | xargs cat`,
        `rg --hidden KEY -g '${placed}'`,
        `rg --hidden KEY --glob='${placed}' .`,
        `git grep KEY -- '${placed}'`,
        `git log -p -- ':(glob)${placed}'`,
      ]);
      checked += 1;
      if ((await outcome(text)) === "runs") missed.push(text);
    }
    expect(missed).toEqual([]);
    expect(checked).toBeGreaterThan(900);
  }, 120_000);
});

it("a pattern of many wildcards is checked at once", async () => {
  const started = performance.now();
  expect(await outcome(`find . -name '${"*?".repeat(12)}zz${"*?".repeat(12)}'`)).toBe("runs");
  expect(performance.now() - started).toBeLessThan(5_000);
}, 60_000);
