import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildScrubbedCrashReport, scrubCrashText } from "../telemetry/crash-scrub.js";
import { scrubJsonValue, scrubText } from "./atif-trajectory.js";
import { redactSensitiveText } from "./sensitive-text-redaction.js";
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

describe("text next to another credential, on every surface of a run", () => {
  const VALUE = fake("correct", "horse");
  const FIRST = fake("evxav", "kr2x");
  const home = { homeDir: "/nonexistent-home" };
  const share = (text: string): string => redactForShare(text, []);
  const stored = async (text: string): Promise<string> => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-stored-text-"));
    dirs.push(dir);
    const bridge = createTrajectDbBridge({
      workspaceRoot: dir,
      storePath: path.join(dir, "trajectories.jsonl"),
      autoDetect: false,
    });
    const record = await bridge.recordTurn({
      workspace: dir,
      goal: text,
      model: "fixture",
      toolsUsed: [],
      filesChanged: [],
      verifyVerdict: "pass",
      status: "completed",
      lessons: [],
      tokens: { input: 1, output: 1 },
      costUsd: 0,
      durationMs: 1,
    });
    return record.goal;
  };

  it("masks both parameters of a query", async () => {
    for (const next of ["credential", "private_key", "authorization", "client_secret"]) {
      for (const lead of ["", "https://a.test/cb?"]) {
        const text = `${lead}session_key=${FIRST}&${next}=${VALUE}`;
        for (const masked of [share(text), scrubCrashText(text, home), await stored(text)]) {
          expect(masked, text).not.toContain(VALUE);
        }
      }
    }
  });

  it("masks the value below a name that has none", async () => {
    for (const text of [
      `db:\n  db_secret:\n  password: ${VALUE}\n`,
      `[db]\nrefresh_token = \ntoken = ${VALUE}\n`,
      `bad config client_secret:  token: ${VALUE}`,
    ]) {
      for (const masked of [share(text), scrubCrashText(text, home), await stored(text)]) {
        expect(masked, text).not.toContain(VALUE);
      }
      const report = buildScrubbedCrashReport(new Error(text), home);
      expect(`${report.errorMessage}\n${report.stackTrace}`, text).not.toContain(VALUE);
    }
  });

  it("keeps a document parseable whose secret names hold no text", async () => {
    for (const value of [
      { user: "ada", token: null },
      { user: "ada", token: 12345678, password: [12345678, 1] },
      { a: { password: 1234567, on: true }, secret: { v: null } },
      { note: "ok", list: [{ api_key: null }, { client_secret: -1.5e-7 }] },
    ]) {
      for (const text of [JSON.stringify(value), JSON.stringify(value, null, 2)]) {
        for (const masked of [share(text), await stored(text)]) {
          expect(Object.keys(JSON.parse(masked)), masked).toEqual(Object.keys(value));
          expect(masked).not.toContain("1234567");
        }
      }
    }
  });

  it("masks the next line's value in documents held in documents", async () => {
    for (const first of [
      `api_key="q1"`,
      `credentials: ${FIRST}`,
      `DB_PASSWORD=${FIRST}`,
      "Cookie: sid=abc",
    ]) {
      for (const next of ["password: ", 'webhook_secret: "', "X-Api-Key: "]) {
        const content = `${first}\n${next}${VALUE}${next.endsWith('"') ? '"' : ""}\nok`;
        const inner = JSON.stringify({ b: content });
        for (const text of [
          inner,
          JSON.stringify({ a: inner }),
          JSON.stringify({ a: JSON.stringify({ a: inner }) }),
        ]) {
          for (const masked of [share(text), await stored(text)]) {
            expect(masked, text).not.toContain(VALUE);
            let held: unknown = masked;
            while (typeof held === "string" && held.startsWith("{"))
              held = Object.values(JSON.parse(held) as object)[0];
            expect(held, text).toEqual(expect.any(String));
          }
        }
      }
    }
  });

  it("keeps a document held with its quotes written as escapes parseable", async () => {
    const held = JSON.stringify({ m: `token: facgh3&wuzuyw\r\npassword: ${GENERATED}` });
    const text = `{"a":"${held.replaceAll("\\", "\\\\").replaceAll('"', "\\u0022")}"}`;
    for (const masked of [share(text), await stored(text)]) {
      expect(masked).not.toContain(GENERATED);
      expect(Object.keys(JSON.parse(JSON.parse(masked).a))).toEqual(["m"]);
    }
  });

  it("masks the word after a password flag that already has a value", async () => {
    const word = fake("7f3a", "9c21d");
    for (const masked of [
      share(`mysql -psecret ${word}`),
      await stored(`mysql -psecret ${word}`),
    ]) {
      expect(masked).not.toContain(word);
    }
  });

  it("ends the value of a flag where the string it is in ends", () => {
    for (const command of [
      `run --api-key ${GENERATED}`,
      `run --password '${VALUE}'`,
      `run --token "${GENERATED}"`,
    ]) {
      for (const text of [
        JSON.stringify({ command, next: "kept" }),
        JSON.stringify([command, "kept"], null, 2),
      ]) {
        for (const masked of [share(text), redactSensitiveText(text)]) {
          expect(masked, text).not.toMatch(/correcthorse|Zq8fake0/);
          expect(Object.values(JSON.parse(masked) as object)[1], text).toBe("kept");
        }
      }
    }
  });

  it("masks a value in quotes that follows another credential in the same word", async () => {
    const word = "correcthorse";
    for (const line of [
      `https://a.test/cb?password=ab1cd2xyz&private_key="${word}" x`,
      `credential=ab1cd2xyz&passwd='${word}'`,
      `password: ab1cd2\nsession=1|authorization: ${word}`,
      `password: ab1cd2\nclient_secret = ${word}`,
      `password: ab1cd2\nhttps://a.test/cb?client_secret="${word}"&x=1`,
      `client_secret: \nprivate_key: "${word}"`,
    ]) {
      for (const text of [line, JSON.stringify({ note: line })]) {
        for (const masked of [share(text), await stored(text), redactSensitiveText(text)]) {
          expect(masked, text).not.toContain(word);
          if (text !== line) expect(Object.keys(JSON.parse(masked) as object)).toEqual(["note"]);
        }
      }
    }
  });

  it("reads long repeated text in bounded time", () => {
    const started = performance.now();
    for (const [seed, length] of [
      ["token-", 4_000],
      ["api_key: abc123xyz\\nfoo: bar ", 120_000],
      ["token: ", 120_000],
    ] as const) {
      redactForShare(seed.repeat(length / seed.length), []);
    }
    redactForShare(`--password ${"\\".repeat(60_000)}`, []);
    expect(performance.now() - started).toBeLessThan(3_000);
  }, 120_000);
});
