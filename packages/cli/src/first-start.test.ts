import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  earlierReleaseEnd,
  firstStartPath,
  noteFirstStart,
  unchangedSinceEarlierRelease,
} from "./first-start.js";

const LATER = 3_600_000;
let root: string;
let env: NodeJS.ProcessEnv;
let home: string;

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), "omega-first-start-"));
  home = path.join(root, "home");
  env = { OMEGA_HOME: home };
});
afterEach(() => {
  if (existsSync(home)) chmodSync(home, 0o700);
  rmSync(root, { recursive: true, force: true });
});

/** A home an earlier release made: it is older than this release's program file. */
function usedHome(): void {
  mkdirSync(home, { mode: 0o700 });
}
/** A file with these dates. */
const dates = (ctimeMs: number, birthtimeMs: number) => () => ({
  isFile: () => true,
  ctimeMs,
  birthtimeMs,
});
const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe("the first start of this release", () => {
  it("is written once and no later start moves it", () => {
    usedHome();
    const first = Date.now();
    noteFirstStart(env, { now: first, installedAt: first + LATER });
    expect(earlierReleaseEnd(env)).toBe(first);
    noteFirstStart(env, { now: first + 5_000, installedAt: first + LATER });
    expect(earlierReleaseEnd(env, first + LATER)).toBe(first);
    expect(readdirSync(home)).toEqual(["first-start.json"]);
  });

  it("is not known for a home this release made, and stays so", () => {
    usedHome();
    noteFirstStart(env, { installedAt: Date.now() - LATER });
    expect(existsSync(firstStartPath(env))).toBe(true);
    expect(earlierReleaseEnd(env)).toBeUndefined();
    noteFirstStart(env, { installedAt: Date.now() + LATER });
    expect(earlierReleaseEnd(env)).toBeUndefined();
  });

  it("does not create a home", () => {
    noteFirstStart(env, { installedAt: Date.now() + LATER });
    expect(existsSync(home)).toBe(false);
    expect(earlierReleaseEnd(env)).toBeUndefined();
  });

  it("a home that this process makes is never an earlier release's, also after an update", () => {
    noteFirstStart(env);
    usedHome();
    // The next start is a later release's.
    noteFirstStart(env, { installedAt: Date.now() + LATER });
    expect(existsSync(firstStartPath(env))).toBe(true);
    expect(earlierReleaseEnd(env)).toBeUndefined();
  });

  it("and the program writes that by itself when it ends", async () => {
    const module = fileURLToPath(new URL("./first-start.ts", import.meta.url));
    const script = `const { noteFirstStart } = await import(${JSON.stringify(pathToFileURL(module).href)});
      noteFirstStart(process.env); (await import("node:fs")).mkdirSync(process.env.OMEGA_HOME);`;
    const child = spawn(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "-e", script],
      { env: { ...process.env, ...env }, cwd: path.dirname(module), stdio: "ignore" },
    );
    expect(await new Promise((resolve) => child.on("exit", resolve))).toBe(0);
    expect(JSON.parse(readFileSync(firstStartPath(env), "utf8"))).toMatchObject({
      earlierHome: false,
    });
  }, 60_000);

  it("is one record for every profile", () => {
    usedHome();
    noteFirstStart({ ...env, OMEGA_PROFILE: "work" }, { installedAt: Date.now() + LATER });
    expect(earlierReleaseEnd(env)).toBeTypeOf("number");
    expect(firstStartPath({ ...env, OMEGA_PROFILE: "work" })).toBe(firstStartPath(env));
  });

  it.each([
    ["damaged", "{"],
    ["empty", ""],
    [
      "another version",
      JSON.stringify({ version: 2, at: "2026-01-01T00:00:00Z", earlierHome: true }),
    ],
    ["no time", JSON.stringify({ version: 1, earlierHome: true })],
    ["not an object", "null"],
  ])("is not known when the record is %s, and the record is left alone", (_name, text) => {
    usedHome();
    writeFileSync(firstStartPath(env), text);
    noteFirstStart(env, { installedAt: Date.now() + LATER });
    expect(earlierReleaseEnd(env)).toBeUndefined();
    expect(readFileSync(firstStartPath(env), "utf8")).toBe(text);
  });

  it("is not known while the record lies in the future", () => {
    usedHome();
    const now = Date.now();
    noteFirstStart(env, { now: now + LATER, installedAt: now + LATER });
    expect(earlierReleaseEnd(env, now)).toBeUndefined();
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "is not known, and nothing fails, when the home cannot be written",
    () => {
      usedHome();
      chmodSync(home, 0o500);
      noteFirstStart(env, { installedAt: Date.now() + LATER });
      expect(readdirSync(home)).toEqual([]);
      expect(earlierReleaseEnd(env)).toBeUndefined();
    },
  );

  it("is one whole record when many processes start together", async () => {
    usedHome();
    const module = fileURLToPath(new URL("./first-start.ts", import.meta.url));
    const script = `const m = await import(${JSON.stringify(pathToFileURL(module).href)}); m.noteFirstStart(process.env, { installedAt: Date.now() + ${LATER} }); process.stdout.write(String(m.earlierReleaseEnd(process.env, Date.now() + ${LATER})));`;
    const answers = await Promise.all(
      Array.from(
        { length: 8 },
        () =>
          new Promise<string>((resolve, reject) => {
            const child = spawn(
              process.execPath,
              ["--import", "tsx", "--input-type=module", "-e", script],
              { env: { ...process.env, ...env }, cwd: path.dirname(module) },
            );
            let out = "";
            child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString()));
            child.on("error", reject);
            child.on("close", () => resolve(out));
          }),
      ),
    );
    expect(new Set(answers).size).toBe(1);
    expect(Number(answers[0])).toBe(earlierReleaseEnd(env));
    expect(readdirSync(home)).toEqual(["first-start.json"]);
  }, 60_000);
});

describe("a file from before that start", () => {
  it("counts only when the system's own change time is older", async () => {
    usedHome();
    const before = path.join(root, "before");
    writeFileSync(before, "x");
    await wait(30);
    noteFirstStart(env, { installedAt: Date.now() + LATER });
    await wait(30);
    const after = path.join(root, "after");
    writeFileSync(after, "x");
    utimesSync(after, new Date(0), new Date(0)); // an archive brings its own modification time
    expect(unchangedSinceEarlierRelease(before, env)).toBe(true);
    expect(unchangedSinceEarlierRelease(after, env)).toBe(false);
    expect(unchangedSinceEarlierRelease(path.join(root, "absent"), env)).toBe(false);
    if (process.platform !== "win32") {
      const link = path.join(root, "link");
      symlinkSync(before, link);
      expect(unchangedSinceEarlierRelease(link, env)).toBe(false);
    }
    utimesSync(before, new Date(0), new Date(0)); // giving it an old date is a change too
    expect(unchangedSinceEarlierRelease(before, env)).toBe(false);
  });

  it("does not count where the file system keeps no change time", () => {
    usedHome();
    noteFirstStart(env, { installedAt: Date.now() + LATER });
    for (const none of [0, -11_644_473_600_000, Number.NaN])
      expect(unchangedSinceEarlierRelease(home, env, dates(none, 1.5))).toBe(false);
  });

  it("on Windows it was also created before, and on a disk that keeps a change time", () => {
    usedHome();
    noteFirstStart(env, { installedAt: Date.now() + LATER });
    const before = Date.now() - LATER + 0.4567;
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    try {
      const counts = (ctimeMs: number, birthtimeMs: number) =>
        unchangedSinceEarlierRelease(home, env, dates(ctimeMs, birthtimeMs));
      expect(counts(before, before)).toBe(true);
      expect(counts(before, before + 2 * LATER)).toBe(false); // a copy brings its source's change time
      expect(counts(1_240_428_288_000, 1_798_008_407_260)).toBe(false); // as FAT and exFAT report every file
    } finally {
      Object.defineProperty(process, "platform", platform);
    }
  });

  it("never counts without a known start", () => {
    usedHome();
    const file = path.join(root, "file");
    writeFileSync(file, "x");
    expect(unchangedSinceEarlierRelease(file, env)).toBe(false);
  });
});
