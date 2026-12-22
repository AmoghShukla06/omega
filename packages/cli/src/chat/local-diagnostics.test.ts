import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  loadLocalDiagnostics,
  localDiagnosticsPath,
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

  it.each([
    ["OpenAI project key", "sk-" + "proj-" + "Zq8vT3xL".repeat(5)], // gitleaks:allow -- fixture
    ["OpenAI service-account key", "sk-" + "svcacct-" + "Zq8vT3xL".repeat(4) + "_" + "Zq8vT3xL"], // gitleaks:allow -- fixture
    ["OpenAI admin key", "sk-" + "admin-" + "Zq8vT3xL".repeat(5)], // gitleaks:allow -- fixture
    ["OpenRouter key", "sk-or-" + "v1-" + "0a1b2c3d".repeat(8)] // gitleaks:allow -- fixture
  ])("redacts a dashed %s echoed in a provider error body", (_label, key) => {
    const redacted = redactSensitiveText(`404 {"error":"model not found for key ${key}"}`);
    expect(redacted).not.toContain(key);
    expect(redacted).not.toContain(key.slice(-16));
    expect(redacted).toContain("[redacted-key]");
  });

  it.each([
    ["Groq key", "gsk" + "_" + "Zq8vT3xL".repeat(4)], // gitleaks:allow -- fixture
    ["xAI key", "xai" + "-" + "Zq8vT3xL".repeat(4)], // gitleaks:allow -- fixture
    ["Hugging Face token", "hf" + "_" + "Zq8vT3xL".repeat(4) + "eU"], // gitleaks:allow -- fixture
    ["Stripe live secret key", "sk_" + "live_" + "Zq8vT3xL".repeat(3)], // gitleaks:allow -- fixture
    ["Stripe test restricted key", "rk_" + "test_" + "Zq8vT3xL".repeat(3)], // gitleaks:allow -- fixture
    ["webhook secret", "whsec" + "_" + "Zq8vT3xL".repeat(3) + "H1jK"] // gitleaks:allow -- fixture
  ])("redacts a %s echoed in free text", (_label, key) => {
    const redacted = redactSensitiveText(`401 invalid key ${key}`);
    expect(redacted).not.toContain(key);
    expect(redacted).toContain("[redacted-key]");
  });

  const DASHED_KEY = "sk-" + "proj-" + "Zq8vT3xL".repeat(5); // gitleaks:allow -- fixture
  it.each([
    ["a JSON \\n escape", `Model provider gateway failed: 404 ${JSON.stringify({ error: { message: `Invalid API key:\n${DASHED_KEY}` } })}`],
    ["a JSON \\t escape", `failed: ${JSON.stringify(`key:\t${DASHED_KEY}`)}`],
    ["a JSON \\u0022 escape", `failed: key \\u0022${DASHED_KEY}\\u0022`],
    ["percent-encoded =", `GET /v1?key%3D${DASHED_KEY}`],
    ["percent-encoded space", `Authorization: Bearer%20${DASHED_KEY}`],
    ["percent-encoded quote", `body=%22${DASHED_KEY}%22`],
    ["an underscore", `key_${DASHED_KEY}`]
  ])("redacts a key that follows %s", (_label, text) => {
    const redacted = redactSensitiveText(text);
    expect(redacted).not.toContain("Zq8vT3xL".repeat(3).slice(0, 20));
  });

  it("still leaves a word that merely contains sk- alone", () => {
    expect(redactSensitiveText("see task-abcdefghijklmnopqrst and disk-abcdefghijklmnopqrst")).toBe(
      "see task-abcdefghijklmnopqrst and disk-abcdefghijklmnopqrst"
    );
  });

  it("collapses Windows home paths too", () => {
    expect(redactSensitiveText("saw C:\\Users\\alice\\creds")).toContain("~\\creds");
    expect(redactSensitiveText("saw C:\\Users\\alice\\creds")).not.toContain("alice");
  });

  it("collapses a JSON-escaped Windows home path", () => {
    expect(redactSensitiveText('{"p":"C:\\\\Users\\\\alice\\\\x"}')).toBe('{"p":"~\\\\x"}');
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

describe("home-path rule keeps an Omega file under a folder named home (sl-B6)", () => {
  it("leaves a custom OMEGA_HOME file path alone", () => {
    expect(redactSensitiveText("user config : /tmp/qa/hrp/home/config.json"))
      .toBe("user config : /tmp/qa/hrp/home/config.json");
    expect(redactSensitiveText("/tmp/var/home/config.json")).toBe("/tmp/var/home/config.json");
    expect(redactSensitiveText("key: /srv/omega/home/local-diagnostics.key")).toBe("key: /srv/omega/home/local-diagnostics.key");
  });

  it.each([
    ["start of text", "/home/alice/x", "~/x"],
    ["after a space", "at /Users/alice/x", "at ~/x"],
    ["after a quote", "\"/home/alice/x\"", "\"~/x\""],
    ["after =", "HOME=/Users/alice", "HOME=~"],
    ["after :", "path:/home/alice/x", "path:~/x"],
    ["after (", "(/Users/alice/x)", "(~/x)"],
    ["a file URL", "file:///Users/alice/x", "file://~/x"],
    ["a JSON escape", String.raw`line\n/home/alice/x`, String.raw`line\n~/x`],
    ["a WSL mount", "/mnt/c/Users/alice/x", "/mnt/c~/x"],
    ["a macOS data volume", "/System/Volumes/Data/Users/alice/x", "/System/Volumes/Data~/x"],
    ["an atomic-desktop home", "/var/home/alice/x", "/var~/x"],
    ["a FreeBSD home", "cwd: /usr/home/alice/proj", "cwd: /usr~/proj"],
    ["a Solaris home", "/export/home/alice/proj", "/export~/proj"],
    ["an NFS home", "/srv/nfs/home/alice/.ssh/id_rsa", "/srv/nfs~/.ssh/id_rsa"],
    ["a relative home", "./home/alice/x", ".~/x"],
    ["a dotted username", "/data/home/alice.json/x", "/data~/x"],
    ["a dotted username at the end", "/usr/home/alice.smith", "/usr~"],
    ["a JSON-escaped newline before a file name", String.raw`/home/alice\nconfig.json\n`, "~"],
    ["a semicolon before a file name", "/home/alice;x.json;", "~"],
    ["a comma before a key file", "/home/alice,notes.key)", "~"],
    ["a username that ends in .json", "/home/alice.json", "~"],
    ["a dotted file name as a username with more path", "/home/alice.config.json/x", "~/x"],
    ["a file name as a username with more path", "/home/config.json/x", "~/x"]
  ])("still hides the username %s", (_label, raw, expected) => {
    const redacted = redactSensitiveText(raw);
    expect(redacted).toBe(expected);
    expect(redacted).not.toContain("alice");
  });
});
