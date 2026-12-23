import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildScrubbedCrashReport, scrubCrashText } from "../telemetry/crash-scrub.js";
import { scrubJsonValue, scrubText } from "./atif-trajectory.js";
import { extractChatShareWorkflow, redactForShare, renderChatShareHtml } from "./share-surface.js";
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

  it("masks every credential name of a structured value, below it too", () => {
    const value = {
      auth: "fakeplainvalue",
      DB_PASS: "fakeplainvalue",
      token: { value: "fakeplainvalue" },
      env: [{ name: "api_key", value: "fakeplainvalue" }],
      path: "a.ts",
    };
    const scrubbed = scrubJsonValue(value);
    expect(JSON.stringify(scrubbed)).not.toContain("fakeplainvalue");
    expect(scrubbed).toMatchObject({ path: "a.ts" });
  });
});

describe("/share export text", () => {
  it("masks the process's own credential values and JSON arrays under secret names", () => {
    expect(redactForShare(`your key ${GENERATED} works`, [GENERATED])).not.toContain(GENERATED);
    expect(redactForShare(`{"apiKeys": ["${GENERATED}"]}`, [])).not.toContain(GENERATED);
  });

  it("masks by name in a shared workflow, and keeps the rest of it", () => {
    const node = {
      id: "call",
      kind: "http",
      maxTokens: 256,
      headers: [{ name: "X-Api-Key", value: "fakeplainvalue" }],
    };
    const page = renderChatShareHtml({
      sessionId: "s1",
      workspace: "/w",
      createdAt: "2026-01-01T00:00:00.000Z",
      messages: [],
      workflow: { id: "handoff", nodes: [{ ...node, password: "fakeplainvalue" }] },
    });
    expect(page.html).not.toContain("fakeplainvalue");
    const workflow = extractChatShareWorkflow(page.html) as { nodes: Record<string, unknown>[] };
    expect(workflow).toMatchObject({
      id: "handoff",
      nodes: [{ id: "call", kind: "http", maxTokens: 256 }],
    });
    expect(Object.keys(workflow.nodes[0]!)).toEqual([...Object.keys(node), "password"]);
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

describe("JSON held in text on the text-only surfaces", () => {
  const value = "fake-unprefixed-value";
  const phrase = "correct horse battery staple";
  const json = JSON.stringify({ apiKeys: [value, value], passphrase: phrase });

  it("masks a list under a credential name and a passphrase of several words in TrajectDB records", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-tdb-json-"));
    dirs.push(home);
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? "",
      HOME: home,
      OMEGA_HOME: path.join(home, ".omega"),
    };
    const bridge = createTrajectDbBridge({ workspaceRoot: home, env, autoDetect: false });
    await bridge.recordTurn({
      workspace: home,
      goal: `use ${json}`,
      model: "fixture",
      toolsUsed: [],
      filesChanged: [],
      verifyVerdict: "pass",
      status: "completed",
      lessons: [`config: ${json}`],
      tokens: { input: 1, output: 1 },
      costUsd: 0,
      durationMs: 1,
    });
    const stored = readFileSync(bridge.storePath, "utf8");
    expect(stored).not.toContain(value);
    expect(stored).not.toContain(phrase);
  });

  it("masks them in crash telemetry", () => {
    const report = buildScrubbedCrashReport(new Error(`request failed: ${json}`), {
      homeDir: "/home/fixture",
    });
    expect(JSON.stringify(report)).not.toContain(value);
    expect(JSON.stringify(report)).not.toContain(phrase);
  });

  it("scrubs a crash of any size in bounded time", () => {
    const crafted = `${"secretkey".repeat(25_000)}id ${"_pass ".repeat(35_000)}`;
    const started = performance.now();
    scrubCrashText(crafted, { homeDir: "/home/fixture" });
    buildScrubbedCrashReport(new Error(crafted), { homeDir: "/home/fixture" });
    expect(performance.now() - started).toBeLessThan(3_000);
  }, 120_000);
});

describe("text on the surfaces that read it twice", () => {
  const VALUE = fake("hunter", "2x");
  const crash = (text: string): string => scrubCrashText(text, { homeDir: "/nonexistent-home" });
  const surfaces = [(text: string): string => redactForShare(text, []), crash];

  it("masks a named value on the line below another credential", () => {
    for (const first of [
      `Authorization: Token ${GENERATED}`,
      `curl -u ada:${GENERATED}`,
      `mysql -uroot -p${GENERATED}`,
      `sshpass -p ${GENERATED}`,
      `redis-cli -a ${GENERATED}`,
      `https://hooks.slack.com/services/T0/B0/${GENERATED}`,
      `https://x.blob.test/c?sv=1&sig=${GENERATED}`,
    ]) {
      for (const name of ["password", "client_secret", "token", "api_key"]) {
        for (const line of ["\n", "\r\n", "\n\n", "\n  ", "\t"]) {
          const content = `${first}${line}${name}: ${VALUE}\nok`;
          for (const text of [JSON.stringify({ path: "x", content }), content]) {
            for (const mask of surfaces) {
              expect(mask(text), text).not.toContain(VALUE);
              expect(mask(text), text).not.toContain(GENERATED);
            }
          }
        }
      }
    }
  });

  it("masks the value after a scheme or a name that stands where a value does", () => {
    for (const text of [
      `token=Bearer ${GENERATED}`,
      `secret=Basic ${GENERATED}`,
      `api_key=Token ${GENERATED}`,
      `sshpass -p password: ${VALUE}`,
      `token=${GENERATED}|password = ${VALUE}`,
    ]) {
      for (const mask of surfaces) {
        expect(mask(`Error: 401 for ${text}`), text).not.toMatch(/hunter2x|Zq8fake0/);
      }
    }
  });

  it("masks the value of a name that ends the word of a short value", () => {
    for (const next of [`secret='${VALUE}'`, `secret = ${VALUE}`, `secret: "${VALUE}"`]) {
      const text = `retry with private_key = ${VALUE}|${next}`;
      expect(crash(text), text).not.toContain(VALUE);
    }
  });
});
