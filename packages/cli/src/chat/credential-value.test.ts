import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import {
  credentialValueMustBeHidden,
  isCredentialKeyName,
  isNotSecretValue,
  looksLikeSecretValue
} from "./credential-value.js";
import { safeTuiText } from "./tui/error-safety.js";

/**
 * OMEGA-QA-040 / OMEGA-QA-035 — the must-redact / must-keep table.
 *
 * Every MUST-KEEP row is a value the product needs the operator to read: a placeholder to fill in, a
 * path to set, a budget, a protocol id, a command queue. Every MUST-REDACT row is key material or an
 * opaque value under a key that names a credential. Both lists are executable; a change to the shape
 * rules that moves a row fails here rather than in a user's terminal.
 */

/** Values that must survive a scrubber even under a key called `token` / `secret` / `credentials`. */
const MUST_KEEP: readonly [string, string][] = [
  ["readiness placeholder", "<answers.json>"],
  ["readiness placeholder (file)", "<file>"],
  ["readiness placeholder (dir)", "<dir>"],
  ["bracket placeholder", "<path-to-service-account.json>"],
  ["square-bracket placeholder", "[command]"],
  ["curly placeholder", "{name}"],
  ["placeholder closing an optional flag", "<absolute-path>]"],
  ["token budget", "1000"],
  ["cost budget", "1.5"],
  ["boolean", "false"],
  ["null", "null"],
  ["structural leftover from a regex sweep", "["],
  ["absolute path", "/Users/me/keys/sa.json"],
  ["home-relative path", "~/keys/sa.json"],
  ["relative path", "./secrets/creds.json"],
  ["windows path", "C:\\keys\\sa.json"],
  ["slash command", "/setup"],
  ["documentation stand-in", "PATH_TO_KEY"],
  ["another stand-in", "your-key.json"],
  ["elision", "…"],
  ["protocol id", "omega-profiles/v1"],
  ["longer protocol id", "omega-chat-agent-inventory/v0"],
  ["timestamp", "2026-09-02T03:13:24.661Z"],
  ["url", "https://example.com/docs/auth"],
  ["command queue", "/setup status --json -> /setup next --json"],
  // code that names or reads a credential is not the credential.
  ["credential env-var name", "OPENROUTER_API_KEY"],
  ["token env-var name", "GITHUB_TOKEN"],
  ["python env lookup inside a call", "len(os.environ["],
  ["python env index", "os.environ["],
  ["python getenv", "os.getenv("],
  ["node env property", "process.env.OPENAI_API_KEY"],
  ["trimmed python env lookup", "os.environ['OPENAI_API_KEY'].strip()"]
];

/** Values that must NOT survive under a credential key, including opaque words and sentences. */
const MUST_REDACT: readonly [string, string][] = [
  ["sentence under a credential key", "no obvious secret values in chat config"],
  ["openai key", "sk-abcdefghijklmnop1234"],
  ["anthropic key", "sk-ant-api03-AbCdEfGhIjKlMnOp"],
  ["openai project key", "sk-" + "proj-" + "zq8vt3xl".repeat(4)], // gitleaks:allow -- fixture
  ["openrouter key", "sk-or-" + "v1-" + "0a1b2c3d".repeat(4)], // gitleaks:allow -- fixture
  ["groq key", "gsk" + "_" + "Zq8vT3xL".repeat(4)], // gitleaks:allow -- fixture
  ["xai key", "xai" + "-" + "Zq8vT3xL".repeat(4)], // gitleaks:allow -- fixture
  ["hugging face token", "hf" + "_" + "Zq8vT3xL".repeat(4) + "eU"], // gitleaks:allow -- fixture
  ["stripe live key", "sk_" + "live_" + "Zq8vT3xL".repeat(3)], // gitleaks:allow -- fixture
  ["webhook secret", "whsec" + "_" + "Zq8vT3xL".repeat(3) + "H1jK"], // gitleaks:allow -- fixture
  ["github pat", "ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"],
  ["slack bot token", "xoxb-1111111111-2222222222-abcdefghijklmnop"], // gitleaks:allow -- fixture
  ["aws access key id", "AKIAIOSFODNN7EXAMPLE"],
  ["google api key", "AIzaSyA1234567890abcdefghijklmnopqrstu"], // gitleaks:allow -- fixture
  ["jwt", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.s5rEs7uperSecretSig"], // gitleaks:allow -- fixture
  ["hex blob", createHash("sha256").update("omega-fixture-os-api-key").digest("hex").slice(0, 48)], // derived at runtime: no key-shaped literal in the tree
  ["aws secret access key", "wJalrXUtnFEMIK7MDENGbPxRfiCYEXAMPLEKEY"],
  ["opaque word under a credential key", "opaque-value"],
  ["opaque word closing an optional flag", "opaque-value]"],
  ["argv secret", "omega-argv-api-secret"],
  ["escaped json secret", "omega-escaped-client-secret"],
  ["this module's own marker, so a later rule can normalise it", "[redacted-key]"],
  // upper-snake values that do not end in a credential word, and bare calls, stay hidden.
  ["opaque upper-snake value without a credential suffix", "HUNTER_TWO"],
  ["opaque bare word call", "Pass(word1"],
  ["opaque fallback secret after an env lookup", "process.env.T||Ab3dEf9hJk2LmN0pQr5StUv"]
];

describe("isCredentialKeyName", () => {
  it.each(["passphrase", "passphrases", "PASS_PHRASE", "pass-phrases"])("recognises %s", (key) => {
    expect(isCredentialKeyName(key)).toBe(true);
  });

  it("normalises punctuation and case", () => {
    for (const key of ["api_key", "apiKey", "API-KEY", "token", "clientSecret", "credentials"]) {
      expect(isCredentialKeyName(key)).toBe(true);
    }
  });

  it("does not claim keys that merely contain a credential word", () => {
    for (const key of ["tokenBudget", "credentialPosture", "signature", "vendor", "authMode", "memoryNamespace"]) {
      expect(isCredentialKeyName(key)).toBe(false);
    }
  });
});

describe("looksLikeSecretValue — positive evidence, whatever the key is called", () => {
  it.each(MUST_REDACT.filter(([label]) => !/opaque|argv|escaped|marker|sentence/u.test(label)))(
    "recognises %s",
    (_label, value) => {
      expect(looksLikeSecretValue(value)).toBe(true);
    }
  );

  it("does not fire on a protocol id, a path, or a sentence", () => {
    for (const value of ["omega-chat-agent-inventory/v0", "/Users/me/keys/sa.json", "no pinned context yet"]) {
      expect(looksLikeSecretValue(value)).toBe(false);
    }
  });
});

describe("isNotSecretValue — provably harmless shapes", () => {
  it.each(MUST_KEEP)("keeps %s", (_label, value) => {
    expect(isNotSecretValue(value)).toBe(true);
  });

  it.each(MUST_REDACT)("does not vouch for %s", (_label, value) => {
    expect(isNotSecretValue(value)).toBe(false);
  });
});

describe("credentialValueMustBeHidden — the verdict under a credential key", () => {
  it.each(MUST_KEEP)("shows %s", (_label, value) => {
    expect(credentialValueMustBeHidden(value)).toBe(false);
  });

  it.each(MUST_REDACT)("hides %s", (_label, value) => {
    expect(credentialValueMustBeHidden(value)).toBe(true);
  });
});

/** A sentence is safe as ordinary JSON content, not as evidence that a credential is harmless. */
const MUST_KEEP_NON_CREDENTIAL: readonly [string, string][] = [
  ["sentence", "no obvious secret values in chat config"]
];

describe("safeTuiText — must-keep values under a non-credential key", () => {
  it.each(MUST_KEEP_NON_CREDENTIAL)("keeps %s", (_label, value) => {
    expect(JSON.parse(safeTuiText(JSON.stringify({ message: value })))).toEqual({ message: value });
  });
});

// Only argument-free Omega templates are harmless; all fixture values below are fake.
describe("Omega command template credential verdict", () => {
  it.each([
    "omega auth login --anthropic --api-key",
    "omega auth login --openai --api-key",
    "omega auth login --api-key --openai",
    "omega auth-login --api-key",
    `omega ${"a".repeat(110)} --x`
  ])("keeps the argument-free template %j", (value) => {
    expect(isNotSecretValue(value)).toBe(true);
    expect(credentialValueMustBeHidden(value)).toBe(false);
  });

  it.each([
    "omega auth login --api-key sk-fixture-abcdefghijklmnop1234",
    "omega auth login --api-key=sk-fixture",
    "omega auth login --api-key correct horse",
    "Run omega auth login --api-key now",
    "npx omega auth login --api-key",
    "omega correct horse battery staple",
    "omega auth login --api-key\tsk-fixture",
    "OMEGA auth login --api-key",
    "omega auth login --api-key --x9",
    "correct horse battery staple",
    "omega --api-key",
    "omega auth2 --api-key",
    "omega auth login -k",
    "omega auth login --api-key <file>",
    'omega auth login --api-key "fixture"',
    "omega auth login --api-key now",
    "omega  auth login --api-key",
    "omega auth login  --api-key",
    "omega auth login --api-key ",
    " omega auth login --api-key",
    '"omega auth login --api-key"',
    "omega auth login\t--api-key",
    "omega auth login\n--api-key",
    "omega auth login\u00a0--api-key",
    "omega auth login\u2003--api-key",
    "omega auth login\n --api-key",
    "omega auth login --api-key\n",
    "omega auth login --api-key\t",
    "omega auth login --api-key\u00a0",
    "\tomega auth login --api-key",
    `omega ${"a".repeat(111)} --x`
  ])("hides the non-template %j", (value) => {
    expect(isNotSecretValue(value)).toBe(false);
    expect(credentialValueMustBeHidden(value)).toBe(true);
  });
});
