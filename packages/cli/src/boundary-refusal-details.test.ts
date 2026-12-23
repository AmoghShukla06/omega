// A Studio boundary refusal reaches the bin as an error with a fixed message and its local paths in `details`. The
// terminal shows the paths; crash telemetry, which reads name, message and stack only, carries none of them.
import { describe, expect, it } from "vitest";
import { boundaryRefusalDetailLines } from "./boundary-refusal-details.js";
import { buildScrubbedCrashReport } from "./telemetry/crash-scrub.js";

const MESSAGE =
  "The module file is outside the admitted project root and the installed Omega runtime directory.";

/** The error the host rebuilds from the worker's IPC reply (worker/ipc.ts StudioIpcRemoteError). */
function remoteRefusal(details: Readonly<Record<string, string>>): Error {
  return Object.assign(new Error(MESSAGE), {
    name: "StudioBoundaryRefusal",
    code: "POLICY_DENIED",
    details,
  });
}

const CASES: ReadonlyArray<{
  readonly label: string;
  readonly homeDir: string;
  readonly details: Readonly<Record<string, string>>;
  readonly private: readonly string[];
}> = [
  {
    label: "Windows, project on another drive",
    homeDir: "C:\\Users\\alice",
    details: {
      refusedFile: "D:\\work\\acme-payroll\\agents\\outside\\far.mjs",
      projectRoot: "D:\\work\\acme-payroll\\agents",
      installedRuntimeDir: "C:\\Program Files\\nodejs\\node_modules\\@future-agi\\omega",
    },
    private: ["acme-payroll", "D:\\work", "far.mjs", "Program Files"],
  },
  {
    label: "Windows, under the user profile",
    homeDir: "C:\\Users\\alice",
    details: {
      refusedFile: "C:\\Users\\alice\\clients\\acme-payroll\\agents\\outside\\far.mjs",
      projectRoot: "C:\\Users\\alice\\clients\\acme-payroll\\agents",
      installedRuntimeDir:
        "C:\\Users\\alice\\clients\\acme-payroll\\agents\\node_modules\\@future-agi\\omega",
    },
    private: ["alice", "clients", "acme-payroll", "far.mjs"],
  },
  {
    label: "macOS or Linux, under home",
    homeDir: "/home/alice",
    details: {
      refusedFile: "/home/alice/clients/acme-payroll/outside/far.mjs",
      projectRoot: "/home/alice/clients/acme-payroll/agents",
      installedRuntimeDir: "/home/alice/clients/acme-payroll/agents/node_modules/@future-agi/omega",
    },
    private: ["alice", "clients", "acme-payroll", "far.mjs"],
  },
];

describe("Studio boundary refusal: paths on the terminal, none in crash telemetry", () => {
  for (const sample of CASES) {
    it(`${sample.label}: the crash report carries no path, the terminal lines name them`, () => {
      const error = remoteRefusal(sample.details);
      const payload = JSON.stringify(buildScrubbedCrashReport(error, { homeDir: sample.homeDir }));
      for (const fragment of sample.private) expect(payload).not.toContain(fragment);
      expect(payload).toContain(MESSAGE);

      const lines = boundaryRefusalDetailLines(error);
      expect(lines).toContain(`Refused file: ${sample.details.refusedFile}`);
      expect(lines).toContain(`Admitted project root: ${sample.details.projectRoot}`);
      expect(lines).toContain(
        `Installed Omega runtime directory: ${sample.details.installedRuntimeDir}`,
      );
    });
  }

  it("says no project root was admitted yet for a refusal before the project loaded", () => {
    const lines = boundaryRefusalDetailLines(
      remoteRefusal({ refusedFile: "/srv/p/workflow.mjs", installedRuntimeDir: "/opt/omega" }),
    );
    expect(lines).toBe(
      "  Refused file: /srv/p/workflow.mjs\n  Admitted project root: none yet (the project had not loaded)\n  Installed Omega runtime directory: /opt/omega\n",
    );
  });

  it("prints nothing for other errors", () => {
    expect(boundaryRefusalDetailLines(new Error("boom"))).toBe("");
    expect(
      boundaryRefusalDetailLines(Object.assign(new Error("x"), { details: { path: "/a" } })),
    ).toBe("");
    expect(boundaryRefusalDetailLines("text")).toBe("");
    expect(boundaryRefusalDetailLines(null)).toBe("");
  });

it("names a locked Studio database on the terminal, and its path never reaches a crash report", () => {
  const lockedFile = "/home/alice/clients/acme-payroll/.omega/studio/studio.sqlite";
  const error = Object.assign(new Error("Another Omega process has this database open."), {
    errcode: 5,
    details: { lockedFile },
  });
  expect(boundaryRefusalDetailLines(error)).toBe(`  Locked file: ${lockedFile}\n`);
  const report = JSON.stringify(buildScrubbedCrashReport(error, { homeDir: "/home/alice" }));
  expect(report).not.toContain("acme-payroll");
  expect(report).not.toContain("alice");
});
});
