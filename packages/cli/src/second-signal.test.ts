import { spawn } from "node:child_process";
import { once } from "node:events";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createSecondSignal } from "./second-signal.js";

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
  return { id: child.pid!, end };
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
    expect(handlers()).toEqual([0, 0]);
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

  it.skipIf(process.platform === "win32")("leaves the services of a container alone", async () => {
    vi.stubEnv("OMEGA_KEEP_CONTAINER_SERVICES", "1");
    onTestFinished(() => void vi.unstubAllEnvs());
    const handlers = countHandlers();
    const second = createSecondSignal();
    const service = group();
    await second.command(async (started) => started(service.id));
    second.stopping();
    expect(handlers()).toEqual([0, 0]);
  });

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
