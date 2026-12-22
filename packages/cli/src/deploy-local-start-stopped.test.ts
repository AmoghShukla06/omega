// `omega deploy start --local-docker` of a stopped deployment: a start always names when it was stopped, by whom and why, and
// it needs --yes only when the stop was an emergency stop (cancelInFlight, a Studio emergency stop included) or was made by
// another actor than omega deploy itself ("omega deploy" in the record, "revision-control:omega deploy" in the runtime); a
// plain stop omega deploy made resumes without --yes, as scripts that stop and start expect. The
// deployer is replaced by a synthetic seam; the record is planted by the test in a fresh project directory and read by the
// real readLocalRecord, as the command reads it.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deployCommand, deployHelp, managementUsage } from "./deploy-command.js";

const local = vi.hoisted(() => ({ resume: vi.fn(), stop: vi.fn() }));
vi.mock("@omega/agent-server", async () => ({
  ...await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server"),
  stopLocalDocker: local.stop, resumeLocalDocker: local.resume
}));

let dir: string;
let fetchSpy: { readonly mock: { readonly calls: readonly unknown[] } };
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "omega-local-start-stopped-cli-"));
  local.resume.mockReset(); local.stop.mockReset();
  local.resume.mockResolvedValue({ complete: true, replicas: [{ id: "synthetic-container", outcome: "resumed", attempts: 1 }] });
  fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected network"));
});
afterEach(async () => {
  const networkCalls = fetchSpy.mock.calls.length;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
  expect(networkCalls).toBe(0);
});

function capture() {
  const out: string[] = [], err: string[] = [];
  return { out, err, io: { print: (line: string) => { out.push(line); }, printError: (line: string) => { err.push(line); }, env: {} } };
}
const FLAGS = () => ["--local-docker", "--project", dir, "--name", "sample"];

/** The record an earlier deploy and stop of `sample` left, planted with the given `stopped` state (omitted when undefined). */
async function plant(stopped: unknown): Promise<void> {
  const directory = path.join(dir, ".omega", "deploy", "local", "sample");
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, "deployment.json"), `${JSON.stringify({
    schema: "omega-local-deployment/1", name: "sample", prefix: "omega", port: 18100, volume: "omega-sample-data",
    studio: true, current: null, revisions: [], ...(stopped === undefined ? {} : { stopped })
  }, null, 2)}\n`);
}

const STUDIO_STOP = { at: "2026-11-19T10:00:00.000Z", by: "studio-operator", reason: "incident 42: leaking traces", cancelInFlight: true };

// a stop recorded with the actor "token" is shown as the deployment token in plain words; every other actor as recorded.
const shownBy = (by: string) => by === "token" ? "the deployment token (Studio or the API)" : by;

describe("omega deploy start --local-docker of a stopped deployment", () => {
  it("START-STOPPED-NEEDS-YES: a planted Studio emergency stop is named (when, by whom, why) and start exits 2 before resuming", async () => {
    await plant(STUDIO_STOP);
    const run = capture();
    expect(await deployCommand(["start", ...FLAGS()], run.io)).toBe(2);
    const err = run.err.join("\n");
    expect(err).toContain("stopped at 2026-11-19T10:00:00.000Z by studio-operator: incident 42: leaking traces");
    expect(err).toContain("--yes");
    expect(err).toContain(" by studio-operator"); expect(err).toContain("That was an emergency stop.");
    expect(run.out).toEqual([]);
    expect(local.resume).not.toHaveBeenCalled();
  });

  it("START-STOPPED-YES: with --yes the same planted stop is cleared through the deployer", async () => {
    await plant(STUDIO_STOP);
    for (const extra of [[], ["--json"]]) {
      local.resume.mockClear();
      const run = capture();
      expect(await deployCommand(["start", ...FLAGS(), "--yes", ...extra], run.io)).toBe(0);
      expect(local.resume).toHaveBeenCalledTimes(1);
      expect(local.resume.mock.calls[0]![0]).toMatchObject({ projectRoot: dir, name: "sample" });
    }
  });

  it("START-STOPPED-OWN-STOP: a plain stop made by omega deploy with no reason resumes without --yes, naming the stop (no reason was recorded) on stderr", async () => {
    await plant({ at: "2026-11-19T10:00:00.000Z", by: "omega deploy", cancelInFlight: false });
    const run = capture();
    expect(await deployCommand(["start", ...FLAGS(), "--json"], run.io)).toBe(0);
    const err = run.err.join("\n");
    expect(err).toContain("stopped at 2026-11-19T10:00:00.000Z by omega deploy");
    expect(err).toMatch(/no reason was recorded/u);
    expect(err).not.toContain("--yes");
    expect(run.err.filter((line) => line.includes("was stopped at"))).toHaveLength(1);
    // --json stdout stays one JSON document: the stop is named on stderr only.
    expect(run.out.map((line) => JSON.parse(line) as unknown)).toEqual([expect.objectContaining({ deployment: "sample", started: true })]);
    expect(local.resume).toHaveBeenCalledTimes(1);
  });

  it("START-STOPPED-OWN-STOP-TEXT: without --json the plain own stop is named on stderr and the start line is printed", async () => {
    await plant({ at: "2026-11-19T10:00:00.000Z", by: "omega deploy", reason: "nightly maintenance", cancelInFlight: false });
    const run = capture();
    expect(await deployCommand(["start", ...FLAGS()], run.io)).toBe(0);
    expect(run.err.join("\n")).toContain("sample was stopped at 2026-11-19T10:00:00.000Z by omega deploy (the command line): nightly maintenance");
    expect(run.out.join("\n")).toContain("Started sample");
    expect(local.resume).toHaveBeenCalledTimes(1);
  });

  it("START-STOPPED-OWN-EMERGENCY: an emergency stop (cancelInFlight) needs --yes even when omega deploy made it, and says so", async () => {
    await plant({ at: "2026-11-19T10:00:00.000Z", by: "omega deploy", reason: "runaway", cancelInFlight: true });
    const run = capture();
    expect(await deployCommand(["start", ...FLAGS()], run.io)).toBe(2);
    const err = run.err.join("\n");
    expect(err).toContain("stopped at 2026-11-19T10:00:00.000Z by omega deploy (the command line): runaway");
    expect(err).toContain(" by omega deploy"); expect(err).toContain("That was an emergency stop.");
    expect(err).toContain("--yes");
    expect(local.resume).not.toHaveBeenCalled();
    const yes = capture();
    expect(await deployCommand(["start", ...FLAGS(), "--yes"], yes.io)).toBe(0);
    expect(local.resume).toHaveBeenCalledTimes(1);
  });

  it("START-STOPPED-OTHER-ACTOR: a plain stop another actor made (a Studio operator, the token) needs --yes and names that actor", async () => {
    for (const by of ["studio-operator", "token"]) {
      await plant({ at: "2026-11-19T10:00:00.000Z", by, reason: "investigating", cancelInFlight: false });
      local.resume.mockClear();
      const run = capture();
      expect(await deployCommand(["start", ...FLAGS()], run.io)).toBe(2);
      const err = run.err.join("\n");
      expect(err).toContain(`stopped at 2026-11-19T10:00:00.000Z by ${shownBy(by)}: investigating`);
      expect(err).toContain(` by ${shownBy(by)}`); expect(err).toContain("That stop was made by another actor than omega deploy.");
      expect(err).toContain("--yes");
      expect(local.resume).not.toHaveBeenCalled();
      const yes = capture();
      expect(await deployCommand(["start", ...FLAGS(), "--yes"], yes.io)).toBe(0);
      expect(local.resume).toHaveBeenCalledTimes(1);
    }
  });

  it("START-STOPPED-NO-ACTOR: a plain stop with no recorded actor is not taken as omega deploy's: it needs --yes", async () => {
    await plant({ at: "2026-11-19T10:00:00.000Z", reason: "unknown", cancelInFlight: false });
    const run = capture();
    expect(await deployCommand(["start", ...FLAGS()], run.io)).toBe(2);
    const err = run.err.join("\n");
    expect(err).toContain(" by an unrecorded operator"); expect(err).toContain("That stop was made by another actor than omega deploy.");
    expect(err).toContain("--yes");
    expect(local.resume).not.toHaveBeenCalled();
  });

  it("START-NOT-STOPPED: a record with no stop (or a cleared one) starts without --yes, as before", async () => {
    for (const stopped of [undefined, null]) {
      await plant(stopped);
      local.resume.mockClear();
      const run = capture();
      expect(await deployCommand(["start", ...FLAGS()], run.io)).toBe(0);
      expect(local.resume).toHaveBeenCalledTimes(1);
      expect(run.out.join("\n")).toContain("http://127.0.0.1:18100");
    }
  });

  it("START-STOPPED-UNTRUSTED: recorded stop fields are shown only as data: control characters dropped, length capped, credentials masked, a bad time replaced", async () => {
    vi.stubEnv("OMEGA_START_STOP_DISPLAY_TOKEN", "synthetic-stop-secret-value");
    await plant({ at: "yesterday\u001b[31m", by: "op\u001b[2J\r\nerator", reason: `see synthetic-stop-secret-value ${"x".repeat(5000)}`, cancelInFlight: true });
    const run = capture();
    expect(await deployCommand(["start", ...FLAGS()], run.io)).toBe(2);
    const err = run.err.join("\n");
    expect(err).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/u);
    expect(err).not.toContain("synthetic-stop-secret-value");
    expect(err).not.toContain("yesterday");
    expect(err).toContain("by op[2Jerator");
    expect(err.length).toBeLessThan(1000);
    expect(err).toContain("--yes");
    expect(local.resume).not.toHaveBeenCalled();
  });

  it("START-STOPPED-MALFORMED: a stop that is not an object of strings still needs --yes and prints placeholders", async () => {
    await plant({ at: 7, by: { nested: true }, reason: ["x"] });
    const run = capture();
    expect(await deployCommand(["start", ...FLAGS()], run.io)).toBe(2);
    expect(run.err.join("\n")).toContain("--yes");
    expect(local.resume).not.toHaveBeenCalled();
    await plant("stopped");
    const again = capture();
    expect(await deployCommand(["start", ...FLAGS()], again.io)).toBe(2);
    expect(local.resume).not.toHaveBeenCalled();
  });

  // The deployer confirms inside its lifecycle lock, after its own record read: a stop the record does not hold (a Studio
  // emergency stop, held only by the runtime) or one recorded after the command's own pre-check reaches confirmResume there.
  // The seam stands in for the deployer and hands confirmResume what the deployer would have read in the lock.
  type Confirm = (stop: { at?: unknown; by?: unknown; reason?: unknown } | undefined, readable: boolean) => unknown;
  const deployerSees = (stop: Record<string, unknown> | undefined, readable: boolean, ...more: [Record<string, unknown> | undefined, boolean][]) => {
    const cleared: boolean[] = [];
    local.resume.mockImplementation(async (options: { confirmResume?: Confirm }) => {
      for (const [seen, seenReadable] of [[stop, readable] as const, ...more]) await options.confirmResume?.(seen, seenReadable);
      cleared.push(true);
      return { complete: true, replicas: [{ id: "synthetic-container", outcome: "resumed", attempts: 1 }] };
    });
    return cleared;
  };
  const RUNTIME_STOP = { at: "2026-11-25T10:00:00.000Z", by: "studio:alice", reason: "incident 7: leaking traces", cancelInFlight: true };

  it("START-RUNTIME-STOP-NEEDS-YES: a Studio stop only the runtime holds (record.stopped null) is named in the lock and start exits 2 having resumed nothing", async () => {
    await plant(null);
    for (const extra of [[], ["--json"]]) {
      const cleared = deployerSees(RUNTIME_STOP, true);
      const run = capture();
      expect(await deployCommand(["start", ...FLAGS(), ...extra], run.io)).toBe(2);
      const err = run.err.join("\n");
      expect(err).toContain("stopped at 2026-11-25T10:00:00.000Z by studio:alice: incident 7: leaking traces");
      expect(err).toContain("--yes");
      expect(err).toContain(" by studio:alice"); expect(err).toContain("That was an emergency stop.");
      expect(run.out).toEqual([]);
      expect(cleared).toEqual([]);
      expect(local.resume.mock.calls.at(-1)![0]).toHaveProperty("confirmResume");
    }
  });

  it("START-RUNTIME-STOP-YES: with --yes the runtime's Studio stop is cleared through the deployer", async () => {
    await plant(null);
    const cleared = deployerSees(RUNTIME_STOP, true);
    const run = capture();
    expect(await deployCommand(["start", ...FLAGS(), "--yes"], run.io)).toBe(0);
    expect(cleared).toEqual([true]);
    expect(run.out.join("\n")).toContain("Started sample");
  });

  it("START-RUNTIME-STOP-UNTRUSTED: the runtime's stop fields are masked, stripped and capped as the record's are", async () => {
    vi.stubEnv("OMEGA_START_STOP_DISPLAY_TOKEN", "synthetic-stop-secret-value");
    await plant(null);
    const cleared = deployerSees({ at: "yesterday\u001b[31m", by: "studio:op\u001b[2J\r\nerator", reason: `see synthetic-stop-secret-value ${"x".repeat(5000)}` }, true);
    const run = capture();
    expect(await deployCommand(["start", ...FLAGS()], run.io)).toBe(2);
    const err = run.err.join("\n");
    expect(err).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/u);
    expect(err).not.toContain("synthetic-stop-secret-value");
    expect(err).toContain("by studio:op[2Jerator");
    expect(err).not.toContain("yesterday");
    expect(err.length).toBeLessThan(1000);
    expect(cleared).toEqual([]);
  });

  it("START-STOP-RECORDED-AFTER-PRECHECK: another actor's stop recorded after the command's pre-check, seen by the deployer in its lock, still needs --yes", async () => {
    await plant(null);
    const cleared = deployerSees({ at: "2026-11-25T11:00:00.000Z", by: "token", cancelInFlight: false }, true);
    const run = capture();
    expect(await deployCommand(["start", ...FLAGS()], run.io)).toBe(2);
    const err = run.err.join("\n");
    expect(err).toContain("stopped at 2026-11-25T11:00:00.000Z by the deployment token (Studio or the API)");
    expect(err).toMatch(/no reason was recorded/u);
    expect(err).toContain(" by the deployment token (Studio or the API)"); expect(err).toContain("That stop was made by another actor than omega deploy.");
    expect(cleared).toEqual([]);
  });

  it("START-RUNTIME-OWN-STOP: the runtime's plain stop by revision-control:omega deploy resumes without --yes and is named on stderr", async () => {
    await plant(null);
    const cleared = deployerSees({ at: "2026-11-25T11:00:00.000Z", by: "revision-control:omega deploy", reason: "maintenance", cancelInFlight: false }, true);
    const run = capture();
    expect(await deployCommand(["start", ...FLAGS(), "--json"], run.io)).toBe(0);
    expect(cleared).toEqual([true]);
    expect(run.err.join("\n")).toContain("sample was stopped at 2026-11-25T11:00:00.000Z by omega deploy (the command line): maintenance");
    expect(run.out.map((line) => JSON.parse(line) as unknown)).toEqual([expect.objectContaining({ started: true })]);
  });

  it("START-RUNTIME-STUDIO-EMERGENCY: a Studio emergency stop (by local or token) only the runtime holds needs --yes and says emergency stop", async () => {
    await plant(null);
    for (const by of ["local", "token"]) {
      let cleared = deployerSees({ at: "2026-11-25T11:00:00.000Z", by, reason: "incident", cancelInFlight: true }, true);
      const run = capture();
      expect(await deployCommand(["start", ...FLAGS()], run.io)).toBe(2);
      const err = run.err.join("\n");
      expect(err).toContain(`stopped at 2026-11-25T11:00:00.000Z by ${shownBy(by)}: incident`);
      expect(err).toContain(` by ${shownBy(by)}`); expect(err).toContain("That was an emergency stop.");
      expect(err).toContain("--yes");
      expect(cleared).toEqual([]);
      cleared = deployerSees({ at: "2026-11-25T11:00:00.000Z", by, reason: "incident", cancelInFlight: true }, true);
      const yes = capture();
      expect(await deployCommand(["start", ...FLAGS(), "--yes"], yes.io)).toBe(0);
      expect(cleared).toEqual([true]);
    }
  });

  it("START-RUNTIME-OTHER-ACTOR: a plain stop by another actor (token) only the runtime holds needs --yes and names that actor", async () => {
    await plant(null);
    let cleared = deployerSees({ at: "2026-11-25T11:00:00.000Z", by: "token", reason: "pause", cancelInFlight: false }, true);
    const run = capture();
    expect(await deployCommand(["start", ...FLAGS()], run.io)).toBe(2);
    expect(run.err.join("\n")).toContain(" by the deployment token (Studio or the API)"); expect(run.err.join("\n")).toContain("That stop was made by another actor than omega deploy.");
    expect(cleared).toEqual([]);
    cleared = deployerSees({ at: "2026-11-25T11:00:00.000Z", by: "token", reason: "pause", cancelInFlight: false }, true);
    const yes = capture();
    expect(await deployCommand(["start", ...FLAGS(), "--yes"], yes.io)).toBe(0);
    expect(cleared).toEqual([true]);
  });

  it("START-OWN-STOP-OVER-STUDIO-EMERGENCY: an own plain record stop over a Studio emergency stop the runtime still holds needs --yes", async () => {
    const own = { at: "2026-11-25T11:00:00.000Z", by: "omega deploy", cancelInFlight: false };
    await plant(own);
    const cleared = deployerSees(own, true, [{ at: "2026-11-25T10:00:00.000Z", by: "local", reason: "incident", cancelInFlight: true }, true]);
    const run = capture();
    expect(await deployCommand(["start", ...FLAGS()], run.io)).toBe(2);
    const err = run.err.join("\n");
    expect(err).toContain(" by local"); expect(err).toContain("That was an emergency stop.");
    expect(err).toContain("--yes");
    expect(cleared).toEqual([]);
  });

  it("START-OWN-STOP-PRINTED-ONCE: an own plain stop seen by the pre-check and again in the lock (record, then runtime) is named once", async () => {
    const own = { at: "2026-11-25T11:00:00.000Z", by: "omega deploy", cancelInFlight: false };
    await plant(own);
    const cleared = deployerSees(own, true, [{ ...own, by: "revision-control:omega deploy" }, true]);
    const run = capture();
    expect(await deployCommand(["start", ...FLAGS()], run.io)).toBe(0);
    expect(cleared).toEqual([true]);
    expect(run.err.filter((line) => line.includes("was stopped at"))).toHaveLength(1);
  });

  it("START-OWN-STOP-OVER-STUDIO-EMERGENCY-YES: with --yes, an own plain record stop AND the Studio emergency stop under it are both named before both are cleared", async () => {
    const own = { at: "2026-11-25T11:00:00.000Z", by: "omega deploy", cancelInFlight: false };
    await plant(own);
    const cleared = deployerSees(own, true, [{ at: "2026-11-25T10:00:00.000Z", by: "user:bob", reason: "incident 9", cancelInFlight: true }, true]);
    const run = capture();
    expect(await deployCommand(["start", ...FLAGS(), "--yes"], run.io)).toBe(0);
    expect(cleared).toEqual([true]);
    const named = run.err.filter((line) => line.includes("was stopped at"));
    expect(named).toHaveLength(2);
    expect(named.join("\n")).toContain("stopped at 2026-11-25T11:00:00.000Z by omega deploy");
    expect(named.join("\n")).toContain("stopped at 2026-11-25T10:00:00.000Z by bob (signed in, via Studio or the API): incident 9");
  });

  it("START-STOPPED-NONBOOLEAN-CANCEL: a cancelInFlight that is not false or absent (a tampered record) is treated as an emergency stop", async () => {
    for (const cancelInFlight of ["true", 1, null]) {
      await plant({ at: "2026-11-25T11:00:00.000Z", by: "omega deploy", cancelInFlight });
      const run = capture();
      expect(await deployCommand(["start", ...FLAGS()], run.io)).toBe(2);
      expect(run.err.join("\n")).toContain(" by omega deploy"); expect(run.err.join("\n")).toContain("That was an emergency stop.");
      expect(local.resume).not.toHaveBeenCalled();
    }
  });

  it("START-OWN-STOP-UNREADABLE-RUNTIME: an own plain record stop with an unreadable runtime stop state fails closed: exit 2, --yes starts", async () => {
    const own = { at: "2026-11-25T11:00:00.000Z", by: "omega deploy", cancelInFlight: false };
    await plant(own);
    let cleared = deployerSees(own, true, [undefined, false]);
    const run = capture();
    expect(await deployCommand(["start", ...FLAGS()], run.io)).toBe(2);
    expect(run.err.join("\n")).toMatch(/could not be read/u);
    expect(cleared).toEqual([]);
    cleared = deployerSees(own, true, [undefined, false]);
    const yes = capture();
    expect(await deployCommand(["start", ...FLAGS(), "--yes"], yes.io)).toBe(0);
    expect(cleared).toEqual([true]);
  });

  it("START-RUNTIME-STOP-UNREADABLE: a runtime stop state that cannot be read fails closed: exit 2 without --yes saying so, and --yes starts", async () => {
    await plant(null);
    let cleared = deployerSees(undefined, false);
    const run = capture();
    expect(await deployCommand(["start", ...FLAGS()], run.io)).toBe(2);
    const err = run.err.join("\n");
    expect(err).toMatch(/could not be read/u);
    expect(err).toContain("--yes");
    expect(cleared).toEqual([]);
    cleared = deployerSees(undefined, false);
    const again = capture();
    expect(await deployCommand(["start", ...FLAGS(), "--yes"], again.io)).toBe(0);
    expect(cleared).toEqual([true]);
  });

  it("START-NOT-STOPPED-ANYWHERE: a deployment stopped neither in the record nor in the runtime starts without --yes and shows no stop", async () => {
    await plant(null);
    const cleared = deployerSees(undefined, true);
    const run = capture();
    expect(await deployCommand(["start", ...FLAGS()], run.io)).toBe(0);
    expect(cleared).toEqual([true]);
    expect(run.err).toEqual([]);
  });

  it("START-STOPPED-HELP: the start synopsis and the help say when a stopped deployment's start needs --yes", () => {
    expect(managementUsage("start")).toContain("omega deploy start --local-docker [--project <dir>] [--name <name>] [--env-name <env>] [--reason <text>] [--yes] [--json]");
    const help = deployHelp().replace(/\s+/gu, " ");
    expect(help).toMatch(/start of a stopped deployment shows when it was stopped, by whom and why, and needs --yes when it was an emergency stop or made by another actor/u);
  });
});
