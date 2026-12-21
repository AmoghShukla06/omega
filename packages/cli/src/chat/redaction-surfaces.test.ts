import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildScrubbedCrashReport, scrubCrashText } from "../telemetry/crash-scrub.js";
import { scrubText } from "./atif-trajectory.js";
import { redactForShare } from "./share-surface.js";
import { createTrajectDbBridge } from "./trajectdb-bridge.js";

// Fixtures are joined at run time so no scanner reads a credential-shaped literal in this file.
const fake = (...parts: string[]): string => parts.join("");
const GENERATED = fake("Zq8fake0", "fake0fake0");
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("crash telemetry: the shared secret rules run first", () => {
  it("masks prefixed env names, JSON-quoted keys, JWTs and URL credentials of any scheme", () => {
    const jwt = fake("eyJhbGciOiJub25lIn0", ".eyJzdWIiOiJmYWtlIn0", ".ZmFrZWZha2Vz");
    for (const [text, value] of [
      [`Command failed: OPENAI_API_KEY=${GENERATED} node x.js`, GENERATED],
      [`Command failed: DB_PASSWORD=notarealpass1 npm run migrate`, "notarealpass1"],
      [
        `Request failed 401: {"api_key":"fakeplainkeyvalue","password":"notarealpass"}`,
        "fakeplainkeyvalue",
      ],
      [
        `Request failed 401: {"api_key":"fakeplainkeyvalue","password":"notarealpass"}`,
        "notarealpass",
      ],
      [`client_secret=${GENERATED}`, GENERATED],
      [`connect postgres://admin:${fake("FakePw", "1234")}@10.0.0.5:5432/app`, "FakePw1234"],
      [`Error: JWT expired ${jwt}`, jwt],
    ] as const) {
      expect(scrubCrashText(text, { homeDir: "/nonexistent-home" }), text).not.toContain(value);
    }
    const report = buildScrubbedCrashReport(
      new Error(`upstream 400 for {"apiKey":"${GENERATED}"}`),
      { homeDir: "/nonexistent-home" },
    );
    expect(report.errorMessage).not.toContain(GENERATED);
    expect(report.stackTrace).not.toContain(GENERATED);
  });
});

describe("ATIF trajectory text", () => {
  it("masks JSON held in a tool's text output by key", () => {
    const output = `{\n  "smtp": {"password": "not a real pass"},\n  "client_secret": "fakesecretvalue"\n}`;
    const scrubbed = scrubText(output);
    expect(scrubbed).not.toContain("not a real pass");
    expect(scrubbed).not.toContain("fakesecretvalue");
    expect(scrubText(`{"token":"fakeplainvalue"}\n{"ok":true}`)).not.toContain("fakeplainvalue");
  });
});

describe("/share export text", () => {
  it("masks the process's own credential values and JSON arrays under secret names", () => {
    expect(redactForShare(`your key ${GENERATED} works`, [GENERATED])).not.toContain(GENERATED);
    expect(redactForShare(`{"apiKeys": ["${GENERATED}"]}`, [])).not.toContain(GENERATED);
  });
});

describe("TrajectDB records", () => {
  it("applies the shared secret rules before a record is stored", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-tdb-redact-"));
    dirs.push(home);
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? "",
      HOME: home,
      OMEGA_HOME: path.join(home, ".omega"),
    };
    const bridge = createTrajectDbBridge({ workspaceRoot: home, env, autoDetect: false });
    const hub = fake("hf_", "FAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE00");
    const keyBody = fake("BODY", "0123456789");
    const dbPass = fake("fake", "pass99");
    const key = armor("PRIVATE KEY", fake("FAKEFAKE", keyBody));
    await bridge.recordTurn({
      workspace: home,
      goal: `use this key: ${hub} and ${key}`,
      model: "fixture",
      toolsUsed: [],
      filesChanged: [],
      verifyVerdict: "pass",
      status: "completed",
      lessons: [`connect failed: postgres://u:${dbPass}@db/x`],
      tokens: { input: 1, output: 1 },
      costUsd: 0,
      durationMs: 1,
    });
    const stored = readFileSync(bridge.storePath, "utf8");
    for (const value of [hub, keyBody, dbPass]) expect(stored).not.toContain(value);
  });
});

function armor(label: string, body: string): string {
  return [`-----BEGIN ${label}-----`, body, `-----END ${label}-----`].join("\n");
}
