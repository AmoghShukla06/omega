import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEV_FLAGS,
  parseStudioDevArgs,
  studioDevCommand,
  studioDevHelp,
  studioDevUsage,
} from "./dev-command.js";
import { reclaimStudioExportLock } from "./studio-export-lock.js";

const calls = vi.hoisted(() => ({
  start: vi.fn(() => {
    throw new Error("ST4 unexpected startup");
  }),
  embed: vi.fn(() => {
    throw new Error("ST4 unexpected environment parsing");
  }),
}));
vi.mock("./dev-start.js", () => ({ startStudioDev: calls.start, loadStudioWorkflow: calls.start }));
vi.mock("./dev-embed.js", () => ({ resolveStudioEmbedTrust: calls.embed }));
vi.mock("./dev-terminal.js", () => ({ runStudioDevInTerminal: calls.start }));
vi.mock("./dev-print.js", () => ({ printStudioDevStart: calls.start }));

// Reentrant, single-thread schedules at the real generation-bound removal; no clocks or sleeps.
const race = vi.hoisted(() => ({
  lock: "",
  entry: "",
  at: "",
  stats: 0,
  hook: undefined as (() => void) | undefined,
}));
vi.mock("node:fs", async (original) => {
  const actual = await original<typeof import("node:fs")>();
  const fire = () => {
    const hook = race.hook;
    race.hook = undefined;
    hook?.();
  };
  return {
    ...actual,
    lstatSync: (
      file: Parameters<typeof actual.lstatSync>[0],
      options?: Parameters<typeof actual.lstatSync>[1],
    ) => {
      if (
        file === race.lock &&
        race.hook !== undefined &&
        ++race.stats === 3 &&
        race.at === "identity"
      )
        fire();
      return actual.lstatSync(file, options);
    },
    unlinkSync: (file: Parameters<typeof actual.unlinkSync>[0]) => {
      if (file === race.entry && race.at === "unlink" && race.hook !== undefined) fire();
      return actual.unlinkSync(file);
    },
  };
});

const roots: string[] = [];
let output: string[] = [];
beforeEach(() => {
  calls.start.mockClear();
  calls.embed.mockClear();
  output = [];
  race.lock = "";
  race.entry = "";
  race.at = "";
  race.stats = 0;
  race.hook = undefined;
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    output.push(String(chunk));
    return true;
  });
  // Explicit recovery must not attempt local liveness inference for any recorded owner.
  vi.spyOn(process, "kill").mockImplementation(() => {
    throw new Error("ST4 unexpected process probe");
  });
});
afterEach(() => {
  race.hook = undefined;
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fixture(name = "export") {
  const root = mkdtempSync(path.join(tmpdir(), "ref2203-st4-reclaim-"));
  roots.push(root);
  const file = path.join(root, name);
  return { root, file, lock: `${file}.lock` };
}
function seed(lock: string) {
  const generation = randomUUID();
  const entry = path.join(lock, `owner-${generation}.json`);
  const raw = JSON.stringify({
    version: 1,
    nonce: generation,
    pid: process.pid,
    createdAt: 1,
    bootId: `linux:${randomUUID()}`,
    startIdentity: "linux-start-ticks:101",
    domain: {
      platform: "linux",
      machineIdSource: "linux-machine-id",
      machineId: randomUUID().replace(/-/g, ""),
      hostname: "simulated-holder",
      pidNamespace: "pid:[101]",
    },
  });
  mkdirSync(lock);
  writeFileSync(entry, raw);
  return { generation, entry, raw };
}
async function refused(args: readonly string[]): Promise<boolean> {
  try {
    await studioDevCommand(args);
    return false;
  } catch {
    return true;
  }
}
function idle(): boolean {
  return (
    calls.start.mock.calls.length === 0 &&
    calls.embed.mock.calls.length === 0 &&
    vi.mocked(process.kill).mock.calls.length === 0
  );
}
function command(file: string, generation: string): string[] {
  return ["--reclaim-export-lock", generation, "--token-file", file];
}

describe("omega dev --reclaim-export-lock: the explicit recovery command", () => {
  for (const [id, equals] of [
    ["ST4-D99", false],
    ["ST4-D100", true],
  ] as const)
    it(id, async () => {
      const f = fixture();
      const held = seed(f.lock);
      const value = randomUUID();
      writeFileSync(f.file, value);
      await studioDevCommand(
        equals
          ? [`--token-file=${f.file}`, `--reclaim-export-lock=${held.generation}`]
          : command(f.file, held.generation),
      );
      expect(
        !existsSync(f.lock) &&
          readFileSync(f.file, "utf8") === value &&
          idle() &&
          output.join("") ===
            "Confirmed Studio export lock generation removed. No export was changed and Studio was not started; rerun omega dev to publish.\n",
        "ST4 recovery command removes exactly the requested generation and exits before startup without touching export bytes",
      ).toBe(true);
    });
  it("ST4-D101", async () => {
    const f = fixture();
    const held = seed(f.lock);
    expect(
      (await refused(command(f.file, randomUUID()))) &&
        readFileSync(held.entry, "utf8") === held.raw &&
        idle(),
      "ST4 CLI rejects a stale generation before any removal or startup",
    ).toBe(true);
  });
  it("ST4-D102", async () => {
    const f = fixture();
    expect(
      (await refused(command(f.file, randomUUID()))) && readdirSync(f.root).length === 0 && idle(),
      "ST4 CLI missing-lock refusal creates no state",
    ).toBe(true);
  });
  it("ST4-D103", async () => {
    const f = fixture();
    const held = seed(f.lock);
    const opaque = `not-a-generation-${randomUUID()}`;
    let message = "";
    try {
      await studioDevCommand(command(f.file, opaque));
    } catch (error) {
      message = error instanceof Error ? error.message : "";
    }
    expect(
      message.includes("malformed generation") &&
        !message.includes(opaque) &&
        readFileSync(held.entry, "utf8") === held.raw &&
        idle(),
      "ST4 malformed CLI generation is value-free and leaves the holder untouched",
    ).toBe(true);
  });
  for (const [id, shape] of [
    ["ST4-D104", "missing-generation"],
    ["ST4-D105", "missing-file"],
    ["ST4-D106", "empty-file"],
    ["ST4-D107", "duplicate-generation"],
    ["ST4-D108", "duplicate-file"],
    ["ST4-D109", "startup-option"],
  ] as const)
    it(id, async () => {
      const f = fixture();
      const held = seed(f.lock);
      let args = command(f.file, held.generation);
      if (shape === "missing-generation") args = ["--token-file", f.file, "--reclaim-export-lock"];
      if (shape === "missing-file") args = ["--reclaim-export-lock", held.generation];
      if (shape === "empty-file")
        args = ["--reclaim-export-lock", held.generation, "--token-file="];
      if (shape === "duplicate-generation") args.push(`--reclaim-export-lock=${held.generation}`);
      if (shape === "duplicate-file") args.push(`--token-file=${f.file}`);
      if (shape === "startup-option") args.push("--new-key");
      expect(
        (await refused(args)) && readFileSync(held.entry, "utf8") === held.raw && idle(),
        "ST4 invalid maintenance arguments refuse without startup or side effects",
      ).toBe(true);
    });
  it("ST4-D110", async () => {
    const f = fixture();
    const held = seed(f.lock);
    await studioDevCommand([...command(f.file, held.generation), "--help"]);
    expect(
      readFileSync(held.entry, "utf8") === held.raw &&
        output.join("").includes("--reclaim-export-lock <generation>") &&
        idle(),
      "ST4 help wins over a complete reclaim command and never removes its generation",
    ).toBe(true);
  });
  for (const [id, at] of [
    ["ST4-D111", "identity"],
    ["ST4-D112", "unlink"],
  ] as const)
    it(id, async () => {
      const f = fixture();
      const held = seed(f.lock);
      const moved = path.join(f.root, "observed");
      const state: { next?: ReturnType<typeof seed> } = {};
      race.lock = f.lock;
      race.entry = held.entry;
      race.at = at;
      race.hook = () => {
        renameSync(f.lock, moved);
        state.next = seed(f.lock);
      };
      expect(
        (await refused(command(f.file, held.generation))) &&
          state.next !== undefined &&
          readFileSync(state.next.entry, "utf8") === state.next.raw &&
          readFileSync(path.join(moved, path.basename(held.entry)), "utf8") === held.raw &&
          idle(),
        "ST4 replacement between observation and removal refuses and preserves both observed and new generations",
      ).toBe(true);
    });
  it("ST4-D113", async () => {
    const f = fixture();
    const held = seed(f.lock);
    const state: { next?: ReturnType<typeof seed>; winner: boolean } = { winner: false };
    race.lock = f.lock;
    race.entry = held.entry;
    race.at = "unlink";
    race.hook = () => {
      reclaimStudioExportLock(f.file, held.generation);
      state.winner = true;
      state.next = seed(f.lock);
    };
    expect(
      (await refused(command(f.file, held.generation))) &&
        state.winner &&
        state.next !== undefined &&
        readFileSync(state.next.entry, "utf8") === state.next.raw &&
        idle(),
      "ST4 two explicit reclaimers cannot let the loser remove the winning replacement",
    ).toBe(true);
  });
  it("ST4-D114", async () => {
    const f = fixture();
    mkdirSync(f.lock);
    expect(
      (await refused(command(f.file, randomUUID()))) && existsSync(f.lock) && idle(),
      "ST4 CLI empty sidecar has no generation to confirm",
    ).toBe(true);
  });
  it("ST4-D115", async () => {
    const f = fixture();
    const value = randomUUID();
    writeFileSync(f.lock, value);
    expect(
      (await refused(command(f.file, randomUUID()))) &&
        readFileSync(f.lock, "utf8") === value &&
        idle(),
      "ST4 CLI legacy anonymous file is not removed by an invented generation",
    ).toBe(true);
  });
  it("ST4-D116", async () => {
    const f = fixture();
    const held = seed(f.lock);
    const moved = path.join(f.root, "observed");
    renameSync(f.lock, moved);
    symlinkSync(moved, f.lock, "dir");
    expect(
      (await refused(command(f.file, held.generation))) &&
        readFileSync(path.join(moved, path.basename(held.entry)), "utf8") === held.raw &&
        idle(),
      "ST4 CLI sidecar symlinks cannot redirect explicit recovery",
    ).toBe(true);
  });
  it("ST4-D117", () => {
    const help = studioDevHelp();
    const flags = DEV_FLAGS.filter((flag) => flag.names.includes("--reclaim-export-lock"));
    expect(
      flags.length === 1 &&
        flags[0]!.value === "<generation>" &&
        studioDevUsage().includes("--reclaim-export-lock <generation>") &&
        help.includes("omega dev --reclaim-export-lock <generation> --token-file <path>") &&
        help.includes(
          "after confirming no omega dev uses this store on any machine or PID namespace",
        ) &&
        help.includes(
          "refuses a changed, missing or malformed generation and anonymous legacy locks",
        ) &&
        help.includes("exits without starting Studio or changing the export") &&
        DEV_FLAGS.every((flag) => help.includes(flag.names[0]!)),
      "ST4 additive help census covers every existing flag and the fully documented reclaim action",
    ).toBe(true);
  });
  it("ST4-D118", () => {
    const f = fixture();
    const held = seed(f.lock);
    let rejected = false;
    try {
      parseStudioDevArgs(command(f.file, held.generation), f.root, {});
    } catch (error) {
      rejected =
        error instanceof Error && error.message.includes("command-only maintenance action");
    }
    expect(
      rejected && readFileSync(held.entry, "utf8") === held.raw && idle(),
      "ST4 the startup parser cannot silently treat maintenance as a normal Studio start",
    ).toBe(true);
  });
  it("ST4-D119", async () => {
    const f = fixture("export ' $ ` space");
    const held = seed(f.lock);
    const value = randomUUID();
    writeFileSync(f.file, value);
    await studioDevCommand(command(f.file, held.generation));
    expect(
      !existsSync(f.lock) && readFileSync(f.file, "utf8") === value && idle(),
      "ST4 recovery uses the exact caller path and never interprets shell metacharacters",
    ).toBe(true);
  });
  it("ST4-D120", async () => {
    const f = fixture();
    const held = seed(f.lock);
    const value = randomUUID();
    writeFileSync(f.file, value);
    let rejected = false;
    try {
      await studioDevCommand(command(f.file, randomUUID()));
    } catch (error) {
      rejected =
        error instanceof Error &&
        error.message.includes("current generation differs") &&
        !error.message.includes(value) &&
        !error.message.includes(held.raw);
    }
    expect(
      rejected &&
        readFileSync(f.file, "utf8") === value &&
        readFileSync(held.entry, "utf8") === held.raw &&
        idle(),
      "ST4 generation mismatch is value-free and cannot modify the export or holder record",
    ).toBe(true);
  });
});
