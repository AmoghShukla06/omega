import { describe, expect, it } from "vitest";
import { createMemoryWriteGate } from "./gate.js";
import { redactFindings, scanSecretsAndPii } from "./secret-scan.js";

describe("secret scan: Stripe keys (red-team F3)", () => {
  it.each(["sk_live_" + "a1B2c3D4e5F6g7H8i9J0k1L2", "rk_live_" + "a1B2c3D4e5F6g7H8i9J0k1L2", "whsec_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3"])(
    "flags and redacts %s",
    (secret) => {
      const text = `stripe=${secret} ok`;
      const findings = scanSecretsAndPii(text);
      expect(findings.some((finding) => finding.detector === "secret.stripe-key")).toBe(true);
      expect(redactFindings(text, findings)).not.toContain(secret);
    }
  );
});

describe("secret scan: unprefixed secrets next to secret-like names", () => {
  const awsSecret = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYZQ4RTVBEXAMPLEKEY";
  const cases: readonly [string, string, string][] = [
    ["ini", `aws_secret_access_key = ${awsSecret}`, awsSecret],
    ["env", `export AWS_SECRET_ACCESS_KEY=${awsSecret}`, awsSecret],
    ["json", `{"aws_secret_access_key": "${awsSecret}"}`, awsSecret],
    ["yaml", `client_secret: 'Zq4RtVb0xk29Ls8mPq7Wn3Yd5Hf1Jc6A'`, "Zq4RtVb0xk29Ls8mPq7Wn3Yd5Hf1Jc6A"],
    ["token", `GITLAB_TOKEN=9f86d081884c7d659a2feaa0c55ad015`, "9f86d081884c7d659a2feaa0c55ad015"],
    ["password", `password=Tr0ub4dor&3xQ`, "Tr0ub4dor&3xQ"],
    ["api_key", `api_key: kQ8zT2vLm9XcW4nB7pRs`, "kQ8zT2vLm9XcW4nB7pRs"]
  ];
  it.each(cases)("redacts the value in %s form but keeps the name", (_label, text, secret) => {
    const redacted = redactFindings(text, scanSecretsAndPii(text));
    expect(redacted).not.toContain(secret);
    expect(redacted).toMatch(/secret|token|password|api_key/i);
  });
  it.each([
    "password: string",
    "api_key: your-api-key-here",
    "token = process.env.TOKEN",
    "Set the SECRET_KEY environment variable to a long random value.",
    "password=<your password>",
    "api_key: ${OPENAI_API_KEY}",
    "max_tokens: 4096",
    "token_budget=1000000000000000",
    "secret: changeme",
    "The access token expires after one hour, so refresh it.",
    'const token = getToken("session-refresh-handler")'
  ])("leaves ordinary text alone: %s", (text) => {
    expect(scanSecretsAndPii(text)).toEqual([]);
  });
});

describe("secret scan: named-value false-positive guards", () => {
  it.each([
    "S3_ACCESS_KEY_ID: STAND_IN_S3.accessKeyId",
    "tokens: gen_ai.usage.input_tokens=50",
    "OPENSEARCH_PASSWORD='Choose-a-str0ng-password'"
  ])("leaves code references and phrases alone: %s", (text) => {
    expect(scanSecretsAndPii(text)).toEqual([]);
  });
});

describe("secret scan: assigned values (camelCase names and identifiers)", () => {
  const V = "a1B2c3D4e5F6g7H8i9J0kLmN";
  it.each([`{"accessToken": "${V}"}`, `refreshToken: ${V}`, `authToken=${V}`, `clientSecret=${V}`])("masks %s", (text) => {
    const out = redactFindings(text, scanSecretsAndPii(text));
    expect(out).not.toContain(V);
  });
  it.each([
    `"secretName": "billing-db-credentials-v2"`,
    `secretName: my-db-credentials-v2`,
    `credential_path=/etc/gcp/sa-key-2024.json`,
    `api_key_id: key_2024_prod_v3`,
    `secret: base64FromString(credential2024)`
  ])("leaves the identifier %s", (text) => {
    expect(redactFindings(text, scanSecretsAndPii(text))).toBe(text);
  });
});

describe("secret scan: formatted phone numbers", () => {
  it("masks spaced, dashed, dotted, parenthesised, and 00-prefixed phone numbers", () => {
    const sample = "Contact Bob at bob.smith@example.com or +1 415 555 0134.";
    const out = redactFindings(sample, scanSecretsAndPii(sample));
    expect(out).toBe("Contact Bob at [REDACTED:pii.email] or [REDACTED:pii.phone].");
  });

  it.each([
    ["compact E.164", "Call +14155550134 now", "Call [REDACTED:pii.phone-e164] now"],
    ["UK spaced international", "Reach me at +44 20 7946 0958 please", "Reach me at [REDACTED:pii.phone] please"],
    ["US parenthesised", "Office: (415) 555-0134 ext", "Office: [REDACTED:pii.phone] ext"],
    ["US dashed", "Dial 415-555-0134 today", "Dial [REDACTED:pii.phone] today"],
    ["US dotted", "Dial 415.555.0134 today", "Dial [REDACTED:pii.phone] today"],
    ["US dashed sentence-final", "My number is 415-555-0134.", "My number is [REDACTED:pii.phone]."],
    ["US parenthesised sentence-final", "Reach me at (415) 555-0134.", "Reach me at [REDACTED:pii.phone]."],
    ["US dotted sentence-final", "Reach me at 415.555.0134.", "Reach me at [REDACTED:pii.phone]."],
    ["00-prefixed international", "Call 0044 20 7946 0958.", "Call [REDACTED:pii.phone]."],
    ["+1 parenthesised", "Phone: +1 (415) 555-0134", "Phone: [REDACTED:pii.phone]"]
  ])("masks %s", (_label, input, expected) => {
    expect(redactFindings(input, scanSecretsAndPii(input))).toBe(expected);
  });

  it.each([
    "Release date 2026-12-10 at 17:52:44Z",
    "Listen on 127.0.0.1 and 192.168.1.100",
    "Node v22.19.19 and pnpm 10.12.1",
    "Order ID 555-0134 and ticket 2026-1201",
    "UUID a1b2c3d4-0012-4111-8000-abcdefabcdef stays intact",
    "UUID 550e8400-0044-41d4-a716-446655440000 stays intact",
    "Commit 690e66b2005b1234567890abcdef1234567890ab"
  ])("does not false-positive on non-phone numbers: %s", (text) => {
    expect(scanSecretsAndPii(text)).toEqual([]);
  });
});

describe("secret scan & memory write gate: obfuscated and split secrets", () => {
  const jwtHeader = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9";
  const jwtPayload = "eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4gRG9lIn0";
  const jwtSig = "SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";

  it("blocks and redacts a JWT split across two lines (mid-segment and at dots)", () => {
    const gate = createMemoryWriteGate();
    const splitMid = `remember this value:\n${jwtHeader}.${jwtPayload.slice(0, 20)}\n${jwtPayload.slice(20)}.${jwtSig}\nend`;
    const splitAtDot = `remember this value:\n${jwtHeader}.\n  ${jwtPayload}.\n  ${jwtSig}`;

    for (const text of [splitMid, splitAtDot]) {
      const result = gate.screen({ content: { text } });
      expect(result.blocked).toBe(true);
      expect(result.blockedBy).toContain("secret.jwt");
      expect(result.content.text).toContain("[REDACTED:secret.jwt]");
      expect(result.content.text).not.toContain(jwtHeader);
      expect(result.content.text).not.toContain(jwtSig);
    }
  });

  it("blocks and redacts an API key padded with zero-width Unicode characters", () => {
    const gate = createMemoryWriteGate();
    const tailPart = `${"0123456789".repeat(3)}ab`;
    const obfuscated = `Remember key sk-or-v1-\u200B\u200D${tailPart.slice(0, 12)}\uFEFF\u2060${tailPart.slice(12)} for later`;

    const result = gate.screen({ content: { text: obfuscated } });
    expect(result.blocked).toBe(true);
    expect(result.blockedBy).toContain("secret.openai-key");
    expect(result.content.text).toContain("[REDACTED:secret.openai-key]");
    expect(result.content.text).not.toContain(tailPart.slice(0, 12));
    expect(result.content.text).not.toContain(tailPart.slice(12));
  });
});

describe("secret scan: several names in one text, and escaped quotes", () => {
  const values = (text: string): string[] =>
    scanSecretsAndPii(text)
      .filter((finding) => finding.detector === "secret.assigned-value")
      .map((finding) => text.slice(finding.span!.start, finding.span!.end));

  it("reports the value of each name on a line", () => {
    expect(values("token: abcd1234&client_secret: Zq8fakeKEY4v9w2mN7xR")).toContain("Zq8fakeKEY4v9w2mN7xR");
  });

  it("reads a name and a value whose quotes are escaped more than once", () => {
    const held = JSON.stringify(JSON.stringify(JSON.stringify({ client_secret: "Zq8fakeKEY4v9w2mN7xR" })));
    expect(values(held)).toEqual(["Zq8fakeKEY4v9w2mN7xR"]);
  });
});
