import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const implementations = vi.hoisted(() => ({ doctor: vi.fn(), update: vi.fn() }));
// `omega doctor` dispatches to runDoctorCli (cli-main.ts), the entry that adds the --server checks; both entries share one
// stand-in, so a help request that reaches either one fails.
vi.mock("./doctor/doctor-command.js", () => ({ runDoctorCli: implementations.doctor, runDoctorCommand: implementations.doctor }));
vi.mock("./update/update-command.js", () => ({ runUpdateCommand: implementations.update }));

import { main } from "./index.js";

describe("effectful command help stops before diagnostics or updates", () => {
  let output: string;
  let previousExitCode: typeof process.exitCode;

  beforeEach(() => {
    output = "";
    previousExitCode = process.exitCode;
    process.exitCode = undefined;
    implementations.doctor.mockReset().mockImplementation(() => { throw new Error("Doctor effects reached during help"); });
    implementations.update.mockReset().mockImplementation(() => { throw new Error("Update effects reached during help"); });
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => { output += String(chunk); return true; });
    vi.spyOn(process.stderr, "write").mockImplementation((chunk) => { output += String(chunk); return true; });
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => { throw new Error("Network reached during help"); });
  });

  afterEach(() => {
    process.exitCode = previousExitCode;
    vi.restoreAllMocks();
  });

  const requests = [
    ["doctor", "--help"],
    ["doctor", "-h"],
    ["doctor", "--fix", "--help"],
    ["doctor", "--help", "--fix"],
    ["update", "--help"],
    ["update", "-h"],
    ["update", "--yes", "--help"],
    ["update", "rollback", "--help"],
    ["upgrade", "--help"],
    ["upgrade", "-h"],
    ["upgrade", "--yes", "--help"],
    ["upgrade", "rollback", "--help"]
  ];
  it.each(requests.map((args) => ({ args })))("renders actual main help for $args without dispatching effects", async ({ args }) => {
    await expect(main(args)).resolves.toBeUndefined();
    expect(process.exitCode ?? 0).toBe(0);
    expect(implementations.doctor).not.toHaveBeenCalled();
    expect(implementations.update).not.toHaveBeenCalled();
    expect(globalThis.fetch).not.toHaveBeenCalled();
    if (args[0] === "doctor") {
      expect(output).toContain("omega doctor [--fix] [--online] [--json]");
      expect(output).not.toContain("checking your setup");
    } else {
      expect(output).toContain("omega update [--check] [--yes]");
      expect(output).not.toContain("no upstream branch is set");
      expect(output).not.toContain("Commands:");
      expect(output).not.toContain("omega chat");
    }
  });

  it.each([
    { command: "doctor", args: ["--json"], implementation: "doctor" as const },
    { command: "update", args: ["--check"], implementation: "update" as const },
    { command: "upgrade", args: ["--yes"], implementation: "update" as const }
  ])("retains the normal $command dispatch and arguments", async ({ command, args, implementation }) => {
    implementations[implementation].mockResolvedValue(17);
    await main([command, ...args]);
    expect(implementations[implementation]).toHaveBeenCalledExactlyOnceWith(args, expect.objectContaining({
      env: process.env, workspace: process.cwd(), stdout: process.stdout
    }));
    expect(process.exitCode).toBe(17);
    expect(output).toBe("");
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });
});
