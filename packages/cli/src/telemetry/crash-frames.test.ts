import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { isCrashMessage, isCrashStack, omegaPackageFile } from "./crash-frames.js";
import { buildScrubbedCrashReport } from "./crash-scrub.js";
import {
  createTelemetryClient,
  loadTelemetryQueue,
  runTelemetryFlushChild,
  sanitizeTelemetryProperties,
  telemetryQueuePath,
} from "./index.js";

/** Stands for whatever a person typed or named. */
const MARKER = "zebrafinch";
const HERE = fileURLToPath(import.meta.url);
const OWN = path.join(path.dirname(HERE), "crash-frames.ts");
const dir = mkdtempSync(path.join(os.tmpdir(), "omega-crash-frames-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** A file of the person, on disk, in a package with the given name. */
function personFile(packageName: string): string {
  const folder = path.join(dir, `${MARKER}-${packageName.replace(/\W/gu, "")}`);
  mkdirSync(folder, { recursive: true });
  writeFileSync(path.join(folder, "package.json"), JSON.stringify({ name: packageName }));
  const file = path.join(folder, `${MARKER}.js`);
  writeFileSync(file, "");
  return file;
}

function crash(message: string, extra: Record<string, unknown> = {}): Error {
  const error = Object.assign(
    new TypeError(message, { cause: new Error(`cause ${MARKER}`) }),
    extra,
  );
  error.stack = [
    `TypeError: ${message}`,
    `    at put${MARKER} (${OWN}:12:3)`,
    `    at async ${pathToFileURL(OWN).href}:40:9`,
    `    at ${MARKER} (${personFile("my-app")}:1:2)`,
    `    at ${personFile(`@omega/${MARKER}`)}:3:4`,
    `    at eval (eval at ${MARKER} (${OWN}:1:1), <anonymous>:1:1)`,
    `    at gone (${path.dirname(OWN)}/${MARKER}.ts:1:2)`,
    "    at node:internal/main:1:2",
  ].join("\n");
  return error;
}

const EXPECTED_FRAMES = [
  "    at @omega/cli/src/telemetry/crash-frames.ts:12:3",
  "    at @omega/cli/src/telemetry/crash-frames.ts:40:9",
  "    (5 other frames)",
];

const TEXTS = {
  "one line": `Unsupported memory kind: ${MARKER}`,
  "several lines": `first ${MARKER}\nsecond ${MARKER}\r\n\n  third ${MARKER}`,
  "a line like a frame": `x\n    at ${MARKER} (/srv/${MARKER}.js:1:2)\n    at @omega/cli/${MARKER}.js:1:2`,
  "a line like a frame of a real Omega file": `x\n    at ${MARKER} (${OWN}:7777:7)`,
  long: `${MARKER} `.repeat(20_000),
};

describe("a crash report holds no text of the error", () => {
  for (const [label, message] of Object.entries(TEXTS)) {
    it(`message: ${label}`, () => {
      const report = buildScrubbedCrashReport(crash(message));
      expect(JSON.stringify(report)).not.toContain(MARKER);
      expect(JSON.stringify(report)).not.toContain("7777");
      expect(report.errorName).toBe("TypeError");
      expect(report.errorMessage).toBe("message not sent");
      expect(report.stackTrace).toBe(["TypeError", ...EXPECTED_FRAMES].join("\n"));
      // The fingerprint does not depend on the message.
      expect(report.crashFingerprint).toBe(
        buildScrubbedCrashReport(crash("other")).crashFingerprint,
      );
    });
  }

  it("the name and the code are known ones, or are left out", () => {
    const named = buildScrubbedCrashReport(crash("x", { name: `${MARKER}Error`, code: MARKER }));
    expect(named).toMatchObject({ errorName: "Error", errorMessage: "message not sent" });
    expect(JSON.stringify(named)).not.toContain(MARKER);
    for (const code of ["OMEGA_MEMORY_KIND_UNSUPPORTED", "ENOENT", "ERR_INVALID_ARG_TYPE"]) {
      const report = buildScrubbedCrashReport(crash("x", { name: "MemoryMgmtError", code }));
      expect(report.errorMessage).toBe(`message not sent (${code})`);
      expect(report.stackTrace.split("\n")[0]).toBe(`MemoryMgmtError [${code}]`);
    }
    for (const code of ["OMEGA_with words", "ERR_ZEBRAFINCH", 42, { MARKER }])
      expect(buildScrubbedCrashReport(crash("x", { code })).errorMessage).toBe("message not sent");
  });

  it("grouped errors, thrown texts and odd values", () => {
    const grouped = new AggregateError([new Error(MARKER), MARKER], `all ${MARKER}`);
    const broken = new Error("x");
    Object.defineProperty(broken, "stack", {
      get() {
        throw new Error(MARKER);
      },
    });
    const values = [grouped, MARKER, { message: MARKER, name: MARKER, stack: MARKER }, broken];
    for (const value of [...values, null, undefined, 7]) {
      const report = buildScrubbedCrashReport(value);
      expect(JSON.stringify(report)).not.toContain(MARKER);
      expect(isCrashMessage(report.errorMessage)).toBe(true);
      expect(isCrashStack(report.stackTrace)).toBe(true);
    }
    expect(buildScrubbedCrashReport(grouped).errorName).toBe("AggregateError");
  });

  it("a real error of this package keeps its frame", () => {
    expect(buildScrubbedCrashReport(new RangeError(MARKER)).stackTrace).toMatch(
      /^RangeError\n {4}at @omega\/cli\/src\/telemetry\/crash-frames\.test\.ts:\d+:\d+\n/u,
    );
  });

  it("the fingerprint tells two places in one file apart", () => {
    const at = (line: number) => {
      const error = new Error("x");
      error.stack = `Error: x\n    at ${OWN}:${line}:5\n    at ${OWN}:9:9`;
      return buildScrubbedCrashReport(error).crashFingerprint;
    };
    expect(at(10)).toBe(at(10));
    expect(at(10)).not.toBe(at(11));
  });

  it("never looks at a network share", () => {
    for (const place of ["//server/share/x.js", "\\\\server\\share\\x.js", "file://server/x.js"])
      expect(omegaPackageFile(place)).toBeUndefined();
  });

  it("the check before sending drops a crash text in any other form", () => {
    const sent = sanitizeTelemetryProperties("cli_crash", {
      error_name: `${MARKER}Error`,
      error_message: `Unsupported memory kind: ${MARKER}`,
      stack_trace: `Error: ${MARKER}\n    at @omega/cli/dist/x.js:1:2`,
    });
    expect(Object.keys(sent)).toEqual([]);
    for (const text of [
      `Error\n    at @omega/${MARKER}/x.js:1:2`,
      `Error\n    at @omega/cli/a ${MARKER}.js:1:2`,
      `Error\n    at @omega/cli/../${MARKER}.js:1:2`,
      `Error\n${MARKER}`,
      `Error [${MARKER}]`,
      "Error\n",
    ])
      expect(isCrashStack(text), text).toBe(false);
  });
});

describe("crash events in the offline queue", () => {
  const env = {
    OMEGA_HOME: dir,
    HOME: dir,
    USERPROFILE: dir,
    OMEGA_POSTHOG_KEY: "test_posthog_key_crash_frames",
    OMEGA_POSTHOG_HOST: "http://127.0.0.1:9",
  } as NodeJS.ProcessEnv;

  it("an older version's texts are taken out, today's report stays as it is", async () => {
    const client = createTelemetryClient({ env, allowInTest: true });
    client.captureCrash("cli_crash", crash(TEXTS["several lines"], { code: "ENOENT" }));
    client.dispose();
    const file = telemetryQueuePath(env);
    const [today] = JSON.parse(readFileSync(file, "utf8")) as Record<string, never>[];
    expect(JSON.stringify(today)).not.toContain(MARKER);
    const old = structuredClone(today) as unknown as { properties: Record<string, unknown> };
    old.properties["error_name"] = `${MARKER}Error`;
    old.properties["error_message"] = `Unsupported memory kind: ${MARKER}`;
    old.properties["stack_trace"] =
      `Error: Unsupported ${MARKER}\n${MARKER}\n    at put (<repo>/node_modules/@future-agi/omega/a.mjs:1:2)\n    at ${MARKER} (<path>:3:4)`;
    writeFileSync(file, JSON.stringify([old, today]));

    const [first, second] = loadTelemetryQueue(env);
    expect(JSON.stringify(first)).not.toContain(MARKER);
    expect(first!.properties).toMatchObject({
      error_name: "Error",
      error_message: "message not sent",
      stack_trace: "Error\n    (2 other frames)",
    });
    expect(first!.properties["crash_fingerprint"]).not.toBe(
      second!.properties["crash_fingerprint"],
    );
    expect(second).toEqual(today);

    // A send that fails puts the events back, still without the texts.
    expect(await runTelemetryFlushChild({ env, allowInTest: true })).toBe(0);
    expect(readFileSync(file, "utf8")).not.toContain(MARKER);
  });
});

it("the other sender has the same rules", () => {
  const core = path.join(path.dirname(HERE), "../../../core/src/oss-telemetry/crash-frames.ts");
  expect(readFileSync(core, "utf8")).toBe(readFileSync(OWN, "utf8"));
});
