import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DockerSandbox, LocalSandbox } from "./sandbox.js";

// Daemon-free integration tests: the real snapshot/restoration path runs against a scripted
// Docker CLI. Slow inspection responses model work between stability polls, not a larger timeout.
describe("Docker source restoration polling", () => {
  it.each([0, 80])("restores a cancelled pause within four seconds with %i ms inspections", async (inspectionMs) => {
    await checkRestoration(inspectionMs, false);
  }, 10_000);

  it("restarts the full stability window after a late pause", async () => {
    await checkRestoration(80, true);
  }, 15_000);
});

async function checkRestoration(inspectionMs: number, latePause: boolean): Promise<void> {
  const outer = await mkdtemp(path.join(tmpdir(), "omega-pause-poll-latency-"));
  const root = path.join(outer, "source");
  const originalPath = process.env["PATH"];
  const originalRun = LocalSandbox.prototype.run;
  type Result = Awaited<ReturnType<LocalSandbox["run"]>>;
  const ok = (stdout = ""): Result => ({ exitCode: 0, stdout, stderr: "", timedOut: false, timeoutMs: 5_000 });
  let sourceExecution: Promise<Result> | undefined;
  let finishSourceRun: ((result: Result) => void) | undefined;
  let restoring = false;
  try {
    await mkdir(root);
    const executable = path.join(outer, process.platform === "win32" ? "docker.cmd" : "docker");
    await writeFile(executable, process.platform === "win32" ? "@exit /b 99\r\n" : "#!/bin/sh\nexit 99\n");
    await chmod(executable, 0o755);
    const docker = executable;
    process.env["PATH"] = originalPath === undefined ? outer : `${outer}${path.delimiter}${originalPath}`;
    const sandbox = new DockerSandbox({ mode: "docker", image: "unused:test", root });
    const id = createHash("sha256").update("pause-restoration-latency").digest("hex");
    let labels: Record<string, string> = {};
    let present = false;
    let started = false;
    let paused = false;
    let pauseCalls = 0;
    let unpauseCalls = 0;
    let firstUnpausedAt: number | undefined;
    let latePauseApplied = false;
    let stableObservations: number[] = [];
    let reportSourceStarted!: () => void;
    const sourceReady = new Promise<void>((resolve) => { reportSourceStarted = resolve; });
    let reportPauseStarted!: () => void;
    const pauseStarted = new Promise<void>((resolve) => { reportPauseStarted = resolve; });
    LocalSandbox.prototype.run = async function (command) {
      if (command.command !== docker) throw new Error(`Unexpected command in scripted Docker test: ${command.command}`);
      const args = [...(command.args ?? [])];
      if (args[0] === "create") {
        labels = {};
        for (let index = 0; index < args.length; index += 1) {
          if (args[index] !== "--label") continue;
          const label = args[index + 1]!;
          const separator = label.indexOf("=");
          labels[label.slice(0, separator)] = label.slice(separator + 1);
        }
        present = true;
        return ok(`${id}\n`);
      }
      if (args[0] === "start") {
        started = true;
        reportSourceStarted();
        return new Promise<Result>((resolve) => { finishSourceRun = resolve; });
      }
      if (args[0] === "container" && args[1] === "inspect") {
        if (!present) return { ...ok(), exitCode: 1, stderr: "Error: No such container" };
        if (restoring && inspectionMs > 0) await new Promise((resolve) => setTimeout(resolve, inspectionMs));
        const observedAt = performance.now();
        if (latePause && firstUnpausedAt !== undefined && !latePauseApplied && observedAt - firstUnpausedAt >= 1_800) {
          paused = true;
          latePauseApplied = true;
        }
        if (restoring && firstUnpausedAt !== undefined && !paused) stableObservations.push(observedAt);
        return ok(JSON.stringify([id, labels, { Running: started, Paused: paused }]));
      }
      if (args[0] === "pause") {
        pauseCalls += 1;
        paused = true;
        reportPauseStarted();
        return new Promise<Result>((resolve) => {
          const cancelled = (): void => {
            restoring = true;
            resolve({ ...ok(), exitCode: 130, stderr: "pause cancelled", cancelled: true });
          };
          if (command.signal?.aborted) cancelled();
          else command.signal?.addEventListener("abort", cancelled, { once: true });
        });
      }
      if (args[0] === "unpause") {
        unpauseCalls += 1;
        firstUnpausedAt ??= performance.now();
        stableObservations = [];
        paused = false;
      }
      if (args[0] === "rm") {
        present = false;
        paused = false;
      }
      if (args[0] === "container" && args[1] === "ls") return ok(present ? `${id}\n` : "");
      return ok();
    };

    sourceExecution = sandbox.run({ command: "sh", args: ["-c", "sleep 60"] });
    await sourceReady;
    const controller = new AbortController();
    const startedAt = performance.now();
    const attempt = sandbox.beginExecutedVerificationAttempt({ signal: controller.signal });
    await pauseStarted;
    controller.abort(new Error("cancel in-flight source pause"));
    await expect(attempt).rejects.toThrow("cancel in-flight source pause");
    const elapsedMs = performance.now() - startedAt;
    expect(pauseCalls).toBe(1);
    expect(paused).toBe(false);
    expect(present).toBe(true);
    expect(stableObservations.length).toBeGreaterThanOrEqual(25);
    // Faster polling must retain both the observation count and the entire late-effect window.
    expect(stableObservations.at(-1)! - stableObservations[0]!).toBeGreaterThanOrEqual(2_400);
    if (latePause) {
      expect(latePauseApplied).toBe(true);
      expect(unpauseCalls).toBe(2);
      expect(elapsedMs).toBeLessThan(7_000);
    } else {
      expect(unpauseCalls).toBe(1);
      expect(elapsedMs).toBeLessThan(4_000);
    }
  } finally {
    restoring = false;
    finishSourceRun?.(ok());
    try {
      await sourceExecution;
    } finally {
      LocalSandbox.prototype.run = originalRun;
      if (originalPath === undefined) delete process.env["PATH"];
      else process.env["PATH"] = originalPath;
      await rm(outer, { recursive: true, force: true });
    }
  }
}
