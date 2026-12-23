#!/usr/bin/env node
/**
 * Times nine ordinary commands inside the sandbox and outside it: the ones that "ordinary work still runs"
 * in packages/core/src/sandbox-seatbelt-profile.test.ts runs, with that test's policy.
 *
 * The test has one time limit for all nine, so when it runs out of time it does not say which command was
 * slow, or whether the sandbox made it slow. This prints both. It judges nothing: the test does that, and
 * the job runs this after the tests so that it warms no cache for them.
 *
 * Needs a built @omega/core. Usage: node scripts/confinement-timing.mjs
 */
import { spawn, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { availableParallelism, tmpdir } from "node:os";
import path from "node:path";
import { LocalSandbox } from "../packages/core/dist/index.js";

const LINES = [
  "git status --short",
  "git diff --stat",
  "git log --oneline -1",
  "ls -la",
  "cat notes.txt",
  "node -v",
  "python3 -c 'print(1)'",
  "echo made > made.txt && cat made.txt && mv made.txt moved.txt && unlink moved.txt",
  "mkdir -p build/out && echo o > build/out/a && test -f build/out/a",
];
const LIMIT_MS = 30_000;

async function fixture() {
  const base = await mkdtemp(path.join(tmpdir(), "omega-confinement-timing-"));
  const home = path.join(base, "home");
  const root = path.join(base, "ws");
  for (const directory of [
    home,
    root,
    path.join(root, ".ssh"),
    path.join(root, "secrets"),
    path.join(root, ".omega"),
  ])
    await mkdir(directory, { recursive: true });
  const env = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, ".config"),
    GIT_CONFIG_GLOBAL: path.join(home, ".gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.test",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.test",
  };
  await writeFile(path.join(root, "notes.txt"), "normal file\n");
  for (const args of [
    ["init", "-q"],
    ["add", "notes.txt"],
    ["commit", "-q", "-m", "init"],
  ]) {
    const git = spawnSync("git", args, { cwd: root, env, encoding: "utf8" });
    if (git.status !== 0) throw new Error(`git ${args[0]}: ${git.stderr}`);
  }
  for (const file of [".env", "creds", ".ssh/id_ed25519", "secrets/token"])
    await writeFile(path.join(root, file), "marker\n");
  const sandbox = new LocalSandbox({
    mode: "local",
    root,
    inheritEnv: false,
    env,
    commandDenylist: ["rm", "sudo", "shutdown", "reboot", "mkfs", "dd"],
    antiLeak: {
      forbiddenPaths: [".git", ".env", ".ssh", "secrets", ".omega", "creds"],
      commandMutationMetadataOnlyPaths: [".git/objects", ".omega"],
    },
    confineShell: "required",
  });
  return { base, root, env, sandbox };
}

/** The time of one run in milliseconds, with how it ended when it did not exit 0. */
async function timed(run) {
  const start = performance.now();
  let ended = "";
  try {
    const code = await run();
    if (code !== 0) ended = ` (exit ${code})`;
  } catch (error) {
    ended = ` (${String(error?.message ?? error)
      .split("\n")[0]
      .slice(0, 120)})`;
  }
  const ms = performance.now() - start;
  return { ms, text: `${Math.round(ms)}${ms >= LIMIT_MS ? " (at the limit)" : ""}${ended}` };
}

async function round(name, sandboxFirst) {
  const { base, root, env, sandbox } = await fixture();
  // Apple's git and python3 look their real program up through xcrun, which keeps the answer: start each round without it.
  if (process.platform === "darwin")
    spawnSync("/usr/bin/xcrun", ["--kill-cache"], { timeout: LIMIT_MS });
  const inside = (line) =>
    timed(
      async () =>
        (await sandbox.run({ command: "bash", args: ["-lc", line], timeoutMs: LIMIT_MS })).exitCode,
    );
  const outside = (line) =>
    timed(
      async () => spawnSync("bash", ["-lc", line], { cwd: root, env, timeout: LIMIT_MS }).status,
    );
  const total = { inside: 0, outside: 0 };
  console.log(`\n${name}\n  sandbox: first, second | without: first, second (ms)`);
  try {
    for (const line of LINES) {
      const times = {};
      for (const where of sandboxFirst ? ["inside", "outside"] : ["outside", "inside"]) {
        const run = where === "inside" ? inside : outside;
        times[where] = [await run(line), await run(line)];
        total[where] += times[where][0].ms;
      }
      console.log(
        `  ${times.inside.map((time) => time.text).join(", ")} | ${times.outside.map((time) => time.text).join(", ")}   ${line}`,
      );
    }
  } finally {
    await rm(base, { recursive: true, force: true });
  }
  console.log(
    `  ${Math.round(total.inside)} | ${Math.round(total.outside)}   the first runs of all nine`,
  );
}

const login = await fixture();
console.log(`${availableParallelism()} processors, Node ${process.version}`);
console.log(
  spawnSync("bash", ["-lc", "command -v git node python3"], {
    cwd: login.root,
    env: login.env,
    encoding: "utf8",
  }).stdout.trim(),
);
await rm(login.base, { recursive: true, force: true });

await round("sandbox first", true);
await round("sandbox second", false);
// The tests run beside each other, so the same again on a busy machine.
const busy = Array.from({ length: availableParallelism() }, () =>
  spawn(process.execPath, ["-e", "for (;;) {}"], { stdio: "ignore" }),
);
try {
  await round("sandbox first, every processor busy", true);
  await round("sandbox second, every processor busy", false);
} finally {
  for (const child of busy) child.kill("SIGKILL");
}
