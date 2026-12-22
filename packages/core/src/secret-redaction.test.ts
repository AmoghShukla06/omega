import { describe, expect, it } from "vitest";
import {
  isSecretReferenceFieldName,
  isSensitiveSecretFieldName,
  redactSecretsForRendering,
  redactSecretsInJsonObject,
  redactSecretsInJsonValue,
  redactSecretValuesInText,
  REDACTED_PLACEHOLDER,
  SECRET_VALUE_PATTERNS,
  secretFingerprint,
  secretValueShape
} from "./secret-redaction.js";

describe("secret redaction (OMEGA-QA-036)", () => {
  it("recognises secret-bearing field names in any casing or separator style", () => {
    for (const key of ["token", "pushToken", "push_token", "PUSH-TOKEN", "apiKey", "clientSecret", "password", "credentials"]) {
      expect(isSensitiveSecretFieldName(key)).toBe(true);
    }
  });

  it("leaves names that only point at a secret readable", () => {
    for (const key of ["secretRef", "credentialRefs", "secretResolution", "credentialResolution", "configId", "headerName"]) {
      expect(isSensitiveSecretFieldName(key)).toBe(false);
    }
    expect(isSecretReferenceFieldName("secretRef")).toBe(true);
  });

  it("redacts a nested push configuration token", () => {
    const redacted = redactSecretsInJsonObject({
      params: { pushNotificationConfig: { id: "primary", url: "https://client.example/hook", token: "s3cr3t" } }
    });
    const config = (redacted as Record<string, Record<string, Record<string, string>>>).params.pushNotificationConfig;
    expect(config.token).toBe(REDACTED_PLACEHOLDER);
    expect(config.url).toBe("https://client.example/hook");
    expect(config.id).toBe("primary");
  });

  it("redacts auth credentials alongside the token", () => {
    const redacted = redactSecretsInJsonObject({
      authentication: { schemes: ["Bearer"], credentials: "s3cr3t" }
    });
    const auth = (redacted as Record<string, Record<string, unknown>>).authentication;
    expect(auth.credentials).toBe(REDACTED_PLACEHOLDER);
    expect(auth.schemes).toEqual(["Bearer"]);
  });

  it("renders a stable fingerprint in fingerprint mode", () => {
    const first = redactSecretsInJsonObject({ token: "s3cr3t" }, { mode: "fingerprint" });
    const second = redactSecretsInJsonObject({ token: "s3cr3t" }, { mode: "fingerprint" });
    const other = redactSecretsInJsonObject({ token: "different" }, { mode: "fingerprint" });
    expect(first.token).toBe(`[redacted:sha256:${secretFingerprint("s3cr3t")}]`);
    expect(first.token).toEqual(second.token);
    expect(first.token).not.toEqual(other.token);
    expect(String(first.token)).not.toContain("s3cr3t");
  });

  it("walks arrays", () => {
    const redacted = redactSecretsForRendering({ configs: [{ token: "one" }, { token: "two" }] }, { mode: "fingerprint" });
    expect(redacted.configs.map((config) => config.token)).toEqual([
      `[redacted:sha256:${secretFingerprint("one")}]`,
      `[redacted:sha256:${secretFingerprint("two")}]`
    ]);
  });

  it("honours caller-supplied sensitive field names", () => {
    const redacted = redactSecretsInJsonObject({ webhookSignature: "abc" }, { additionalSensitiveKeys: ["webhookSignature"] });
    expect(redacted.webhookSignature).toBe(REDACTED_PLACEHOLDER);
  });

  it("keeps a public declaration whose NAME matches a secret rule (OMEGA-QA-036 false positive)", () => {
    // An A2A agent card names its schemes; `apiKey` here is a scheme id, not a secret.
    const card = {
      securitySchemes: {
        apiKey: { type: "apiKey", name: "X-API-Key", in: "header" },
        "bearer-token": { type: "http", scheme: "bearer" }
      },
      security: [{ apiKey: [] }]
    };
    expect(redactSecretsInJsonObject(card, { mode: "fingerprint" })).toEqual(card);
  });

  it("still redacts a secret nested inside a container that shares a secret name", () => {
    const redacted = redactSecretsInJsonObject({
      credentials: { username: "ada", password: "s3cr3t" }
    });
    const credentials = (redacted as Record<string, Record<string, string>>).credentials;
    expect(credentials.username).toBe("ada");
    expect(credentials.password).toBe(REDACTED_PLACEHOLDER);
  });

  it("redacts a scalar secret whatever its type", () => {
    expect(redactSecretsInJsonObject({ token: "abc" }).token).toBe(REDACTED_PLACEHOLDER);
    expect(redactSecretsInJsonObject({ token: 12345 }).token).toBe(REDACTED_PLACEHOLDER);
    expect(redactSecretsInJsonObject({ token: null }).token).toBe(REDACTED_PLACEHOLDER);
  });

  it("serializes a value that carries its own JSON form instead of flattening it", () => {
    const redacted = redactSecretsForRendering({ when: new Date("2026-01-01T00:00:00.000Z") } as any);
    expect(redacted.when).toBe("2026-01-01T00:00:00.000Z");
  });

  it("leaves non-secret payloads untouched", () => {
    const payload = { taskId: "qa-task-1", url: "https://client.example/hook", count: 3, nested: { ok: true } };
    expect(redactSecretsInJsonObject(payload)).toEqual(payload);
  });

  it("does not mutate its input", () => {
    const payload = { token: "s3cr3t" };
    redactSecretsInJsonObject(payload);
    expect(payload.token).toBe("s3cr3t");
  });
});

describe("secret redaction by value shape (cap:131)", () => {
  // Built at run time so the source holds no literal token for secret scanners to trip on.
  const openai = ["sk", "proj", "A1b2C3d4E5f6G7h8I9j0K1"].join("-");
  const github = `ghp_${"a1B2".repeat(9)}`;
  const aws = `AKIA${"ABCDEFGHIJKLMNOP"}`;
  const jwt = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxMjM0NTY3ODkwIn0", "dBjftJeZ4CVPmB92K27uhbUJU1p1r_wW1gFWFOEjXk"].join(".");
  const pem = ["-----BEGIN PRIVATE KEY-----", "MIIBVwIBADANBgkqhkiG9w0BAQEFAASC", "-----END PRIVATE KEY-----"].join("\n");

  it("masks a token under a key that is not secret-named", () => {
    expect(redactSecretsInJsonObject({ note: openai, list: [github], deep: { text: aws } })).toEqual({
      note: REDACTED_PLACEHOLDER,
      list: [REDACTED_PLACEHOLDER],
      deep: { text: REDACTED_PLACEHOLDER }
    });
  });

  it("masks a token inside free text and keeps the rest of the text", () => {
    const out = redactSecretsInJsonObject({ log: `calling with ${openai} and jwt ${jwt} done`, key: pem });
    expect(out.log).toBe(`calling with ${REDACTED_PLACEHOLDER} and jwt ${REDACTED_PLACEHOLDER} done`);
    expect(out.key).toBe(REDACTED_PLACEHOLDER);
    expect(JSON.stringify(out)).not.toContain("A1b2C3d4");
  });

  it("fingerprints each matched token in fingerprint mode", () => {
    const out = redactSecretsInJsonObject({ note: `token ${github}` }, { mode: "fingerprint" });
    expect(out.note).toBe(`token [redacted:sha256:${secretFingerprint(github)}]`);
  });

  it("exports stateless patterns: test() gives the same answer every time, and the list is frozen", () => {
    for (const pattern of SECRET_VALUE_PATTERNS) {
      expect(pattern.global, String(pattern)).toBe(false);
      expect(pattern.sticky, String(pattern)).toBe(false);
    }
    const github = SECRET_VALUE_PATTERNS.find((pattern) => pattern.test(`x ${githubToken()}`));
    expect(github).toBeDefined();
    expect([1, 2, 3].map(() => github!.test(`x ${githubToken()}`))).toEqual([true, true, true]);
    expect(Object.isFrozen(SECRET_VALUE_PATTERNS)).toBe(true);
    // Still masks every occurrence, not just the first.
    expect(redactSecretValuesInText(`${githubToken()} ${githubToken()}`)).toBe(`${REDACTED_PLACEHOLDER} ${REDACTED_PLACEHOLDER}`);
  });

  it("can be turned off, and leaves ordinary text alone", () => {
    expect(redactSecretsInJsonObject({ note: openai }, { scanValues: false })).toEqual({ note: openai });
    const plain = { note: "sk-learn is a library; task-1234567890abcdef; https://example.com/a-b-c" };
    expect(redactSecretsInJsonObject(plain)).toEqual(plain);
  });
});

function githubToken(): string {
  return `ghp_${"a1B2".repeat(9)}`;
}

describe("secret redaction in free text (TRACE-FI)", () => {
  it("redacts high-confidence secret shapes inside prose and keeps the rest", async () => {
    const { redactSecretsInText } = await import("./secret-redaction.js");
    const openAiKey = `sk-${"a".repeat(24)}`;
    const awsKey = "AKIAABCDEFGHIJKLMNOP";
    const text = [
      `my key is ${openAiKey} please`,
      "Authorization: Bearer abc.def.ghi",
      `aws ${awsKey}`,
      "https://user:hunter2@example.com/path",
      "api_key=12345&x=1",
      "-----BEGIN PRIVATE KEY-----\nMIIabc\n-----END PRIVATE KEY-----",
      "the token type is string"
    ].join("\n");
    const result = redactSecretsInText(text);
    expect(result).not.toContain(openAiKey);
    expect(result).not.toContain(awsKey);
    expect(result).not.toContain("abc.def.ghi");
    expect(result).not.toContain("hunter2");
    expect(result).not.toContain("12345");
    expect(result).not.toContain("MIIabc");
    expect(result).toContain("my key is [redacted] please");
    expect(result).toContain("the token type is string");
  });

  it("redacts Google API keys, bare or as a key= query parameter", async () => {
    const { redactSecretsInText } = await import("./secret-redaction.js");
    const googleKey = "AIzaSyFAKEFAKEFAKEFAKEFAKEFAKEFAKE12345";
    const result = redactSecretsInText(`GET https://example.test/v1/models?key=abc123def&alt=sse failed; retry with ${googleKey}`);
    expect(result).not.toContain("abc123def");
    expect(result).not.toContain(googleKey);
    expect(result).toContain("?key=[redacted]&alt=sse");
    expect(redactSecretsInText("a key=value pair in prose")).toBe("a key=value pair in prose");
  });

  it("redacts the exact values it is given, longest first", async () => {
    const { redactSecretsInText } = await import("./secret-redaction.js");
    const result = redactSecretsInText("connect with s3cr3t-value-123 now", { values: ["s3cr3t-value-123", "short"] });
    expect(result).toBe("connect with [redacted] now");
  });
});

describe("Stripe key shapes (red-team F3)", () => {
  const stripe = "sk_live_" + "a1B2c3D4e5F6g7H8i9J0k1L2";
  it("masks sk_live_ keys in free text and in value scans", async () => {
    const { redactSecretsInText, redactSecretValuesInText } = await import("./secret-redaction.js");
    expect(redactSecretsInText(`key ${stripe} end`)).not.toContain(stripe);
    expect(redactSecretValuesInText(`key ${stripe} end`)).not.toContain(stripe);
  });
});

describe("unprefixed secrets after a secret-like name on a command line", () => {
  // A prefix-less AWS secret and a password, as a coding agent's shell tool call writes them: the name or
  // flag, a space, the value. `aws_secret_access_key = ...` was masked (9a75fe046); these were not.
  const aws = "wFKXozIpipwC8aUiobO51" + "EIBiRtfbQjp3ylubQ9Z";
  const password = "Zq3vT8bLm2Xr7Kp1" + "Wn5Yc9Hd4Gf6Js0A";

  it("masks the value after a secret-like name or flag and a space, and keeps the command readable", async () => {
    const { redactSecretsInText } = await import("./secret-redaction.js");
    expect(redactSecretsInText(`aws configure set aws_secret_access_key ${aws}`)).toBe("aws configure set aws_secret_access_key [REDACTED:secret.assigned-value]");
    expect(redactSecretsInText(`deploy --aws-secret-access-key ${aws} --region us-east-1`)).toBe("deploy --aws-secret-access-key [REDACTED:secret.assigned-value] --region us-east-1");
    expect(redactSecretsInText(`mysql -u root --password ${password} shop`)).toBe("mysql -u root --password [REDACTED:secret.assigned-value] shop");
    expect(redactSecretsInText(`gh auth login --with-token\tGITHUB_TOKEN ${password}`)).not.toContain(password);
  });

  it("masks it inside JSON tool-call arguments too, as a trace encodes them", async () => {
    const { redactSecretsInJsonValue, redactSecretsInText } = await import("./secret-redaction.js");
    const args = { line: `aws configure set aws_secret_access_key ${aws}`, argv: ["--password", password] };
    // The Future AGI content encoder: field-name and value-shape masking on the JSON, then the free-text rules.
    const encoded = redactSecretsInText(JSON.stringify(redactSecretsInJsonValue(args)));
    expect(encoded).not.toContain(aws);
    expect(encoded).toContain("aws configure set aws_secret_access_key");
  });

  it("leaves flags with ordinary values, prose, paths and limits alone", async () => {
    const { redactSecretsInText } = await import("./secret-redaction.js");
    for (const text of [
      "--password-file /run/secrets/db_password",
      "--token-limit 4096 --max_tokens 8192",
      "the password is short",
      "rotate the api key tomorrow",
      "set secret_name prod-db-credentials-2024",
      "--access-key-id AKIA-not-a-secret-here",
      "export the token later"
    ]) expect(redactSecretsInText(text), text).toBe(text);
  });
});

describe("passphrase is a credential name", () => {
  it("is masked after passphrase= in text and under a passphrase key in structured JSON", async () => {
    const { redactSecretsInJsonValue, redactSecretsInText } = await import("./secret-redaction.js");
    expect(redactSecretsInText("passphrase=opensesame next")).toBe("passphrase=[redacted] next");
    expect(isSensitiveSecretFieldName("passphrase")).toBe(true);
    expect(isSensitiveSecretFieldName("ssh_key_passphrase")).toBe(true);
    expect(isSensitiveSecretFieldName("passphraseRef")).toBe(false);
    expect(redactSecretsInJsonValue({ passphrase: "correct horse", note: "a b" })).toEqual({ passphrase: "[redacted]", note: "a b" });
  });
});

describe("passphrase= never hides a credential from the other rules (seal parity)", () => {
  it("keeps the credential after it masked by the later rules, as at the seal", async () => {
    const { redactSecretsInText } = await import("./secret-redaction.js");
    const generated = "Zq3vT8bLm2Xr7Kp1" + "Wn5Yc9Hd4Gf6Js0A";
    for (const text of [
      `passphrase=x;DB_PASSWORD="${generated}" ./run`,
      `PASSPHRASE=abc;DB_PASSWORD='${generated}'`,
      `passphrase=x,password:"${generated}"`,
      `--passphrase=abc,--token='${generated}'`,
      // Any other separator, a key or a
      // flag as the "value", a PEM block after it, a .env file carried in JSON.
      `passphrase=x|DB_PASSWORD="${generated}" ./run`,
      `passphrase=DB_PASSWORD="${generated}"`,
      `passphrase=--password "${generated}"`,
      JSON.stringify({ path: ".env", content: `PASSPHRASE=hunter22\nDB_PASSWORD='${generated}'\n` })
    ]) {
      expect(redactSecretsInText(text), text).not.toContain(generated);
    }
    expect(redactSecretsInText("passphrase=opensesame;next")).toBe("passphrase=[redacted];next");
  });
});

describe("passphrase= runs after the PEM rule", () => {
  it("a PEM block given as a passphrase value stays masked whole", async () => {
    const { redactSecretsInText } = await import("./secret-redaction.js");
    const pem = "-----BEGIN PRIVATE KEY-----\nMIIEowIBAAKCAQEAu1SU1LfVLPHCozMxH2Mo\n-----END PRIVATE KEY-----";
    const out = redactSecretsInText(`passphrase=${pem}`);
    expect(out).not.toContain("MIIEow");
  });
});

describe("a passphrase variable is not collected as an exact known value (seal parity)", () => {
  it("collects the same environment values as at the seal, so a weak passphrase cannot cut a credential's name out of text", async () => {
    const { redactSecretsInText } = await import("./secret-redaction.js");
    const { environmentSecretValues } = await import("./futureagi-content.js");
    const env = { PASSPHRASE: "password", GPG_PASSPHRASE: "hunter2hunter2", GPG_PASSPHRASE_TOKEN: "abcdefgh123", OPENAI_API_KEY: "sk-test-12345678" };
    expect(environmentSecretValues(env).sort()).toEqual(["abcdefgh123", "sk-test-12345678"]);
    const generated = "Zq3vT8bLm2Xr7Kp1" + "Wn5Yc9Hd4Gf6Js0A";
    expect(redactSecretsInText(`password="${generated}"`, { values: environmentSecretValues({ PASSPHRASE: "password" }) })).not.toContain(generated);
  });
});

describe("the environment collectors judge names by the seal's rule exactly", () => {
  it("does not collect separated passphrase names and keeps names whose secret overlaps passphrase, as at the seal", async () => {
    const { redactSecretsInText } = await import("./secret-redaction.js");
    const { environmentSecretValues } = await import("./futureagi-content.js");
    // Blanking "passphrase" in the raw name
    // missed PASS_PHRASE (the rule strips - _ and spaces first) and broke PASSPHRASECRET's "secret".
    const env = {
      PASS_PHRASE: "password", "PASS-PHRASE": "password1", GPG_PASS_PHRASE: "hunter2hunter2", "Pass Phrase": "opensesame",
      KEY_PASS_PHRASE: "abcdefghij", PASSPHRASECRET: "Zq3vT8bLm2Xr7Kp1W", MY_PASSPHRASE_SECRET: "qwertyuiop12", GPG_PASSPHRASE_TOKEN: "abcdefgh123"
    };
    expect(environmentSecretValues(env).sort()).toEqual(["Zq3vT8bLm2Xr7Kp1W", "abcdefgh123", "qwertyuiop12"]);
    const generated = "Zq3vT8bLm2Xr7Kp1" + "Wn5Yc9Hd4Gf6Js0A";
    for (const name of ["PASS_PHRASE", "PASS-PHRASE", "GPG_PASS_PHRASE", "Pass Phrase"]) {
      expect(redactSecretsInText(`password="${generated}"`, { values: environmentSecretValues({ [name]: "password" }) }), name).not.toContain(generated);
    }
    expect(redactSecretsInText(generated, { values: environmentSecretValues({ PASSPHRASECRET: generated }) })).not.toContain(generated);
  });
});

describe("secretValueShape", () => {
  const A = (count: number) => "A".repeat(count);
  it("names the class of each provider shape", () => {
    const cases: Array<[string, string]> = [
      ["openai-key", "sk-" + A(48)], ["openai-key", "sk-proj-" + A(40)], ["anthropic-key", "sk-ant-" + A(40)], ["anthropic-key", "sk-ant-api03-" + A(40)],
      ["github-token", "ghp_" + A(36)], ["github-token", "github_pat_" + A(50)], ["slack-token", "xoxb-" + "1".repeat(12) + "-" + A(12)],
      ["google-api-key", "AIza" + A(35)], ["aws-access-key-id", "AKIA" + A(16)], ["private-key", "-----BEGIN PRIVATE " + "KEY-----\nabc\n-----END PRIVATE " + "KEY-----"]
    ];
    for (const [shape, value] of cases) expect([shape, secretValueShape(`use ${value} here`)]).toEqual([shape, shape]);
  });

  it("returns undefined for prose that mentions a prefix and never carries the text", () => {
    for (const text of ["sk-learn", "use the sk- prefix", "ghp_ tokens", "AIza is Google's prefix", "an xoxb-like token", "sk-ant- is a prefix", ""]) {
      expect([text, secretValueShape(text)]).toEqual([text, undefined]);
    }
    expect(secretValueShape("sk-" + A(48))).toBe("openai-key");
  });

  it("agrees with SECRET_VALUE_PATTERNS: a text it names is a text the patterns match", () => {
    for (const value of ["sk-" + A(48), "ghp_" + A(36), "AIza" + A(35)]) {
      expect(secretValueShape(value) !== undefined).toBe(SECRET_VALUE_PATTERNS.some((pattern) => pattern.test(value)));
    }
  });
});

describe("key material is named as a credential", () => {
  it("covers private, signing, encryption and other key names in any spelling", () => {
    for (const key of [
      "privateKey", "private_key", "SSH_PRIVATE_KEY", "privateKeyPem", "signingKey", "signing-keys", "encryptionKey",
      "DECRYPTION_KEY", "accessKey", "session_key", "masterKeyHex", "hmacKey", "privateKeyValue", "signingKeyMaterial",
      "secretKey", "clientSecret", "accessToken", "refresh_token", "cookies", "Set-Cookie"
    ]) {
      expect(isSensitiveSecretFieldName(key), key).toBe(true);
    }
  });

  it("keeps names that only point at a key readable", () => {
    for (const key of [
      "publicKey", "keyId", "privateKeyId", "accessKeyId", "signingKeyPath", "signingKeyFingerprint", "encryptionKeySource",
      "privateKeyRef", "sessionId", "hotkey", "keyboardShortcut", "cookiePolicy"
    ]) {
      expect(isSensitiveSecretFieldName(key), key).toBe(false);
    }
  });

  it("masks a scalar private key in structured JSON and leaves the public key", () => {
    expect(redactSecretsInJsonValue({ privateKey: "fake-key-value", signing_key: "fake-key-value", publicKey: "fake-public" }))
      .toEqual({ privateKey: REDACTED_PLACEHOLDER, signing_key: REDACTED_PLACEHOLDER, publicKey: "fake-public" });
  });
});
