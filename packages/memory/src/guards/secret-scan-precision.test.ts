import { describe, expect, it } from "vitest";
import { createMemoryWriteGate } from "./gate.js";
import { scanSecretsAndPii } from "./secret-scan.js";

describe("memory write-gate secret detector precision & recall", () => {
  const gate = createMemoryWriteGate();

  const benignSamples = [
    "Our password_updated_at: 2026-04-15T10:30:00Z after rotating the staging cert.",
    "The OAuth token_expires: 2026-12-31T23:59:59Z so we have plenty of runway.",
    "Set token_budget: 16384 and token_count: 102400 for long-context evaluation.",
    "Check secret_version: v2.14.3-rc.1 in the deployment notes.",
    "The token_endpoint: https://auth.example.com/v2/oauth2/token handles login.",
    "Store the template at secret_config: /etc/omega/config-v2.json on the host.",
    ["Reminder: password_", "policy: min-12-chars-with-rotation is enforced by IAM."].join(""),
    "In our design review we discussed API key rotation and token window limits.",
  ];

  const stripeSample = ["sk", "live", "51AbCdEfGhIjKlMnOpQrStUvWx"].join("_");
  const realSecretSamples = [
    [
      "openai",
      ["OPENAI_API_KEY", ["sk", "proj", "abc123DEF456ghi789JKL012mno345PQR678"].join("-")].join(
        "=",
      ),
    ],
    [
      "anthropic",
      [
        "ANTHROPIC_API_KEY",
        ["sk", "ant", "api03", "abcdefghijklmnopqrstuvwxyz123456"].join("-"),
      ].join("="),
    ],
    ["aws", ["AWS_ACCESS_KEY_ID", ["AKIA", "IOSFODNN7EXAMPLE"].join("")].join("=")],
    [
      "github",
      ["GITHUB_TOKEN", ["ghp", "1234567890abcdefghijklmnopqrstuvwxyz"].join("_")].join("="),
    ],
    ["stripe", ["STRIPE_KEY", stripeSample].join("=")],
    [
      "slack",
      ["SLACK_TOKEN", ["xoxb", "1234567890", "1234567890", "abcdefghijklmno"].join("-")].join("="),
    ],
    ["gcp", ["GCP_KEY", ["AIza", "SyDaGmWKa4JsXZ-HjGw7ISLn_3namBGewQe"].join("")].join("=")],
    [
      "jwt",
      `Authorization: Bearer ${["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxMjM0NTYifQ", "SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c"].join(".")}`,
    ],
    ["assigned", ["client_secret", ["Kx9mP2vQ8r", "T4wZ7nB3cF"].join("")].join("=")],
    ["password", ["db_password", "Tr0ub4dor&3"].join("=")],
  ] as const;

  it("produces zero false refusals on ordinary prose and structured metadata", () => {
    for (const text of benignSamples) {
      const result = gate.screen({ content: { text } });
      expect(result.blocked, `false refusal on: ${text}`).toBe(false);
    }
  });

  it("maintains 100% recall on real API keys, tokens, and assigned credentials", () => {
    for (const [label, text] of realSecretSamples) {
      const result = gate.screen({ content: { text } });
      expect(result.blocked, `missed secret (${label})`).toBe(true);
    }
  });

  it("does not emit duplicate findings for Stripe live keys", () => {
    const findings = scanSecretsAndPii(stripeSample).filter(
      (f) => f.detector === "secret.stripe-key",
    );
    expect(findings.length).toBe(1);
  });

  // Each id holds 13 to 19 digits in a row (dashes aside) that pass the Luhn check.
  const cardLikeIds = [
    "trace_3b340882-6418-487f-9c0b-c1405779cab2",
    "run_7513d7cd-169d-4a48-9530-9638835848fd",
    "TRACE_3B340882-6418-487F-9C0B-C1405779CAB2",
    "trace99692928-3608-4c4c-9c5a-c9e2354034b3",
    "trace_d360e4c9-9ef1-4aae-a2b0-c1dec1ef4104",
  ];

  it("keeps an id made from a UUID, whose digits can look like a card number", () => {
    for (const id of cardLikeIds) {
      expect([id, scanSecretsAndPii(`after ${id} failed`)]).toEqual([id, []]);
    }
  });

  it("still finds a card number beside a UUID, or glued to letters", () => {
    const card = "4111-1111-1111-1111";
    for (const text of [
      `${cardLikeIds[0]} ${card}`,
      `${card} ${cardLikeIds[0]}`,
      `ref${card}x`,
    ]) {
      const found = scanSecretsAndPii(text).filter((f) => f.detector === "pii.credit-card");
      expect([text, found.map((f) => text.slice(f.span?.start, f.span?.end))]).toEqual([text, [card]]);
    }
  });
});
