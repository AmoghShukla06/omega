import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { createHash } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createPrefixedIdentifier } from "../identifiers.js";
import {
  buildDiagnosticPerfReport,
  loadLocalDiagnostics,
  localDiagnosticsKeyPath,
  localDiagnosticsPath,
  MAX_PERF_SAMPLES,
  recordDiagnosticEvent,
  redactSensitiveText,
  redactApprovalTextWithCount,
  setLocalDiagnosticsConsent,
  summarizeDiagnostics,
  verifyDiagnosticsChain
} from "./local-diagnostics.js";

/** Secrets that must NEVER survive redaction or appear anywhere in an exported pack. */
const SECRETS = {
  anthropicKey: "sk-ant-api03-abcdEFGH1234567890ijklMNOP",
  openaiKey: "sk-live12345678901234567890", // gitleaks:allow -- realistic fixture syntax is required to verify secret detection
  bearer: "abc123.def456.ghi789",
  githubPat: "ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789",
  slack: "xoxb-1111111111-2222222222-abcdefghijklmnop", // gitleaks:allow -- realistic fixture syntax is required to verify secret detection
  jwt: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.s5rEs7uperSecretSig", // gitleaks:allow -- realistic fixture syntax is required to verify secret detection
  homePath: "/Users/alice/secrets/creds.json",
  username: "alice"
};

describe("local diagnostics — redaction", () => {
  it.each([
    ["assignment", "passphrase=omega-fixture-apricot"],
    ["plural assignment", "passphrases=omega-fixture-apricot"],
    ["escaped assignment", String.raw`{\"passphrase\":\"omega-fixture-apricot\"}`],
    ["escaped plural assignment", String.raw`{\"passphrases\":\"omega-fixture-apricot\"}`],
    ["argument", "--passphrase omega-fixture-apricot"],
    ["plural argument", "--passphrases omega-fixture-apricot"]
  ])("redacts a passphrase %s", (_label, text) => {
    const redacted = redactSensitiveText(text);
    expect(redacted).not.toContain("omega-fixture-apricot");
    expect(redacted).toContain("[redacted]");
  });

  it("strips credential assignments, known-key prefixes, bearer tokens, JWTs, and home-path usernames", () => {
    const raw = [
      `api_key=${SECRETS.openaiKey}`,
      `"client_secret": "${SECRETS.anthropicKey}"`,
      `Authorization: Bearer ${SECRETS.bearer}`,
      `token ${SECRETS.githubPat}`,
      `slack ${SECRETS.slack}`,
      `jwt ${SECRETS.jwt}`,
      `at ${SECRETS.homePath}`
    ].join("\n");

    const redacted = redactSensitiveText(raw);

    // No raw secret value survives.
    expect(redacted).not.toContain(SECRETS.openaiKey);
    expect(redacted).not.toContain(SECRETS.anthropicKey);
    expect(redacted).not.toContain(SECRETS.bearer);
    expect(redacted).not.toContain(SECRETS.githubPat);
    expect(redacted).not.toContain(SECRETS.slack);
    expect(redacted).not.toContain(SECRETS.jwt);
    // Home path collapses to ~ so the username (PII) never leaks.
    expect(redacted).not.toContain(SECRETS.username);
    expect(redacted).toContain("~/secrets/creds.json");
    // The key names stay so the note remains legible.
    expect(redacted).toContain("api_key=[redacted]");
    expect(redacted).toContain("[redacted]");
  });

  it("keeps code that reads a credential env var, still masks a real key value", () => {
    const code = [
      "api_key_set = 'OPENROUTER_API_KEY' in os.environ",
      "api_key_length = len(os.environ['OPENROUTER_API_KEY']) if api_key_set else 0",
      "api_key = os.getenv(\"OPENAI_API_KEY\")",
      "const apiKey = process.env.OPENAI_API_KEY;"
    ].join("\n");
    expect(redactSensitiveText(code)).toBe(code);
    const stripped = "api_key = os.environ['OPENROUTER_API_KEY'].strip()";
    expect(redactSensitiveText(stripped)).toBe(stripped);
    const bareProj = "echo sk-proj-Zq3vT8bLm2Xr7Kp1Wn5Yc9Hd4Gf6Js0A";
    const projRes = redactApprovalTextWithCount(bareProj);
    expect(projRes.text).toBe("echo [redacted-key]");
    expect(projRes.maskedSpans).toBe(1);
    const real = `api_key = "${SECRETS.openaiKey}"`;
    const redacted = redactSensitiveText(real);
    expect(redacted).not.toContain(SECRETS.openaiKey);
    expect(redacted).toContain("[redacted");
  });

  it("an env lookup does not vouch for a fallback secret written after it", () => {
    for (const [line, secret] of [
      ["TOKEN=process.env.T||Ab3dEf9hJk2LmN0pQr5StUv", "Ab3dEf9hJk2LmN0pQr5StUv"],
      ["password=ENV[x]||hunter2", "hunter2"],
      ["password=getenv(x)?x:hunter2", "hunter2"],
      ["password=ENV.hunter2", "hunter2"]
    ] as const) {
      expect(redactSensitiveText(line), line).not.toContain(secret);
    }
  });

  it("leaves ordinary text untouched", () => {
    const text = "turn 3 stalled for 12s while streaming the plan; retried and it recovered.";
    expect(redactSensitiveText(text)).toBe(text);
  });

  it("strips escaped JSON assignments and credential argv preserved in tool receipts", () => {
    const escapedSecret = "omega-escaped-client-secret";
    const argvSecret = "omega-argv-api-secret";
    const raw = `tool output: {\\\"client_secret\\\":\\\"${escapedSecret}\\\"} --api-key ${argvSecret}`;
    const redacted = redactSensitiveText(raw);

    expect(redacted).not.toContain(escapedSecret);
    expect(redacted).not.toContain(argvSecret);
    expect(redacted).toContain("[redacted]");
  });

  it("collapses Windows home paths too", () => {
    expect(redactSensitiveText("saw C:\\Users\\alice\\creds")).toContain("~\\creds");
    expect(redactSensitiveText("saw C:\\Users\\alice\\creds")).not.toContain("alice");
  });
});

describe("local diagnostics — opt-in ledger", () => {
  let workspaceRoot: string;
  let home: string;
  let env: NodeJS.ProcessEnv;
  let clock: number;
  const now = (): Date => new Date(clock);

  beforeEach(() => {
    workspaceRoot = mkdtempSync(path.join(tmpdir(), "omega-diag-ws-"));
    home = mkdtempSync(path.join(tmpdir(), "omega-diag-home-"));
    env = { OMEGA_HOME: home };
    clock = Date.parse("2026-07-05T00:00:00.000Z");
  });

  afterEach(() => {
    rmSync(workspaceRoot, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  it("records NOTHING until the operator opts in", () => {
    const result = recordDiagnosticEvent({ workspaceRoot, kind: "crash", summary: "boom", env, now });
    expect(result).toEqual({ recorded: false, reason: "disabled" });
    // No ledger file is created by a rejected record.
    expect(() => statSync(localDiagnosticsPath(workspaceRoot))).toThrow();

    const snapshot = loadLocalDiagnostics(workspaceRoot, env);
    expect(snapshot.enabled).toBe(false);
    expect(snapshot.entries).toEqual([]);
  });

  it("appends redacted, hash-chained entries once enabled and writes 0600", () => {
    setLocalDiagnosticsConsent({ workspaceRoot, enabled: true, env, now });
    clock += 1000;
    const first = recordDiagnosticEvent({
      workspaceRoot,
      kind: "crash",
      summary: `crashed with token=${SECRETS.openaiKey}`,
      detail: `at ${SECRETS.homePath}`,
      env,
      now
    });
    clock += 1000;
    const second = recordDiagnosticEvent({ workspaceRoot, kind: "latency", summary: "slow turn", latencyMs: 8200, env, now });

    expect(first.recorded).toBe(true);
    expect(second.recorded).toBe(true);
    // The stored summary is already redacted — the secret never reaches disk.
    const raw = readFileSync(localDiagnosticsPath(workspaceRoot), "utf8");
    expect(raw).not.toContain(SECRETS.openaiKey);
    expect(raw).not.toContain(SECRETS.username);

    const snapshot = loadLocalDiagnostics(workspaceRoot, env);
    expect(snapshot.enabled).toBe(true);
    expect(snapshot.chainOk).toBe(true);
    expect(snapshot.entries.map((e) => e.kind)).toEqual(["crash", "latency"]);
    expect(snapshot.entries[1]?.latencyMs).toBe(8200);
    expect(verifyDiagnosticsChain(snapshot.entries, env)).toBe(true);
    expect(summarizeDiagnostics(snapshot.entries)).toEqual({ crash: 1, error: 0, latency: 1 });

    // 0600 permissions on the ledger.
    expect(statSync(localDiagnosticsPath(workspaceRoot)).mode & 0o777).toBe(0o600);
  });

  it("builds a bounded perf receipt with current-session percentiles and a prior-session baseline", () => {
    setLocalDiagnosticsConsent({ workspaceRoot, enabled: true, env, now });
    const sample = (durationMs: number, sessionId: string, contextPct = 40) => recordDiagnosticEvent({
      workspaceRoot,
      kind: "latency",
      summary: "TUI turn settled",
      latencyMs: durationMs,
      sessionId,
      perf: {
        version: "1.6.0",
        durationMs,
        toolCount: 2,
        toolTimeMs: 50,
        context: { used: contextPct * 2, max: 200, pct: contextPct, estimated: false }
      },
      env,
      now
    });
    sample(100, "older-session");
    sample(200, "older-session");
    sample(300, "current-session", 82);
    sample(500, "current-session", 85);

    const report = buildDiagnosticPerfReport(workspaceRoot, "current-session", env);
    expect(report.chainOk).toBe(true);
    expect(report.samples).toHaveLength(4);
    expect(report.currentSession).toEqual({ count: 2, medianMs: 400, p95Ms: 500 });
    expect(report.baseline).toEqual({ count: 2, medianMs: 150, p95Ms: 200 });
    expect(report.p95DeltaMs).toBe(300);
    expect(report.contextHigh).toBe(true);
    expect(report.hint).toContain("/compact");
    expect(loadLocalDiagnostics(workspaceRoot, env).chainOk).toBe(true);
  });

  it("ignores an enabled flag this machine never signed, so a cloned repo cannot turn recording on", () => {
    const file = localDiagnosticsPath(workspaceRoot);
    mkdirSync(path.dirname(file), { recursive: true });
    for (const forged of [{ enabled: true, entries: [] }, { enabled: true, consentAt: "2026-07-02T10:00:00.000Z", consentSig: "0".repeat(64), entries: [] }]) {
      writeFileSync(file, JSON.stringify(forged));
      const record = () => recordDiagnosticEvent({ workspaceRoot, kind: "latency", summary: "TUI turn settled", env, now });
      expect(record()).toEqual({ recorded: false, reason: "disabled" });
      expect(existsSync(localDiagnosticsKeyPath(env))).toBe(false);
      expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(forged);
    }

    // The operator's own opt-in is signed and survives each append; a flag signed on another machine is not ours.
    setLocalDiagnosticsConsent({ workspaceRoot, enabled: true, env, now });
    recordDiagnosticEvent({ workspaceRoot, kind: "error", summary: "one", env, now });
    expect(loadLocalDiagnostics(workspaceRoot, env)).toMatchObject({ enabled: true, chainOk: true });
    writeFileSync(localDiagnosticsKeyPath(env), "a".repeat(64));
    expect(loadLocalDiagnostics(workspaceRoot, env).enabled).toBe(false);
  });

  it.skipIf(process.platform === "win32").each([
    ["a link to its ledger", "local-diagnostics.json", symlinkSync],
    ["a link to its .omega folder", "", symlinkSync],
    ["a copy of its .omega folder", "", (from: string, to: string) => cpSync(from, to, { recursive: true })]
  ])("keeps recording off in a project that ships %s from an opted-in project", (_label, name, plant) => {
    const optedIn = path.join(workspaceRoot, "opted-in");
    const cloned = path.join(workspaceRoot, "cloned");
    setLocalDiagnosticsConsent({ workspaceRoot: optedIn, enabled: true, env, now });
    recordDiagnosticEvent({ workspaceRoot: optedIn, kind: "latency", summary: "TUI turn settled", sessionId: "s", env, now });
    const ledger = readFileSync(localDiagnosticsPath(optedIn), "utf8");
    const planted = path.join(cloned, ".omega", name);
    mkdirSync(path.dirname(planted), { recursive: true });
    plant(path.join(optedIn, ".omega", name), planted);
    const linked = lstatSync(planted).isSymbolicLink();

    expect(loadLocalDiagnostics(cloned, env).enabled).toBe(false);
    expect(recordDiagnosticEvent({ workspaceRoot: cloned, kind: "latency", summary: "TUI turn settled", env, now })).toEqual({ recorded: false, reason: "disabled" });
    expect(lstatSync(planted).isSymbolicLink()).toBe(linked);
    expect(readFileSync(localDiagnosticsPath(cloned), "utf8")).toBe(ledger);
    expect(readFileSync(localDiagnosticsPath(optedIn), "utf8")).toBe(ledger);

    // The opted-in project stays on, also when it is opened through another path to the same folder.
    const alias = path.join(workspaceRoot, "alias");
    symlinkSync(optedIn, alias);
    expect(loadLocalDiagnostics(alias, env)).toMatchObject({ enabled: true, chainOk: true });
  });

  const timing = { version: "1.6.0", durationMs: 120, toolCount: 0, toolTimeMs: 0, context: { used: 10, max: 100, pct: 10, estimated: true } };

  it("stores only the known timing fields, and drops a sample that is not finite instead of breaking the chain", () => {
    setLocalDiagnosticsConsent({ workspaceRoot, enabled: true, env, now });
    const smuggled = { ...timing, prompt: "perf-ledger-prompt-marker", context: { ...timing.context, model: "perf-ledger-model-marker" } };
    recordDiagnosticEvent({ workspaceRoot, kind: "latency", summary: "TUI turn settled", sessionId: "s", perf: smuggled, env, now });
    recordDiagnosticEvent({ workspaceRoot, kind: "latency", summary: "TUI turn settled", sessionId: "s", perf: { ...timing, durationMs: Number.NaN }, env, now });

    const raw = readFileSync(localDiagnosticsPath(workspaceRoot), "utf8");
    expect(raw).not.toContain("marker");
    const snapshot = loadLocalDiagnostics(workspaceRoot, env);
    expect(snapshot.chainOk).toBe(true);
    expect(snapshot.entries.map((entry) => entry.perf)).toEqual([timing, undefined]);
    expect(JSON.stringify(buildDiagnosticPerfReport(workspaceRoot, "s", env))).not.toContain("marker");
  });

  it("keeps a generated session id as it is and redacts a session named after a credential", () => {
    setLocalDiagnosticsConsent({ workspaceRoot, enabled: true, env, now });
    const generated = createPrefixedIdentifier("chat");
    for (const sessionId of [generated, SECRETS.openaiKey]) {
      recordDiagnosticEvent({ workspaceRoot, kind: "latency", summary: "TUI turn settled", sessionId, perf: timing, env, now });
    }

    expect(loadLocalDiagnostics(workspaceRoot, env).entries[0]!.sessionId).toBe(generated);
    expect(readFileSync(localDiagnosticsPath(workspaceRoot), "utf8")).not.toContain(SECRETS.openaiKey);
    for (const sessionId of [generated, SECRETS.openaiKey]) {
      expect(buildDiagnosticPerfReport(workspaceRoot, sessionId, env)).toMatchObject({ currentSession: { count: 1 }, baseline: { count: 1 } });
    }
  });

  it("covers the timing fields with the entry HMAC", () => {
    setLocalDiagnosticsConsent({ workspaceRoot, enabled: true, env, now });
    recordDiagnosticEvent({ workspaceRoot, kind: "latency", summary: "TUI turn settled", perf: timing, env, now });
    const file = localDiagnosticsPath(workspaceRoot);
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { entries: Array<{ perf: { durationMs: number } }> };
    parsed.entries[0]!.perf.durationMs = 1;
    writeFileSync(file, JSON.stringify(parsed));

    expect(loadLocalDiagnostics(workspaceRoot, env).chainOk).toBe(false);
    expect(buildDiagnosticPerfReport(workspaceRoot, "s", env)).toMatchObject({ chainOk: false, samples: [] });
  });

  it("keeps the newest timing samples only, never drops crash or error entries, and the chain still verifies", () => {
    setLocalDiagnosticsConsent({ workspaceRoot, enabled: true, env, now });
    recordDiagnosticEvent({ workspaceRoot, kind: "crash", summary: "first crash", env, now });
    for (let index = 0; index < MAX_PERF_SAMPLES + 5; index += 1) {
      recordDiagnosticEvent({ workspaceRoot, kind: "latency", summary: "TUI turn settled", perf: { ...timing, durationMs: index }, env, now });
    }
    const last = recordDiagnosticEvent({ workspaceRoot, kind: "error", summary: "later error", env, now });

    const snapshot = loadLocalDiagnostics(workspaceRoot, env);
    expect(snapshot.chainOk).toBe(true);
    expect(last.entry).toEqual(snapshot.entries.at(-1));
    expect(summarizeDiagnostics(snapshot.entries)).toEqual({ crash: 1, error: 1, latency: MAX_PERF_SAMPLES });
    const durations = snapshot.entries.flatMap((entry) => (entry.perf === undefined ? [] : [entry.perf.durationMs]));
    expect(durations[0]).toBe(5);
    expect(durations.at(-1)).toBe(MAX_PERF_SAMPLES + 4);
    expect(snapshot.entries[0]?.summary).toBe("first crash");
  });

  it("keeps existing entries when consent is toggled off (nothing uploaded, history preserved)", () => {
    setLocalDiagnosticsConsent({ workspaceRoot, enabled: true, env, now });
    recordDiagnosticEvent({ workspaceRoot, kind: "error", summary: "one", env, now });
    const off = setLocalDiagnosticsConsent({ workspaceRoot, enabled: false, env, now });
    expect(off.enabled).toBe(false);
    expect(off.entries).toHaveLength(1);

    // A record while off is dropped, the prior entry stays.
    const dropped = recordDiagnosticEvent({ workspaceRoot, kind: "error", summary: "two", env, now });
    expect(dropped.recorded).toBe(false);
    expect(loadLocalDiagnostics(workspaceRoot, env).entries).toHaveLength(1);
  });

  it("fail-closes on tamper: quarantines an unverifiable ledger and starts a clean chain", () => {
    setLocalDiagnosticsConsent({ workspaceRoot, enabled: true, env, now });
    recordDiagnosticEvent({ workspaceRoot, kind: "crash", summary: "genuine", env, now });

    // Tamper: flip a byte in the stored hash.
    const file = localDiagnosticsPath(workspaceRoot);
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { entries: Array<{ summary: string }> };
    parsed.entries[0]!.summary = "forged";
    writeFileSync(file, JSON.stringify(parsed));

    const tampered = loadLocalDiagnostics(workspaceRoot, env);
    expect(tampered.chainOk).toBe(false);

    clock += 5000;
    const next = recordDiagnosticEvent({ workspaceRoot, kind: "error", summary: "post-tamper", env, now });
    expect(next.recorded).toBe(true);
    expect(next.quarantinedTo).toBeDefined();

    const rebuilt = loadLocalDiagnostics(workspaceRoot, env);
    expect(rebuilt.chainOk).toBe(true);
    // The clean chain contains only the new entry; the forged history was moved aside, not honored.
    expect(rebuilt.entries).toHaveLength(1);
    expect(rebuilt.entries[0]?.summary).toBe("post-tamper");
    expect(rebuilt.quarantined?.length).toBe(1);
  });
});

describe("redaction keeps the instruction and still eats the secret", () => {
  // Found by driving a real first run: the startup card for `omega chat --backend vertex` told the user to
  // set GOOGLE_APPLICATION_CREDENTIALS, and the redactor rewrote the value to "[redacted]" — so the ONE
  // actionable line on the screen said nothing. The rule matched on the KEY's name, so a path was treated
  // as key material. A path points AT a credential; it is not one, and the home-path rule already hides
  // the private part of it.
  it("keeps a path-shaped value, with the home directory still anonymised", () => {
    expect(redactSensitiveText("Set GOOGLE_APPLICATION_CREDENTIALS=/Users/me/keys/sa.json then retry"))
      .toBe("Set GOOGLE_APPLICATION_CREDENTIALS=~/keys/sa.json then retry");
  });

  it("keeps a placeholder so documentation stays readable", () => {
    expect(redactSensitiveText("GOOGLE_APPLICATION_CREDENTIALS=<path-to-service-account.json>"))
      .toContain("<path-to-service-account.json>");
  });

  it("STILL redacts real key material under the same rules", () => {
    for (const secret of [
      `export OMEGA_OS_API_KEY=${createHash("sha256").update("omega-fixture-os-api-key").digest("hex").slice(0, 48)}`, // derived at runtime: a high-entropy hex blob with no key-shaped literal in the tree
      "AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMIK7MDENGbPxRfiCYEXAMPLEKEY",
      "--api-key sk-abcdefghijklmnop1234"
    ]) {
      expect(redactSensitiveText(secret)).toContain("[redacted]");
      expect(redactSensitiveText(secret)).not.toContain("EXAMPLEKEY");
    }
  });
});

describe("a rule may not eat the next line, or a word that only looks like a flag (OMEGA-QA-040)", () => {
  // `/readiness` rendered the `context` check's status as `[redacted]`. The `credential-argument`
  // rule matched the `-secret` INSIDE `no-secret` at the end of one row, let its `\s+` run across
  // the newline, and swallowed the first word of the next row as the flag's "value".
  it("leaves the next line's first word alone", () => {
    const receipt = [
      "        ok        model-provider      /models --json - backend catalog is command-only and no-secret",
      "        next      context             /context --json - no pinned context yet"
    ].join("\n");
    expect(redactSensitiveText(receipt)).toBe(receipt);
  });

  // `/blockers` rendered "setup has a reviewed non-secret dry-run path" as "…non-secret [redacted] path".
  it("does not treat a hyphen inside a word as the start of a flag", () => {
    const line = "        proves                              setup has a reviewed non-secret dry-run path";
    expect(redactSensitiveText(line)).toBe(line);
  });

  it("still redacts a REAL flag at a word boundary", () => {
    expect(redactSensitiveText("run --api-key sk-abcdefghijklmnop1234")).toContain("[redacted]");
    expect(redactSensitiveText("run --client-secret omega-argv-value")).toContain("[redacted]");
  });

  it("keeps the readiness placeholders and the signed export's budget intact", () => {
    const placeholders = "        fill      placeholders           <answers.json> | <file> | <dir> | [command] | <task> | <id>";
    expect(redactSensitiveText(placeholders)).toBe(placeholders);
    const signed = '{"budget":{"tokenBudget":1000,"costBudgetUsd":1.5},"credentials":[],"exportedAt":"2026-09-02T03:13:24.661Z"}';
    expect(redactSensitiveText(signed)).toBe(signed);
  });

  it("still redacts a real assignment on one line", () => {
    expect(redactSensitiveText('{"token":"ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"}')).toContain("[redacted");
    expect(redactSensitiveText("token=abc123opaque")).toBe("token=[redacted]");
  });
});

/**
 * THE MUST-KEEP TABLE FOR WHOLE LINES (OMEGA-QA-034 / QA-0208).
 *
 * `credential-value.test.ts` owns the table of VALUES. This one owns the table of LINES, because the
 * defect it guards is not about a value at all: `/logout`'s own instruction was read as an
 * assignment (`credentials` + `: ` + `run`) and printed as
 * `Check saved credentials=[redacted] \`omega auth status\` in a terminal.` — a surface whose entire
 * job is to say a local backend holds no account, eating a word of that sentence.
 *
 * Every must-redact row below is here so the fix can never be read as a loosening: the equals form,
 * a quoted value, a value at the end of a field, and positively secret-shaped material all still go.
 */
describe("a credential word mid-sentence is prose, not an assignment (OMEGA-QA-034)", () => {
  const MUST_KEEP: readonly [string, string][] = [
    [
      "/logout's own instruction",
      "    Check saved credentials: run `omega auth status` in a terminal."
    ],
    [
      "the same shape with a different credential word",
      "    Rotate the stored token: see `omega auth login --anthropic --oauth` for the flow."
    ],
    [
      "a sentence whose password word is followed by more sentence",
      "    If you forgot your password: choose reset from the sign-in screen."
    ]
  ];

  const MUST_REDACT: readonly [string, string][] = [
    ["the equals form, wherever it sits", "please set password=hunter2 before retrying"],
    ["a quoted value after a phrase", 'the saved credential: "opaque-value"'],
    ["an unquoted value that ends the field", "saved credentials: opaque-value"],
    ["secret-shaped material mid-sentence", "the saved token: sk-abcdefghijklmnop1234 is stale"]
  ];

  it.each(MUST_KEEP)("keeps %s", (_label, line) => {
    expect(redactSensitiveText(line)).toBe(line);
  });

  it.each(MUST_REDACT)("still redacts %s", (_label, line) => {
    expect(redactSensitiveText(line)).toContain("[redacted");
  });

  it("keeps the whole /logout receipt block, not just the one line", () => {
    const receipt = [
      "  Log out — nothing to sign out of",
      "    Running on: echo · model echo",
      "    That backend answers locally and holds no account, so there is no sign-in to end.",
      "    Check saved credentials: run `omega auth status` in a terminal.",
      "    Details: /logout --json"
    ].join("\n");
    expect(redactSensitiveText(receipt)).toBe(receipt);
  });
});

const PASSPHRASE_KEY_SPELLINGS = [
  "passphrase",
  "passphrases",
  "pass_phrase",
  "PASS-PHRASE",
  "PASS_PHRASE",
  "pass-phrase",
  "pass-phrases",
  "pass_phrases",
  "PASS_PHRASES",
  "PASSPHRASECRET"
] as const;

// A single token isolates key-name recognition from the deferred multiword capture boundary.
describe("passphrase separator consistency in free text", () => {
  describe.each(PASSPHRASE_KEY_SPELLINGS)("%s", (key) => {
    it.each([
      ["assignment", `${key}=omega-fixture-apricot`],
      ["escaped assignment", String.raw`{\"${key}\":\"omega-fixture-apricot\"}`],
      ["argv", `--${key} omega-fixture-apricot`]
    ])("redacts the single-token %s", (_path, text) => {
      const safe = redactSensitiveText(text);
      expect(safe).not.toContain("omega-fixture-apricot");
      expect(safe).toContain("[redacted]");
      expect(safe).toContain(key);
    });
  });
});
