import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createSecondSignal } from "./second-signal.js";

vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, existsSync: vi.fn(fs.existsSync) };
});

/** How many handlers this process has for the two signals, beside the test runner's own. */
function countHandlers(): () => readonly [number, number] {
  const before = [process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")] as const;
  return () => [
    process.listenerCount("SIGINT") - before[0],
    process.listenerCount("SIGTERM") - before[1],
  ];
}

function held() {
  let finish!: () => void;
  let fail!: (error: Error) => void;
  const running = new Promise<void>((done, reject) => {
    finish = done;
    fail = reject;
  });
  return { run: () => running, finish, fail };
}

/** A command that leads its own process group, as the sandbox starts one. */
function group() {
  const child = spawn("sleep", ["300"], { detached: true, stdio: "ignore" });
  const exited = once(child, "exit");
  onTestFinished(() => void child.kill("SIGKILL"));
  const end = async (): Promise<void> => {
    child.kill("SIGKILL");
    await exited;
  };
  return { id: child.pid!, end, isRunning: () => child.signalCode === null };
}

describe("createSecondSignal", () => {
  it("handles the signals only while a command runs after the first signal", async () => {
    const handlers = countHandlers();
    const second = createSecondSignal();
    const [one, two] = [held(), held()];
    const first = second.command(one.run);
    expect(handlers()).toEqual([0, 0]);
    second.stopping();
    expect(handlers()).toEqual([1, 1]);
    const other = second.command(two.run);
    expect(handlers()).toEqual([1, 1]);
    one.finish();
    await first;
    expect(handlers()).toEqual([1, 1]);
    two.finish();
    await other;
    expect(handlers()).toEqual([0, 0]);
  });

  it("handles them for a command that starts after the first signal, and not after one that does not start", async () => {
    const handlers = countHandlers();
    const second = createSecondSignal();
    second.stopping();
    await vi.waitFor(() => expect(handlers()).toEqual([0, 0]));
    const late = held();
    const running = second.command(late.run);
    expect(handlers()).toEqual([1, 1]);
    late.fail(new Error("spawn ENOENT"));
    await expect(running).rejects.toThrow("spawn ENOENT");
    expect(handlers()).toEqual([0, 0]);
    await expect(
      second.command(() => {
        throw new Error("refused");
      }),
    ).rejects.toThrow("refused");
    expect(handlers()).toEqual([0, 0]);
  });

  it.skipIf(process.platform === "win32")(
    "stops handling them once no process is left, before every command's end has been seen",
    async () => {
      const handlers = countHandlers();
      const second = createSecondSignal();
      const commands = [group(), group(), group()].map((process) => {
        const { run, finish } = held();
        return {
          ...process,
          finish,
          done: second.command((started) => {
            started(process.id);
            return run();
          }),
        };
      });
      second.stopping();
      await commands[0]!.end();
      commands[0]!.finish();
      await commands[0]!.done;
      expect(handlers()).toEqual([1, 1]);
      await commands[2]!.end();
      await commands[1]!.end();
      commands[2]!.finish();
      await commands[2]!.done;
      expect(handlers()).toEqual([0, 0]);
      commands[1]!.finish();
      await commands[1]!.done;
    },
  );

  it.skipIf(process.platform === "win32")(
    "handles them while an ended command's process is there, and forgets it when it is gone",
    async () => {
      const handlers = countHandlers();
      const second = createSecondSignal();
      const left = group();
      await second.command(async (started) => started(left.id));
      second.stopping();
      expect(handlers()).toEqual([1, 1]);
      await left.end();
      await vi.waitFor(() => expect(handlers()).toEqual([0, 0]), 10_000);
    },
    15_000,
  );

  it.skipIf(process.platform === "win32").each([
    ["is still there", undefined, { leader: "1" }, 1],
    ["has ended, and one it started is there", { child: "2" }, { child: "2" }, 1],
    [
      "has ended, and one of two it started is there",
      { child: "2", other: "2" },
      { other: "2" },
      1,
    ],
    [
      "has ended, and another program leads a group with that id",
      { child: "2" },
      { leader: "3" },
      0,
    ],
    ["has ended, and only what that program started is there", { child: "2" }, { child: "4" }, 0],
    ["has ended, and only what it started later is there", { child: "2" }, { late: "4" }, 1],
  ])("knows a command's group when its first process %s", async (_name, left, now, handled) => {
    const handlers = countHandlers();
    const { id } = group();
    let processes: Record<string, string> = { leader: "1" };
    const second = createSecondSignal(undefined, undefined, {
      processes: () =>
        new Map(
          Object.entries(processes).map(([name, start]) => [
            id + ["leader", "child", "other", "late"].indexOf(name),
            { group: id, start },
          ]),
        ),
      sandboxOf: (pid) =>
        pid === (processes.leader === "1" ? id : id + 3) ? "this one" : undefined,
      keepsServices: () => false,
    });
    await second.command(async (started) => {
      const ended = started(id);
      if (left !== undefined) {
        processes = left;
        ended();
      }
      processes = now;
    });
    second.stopping();
    await sleep(100); // it first waits for signals that have arrived
    expect(handlers()).toEqual([handled, handled]);
  });

  // No test can make the system give an id again, so the start time that is read changes instead.
  it.skipIf(process.platform === "win32").each([
    ["kills what a command left behind", false, false],
    ["does not kill another program that was given the id of its group", true, false],
    ["does not kill one that was given it while this process was paused", true, true],
  ])(
    "%s",
    async (_name, reused, paused) => {
      const directory = mkdtempSync(join(tmpdir(), "omega-second-signal-"));
      onTestFinished(() => rmSync(directory, { recursive: true }));
      const flag = join(directory, "reused");
      const { id, isRunning } = group();
      const source = pathToFileURL(resolve(import.meta.dirname, "../dist/second-signal.js")).href;
      const script = `
        import { existsSync } from "node:fs";
        const { createSecondSignal } = await import(${JSON.stringify(source)});
        const processes = () => new Map([[${id}, { group: ${id}, start: String(existsSync(${JSON.stringify(flag)})) }]]);
        const second = createSecondSignal(undefined, undefined, { processes, sandboxOf: () => undefined, keepsServices: () => false });
        setInterval(() => {}, 60_000);
        await second.command(async (started) => started(${id}));
        second.stopping();
        console.log("ready");`;
      const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
        stdio: ["ignore", "pipe", "inherit"],
      });
      onTestFinished(() => void child.kill("SIGKILL"));
      const exited = once(child, "exit");
      await once(child.stdout, "data");
      if (paused) child.kill("SIGSTOP");
      if (reused) writeFileSync(flag, "");
      if (paused) await sleep(1_500);
      child.kill("SIGTERM");
      if (paused) child.kill("SIGCONT");
      expect(await exited).toEqual([null, "SIGTERM"]);
      await sleep(200);
      expect(isRunning()).toBe(reused);
    },
    15_000,
  );

  it.skipIf(process.platform !== "linux").each([
    ["leaves the services of a container alone", "1", "/.dockerenv", 0],
    ["leaves the services of a Podman container alone", "1", "/run/.containerenv", 0],
    ["ignores OMEGA_KEEP_CONTAINER_SERVICES outside a container", "1", undefined, 1],
    [
      "ends the services of a container without OMEGA_KEEP_CONTAINER_SERVICES",
      "",
      "/.dockerenv",
      1,
    ],
  ])("%s", async (_name, variable, marker, handled) => {
    vi.stubEnv("OMEGA_KEEP_CONTAINER_SERVICES", variable);
    vi.mocked(existsSync).mockImplementation((path) => path === marker);
    onTestFinished(() => {
      vi.unstubAllEnvs();
      vi.mocked(existsSync).mockReset();
    });
    const handlers = countHandlers();
    const second = createSecondSignal();
    const service = group();
    await second.command(async (started) => started(service.id));
    second.stopping();
    await sleep(100); // it first waits for signals that have arrived
    expect(handlers()).toEqual([handled, handled]);
  });

  it.skipIf(process.platform === "win32").each([
    ["as the last command ends", "stop(); child.kill('SIGKILL');", ["SIGTERM"]],
    ["together with a SIGINT that came first", "child.kill('SIGKILL');", ["SIGINT", "SIGTERM"]],
    ["when nothing has run", "", ["SIGTERM", "SIGTERM"]],
  ] as const)(
    "does not lose a second signal that arrives while the process is busy, %s",
    async (_name, before, signals) => {
      const source = pathToFileURL(resolve(import.meta.dirname, "../dist/second-signal.js")).href;
      const script = `
        import { spawn } from "node:child_process";
        import { writeSync } from "node:fs";
        const { createSecondSignal } = await import(${JSON.stringify(source)});
        const second = createSecondSignal();
        const stop = () => {
          second.stopping();
          process.off("SIGINT", stop);
          process.off("SIGTERM", stop);
        };
        process.on("SIGINT", stop);
        process.on("SIGTERM", stop);
        setTimeout(() => process.exit(0), 5_000);
        if (${before !== ""}) void second.command((started) => new Promise((done) => {
          globalThis.child = spawn("sleep", ["300"], { detached: true, stdio: "ignore" });
          const ended = started(child.pid);
          child.once("exit", () => { ended(); done(); });
        }));
        setTimeout(() => {
          ${before}
          writeSync(1, "busy");
          for (const began = performance.now(); performance.now() - began < 1_000; );
        }, 100);`;
      const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
        stdio: ["ignore", "pipe", "inherit"],
      });
      onTestFinished(() => void child.kill("SIGKILL"));
      const exited = once(child, "exit");
      await once(child.stdout, "data");
      for (const signal of signals) {
        await sleep(100); // the command's end has to come first
        child.kill(signal);
      }
      expect(await exited).toEqual([null, "SIGTERM"]);
    },
    15_000,
  );

  // Windows ends a process at once on any signal, so there is nothing to handle.
  it.skipIf(process.platform === "win32").each([
    ["2 seconds after a second signal when a command does not end", "new Promise(() => {})", 1_900],
    ["as soon as the command has ended", "new Promise((done) => setTimeout(done, 300))", 0],
    ["at once on a third signal", "new Promise(() => process.kill(process.pid, 'SIGINT'))", 0],
  ])(
    "ends the process by the signal %s",
    async (_name, afterCancel, atLeast) => {
      const source = pathToFileURL(resolve(import.meta.dirname, "../dist/second-signal.js")).href;
      const script = `
        const { createSecondSignal } = await import(${JSON.stringify(source)});
        const second = createSecondSignal(undefined, () => console.log("left"));
        setInterval(() => {}, 60_000);
        void second.command(() => new Promise((ended) => {
          second.now.addEventListener("abort", () => { void (${afterCancel}).then(ended); });
        }));
        second.stopping();
        console.log("ready");`;
      const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
        stdio: ["ignore", "pipe", "inherit"],
      });
      onTestFinished(() => void child.kill("SIGKILL"));
      const exited = once(child, "close");
      let output = "";
      child.stdout.setEncoding("utf8").on("data", (part: string) => (output += part));
      await once(child.stdout, "data");
      const at = performance.now();
      child.kill("SIGTERM");
      expect(await exited).toEqual([null, "SIGTERM"]);
      const took = performance.now() - at;
      expect(output).toBe("ready\nleft\n");
      expect(took).toBeGreaterThanOrEqual(atLeast);
      expect(took).toBeLessThan(atLeast === 0 ? 1_900 : 10_000);
    },
    30_000,
  );
});
