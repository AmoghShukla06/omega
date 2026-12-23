import { spawn } from "node:child_process";
import { once } from "node:events";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it, onTestFinished } from "vitest";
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
