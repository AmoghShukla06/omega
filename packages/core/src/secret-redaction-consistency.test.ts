import { describe, expect, it } from "vitest";
import { ContentEncoder } from "./futureagi-content.js";
import {
  isManagedCredentialKey,
  managedToolCommand,
} from "./harness-os/managed/agent-loop/activity.js";
import { captureToolOutput } from "./harness-os/managed/agent-loop/tool-output.js";
import { redactSecretsInJsonText, UNWALKABLE_JSON_MARKER } from "./json-text-redaction.js";
import { buildScrubbedExceptionProperties, scrubTelemetryString } from "./oss-telemetry/scrub.js";
import { screenToolResultSecrets } from "./runtime-tool-result-screen.js";
import {
  isSensitiveSecretFieldName,
  redactSecretsInJsonValue,
  redactSecretsInText,
  REDACTED_PLACEHOLDER as R,
  secretPairName,
} from "./secret-redaction.js";
import type { JsonValue } from "./types.js";

// Fixtures are joined at run time so no scanner reads a credential-shaped literal in this file.
const fake = (...parts: string[]): string => parts.join("");
const PLAIN = "fakeplainvalue";
const SPACED = "not a real pass";
const GENERATED = fake("Zq8fake", "KEY4v9w2", "mN7xR");
const armor = (label: string, body: string): string =>
  [`-----BEGIN ${label}-----`, body, `-----END ${label}-----`].join("\n");

describe("structured values: a secret name masks everything below it", () => {
  it("masks the items of an array and the strings of an object under a secret name", () => {
    expect(
      redactSecretsInJsonValue({ apiKeys: [PLAIN], password: [SPACED], tokens: [[PLAIN]] }),
    ).toEqual({ apiKeys: [R], password: [R], tokens: [[R]] });
    expect(
      redactSecretsInJsonValue({
        token: { value: PLAIN },
        credentials: { user: "demo", key: PLAIN, secret: "x" },
      }),
    ).toEqual({ token: { value: R }, credentials: { user: "demo", key: R, secret: R } });
  });

  it("keeps a declared security scheme, reference names and token counts readable", () => {
    const card = {
      securitySchemes: {
        apiKey: { type: "apiKey", name: "X-API-Key", in: "header" },
        key: {
          apiKeySecurityScheme: { name: "X-Remote", location: "header", description: "remote key" },
        },
      },
    };
    expect(redactSecretsInJsonValue(card)).toEqual(card);
    expect(
      redactSecretsInJsonValue({
        credentials: [{ ref: "credential:summarizer-token", status: "resolved", value: PLAIN }],
      }),
    ).toEqual({
      credentials: [{ ref: "credential:summarizer-token", status: "resolved", value: R }],
    });
    // A descriptive name keeps only its own value readable: below it the secret name still holds.
    expect(
      redactSecretsInJsonValue({
        token: { status: { value: PLAIN } },
        auth: { state: { access: PLAIN } },
      }),
    ).toEqual({ token: { status: { value: R } }, auth: { state: { access: R } } });
    expect(
      redactSecretsInJsonValue({
        token: { secretRef: "vault://a" },
        usage: { maxTokens: 64, input_tokens: 5, tokens: { output: 7 } },
      }),
    ).toEqual({
      token: { secretRef: "vault://a" },
      usage: { maxTokens: 64, input_tokens: 5, tokens: { output: 7 } },
    });
  });

  it("masks the value of a name/value pair held as data", () => {
    expect(
      redactSecretsInJsonValue({
        containers: [
          {
            env: [
              { name: "DB_PASSWORD", value: SPACED },
              { name: "PORT", value: "80" },
            ],
          },
        ],
      }),
    ).toEqual({
      containers: [
        {
          env: [
            { name: "DB_PASSWORD", value: R },
            { name: "PORT", value: "80" },
          ],
        },
      ],
    });
    expect(
      redactSecretsInJsonValue({
        har: { headers: [{ name: "Authorization", value: "Basic ZmFrZTpmYWtl" }] },
      }),
    ).toEqual({ har: { headers: [{ name: "Authorization", value: R }] } });
    expect(
      redactSecretsInJsonValue({
        requestHeaders: [
          ["X-Api-Key", PLAIN],
          ["Accept", "text/plain"],
        ],
      }),
    ).toEqual({
      requestHeaders: [
        ["X-Api-Key", R],
        ["Accept", "text/plain"],
      ],
    });
  });

  it("does not read a plain two-item list as a pair", () => {
    const schema = {
      required: ["password", "email"],
      properties: { password: { type: "string", description: "the login" } },
    };
    expect(redactSecretsInJsonValue(schema)).toEqual(schema);
    expect(secretPairName(["password", "email"])).toEqual({ name: "password", slot: 1 });
    expect(secretPairName({ name: "PATH", value: "/bin" })).toBeUndefined();
  });
});

describe("field names: one vocabulary for credentials", () => {
  it("counts the spellings the text rules already treat as credentials", () => {
    for (const name of [
      "passwd",
      "pwd",
      "DB_PASS",
      "SMTP_PASSWD",
      "MYSQL_PWD",
      "REDIS_PASS",
      "smtp_pw",
      "mysqlPwd",
      "credential",
      "bearer",
      "auth",
      "_auth",
      "auth_key",
      "client-key-data",
      "OMEGA_STORE_KEY",
      "APP_KEY",
      "X-Auth-Key",
      "X-Auth",
      "REGISTRY_AUTH",
      "x-functions-key",
      "ocp-apim-subscription-key",
      "stripe.api.key",
      "http.request.header.authorization",
      "authorizationHeader",
      "cookieHeader",
      "sessionCookie",
      "setCookies",
    ]) {
      expect(isSensitiveSecretFieldName(name), name).toBe(true);
    }
  });

  it("keeps the shell's working directory, ids and ordinary keys readable", () => {
    for (const name of [
      "PWD",
      "OLDPWD",
      "bypass",
      "compass",
      "sortKey",
      "primaryKey",
      "publicKey",
      "NEXT_PUBLIC_KEY",
      "keyId",
      "author",
      "oauthProvider",
      "cookiePolicy",
      "authorizationUrl",
      "credentialRefs",
      "secretRef",
      "GIT_ASKPASS",
    ]) {
      expect(isSensitiveSecretFieldName(name), name).toBe(false);
    }
  });

  it("masks registry credentials kept base64-wrapped under auth names", () => {
    const basic = Buffer.from(`fakeuser:${fake("Fake9pass", "2Word7xyz")}`).toString("base64");
    expect(
      redactSecretsInJsonValue({ auths: { "registry.example.test": { auth: basic } } }),
    ).toEqual({
      auths: { "registry.example.test": { auth: R } },
    });
    expect(redactSecretsInText(`//registry.example.test/:_auth=${basic}`)).not.toContain(basic);
  });

  it("agrees with the free-text credential names", () => {
    for (const name of [
      "client_secret",
      "db_password",
      "passwd",
      "SMTP_PASS",
      "auth_key",
      "access_key",
      "private_key",
      "_auth",
      "credential",
      "api_key",
      "ENCRYPTION_KEY",
      "WEBHOOK_SIGNING_KEY",
      "APP_KEY",
      "client-key-data",
      "GITHUB_TOKEN",
    ]) {
      expect(redactSecretsInText(`${name}: ${GENERATED}`), name).not.toContain(GENERATED);
      expect(isSensitiveSecretFieldName(name), name).toBe(true);
    }
  });
});

describe("free text: credential forms with no name=value", () => {
  it("masks credential names the assignment rules missed", () => {
    for (const line of [
      `SMTP_PASS=${fake("Fake9pass", "2Word7xyz")}`,
      `ENCRYPTION_KEY=${fake("9f8e7d6c5b4a", "3f2e1d0cAbCdFAKE")}`,
      `WEBHOOK_SIGNING_KEY=${fake("9f8e7d6c5b4a", "3f2e1d0cAbCdFAKE")}`,
      `My API key: ${GENERATED}`,
      `secret key = ${GENERATED}`,
    ]) {
      const value = line.slice(line.search(/[=:] ?/) + 1).trim();
      expect(redactSecretsInText(line), line).not.toContain(value);
    }
  });

  it("masks PGP armor and a base64-wrapped private key, and keeps a wrapped certificate", () => {
    const pgp = armor("PGP PRIVATE KEY BLOCK", fake("lQOYBFake", "FakeKeyBodyLine0123456789"));
    expect(redactSecretsInText(`gpg output:\n${pgp}`)).not.toContain("FakeKeyBodyLine");
    const wrapped = Buffer.from(armor("RSA PRIVATE KEY", "fakebody")).toString("base64");
    expect(redactSecretsInText(`client-key-data: ${wrapped}`)).not.toContain(wrapped.slice(20));
    const certificate = Buffer.from(armor("CERTIFICATE", "fakebody")).toString("base64");
    expect(redactSecretsInText(`certificate-authority-data: ${certificate}`)).toContain(
      certificate,
    );
  });

  it("masks signed URLs and webhook tokens and keeps the host", () => {
    const signature = fake("FakeSig", "0123456789abcdef");
    const urls = [
      `https://acct.blob.core.windows.net/c/b?sv=2024-01-01&sig=${signature}`,
      `https://storage.googleapis.com/b/o?X-Goog-Credential=svc&X-Goog-Signature=${signature}`,
      `https://hooks.slack.com/services/T00FAKE/B00FAKE/${signature}`,
      `https://discord.com/api/webhooks/123456789/${signature}`,
      `https://api.telegram.org/bot123456789:${signature}/getMe`,
    ];
    for (const url of urls) {
      const out = redactSecretsInText(url);
      expect(out, url).not.toContain(signature);
      expect(out).toContain(new URL(url).host);
    }
  });

  it("masks header lines and credential flags on a command line", () => {
    const value = fake("Fake9sess", "2ion7id4");
    for (const line of [
      `> Cookie: sessionid=${value}`,
      `< Set-Cookie: connect.sid=${value}; Path=/`,
      `Authorization: Bot ${value}`,
      `Authorization: ${value}`,
      `curl -u admin:${value} https://api.example.test`,
      `mysql -u root -p${value} -h db`,
      `sshpass -p ${value} ssh deploy@host`,
      `redis-cli -a ${value} -h cache`,
    ]) {
      expect(redactSecretsInText(line), line).not.toContain(value);
    }
    expect(redactSecretsInText("curl -u admin https://example.test")).toBe(
      "curl -u admin https://example.test",
    );
  });
});

describe("JSON held as text", () => {
  it("masks NDJSON lines and JSON after a short prefix", () => {
    expect(redactSecretsInJsonText(`{"token":"${PLAIN}"}\n{"ok":true}`)).toBe(
      `{"token":"${R}"}\n{"ok":true}`,
    );
    expect(redactSecretsInJsonText(`Error: upstream 400 for {"apiKey":"${PLAIN}"}`)).toBe(
      `Error: upstream 400 for {"apiKey":"${R}"}`,
    );
    expect(redactSecretsInJsonText(`[INFO] request {"password":["${SPACED}"]}`)).not.toContain(
      SPACED,
    );
  });

  it("withholds JSON too deeply nested to walk instead of returning it unmasked", () => {
    const deep = `{"password":"${PLAIN}","d":${"[".repeat(20_000)}${"]".repeat(20_000)}}`;
    expect(redactSecretsInJsonText(deep)).toBe(UNWALKABLE_JSON_MARKER);
  });
});

describe("Future AGI content", () => {
  it("masks JSON held in a string leaf of a structured value", () => {
    const encoder = new ContentEncoder({ captureContent: true });
    const out = encoder.json({
      result: `{"password":"opensesame","db":{"token":{"value":"${PLAIN}"}}}`,
    });
    expect(out).not.toContain("opensesame");
    expect(out).not.toContain(PLAIN);
  });

  it("masks JSON by key before cutting it, and withholds JSON over the parse cap", () => {
    const encoder = new ContentEncoder({ captureContent: true });
    const long = JSON.stringify({
      config: { password: SPACED, apiKey: PLAIN },
      rows: "x".repeat(30_000),
    });
    const out = encoder.text(long);
    expect(out).not.toContain(SPACED);
    expect(out).not.toContain(PLAIN);
    expect(out).toContain("[truncated");
    expect(encoder.text(JSON.stringify({ password: SPACED, rows: "x".repeat(300_000) }))).toBe(
      "[redacted oversized JSON]",
    );
  });

  it("withholds deeply nested JSON text", () => {
    const encoder = new ContentEncoder({ captureContent: true });
    expect(
      encoder.text(`{"password":"opensesame","d":${"[".repeat(20_000)}${"]".repeat(20_000)}}`),
    ).not.toContain("opensesame");
  });
});

describe("model-bound tool results", () => {
  // The model reads this text back and edits files by exact match: JSON held as text is never re-serialized here
  // (key-based masking of JSON text belongs to the surfaces that send or store content).
  it("keeps every byte of JSON text a tool printed, a secret-named key included", () => {
    const text = [
      "{",
      '    "id": 12345678901234567890,',
      '    "price": 1.50,',
      '    "name": "caf\\u00e9",',
      '    "auth": "none",',
      '    "tokenizer": "cl100k",',
      '    "pageToken": "abc",',
      `    "password": "${SPACED}"`,
      "}",
    ].join("\n");
    // Every line but the password's is kept as written (the scanner may still mask that value's own span).
    const kept = (value: string): string[] =>
      value.split("\n").filter((line) => !line.includes('"password"'));
    const screened = screenToolResultSecrets({ stdout: text }).value as { stdout: string };
    expect(kept(screened.stdout)).toEqual(kept(text));
    expect(screened.stdout.split("\n")).toHaveLength(text.split("\n").length);
  });
});

describe("exception telemetry", () => {
  it("masks prefixed names, JSON-quoted keys and a private key spread over lines", () => {
    const key = armor("PRIVATE KEY", fake("MIIEfake", "BODY0123456789abcdef"));
    const error = new Error(
      `Command failed: DB_PASSWORD=notarealpass1 run\n{"password":"${fake("Fake9pass", "2Word7")}"}\n${key}`,
    );
    const props = buildScrubbedExceptionProperties(error, {
      surface: "test",
      scrubOptions: { homeDir: "/nonexistent-home", workspaceRoot: "/nonexistent-ws" },
    });
    for (const text of [props.$exception_message, props.$exception_stack_trace_raw]) {
      expect(text).not.toContain("notarealpass1");
      expect(text).not.toContain("Fake9pass2Word7");
      expect(text).not.toContain("BODY0123456789");
    }
    expect(
      scrubTelemetryString(`FI_SECRET_KEY=${fake("fakekey", "0001")}`, {
        homeDir: "/x",
        workspaceRoot: "/y",
      }),
    ).not.toContain("fakekey0001");
  });
});

describe("managed step feed", () => {
  it("withholds the same credential names in arguments and results", () => {
    for (const key of [
      "secretAccessKey",
      "aws_secret_access_key",
      "apiKeys",
      "passphrase",
      "setCookie",
      "proxy-authorization",
    ]) {
      const [, summary] = managedToolCommand("http_request", { [key]: PLAIN } as Record<
        string,
        JsonValue
      >);
      expect(summary, key).not.toContain(PLAIN);
      const capture = captureToolOutput("http_request", {
        id: "c",
        name: "http_request",
        ok: true,
        content: { [key]: PLAIN, status: 200 },
      });
      expect(capture.tail?.stdout, key).not.toContain(PLAIN);
      expect(isManagedCredentialKey(key, PLAIN), key).toBe(true);
    }
    expect(isManagedCredentialKey("promptTokens", 12)).toBe(false);
  });
});

describe("readability controls", () => {
  it("keeps boolean verdicts under credential-like names, for the model and for exports", () => {
    const verdicts = {
      pass: true,
      firstPass: false,
      auth: true,
      results: [{ name: "lint", pass: false }],
    };
    expect(redactSecretsInJsonValue(verdicts)).toEqual(verdicts);
    expect(screenToolResultSecrets(verdicts).value).toEqual(verdicts);
  });

  it("masks PGP armor in a model-bound tool result", () => {
    const pgp = armor("PGP PRIVATE KEY BLOCK", fake("lQOYBFake", "FakeKeyBodyLine0123456789"));
    expect(JSON.stringify(screenToolResultSecrets({ stdout: pgp }).value)).not.toContain(
      "FakeKeyBodyLine",
    );
  });

  it("stays fast on a long line that repeats a client name without its credential flag", () => {
    const line = "mysql redis-cli ".repeat(20_000);
    const started = performance.now();
    expect(redactSecretsInText(line)).toBe(line);
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});
