import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { FileThreadStore } from "./thread-memory.js";
import type { Message } from "./types.js";

// Injected file system faults: each hook, while set, replaces one call of its function (the hook gets the
// real function to delegate to). Unset hooks pass every call through.
type Hook<F extends (...args: never[]) => unknown> = ((actual: F, ...args: Parameters<F>) => ReturnType<F>) | undefined;
const faults = vi.hoisted(() => ({
  appendFile: undefined as unknown,
  truncate: undefined as unknown,
  rm: undefined as unknown,
  mkdir: undefined as unknown,
  unlinkSync: undefined as unknown
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const hooked = <F extends (...args: never[]) => unknown>(name: "appendFile" | "truncate" | "rm" | "mkdir", real: F) =>
    ((...args: Parameters<F>) => {
      const hook = faults[name] as Hook<F>;
      return hook === undefined ? real(...args) : hook(real, ...args);
    }) as unknown as F;
  const replaced = {
    appendFile: hooked("appendFile", actual.appendFile),
    truncate: hooked("truncate", actual.truncate),
    rm: hooked("rm", actual.rm),
    mkdir: hooked("mkdir", actual.mkdir)
  };
  return { ...actual, ...replaced, default: { ...actual, ...replaced } };
});

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const unlinkSync = ((...args: Parameters<typeof actual.unlinkSync>) => {
    const hook = faults.unlinkSync as Hook<typeof actual.unlinkSync>;
    return hook === undefined ? actual.unlinkSync(...args) : hook(actual.unlinkSync, ...args);
  }) as typeof actual.unlinkSync;
  return { ...actual, unlinkSync, default: { ...actual, unlinkSync } };
});

afterEach(() => {
  vi.useRealTimers();
  for (const name of Object.keys(faults) as (keyof typeof faults)[]) faults[name] = undefined;
});

const fault = (code: string, call: string) => Object.assign(new Error(`${code}: injected fixture fault, ${call}`), { code });
const sessionFile = (directory: string, sessionId: string) =>
  path.join(directory, `${createHash("sha256").update(sessionId).digest("hex")}.jsonl`);

const lockFor = (directory: string, sessionId: string) =>
  path.join(directory, `${createHash("sha256").update(sessionId).digest("hex")}.jsonl.lock`);
const turn = (index: number): Message[] => [{ role: "user", content: `fixture-${index}` }];

async function withDirectory(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(path.join(tmpdir(), "omega-thread-queue-edges-"));
  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

// 150,001 writes queued behind a held lock (an edit first, so the appends are rejected with its turn) all
// settle at the lock timeout, with no unhandled rejection from the queue.
it("settles 150,001 writes queued behind a held lock at the lock timeout", async () => {
  await withDirectory(async (directory) => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on("unhandledRejection", onUnhandled);
    try {
      const store = new FileThreadStore({ directory });
      await writeFile(lockFor(directory, "fixture-session"), "fixture-unowned-lock", { mode: 0o600 });
      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
      const pending: Promise<unknown>[] = [store.clear("fixture-session")];
      const message = turn(0);
      for (let index = 0; index < 150_000; index++) pending.push(store.append("fixture-session", message));
      for (const write of pending) write.catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 100));
      vi.setSystemTime(Date.now() + 10_001);
      // If CPU contention delayed lock-deadline capture past the first advance, nudge the fake clock
      // again while settling so the lock wait never stalls behind a late deadline.
      const nudge = setInterval(() => {
        vi.setSystemTime(Date.now() + 10_001);
      }, 250);
      const settled = Promise.allSettled(pending);
      let outcome: PromiseSettledResult<unknown>[] | "unsettled";
      try {
        outcome = await Promise.race([settled, new Promise<"unsettled">((resolve) => setTimeout(resolve, 30_000, "unsettled"))]);
      } finally {
        clearInterval(nudge);
      }
      expect(outcome).not.toBe("unsettled");
      const outcomes = outcome as PromiseSettledResult<unknown>[];
      expect(outcomes).toHaveLength(150_001);
      expect(outcomes.every((entry) => entry.status === "rejected"
        && /Timed out after 10000ms waiting for the lock/.test(String(entry.reason)))).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).toEqual([]);
      vi.useRealTimers();
      await rm(lockFor(directory, "fixture-session"), { force: true });
      await store.append("fixture-session", turn(9));
      expect(await store.load("fixture-session")).toEqual(turn(9));
      expect(await readFile(path.join(directory, `${createHash("sha256").update("fixture-session").digest("hex")}.jsonl`), "utf8"))
        .toBe(`${JSON.stringify(turn(9)[0])}\n`);
    } finally {
      vi.useRealTimers();
      process.off("unhandledRejection", onUnhandled);
    }
  });
}, 60_000);

// A partial append (ENOSPC) whose rollback truncate also fails (EIO): the turn leaves the file as it was,
// or the session is closed (every later read and write of it rejects, and the turn's error says so).
it("closes a session whose failed append cannot be rolled back, and says so in the error", async () => {
  await withDirectory(async (directory) => {
    const store = new FileThreadStore({ directory });
    await store.append("fixture-session", turn(0));
    const file = sessionFile(directory, "fixture-session");
    const before = await readFile(file);
    faults.appendFile = (async (actual: (...args: unknown[]) => Promise<void>, target: string, data: string, options: unknown) => {
      faults.appendFile = undefined;
      // One whole row and part of the next reach the disk before it fills.
      await actual(target, data.slice(0, data.indexOf("\n") + 4), options);
      throw fault("ENOSPC", "write");
    }) as unknown;
    faults.truncate = (async () => {
      faults.truncate = undefined;
      throw fault("EIO", "truncate");
    }) as unknown;
    const outcomes = await Promise.allSettled([1, 2, 3].map((index) => store.append("fixture-session", turn(index))));
    expect(outcomes.map((outcome) => outcome.status)).toEqual(["rejected", "rejected", "rejected"]);
    if (!(await readFile(file)).equals(before)) {
      for (const outcome of outcomes) expect(String((outcome as PromiseRejectedResult).reason)).toMatch(/closed/);
      await expect(store.load("fixture-session")).rejects.toThrow(/closed/);
      await expect(store.append("fixture-session", turn(4))).rejects.toThrow(/closed/);
      await expect(store.popLast("fixture-session", 1)).rejects.toThrow(/closed/);
      await expect(store.clear("fixture-session")).rejects.toThrow(/closed/);
      await expect(new FileThreadStore({ directory }).load("fixture-session")).rejects.toThrow(/closed/);
      await expect(new FileThreadStore({ directory, lockAppends: false }).append("fixture-session", turn(5))).rejects.toThrow(/closed/);
      await expect(store.append("fixture-session", [])).rejects.toThrow(/closed/);
      await expect(store.popLast("fixture-session", 0)).rejects.toThrow(/closed/);
    }
    await store.append("fixture-other", turn(6));
    expect(await store.load("fixture-other")).toEqual(turn(6));
  });
}, 30_000);

// The lock file cannot be removed (EACCES) after the turn was written: the written appends and edits are
// reported stored, the removal error is emitted as a process warning, and the next write takes the
// left-behind lock over at once (it names this process with a token this process released).
it("reports writes made before a failed lock removal as stored and emits the removal error", async () => {
  await withDirectory(async (directory) => {
    const warnings: Error[] = [];
    const onWarning = (warning: Error) => { warnings.push(warning); };
    process.on("warning", onWarning);
    try {
      const store = new FileThreadStore({ directory });
      const lock = lockFor(directory, "fixture-session");
      const failRemoval = () => {
        faults.unlinkSync = ((actual: (target: unknown) => void, target: unknown) => {
          if (String(target) !== lock) return actual(target);
          faults.unlinkSync = undefined;
          throw fault("EACCES", "unlink");
        }) as unknown;
      };
      failRemoval();
      const outcomes = await Promise.allSettled([0, 1, 2].map((index) => store.append("fixture-session", turn(index))));
      expect(outcomes.map((outcome) => outcome.status)).toEqual(["fulfilled", "fulfilled", "fulfilled"]);
      expect(await store.load("fixture-session")).toEqual([0, 1, 2].map((index) => turn(index)[0]));
      const started = performance.now();
      expect(await store.popLast("fixture-session", 1)).toEqual(turn(2));
      expect(performance.now() - started).toBeLessThan(2_000);
      failRemoval();
      await expect(store.clear("fixture-session")).resolves.toBeUndefined();
      expect(await store.load("fixture-session")).toEqual([]);
      await new Promise((resolve) => setImmediate(resolve));
      expect(warnings.filter((warning) => /EACCES/.test(warning.message))).toHaveLength(2);
      await store.append("fixture-session", turn(3));
      expect(await store.load("fixture-session")).toEqual(turn(3));
    } finally {
      process.off("warning", onWarning);
    }
  });
}, 30_000);

// Two stores on one directory, one through a symlink alias, share the session's call order: append on the
// real path, clear through the alias, append on the real path keeps only the last append. The same holds
// for a missing session directory under an aliased parent.
it.each([false, true])("keeps call order across a symlink alias of the store directory (missing subdirectory: %s)", async (missing) => {
  await withDirectory(async (root) => {
    await symlink(root, `${root}-alias`, "dir");
    try {
      const real = missing ? path.join(root, "fixture-sessions") : root;
      const alias = missing ? path.join(`${root}-alias`, "fixture-sessions") : `${root}-alias`;
      for (let round = 0; round < 5; round++) {
        const onReal = new FileThreadStore({ directory: real });
        const onAlias = new FileThreadStore({ directory: alias });
        const session = `fixture-session-${round}`;
        await Promise.all([
          onReal.append(session, turn(0)),
          onAlias.clear(session),
          onReal.append(session, turn(1))
        ]);
        expect(await onReal.load(session)).toEqual(turn(1));
        expect(await onAlias.load(session)).toEqual(turn(1));
      }
    } finally {
      await rm(`${root}-alias`, { force: true });
    }
  });
}, 30_000);

// The cutoff for the writes rejected with a timed-out turn is taken after the last directory check before
// the lock wait: a write queued during that check (here an append, one clock millisecond later) is
// rejected with the turn instead of waiting for a second timeout.
it("rejects a write queued during the last directory check before the lock wait with its turn", async () => {
  await withDirectory(async (directory) => {
    const store = new FileThreadStore({ directory });
    const lock = lockFor(directory, "fixture-session");
    await writeFile(lock, "fixture-unowned-lock", { mode: 0o600 });
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    let late: Promise<void> | undefined;
    let calls = 0;
    faults.mkdir = ((actual: (...args: unknown[]) => Promise<unknown>, ...args: unknown[]) => {
      calls++;
      if (calls === 2) {
        faults.mkdir = undefined;
        vi.setSystemTime(Date.now() + 1);
        late = store.append("fixture-session", turn(1));
        late.catch(() => undefined);
      }
      return actual(...args);
    }) as unknown;
    const cleared = store.clear("fixture-session");
    cleared.catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(late).toBeDefined();
    vi.setSystemTime(Date.now() + 10_001);
    await expect(cleared).rejects.toThrow(/Timed out after 10000ms waiting for the lock/);
    const outcome = await Promise.race([late!.then(() => "fulfilled", (error: unknown) => String(error)),
      new Promise((resolve) => setTimeout(resolve, 2_000, "unsettled"))]);
    expect(outcome).toMatch(/Timed out after 10000ms waiting for the lock/);
    vi.useRealTimers();
    await rm(lock, { force: true });
    await store.append("fixture-session", turn(9));
    expect(await store.load("fixture-session")).toEqual(turn(9));
  });
}, 30_000);

// An error removing the `.rewrite` staging file after the lock is taken rejects only its own turn: the
// append queued behind the clear is stored.
it("rejects only its own turn when removing the staging file under the lock fails", async () => {
  await withDirectory(async (directory) => {
    const store = new FileThreadStore({ directory });
    await store.append("fixture-session", turn(0));
    faults.rm = ((actual: (...args: unknown[]) => Promise<void>, target: unknown, ...rest: unknown[]) => {
      if (!String(target).endsWith(".rewrite")) return actual(target, ...rest);
      faults.rm = undefined;
      return Promise.reject(fault("EIO", "rm"));
    }) as unknown;
    const outcomes = await Promise.allSettled([store.clear("fixture-session"), store.append("fixture-session", turn(1))]);
    expect(outcomes.map((outcome) => outcome.status)).toEqual(["rejected", "fulfilled"]);
    expect(String((outcomes[0] as PromiseRejectedResult).reason)).toMatch(/EIO/);
    expect(await store.load("fixture-session")).toEqual([turn(0)[0], turn(1)[0]]);
  });
}, 30_000);

// Review follow-ups (round 6).

const failPartialAppend = () => {
  faults.appendFile = (async (actual: (...args: unknown[]) => Promise<void>, target: string, data: string, options: unknown) => {
    faults.appendFile = undefined;
    await actual(target, data.slice(0, data.indexOf("\n") + 4), options);
    throw fault("ENOSPC", "write");
  }) as unknown;
};

// A popLast whose rename is done reports the removed messages, even when removing the lock file fails.
it("returns the removed messages of a popLast whose lock removal fails", async () => {
  await withDirectory(async (directory) => {
    const store = new FileThreadStore({ directory });
    await store.append("fixture-session", [...turn(0), ...turn(1)]);
    const lock = lockFor(directory, "fixture-session");
    faults.unlinkSync = ((actual: (target: unknown) => void, target: unknown) => {
      if (String(target) !== lock) return actual(target);
      faults.unlinkSync = undefined;
      throw fault("EIO", "unlink");
    }) as unknown;
    expect(await store.popLast("fixture-session", 1)).toEqual(turn(1));
    expect(await store.load("fixture-session")).toEqual(turn(0));
  });
}, 30_000);

// A popLast whose rename is done is not rejected by an error removing a staging file that is already gone.
it("does not reject a popLast whose rename is done when a later staging cleanup fails", async () => {
  await withDirectory(async (directory) => {
    const store = new FileThreadStore({ directory });
    await store.append("fixture-session", [...turn(0), ...turn(1)]);
    let calls = 0;
    faults.rm = ((actual: (...args: unknown[]) => Promise<void>, target: unknown, ...rest: unknown[]) => {
      if (!String(target).endsWith(".rewrite") || ++calls < 2) return actual(target, ...rest);
      return Promise.reject(fault("EIO", "rm"));
    }) as unknown;
    expect(await store.popLast("fixture-session", 1)).toEqual(turn(1));
    expect(await store.load("fixture-session")).toEqual(turn(0));
  });
}, 30_000);

// An append that wrote nothing does not close the session, even when its rollback fails: the file is as
// it was (absent, or the same size).
it("does not close a session whose failed append left the file as it was", async () => {
  await withDirectory(async (directory) => {
    const store = new FileThreadStore({ directory });
    faults.appendFile = (async () => {
      faults.appendFile = undefined;
      throw fault("ENOSPC", "write");
    }) as unknown;
    await expect(store.append("fixture-fresh", turn(0))).rejects.toThrow(/ENOSPC/);
    await store.append("fixture-fresh", turn(1));
    expect(await store.load("fixture-fresh")).toEqual(turn(1));
    faults.appendFile = (async () => {
      faults.appendFile = undefined;
      throw fault("ENOSPC", "write");
    }) as unknown;
    faults.truncate = (async () => {
      faults.truncate = undefined;
      throw fault("EIO", "truncate");
    }) as unknown;
    await expect(store.append("fixture-fresh", turn(2))).rejects.toThrow(/ENOSPC/);
    await store.append("fixture-fresh", turn(3));
    expect(await store.load("fixture-fresh")).toEqual([turn(1)[0], turn(3)[0]]);
  });
}, 30_000);

// When the lock removal also fails, the turn that closed the session rejects with the closing error.
it("rejects the closing turn with the closing error when the lock removal also fails", async () => {
  await withDirectory(async (directory) => {
    const store = new FileThreadStore({ directory });
    await store.append("fixture-session", turn(0));
    const lock = lockFor(directory, "fixture-session");
    failPartialAppend();
    faults.truncate = (async () => {
      faults.truncate = undefined;
      throw fault("EIO", "truncate");
    }) as unknown;
    faults.unlinkSync = ((actual: (target: unknown) => void, target: unknown) => {
      if (String(target) !== lock) return actual(target);
      faults.unlinkSync = undefined;
      throw fault("EIO", "unlink");
    }) as unknown;
    const outcomes = await Promise.allSettled([1, 2].map((index) => store.append("fixture-session", turn(index))));
    for (const outcome of outcomes) expect(String((outcome as PromiseRejectedResult).reason)).toMatch(/closed/);
  });
}, 30_000);

// The writes rejected with a timed-out turn are the ones queued before its lock wait started, by queue
// position: a clock step back during the last directory check does not exclude them.
it("rejects the writes queued before a timed-out lock wait when the clock steps back", async () => {
  await withDirectory(async (directory) => {
    const store = new FileThreadStore({ directory });
    const lock = lockFor(directory, "fixture-session");
    await writeFile(lock, "fixture-unowned-lock", { mode: 0o600 });
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    let calls = 0;
    faults.mkdir = ((actual: (...args: unknown[]) => Promise<unknown>, ...args: unknown[]) => {
      if (++calls === 2) {
        faults.mkdir = undefined;
        vi.setSystemTime(Date.now() - 1);
      }
      return actual(...args);
    }) as unknown;
    const pending = [store.clear("fixture-session"), store.append("fixture-session", turn(0))];
    for (const write of pending) write.catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 50));
    vi.setSystemTime(Date.now() + 10_001);
    const outcomes = await Promise.race([Promise.allSettled(pending), new Promise((resolve) => setTimeout(resolve, 2_000, "unsettled"))]);
    expect(outcomes).not.toBe("unsettled");
    for (const outcome of outcomes as PromiseSettledResult<unknown>[]) {
      expect(String((outcome as PromiseRejectedResult).reason)).toMatch(/Timed out after 10000ms waiting for the lock/);
    }
    vi.useRealTimers();
    await rm(lock, { force: true });
    expect(await store.load("fixture-session")).toEqual([]);
  });
}, 30_000);

// A store reads and writes the directory its path named when it was constructed: retargeting a symlink
// afterwards does not send its writes to another store's directory, and it reads back what it wrote.
it("reads back its own writes after a symlink alias of its directory is retargeted", async () => {
  await withDirectory(async (root) => {
    const first = path.join(root, "fixture-a");
    const second = path.join(root, "fixture-b");
    const alias = path.join(root, "fixture-alias");
    await mkdir(first);
    await mkdir(second);
    await symlink(first, alias, "dir");
    const onAlias = new FileThreadStore({ directory: alias });
    await rm(alias);
    await symlink(second, alias, "dir");
    const onFirst = new FileThreadStore({ directory: first });
    await Promise.all([onFirst.append("fixture-session", turn(0)), onAlias.append("fixture-session", turn(1))]);
    expect(await onAlias.load("fixture-session")).toContainEqual(turn(1)[0]);
    expect(await onFirst.load("fixture-session")).toContainEqual(turn(0)[0]);
  });
}, 30_000);

// A symlink whose target is missing when the store is constructed shares the queue of its target.
it("keeps call order through a symlink whose target is created after the stores", async () => {
  await withDirectory(async (root) => {
    const target = path.join(root, "fixture-target");
    const alias = path.join(root, "fixture-alias");
    await symlink(target, alias, "dir");
    const onTarget = new FileThreadStore({ directory: target });
    const onAlias = new FileThreadStore({ directory: alias });
    await mkdir(target);
    faults.mkdir = ((actual: (...args: unknown[]) => Promise<unknown>, ...args: unknown[]) =>
      String(args[0]) === alias ? new Promise((resolve) => setTimeout(resolve, 20)).then(() => actual(...args)) : actual(...args)) as unknown;
    await Promise.all([
      onTarget.append("fixture-session", turn(0)),
      onAlias.clear("fixture-session"),
      onTarget.append("fixture-session", turn(1))
    ]);
    expect(await onTarget.load("fixture-session")).toEqual(turn(1));
  });
}, 30_000);
