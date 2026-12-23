import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DockerSandbox, LocalSandbox } from "./sandbox.js";

let root: string;
let sandboxes: readonly (LocalSandbox | DockerSandbox)[];
beforeAll(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-loaded-files-"));
  for (const file of [".env", ".env.local", "pkg/.env", "app.js"]) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), "text\n");
  }
  const antiLeak = { forbiddenPaths: [".env"], forbiddenNames: [".env", ".env.*"] };
  sandboxes = [
    new LocalSandbox({ mode: "local", root, antiLeak }),
    new DockerSandbox({
      mode: "docker",
      root,
      dockerExecutable: path.join(root, "no-docker"),
      antiLeak,
    }),
  ];
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const inspect = (text: string) =>
  Promise.all(
    sandboxes.map((sandbox) => sandbox.inspectCommand({ command: "bash", args: ["-c", text] })),
  );
const asks = async (text: string, file: string) => {
  for (const { refusal, unresolved } of await inspect(text)) {
    expect(refusal).toBeUndefined();
    expect(unresolved.map((entry) => entry.path)).toContain(file);
  }
};
const refuses = async (text: string, instead: string) => {
  for (const { refusal } of await inspect(text)) {
    expect(refusal).toContain("forbids command referencing protected path: ");
    expect(refusal).toContain(instead);
  }
};

describe("a protected file that a program loads and the command does not show", () => {
  it.each([
    ["source .env.local", ".env.local"],
    ["set -a; . ./.env.local; set +a; npm start", ".env.local"],
    ["source pkg/.env && npm start", "pkg/.env"],
    ["docker build --secret id=env,src=.env.local .", ".env.local"],
    ["docker buildx build --secret=type=file,id=env,source=pkg/.env -t app .", "pkg/.env"],
    ["npx dotenvx run -f .env.local -- npm start", ".env.local"],
    ["env-cmd -f .env.local npm start", ".env.local"],
    ["node --env-file=.env.local app.js", ".env.local"],
    ["node --env-file .env.local app.js", ".env.local"],
    ["node --watch --env-file-if-exists=.env.local app.js | head", ".env.local"],
    ["node -r ./x.js --env-file=pkg/.env app.js -p 80", "pkg/.env"],
    ["NODE_ENV=test node --env-file=.env.local --test", ".env.local"],
    ["cd pkg && node --env-file=.env.local ../app.js", "pkg/.env.local"],
    ["bun --env-file=.env.local run dev", ".env.local"],
    ["bun run --env-file .env.local dev", ".env.local"],
    ["npx tsx watch --env-file=.env.local app.js", ".env.local"],
    ["docker run --rm --env-file .env.local image", ".env.local"],
    ["docker run --env-file=.env.local -p 80:80 image npm start", ".env.local"],
    ["docker compose --env-file .env.local up -d", ".env.local"],
    ["docker-compose --env-file .env.local -f dev.yml up", ".env.local"],
    ["dotenv -e .env.local -- npm run dev", ".env.local"],
    ["npx dotenv -e .env.local -e pkg/.env -- npm run dev", "pkg/.env"],
  ])("is asked about by name: %s", asks);

  it("is asked about by name when the program is started without a shell", async () => {
    const report = await sandboxes[0]!.inspectCommand({
      command: "node",
      args: ["--env-file=.env.local", "app.js"],
    });
    expect(report.refusal).toBeUndefined();
    expect(report.unresolved.map((entry) => entry.path)).toEqual([".env.local"]);
  });

  it.each([
    "node --env-file=.env.local -p process.env",
    "node --env-file=.env.local -e 'console.log(process.env)'",
    "node --env-file=.env.local --print=process.env",
    "node --env-file=.env.local",
    "echo 'console.log(process.env)' | node --env-file=.env.local -",
    "bun --env-file=.env.local -e 'console.log(process.env)'",
    "docker run --env-file .env.local image env",
    "docker run --env-file .env.local image sh -c 'printenv | sort'",
    "docker run --env-file .env.local --entrypoint /usr/bin/env image",
    "docker compose --env-file .env.local config",
    "docker build --env-file .env.local .",
    "dotenv -e .env.local -- env",
    "dotenv -e .env.local -p KEY",
    "node --env-file=.env app.js", // the listed path itself, as before
    "source .env && npm start",
    ". ./.env",
  ])("is refused, with what to do instead: %s", async (text) => {
    await refuses(text, "To use or see these settings, run the command in a terminal of your own.");
    await refuses(text, ".env");
  });

  it("says what the program may do with the file", async () => {
    for (const { unresolved } of await inspect("dotenv -e .env.local -- sh -c 'echo $TOKEN'"))
      expect(unresolved.find((entry) => entry.path === ".env.local")?.detail).toBe(
        "a program is given this protected file: it can read the file and may show its values",
      );
  });

  it("is no reason to stop a build that gets the listed file as a secret", async () => {
    for (const { refusal, unresolved } of await inspect(
      "docker build --secret id=env,src=.env .",
    )) {
      expect(refusal).toBeUndefined();
      expect(unresolved).toEqual([]);
    }
  });

  it.each(["node app.js .env.local", "docker run -v .env.local:/x image", "node .env.local"])(
    "is refused as a file the program is given: %s",
    (text) => refuses(text, ".env.local"),
  );
});

describe("a protected file that a command creates or changes", () => {
  it.each([
    ["cp .env.example .env.local", ".env.local"],
    ["cp -n .env.example pkg/.env", "pkg/.env"],
    ['cp "$TEMPLATE" .env.local', ".env.local"],
    ["mv new.env .env.local", ".env.local"],
    ["ln -sf ../.env.example .env.local", ".env.local"],
    ["(cd pkg && cp ../.env.example .env.local)", "pkg/.env.local"],
    ["[ -f .env.local ] || cp .env.example .env.local", ".env.local"],
    ["if [ ! -f .env.local ]; then cp .env.example .env.local; fi", ".env.local"],
    ["touch .env.local", ".env.local"],
    ["timeout 5 touch pkg/.env", "pkg/.env"],
    ["chmod 600 .env.local", ".env.local"],
    ["npx vercel env pull .env.local", ".env.local"],
    ["echo 'PORT=3000' > .env.local", ".env.local"],
    ["echo 'PORT=3000' >> pkg/.env", "pkg/.env"],
    ["printf 'A=1' | tee -a .env.local", ".env.local"],
    ["cat > .env.local <<'EOF'\nPORT=3000\nEOF", ".env.local"],
  ])("is asked about by name: %s", asks);

  it("says that the command changes it", async () => {
    for (const { unresolved } of await inspect("touch .env.local"))
      expect(unresolved.map((entry) => entry.detail)).toEqual([
        "the command creates or changes this protected file",
      ]);
  });

  it.each([
    "exec 3>> .env.local; cat /dev/fd/3",
    "{ echo A=1; cat /proc/self/fd/1 >&2; } >> .env.local",
    "touch .env.local 2> /dev/stderr",
  ])("says that a line that names an open file may show it: %s", async (text) => {
    for (const { unresolved } of await inspect(text))
      expect(unresolved.map((entry) => entry.detail)).toContain(
        "the command creates or changes this protected file, and may read it back and show it",
      );
  });

  it("says nothing of that for `/dev/null`", async () => {
    for (const { unresolved } of await inspect("touch .env.local 2> /dev/null"))
      expect(unresolved.map((entry) => entry.detail)).toEqual([
        "the command creates or changes this protected file",
      ]);
  });

  it.each([
    "cp .env.example .env",
    "touch .env",
    "echo 'PORT=3000' > .env",
    "cp .env.local copy",
    "cp .env.local .env.production",
    "cp -t copies .env.local",
    "cp -b .env.example .env.local", // keeps the old file under another name
    "mv .env.local copy",
    "ln -s .env.local copy",
    "cat .env.local > .env.production",
    "tee copy < .env.local",
    "cp .env.example .env.local && cat .env.local",
    "touch .env.local; grep KEY .env.local",
  ])("is refused, for the listed file and for what reads one: %s", async (text) => {
    for (const { refusal } of await inspect(text))
      expect(refusal).toContain("forbids command referencing protected path: ");
  });

  it("is written when nothing asks", async () => {
    const report = await sandboxes[0]!.run({
      command: "bash",
      args: ["-c", "cp app.js pkg/.env.test && echo more >> pkg/.env.test"],
    });
    expect(report.exitCode).toBe(0);
    expect(readFileSync(path.join(root, "pkg/.env.test"), "utf8")).toBe("text\nmore\n");
  });
});

describe("git and a protected file", () => {
  it.each([
    "git log --oneline -- '.env*'",
    "git log -- .env.local",
    "git --no-pager log --oneline -5 --follow -- .env.local",
    "git log -n 3 --stat --format='%h %s' --all -- .env.local | head",
    "git log --name-only -- .env.local",
    "git diff --name-only -- .env.local",
    "git diff --stat HEAD~1 -- '.env.l*'",
    "git diff --cached --numstat .env.local",
  ])("is asked about when only names, commits or numbers are shown: %s", async (text) => {
    for (const { refusal, unresolved } of await inspect(text)) {
      expect(refusal).toBeUndefined();
      expect(unresolved.length).toBeGreaterThan(0);
    }
  });

  it.each([
    ...[
      "-p",
      "--patch",
      "-u",
      "-Gtext",
      "-G text",
      "-Stext",
      "-S text",
      "-L1,2:.env.local",
    ].flatMap((option) => [
      `git log ${option} -- .env.local`,
      `git log --oneline ${option} -- .env.local`,
      `git log --stat ${option} -- .env.local`,
    ]),
    ...["--patch-with-stat", "--cc", "-c", "-U3", "--word-diff", "--pat", "--remerge-diff"].map(
      (option) => `git log ${option} -- .env.local`,
    ),
    "git log --name-only --format= -- .env.local | xargs cat",
    "git diff -- '.env*'",
    "git diff -- .env.local",
    "git diff .env.local",
    "git diff --stat -p -- .env.local",
    "git diff --name-only -U3 -- .env.local",
    "git diff --cached -- .env.local",
    "git diff --no-index --stat app.js .env.local",
  ])("is refused when content may be shown, with what to do instead: %s", (text) =>
    refuses(text, "use `git diff --name-only` or `git log --oneline`"),
  );
});
