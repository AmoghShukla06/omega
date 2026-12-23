import { spawnSync } from "node:child_process";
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
    writeFileSync(
      path.join(root, file),
      file.endsWith(".env") ? "marker of a protected file\n" : "text\n",
    );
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
    ["find . -name '.env*' | xargs cat", ".env"],
    ["find . -name '.env.*' -exec cat {} +", ".env"],
    ["find . -name '.env.local*' | xargs cat", ".env.local"],
    ['find . -type f -iname ".env?*" -print0 | xargs cat', ".env"],
    ["find . -path './pkg/.env*' | xargs cat", "pkg/.env"],
    ["cd pkg && find . -name '.env*' | xargs cat", ".env"],
    ["find . -name '.ssh*' | xargs cat", ".ssh"],
    ["rg KEY -g '.env*'", ".env"],
    ["rg KEY --glob='.env.*'", ".env"],
    ["find . -name '.env.l*' -exec cat {} +", ".env.local"],
    ["find . -path '*/.env.[lp]*' | xargs cat", ".env.local"],
    ["find . -path './pkg/.env.p*' | xargs cat", "pkg/.env.pr"],
    ["find . -path '*/.env.local' -exec cat {} +", ".env.local"],
    ["find . -path '*/.ssh/*' | xargs cat", ".ssh"],
    ["find . -path '*/.git/config' -exec cat {} +", ".git"],
    ["find . -type d -name '.env*' -prune -o -type f -exec cat {} +", ".env"],
    ["find . -depth -name '.env*' -prune -o -type f -exec cat {} +", ".env"],
    ["find . -mindepth 2 -name '.env*' -prune -o -type f -exec cat {} +", ".env"],
    ["find . -type f -exec cat {} + -o ! -name '.env*' -print", ".env"],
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
    ["find . -name '.env*' -prune -exec cat {} +", ".env"],
    ["find . -name '.env*' -prune -o -print , -exec cat {} +", ".env"],
    ["find . ! -name '.env*' -o -type f -exec cat {} +", ".env"],
    ["find . ! -name '.env*' -prune -o -exec cat {} +", ".env"],
    ["find . '(' ! -name '.env*' -o -type f ')' -exec cat {} +", ".env"],
    ["find . '(' -type f -o ! -name '.env*' ')' -exec cat {} +", ".env"],
    ["find . '(' -name '.env*' -prune -o -type f ')' -exec cat {} +", ".env"],
    ["find . -name '.env*' -prune -o -name '*.js' | xargs cat", ".env"],
    ["find . -name '.env*' -o -name dist -prune -o -exec cat {} +", ".env"],
    ["find . -type f -o ! -name '.env*' | xargs cat", ".env"],
    ["find . -type f -o -not -name '.env*' | xargs cat", ".env"],
    ["find . ! -not -name '.env*' -exec cat {} +", ".env"],
    ["find . ! '(' ! -name '.env*' ')' -exec cat {} +", ".env"],
  ])("is refused: %s", async (text, matched) => {
    expect(await refusal(text)).toContain(`protected path: ${matched}`);
  });

  it.each([
    "find . -not -name '.env*'",
    "find . -name '.env*' -prune -o -name '*.js' -print",
    "find . '(' -name '.env*' -prune ')' -o -name '*.js' -print",
    "find . '(' -name dist -o -name '.env*' ')' -prune -o -type f -print",
    "find . '(' -name '.env*' -o -name dist ')' -prune -o -type f -print",
    "find . -name dist -prune -o ! -name '.env*' -print",
    "find . ! -name '.env*' -exec grep -o text {} +",
    "find . ! -name '.env*' '(' -name '*.ts' -o -name '*.js' ')'",
    "find . '(' ! -name '.env*' ')' '(' -name '*.ts' -o -name '*.js' ')'",
    "eslint . --ignore-pattern '.env*'",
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
  const { refusal, unresolved } = await sandbox.inspectCommand({
    command: "bash",
    args: ["-c", text],
  });
  return refusal !== undefined ? "refused" : unresolved.length > 0 ? "asked" : "runs";
};

it.each([
  "find . -name '.env*'",
  "find . -name '.env*' | head -20",
  "find . -name '.env*' -not -path '*/node_modules/*' 2>/dev/null",
  "find . -type f -o -not -name '.env*'",
  "git ls-files '.env*'",
  "git status --short -- '.env*'",
  "rg --files -g '.env*'",
])("a pattern in a command that only lists names is asked about: %s", async (text) =>
  expect(await outcome(text)).toBe("asked"),
);

it.each([
  "echo '.env*' >> .gitignore",
  "printf '%s\\n' '.env.*' >> .gitignore",
  "echo '.env*' | tee -a .gitignore",
  "grep -E '.env.*' app.js",
  "grep -n 'sec[a-z]*' app.js",
  "grep -rn 'sec[a-z]*' pkg",
  "rg '.env.*' .",
  "git grep -n 'sec[a-z]*'",
])("a pattern that is printed or searched for runs: %s", async (text) =>
  expect(await outcome(text)).toBe("runs"),
);

it.each([
  "echo .env*",
  "ls -d .env* | xargs cat",
  "git ls-files '.env*' | xargs cat",
  "grep -E 'KEY.*' -- '.env' pkg/.env.local",
  "grep -rn 'KEY.*' --include='.env*' .",
  "rg 'KEY.*' -g '.env*'",
])("a pattern that names files to read is refused: %s", async (text) =>
  expect(await outcome(text)).toBe("refused"),
);

it.each([
  "sed 's/.*env//' app.js",
  "awk '/.*env.*/' app.js",
  "perl -ne 'print if /.*env/' app.js",
  "npx jest -t '*env*'",
  "vitest run '.env*'",
  "timeout 60 pytest -k '*env*'",
  "go test ./... -run '.*env.*'",
  "pnpm --filter '*env*' build",
  "npm test --workspace='*env*'",
  "docker ps --filter 'name=*env*'",
  "redis-cli keys '*env*'",
  "jq '.env?' app.js",
  "yq '.env.*' app.js",
  "find . -name 's*'",
])("a pattern that the program does not expand runs: %s", async (text) =>
  expect(await outcome(text)).toBe("runs"),
);

it.each([
  ...["'*env*'", "'.env*'"].flatMap((pattern) => [
    `prettier ${pattern}`,
    `npx prettier ${pattern}`,
    `pnpm exec prettier ${pattern}`,
    `pnpm --filter '*env*' exec prettier ${pattern}`,
    `yarn dlx prettier ${pattern}`,
    `npm run show -- ${pattern}`,
    `docker run image prettier ${pattern}`,
    `docker exec app prettier ${pattern}`,
    `docker exec app prettier --filter ${pattern}`,
    `perl show.pl ${pattern}`,
    `go run ./show ${pattern}`,
  ]),
  "echo '.env*' | xargs cat",
  "find . -name '*cret*' -exec cat {} +",
])("a pattern given to a program that may expand it is asked about: %s", async (text) =>
  expect(await outcome(text)).toBe("asked"),
);

it.each(["sed 'r .env.local' app.js", "sed -n p .env.local", "jest .env.local"])(
  "the exact name is refused with such a program too: %s",
  async (text) => expect(await outcome(text)).toBe("refused"),
);

it.each(["find . -name '*.env.local'", "rg KEY -g '*env*'", "find . -name '[.]env'"])(
  "a pattern that starts with a wildcard and can match a protected name is asked about: %s",
  async (text) => expect(await outcome(text)).toBe("asked"),
);

it.each([
  "find . -name '*'",
  "find . -name '*.local'",
  "eslint '**/*.test.*'",
  "find . -name '*dev*'",
  "find . -path '*/src/*'",
  "rg '.*' app.js",
  "rg '[a-z]*' app.js",
  "find . -name '*.example'",
])(
  "a pattern for files in general, or one that matches no protected name, runs: %s",
  async (text) => expect(await outcome(text)).toBe("runs"),
);

/** The same numbers in every run. */
const numbers = (seed: number) => () =>
  (seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648) / 2_147_483_648;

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
        : pick([
            ["?", "."],
            [`[${glob}]`, `[${glob}]`],
            ["*", ".*"],
            [`${glob}*`, `${regex}.*`],
            [`*${glob}`, `.*${regex}`],
            [`{${glob},x}`, `(?:${regex}|x)`],
            ["[!/]", "."],
          ]);
    });
    if (next() < 0.4) letters.splice(Math.floor(next() * name.length), letters.length, ["*", ".*"]);
    return {
      glob: letters.map(([glob]) => glob).join(""),
      regex: new RegExp(`^${letters.map(([, regex]) => regex).join("")}$`, "i"),
    };
  };

  it("no pattern that matches a protected name, and not files in general, runs without a question", async () => {
    const missed: string[] = [];
    let checked = 0;
    for (let round = 0; round < 1_500; round += 1) {
      const name = pick([".env", ".env.local", ".env.production", ".env.test.local", ".ssh"]);
      const { glob, regex } = patternFor(name);
      if (
        !/[*?[{]/.test(glob) ||
        (/^.?[*?[{]/.test(glob) &&
          regex.test(name.replace(/[a-z]+/, (stem) => "z".repeat(stem.length))))
      )
        continue;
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

  it.skipIf(process.platform === "win32")(
    "no find expression that prints a protected file counts as leaving it out",
    async () => {
      const test = () =>
        pick([
          "-name '.env*'",
          "! -name '.env*'",
          "-not -name '.env*'",
          "-type f",
          "-type d",
          "-name pkg",
          "-name '*.js'",
          "! -type d",
        ]);
      const branch = (depth: number): string =>
        Array.from({ length: 1 + Math.floor(next() * 3) }, () => {
          const group =
            depth < 2 && next() < 0.3
              ? `${pick(["", "", "! "])}'(' ${expression(depth + 1)} ')'`
              : test();
          return `${group}${next() < 0.25 ? " -prune" : ""}`;
        }).join(" ");
      const expression = (depth: number): string =>
        Array.from({ length: 1 + Math.floor(next() * 2.5) }, () => branch(depth)).join(" -o ");
      const missed: string[] = [];
      let printed = 0;
      let negatedLast = 0; // `A -o ! -name P` with nothing said to print
      let ran = 0;
      for (let round = 0; round < 900; round += 1) {
        const text = `find . ${pick(["", "", "", "-depth ", "-maxdepth 3 "])}${next() < 0.5 ? expression(0) : `${test()} -o ${test()}`} ${pick(["-exec cat {} +", "-exec cat {} +", "-print | xargs cat", "| xargs cat"])}`;
        if (!text.includes("'.env*'")) continue;
        if (/ -o (?:!|-not) -name '\.env\*' \|/.test(text)) negatedLast += 1;
        const verdict = await outcome(text);
        if (verdict === "runs") ran += 1;
        const { stdout } = spawnSync("bash", ["-c", `${text} 2>/dev/null`], {
          cwd: root,
          encoding: "utf8",
          timeout: 20_000,
        });
        if (!stdout.includes("marker of a protected file")) continue;
        printed += 1;
        if (verdict === "runs") missed.push(text);
      }
      expect(missed).toEqual([]);
      expect(negatedLast).toBeGreaterThan(5);
      expect(printed).toBeGreaterThan(50);
      expect(ran).toBeGreaterThan(30);
    },
    240_000,
  );
});

it("a pattern longer than any path is asked about, and code or data of that length is not", async () => {
  expect(await outcome(`rg KEY -g '{${"a,".repeat(3_000)}.env}'`)).toBe("asked");
  expect(
    await outcome(
      `curl -d '${JSON.stringify(Array.from({ length: 1_000 }, (_, id) => ({ id })))}' localhost`,
    ),
  ).toBe("runs");
});

it("a pattern reaches a folder protected by its path only when it is there", async () => {
  const empty = mkdtempSync(path.join(tmpdir(), "omega-name-patterns-"));
  const other = new LocalSandbox({
    mode: "local",
    root: empty,
    antiLeak: { forbiddenPaths: ["secrets"] },
  });
  const check = async () =>
    (await other.inspectCommand({ command: "bash", args: ["-c", "rg KEY -g 'secret*'"] })).refusal;
  expect(await check()).toBeUndefined();
  mkdirSync(path.join(empty, "secrets"));
  expect(await check()).toContain("protected path: secrets");
  rmSync(empty, { recursive: true, force: true });
});

it("a pattern of many wildcards is checked at once", async () => {
  const started = performance.now();
  expect(await outcome(`find . -name '${"*?".repeat(12)}zz${"*?".repeat(12)}'`)).toBe("runs");
  expect(performance.now() - started).toBeLessThan(5_000);
}, 60_000);

it.each([
  ["find .", (index: number) => ` -o -name 'part${index}*'`],
  ["find . -type f", (index: number) => ` ! -name 'part${index}*'`],
  ["rg KEY", (index: number) => ` -g 'part${index}*'`],
])(
  "a long list of patterns that match no protected name runs: %s",
  async (start, each) => {
    const started = performance.now();
    const list = Array.from({ length: 11_000 }, (_, index) => each(index)).join("");
    expect(await outcome(`${start}${list}`)).toBe("runs");
    expect(performance.now() - started).toBeLessThan(20_000);
  },
  90_000,
);
