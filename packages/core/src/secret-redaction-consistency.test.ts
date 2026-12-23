import { describe, expect, it } from "vitest";
import { ContentEncoder } from "./futureagi-content.js";
import {
  isManagedCredentialKey,
  managedToolCommand,
} from "./harness-os/managed/agent-loop/activity.js";
import { captureToolOutput } from "./harness-os/managed/agent-loop/tool-output.js";
import {
  redactSecretsInJsonText,
  redactSecretsInTextAndJson,
  UNWALKABLE_JSON_MARKER,
} from "./json-text-redaction.js";
import {
  buildScrubbedExceptionProperties,
  scrubStackTrace,
  scrubTelemetryString,
} from "./oss-telemetry/scrub.js";
import { screenToolResultSecrets } from "./runtime-tool-result-screen.js";
import {
  isSensitiveSecretFieldName,
  redactSecretsInJsonValue,
  redactSecretsInText,
  REDACTED_PLACEHOLDER as R,
  SECRET_TEXT_REDACTION_RULES,
  secretPairName,
} from "./secret-redaction.js";
import { scrubTrajectPiiDeep } from "./trajectdb.js";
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

  it("keeps the evidence fields of a credential record readable", () => {
    const credentials = [
      {
        ref: "credential:billing-key",
        status: "resolved",
        headerName: "x-billing-key",
        resolvedAt: "2026-01-01T00:00:00.000Z",
        summary: "resolved through the vault",
        secretResolution: { providerId: "vault", version: "3" },
      },
    ];
    expect(redactSecretsInJsonValue({ credentials })).toEqual({ credentials });
    expect(
      redactSecretsInJsonValue({ credentials: [{ headerName: "x-key", value: PLAIN }] }),
    ).toEqual({ credentials: [{ headerName: "x-key", value: R }] });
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
    expect(secretPairName(["password", "email"])).toEqual({ name: "password", slots: [1] });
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

describe("field names: a name masked as written stays masked", () => {
  // The rule before names were folded: only `-`, `_` and white space dropped, and a name ending in ref(s) a reference.
  const writtenRule = (key: string): boolean => {
    const name = key.replace(/[-_\s]/g, "").toLowerCase();
    if (
      name.endsWith("ref") ||
      name.endsWith("refs") ||
      name === "secretresolution" ||
      name === "secretresolutionevidence"
    )
      return false;
    return (
      ["secret", "password", "passphrase", "token", "apikey", "credentialvalue"].some((word) =>
        name.includes(word),
      ) ||
      ["credentials", "authorization", "proxyauthorization", "cookie", "setcookie"].includes(name)
    );
  };

  it("keeps every name the written rule masks masked, whatever punctuation surrounds a ref", () => {
    const stems = [
      "secret",
      "password",
      "api_key",
      "apiKey",
      "token",
      "passphrase",
      "client-secret",
      "Authorization",
    ];
    const shapes = [
      "(ref)",
      "-ref.",
      "[ref]",
      " ref!",
      ":ref",
      "(refs)",
      "ref\u200B",
      "-ref)",
      "{ref}",
      "#ref",
      "/ref",
      "ref?",
      "<ref>",
    ];
    for (const stem of stems) {
      for (const shape of ["", ...shapes]) {
        const name = `${stem}${shape}`;
        if (writtenRule(name)) expect(isSensitiveSecretFieldName(name), name).toBe(true);
      }
    }
    for (const name of [
      "secret(ref)",
      "secret-ref.",
      "api_key[ref]",
      "password ref!",
      "password:ref",
    ]) {
      expect(isSensitiveSecretFieldName(name), name).toBe(true);
      expect(redactSecretsInJsonValue({ [name]: PLAIN, list: [{ name, value: PLAIN }] })).toEqual({
        [name]: R,
        list: [{ name, value: R }],
      });
    }
  });

  it("still reads a reference written as one, and folds names that hide a secret word", () => {
    for (const name of [
      "secretRef",
      "secret_ref",
      "SECRET_REF",
      "secret.ref",
      "apiKeyRef",
      "credentialRefs",
      "secret_resolution",
    ]) {
      expect(isSensitiveSecretFieldName(name), name).toBe(false);
    }
    for (const name of [
      "private.key",
      "pass\u200Bword",
      "\uFF50\uFF41\uFF53\uFF53\uFF57\uFF4F\uFF52\uFF44",
      "password\u0307",
    ]) {
      expect(isSensitiveSecretFieldName(name), name).toBe(true);
    }
  });
});

describe("structured values: the remaining credential spellings", () => {
  it("masks credential names that stand alone and numbers under a token name", () => {
    const names = ["pwd", "pass", "passwd", "jwt", "key", "auth", "bearer", "idJwt"];
    expect(
      redactSecretsInJsonValue(Object.fromEntries(names.map((name) => [name, PLAIN]))),
    ).toEqual(Object.fromEntries(names.map((name) => [name, R])));
    expect(
      redactSecretsInJsonValue({
        token: 123456,
        otp_token: 987654,
        maxTokens: 64,
        usage: { input_tokens: 9 },
      }),
    ).toEqual({ token: R, otp_token: R, maxTokens: 64, usage: { input_tokens: 9 } });
  });

  it("keeps names that only point at a key readable", () => {
    const readable = {
      publicKey: "fake-public",
      accessKeyId: "id-1",
      privateKeyId: "id-2",
      signingKeyPath: "/keys/a",
      keyId: "k1",
    };
    expect(redactSecretsInJsonValue(readable)).toEqual(readable);
    expect(isSensitiveSecretFieldName("PWD")).toBe(false);
    expect(isSensitiveSecretFieldName("OLDPWD")).toBe(false);
  });

  it("masks the value of every pair shape and keeps the pair's name", () => {
    expect(
      redactSecretsInJsonValue({
        pairs: [
          { field: "password", value: PLAIN },
          { k: "api_key", v: PLAIN },
          { name: "DB_PASSWORD", val: PLAIN },
          { name: "api_key", values: [PLAIN, SPACED] },
          { header: "Authorization", value: PLAIN },
          { Key: "api_key", Value: PLAIN },
          { name: "primary", key: "api_key", value: PLAIN },
          { key: "region", value: "us" },
        ],
      }),
    ).toEqual({
      pairs: [
        { field: "password", value: R },
        { k: "api_key", v: R },
        { name: "DB_PASSWORD", val: R },
        { name: "api_key", values: [R, R] },
        { header: "Authorization", value: R },
        { Key: "api_key", Value: R },
        { name: "primary", key: "api_key", value: R },
        { key: "region", value: "us" },
      ],
    });
  });

  it("masks tuples of three, flag arguments, a program's password flag and flat header lists", () => {
    expect(
      redactSecretsInJsonValue({
        tuples: [
          ["X-Api-Key", PLAIN, "header"],
          ["accept", "json", "header"],
        ],
        args: ["login", "--password", PLAIN, "--user", "ada"],
        mysql: ["mysql", "-u", "root", "-p", PLAIN, "app"],
        ssh: ["ssh", "-p", "2222", "host"],
        rawHeaders: ["Authorization", PLAIN, "Accept", "text/plain"],
        required: ["password", "email"],
      }),
    ).toEqual({
      tuples: [
        ["X-Api-Key", R, R],
        ["accept", "json", "header"],
      ],
      args: ["login", "--password", R, "--user", "ada"],
      mysql: ["mysql", "-u", "root", "-p", R, "app"],
      ssh: ["ssh", "-p", "2222", "host"],
      rawHeaders: ["Authorization", R, "Accept", "text/plain"],
      required: ["password", "email"],
    });
  });

  it("masks key bytes below a key name and a secret-shaped object key", () => {
    const shaped = fake("sk-proj-", "a1B2c3D4e5F6g7H8i9J0k1L2");
    expect(
      redactSecretsInJsonValue({
        privateKey: { type: "Buffer", data: [11, 22] },
        passwordPolicy: { minLength: 12 },
      }),
    ).toEqual({ privateKey: { type: "Buffer", data: [R, R] }, passwordPolicy: { minLength: 12 } });
    expect(JSON.stringify(redactSecretsInJsonValue({ map: { [shaped]: 1 } }))).not.toContain(
      shaped,
    );
  });
});

describe("free text: JSON held in text, lists under a secret name, and the time it takes", () => {
  it("masks JSON held in text whose header value a free-text rule masks", () => {
    const text = JSON.stringify({ header: `Authorization: Bearer ${GENERATED}`, password: SPACED });
    const masked = redactSecretsInTextAndJson(text);
    expect(masked).not.toContain(SPACED);
    expect(masked).not.toContain(GENERATED);
    expect(JSON.parse(masked)).toEqual({ header: `Authorization: Bearer ${R}`, password: R });
  });

  it("never lets a free-text rule take a quote, so the key pass still reads the JSON", () => {
    const text = JSON.stringify({
      url: "https://db.example.test",
      owner: "ada@example.test",
      note: `Authorization: Bearer ${GENERATED}`,
      password: SPACED,
    });
    const masked = redactSecretsInTextAndJson(text);
    expect(masked).not.toContain(SPACED);
    expect(JSON.parse(masked)).toMatchObject({
      url: "https://db.example.test",
      owner: "ada@example.test",
      password: R,
    });
  });

  it("masks the items of a YAML list under a secret name and keeps a prose list", () => {
    expect(redactSecretsInText(`apiKeys:\n  - ${PLAIN}\n  - "${SPACED}"\nregion: us`)).toBe(
      `apiKeys:\n  - ${R}\n  - ${R}\nregion: us`,
    );
    expect(redactSecretsInText(`tokens: [${PLAIN}, ${PLAIN}]`)).toBe(`tokens: [${R}, ${R}]`);
    const prose = "Secrets:\n- never commit them\n- rotate them often";
    expect(redactSecretsInText(prose)).toBe(prose);
  });

  it("redacts a megabyte of crafted text in linear time", async () => {
    const seeds = [
      "secretkey",
      "password ",
      "--password ",
      "_pass",
      "eyJ-",
      "a-",
      "a.",
      "sk-",
      "xai-",
      "\t",
      " ",
      '" ',
      fake("-----BEGIN ", "PRIVATE KEY-----\n"),
      "Authorization: ",
      "api_key ",
      "passw0rd9 ",
    ];
    for (const seed of seeds) {
      const text = `${seed.repeat(Math.ceil(1_000_000 / seed.length))}id`;
      const started = performance.now();
      redactSecretsInTextAndJson(text);
      expect(performance.now() - started, JSON.stringify(seed)).toBeLessThan(5_000);
      await new Promise(setImmediate);
    }
  }, 300_000);
});

describe("telemetry: the shared deep redactor on a bounded window", () => {
  it("masks a list under a credential name and a passphrase of several words held as JSON in an error", () => {
    const message = `request failed: ${JSON.stringify({ apiKeys: [PLAIN, PLAIN], passphrase: SPACED })}`;
    const scrubbed = JSON.stringify(
      buildScrubbedExceptionProperties(new Error(message), { surface: "cli" }),
    );
    expect(scrubbed).not.toContain(PLAIN);
    expect(scrubbed).not.toContain(SPACED);
  });

  it("scrubs a crafted error of any size in bounded time", () => {
    const crafted = `${"secretkey".repeat(25_000)}id ${"_pass ".repeat(35_000)}`;
    const started = performance.now();
    scrubTelemetryString(crafted);
    scrubStackTrace(crafted);
    buildScrubbedExceptionProperties(new Error(crafted), { surface: "cli" });
    expect(performance.now() - started).toBeLessThan(3_000);
  }, 120_000);
});

describe("free text: rule rewrites keep what they masked before", () => {
  const jwt = fake(
    "eyJ",
    "hbGciOiJIUzI1NiJ9fake",
    ".",
    "eyJ",
    "zdWIiOiIxMjM0fake",
    ".",
    "c2lnbmF0dXJlfakefake",
  );

  it("keeps JSON in the text parseable when a masked value holds an escaped quote", () => {
    const text = JSON.stringify({ note: 'password=ab"cd', password: SPACED });
    const masked = redactSecretsInTextAndJson(text);
    expect(masked).not.toContain(SPACED);
    expect(JSON.parse(masked)).toMatchObject({ password: R });
  });

  it("still masks URL credentials that hold a backslash or a quote that closes nothing", () => {
    expect(redactSecretsInText("http://CORP\\ada:fakepw1@proxy.example.test")).toBe(
      `http://${R}@proxy.example.test`,
    );
    expect(redactSecretsInText('mysql://ada:fa"kepw1@db.example.test')).toBe(
      `mysql://${R}@db.example.test`,
    );
  });

  it("masks a token after a dash, a key of many segments and a private key that holds a second BEGIN line", () => {
    expect(redactSecretsInText(`x-${jwt}`)).toBe(`x-${R}`);
    const segmented = `sk-${"ab-".repeat(20)}${"A1".repeat(12)}`;
    expect(redactSecretsInText(`key ${segmented} end`)).toBe(`key ${R} end`);
    const first = fake("MIIEfake", "BODY0123456789abcdef");
    const second = fake("MIIEfake", "OTHER9876543210fedcba");
    const nested = [
      fake("-----BEGIN ", "PRIVATE KEY-----"),
      first,
      fake("-----BEGIN RSA ", "PRIVATE KEY-----"),
      second,
      fake("-----END RSA ", "PRIVATE KEY-----"),
    ].join("\n");
    const masked = redactSecretsInText(nested);
    expect(masked).not.toContain(first);
    expect(masked).not.toContain(second);
  });
});

describe("free text: a credential that holds quotes is masked to the end of its word", () => {
  const VALUE = fake("hunter", "2xx");
  const byTable = (text: string): string =>
    SECRET_TEXT_REDACTION_RULES.reduce((out, [rule, marker]) => out.replace(rule, marker), text);

  it("masks quoted, escaped and shell-joined values, on their own and inside JSON", () => {
    const texts = [
      `Authorization: Bearer "${VALUE}"`,
      `Authorization: Bearer '${VALUE}'`,
      `Authorization: Basic \\"${VALUE}\\"`,
      `Authorization: Bearer "my ${VALUE}" next`,
      `curl -H 'Authorization: Bearer '"${VALUE}" https://api.example.test`,
      `curl -H "Authorization: Bearer "'${VALUE}' https://api.example.test`,
      `Authorization: Bearer a"${VALUE}`,
      `Authorization: Bearer a",${VALUE}`,
      `postgres://u:a",${VALUE}@h/db`,
      `postgres://u:"${VALUE}"@h/db`,
      `postgres://u:a"}${VALUE}@h/db`,
      `curl -H 'Cookie: theme=dark; sid="${VALUE}"' https://api.example.test`,
      `curl -u ada:"${VALUE}" https://api.example.test`,
      `mysql -u root -p"${VALUE}" app`,
      `sshpass -p '${VALUE}' ssh host`,
      `redis-cli -a "${VALUE}" ping`,
    ];
    // A header line is read at the start of a line or of a string.
    const lines = [
      `Authorization: "${VALUE}"`,
      `Authorization: Token token="${VALUE}"`,
      `Cookie: sid="${VALUE}"; theme=dark`,
    ];
    for (const text of [...texts, ...lines]) {
      expect(byTable(text), text).not.toContain(VALUE);
      const held = JSON.stringify({
        note: text,
        body: JSON.stringify({ text, last: 1 }),
        end: "z",
      });
      const within = lines.includes(text) ? [] : [`5" pipe ${text}`, `log {"q": 1} ${text} end`];
      for (const input of [text, held, ...within]) {
        expect(redactSecretsInText(input), input).not.toContain(VALUE);
        const masked = redactSecretsInTextAndJson(input);
        expect(masked, input).not.toContain(VALUE);
        expect(redactSecretsInTextAndJson(masked), input).toBe(masked);
      }
      expect(JSON.parse(redactSecretsInTextAndJson(held))).toMatchObject({ end: "z" });
    }
  });

  it("keeps what stands after the value, and the quote that closes a JSON string", () => {
    for (const [text, masked] of [
      [`Authorization: Bearer "${VALUE}" sent`, `Authorization: Bearer ${R} sent`],
      [`-H "Authorization: Bearer ${VALUE}" -v`, `-H "Authorization: Bearer ${R}" -v`],
      [`-H 'Cookie: sid="${VALUE}"' -v`, `-H 'Cookie: ${R}' -v`],
      [`["Authorization: Bearer ${VALUE}","b c"]`, `["Authorization: Bearer ${R}","b c"]`],
      [
        `{"a":"Authorization: Bearer ${VALUE}","n":[1,true,{"u":"https://h.test","o":"a@b.test"}]}`,
        `{"a":"Authorization: Bearer ${R}","n":[1,true,{"u":"https://h.test","o":"a@b.test"}]}`,
      ],
      [
        `failed for {"a": "Authorization: Bearer ${VALUE}",\n "b": "https://h.test"}`,
        `failed for {"a": "Authorization: Bearer ${R}",\n "b": "https://h.test"}`,
      ],
    ] as const) {
      expect(redactSecretsInText(text)).toBe(masked);
    }
  });

  it("masks whatever the rules that read every value to the next white space masked", () => {
    const written: ReadonlyArray<readonly [RegExp, string]> = [
      [/([a-z][a-z0-9+.-]*:\/\/)([^/@\s]+)@/gi, `$1${R}@`],
      [/(Authorization:\s*)(Bearer|Basic)\s+\S+/gi, `$1$2 ${R}`],
    ];
    const marks = [
      '"',
      "'",
      '\\"',
      ",",
      ":",
      "}",
      "]",
      "{",
      "[",
      "a",
      "1",
      "&",
      ";",
      '",',
      '":',
      '"}',
    ];
    let seed = 7;
    const next = (count: number): number => {
      seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0;
      return (seed >>> 8) % count;
    };
    const noise = (): string =>
      Array.from({ length: next(4) }, () => marks[next(marks.length)]).join("");
    for (let round = 0; round < 3_000; round += 1) {
      const value = `${noise()}${VALUE}${noise()}`;
      const line = [`Authorization: Bearer ${value}`, `x postgres://u:${value}@h/db y`][round % 2]!;
      for (const text of [line, `say "hi", ${line}`, JSON.stringify({ a: line, b: "z" })]) {
        const before = written.reduce((out, [rule, marker]) => out.replace(rule, marker), text);
        if (!before.includes(VALUE)) expect(redactSecretsInText(text), text).not.toContain(VALUE);
      }
    }
  });
});

describe("JSON strings: a rule that reads to the next white space stops where the string ends", () => {
  const VALUE = fake("hunter", "2xx");
  const PHRASE = "correct horse battery staple";
  // Each holds a credential that a rule reads to the next white space.
  const COMMANDS = [
    `mysql -uroot -p${VALUE}`,
    `curl -u ada:${VALUE}`,
    `sshpass -p ${VALUE}`,
    `redis-cli -a ${VALUE}`,
    `Authorization: Token ${VALUE}`,
    `Authorization: Bearer ${VALUE}`,
  ];
  const egress: ReadonlyArray<(text: string) => string> = [
    redactSecretsInTextAndJson,
    (text) => new ContentEncoder({ captureContent: true }).text(text),
  ];
  const expectMasked = (text: string, words = [VALUE, ...PHRASE.split(" ")]): void => {
    for (const mask of egress) {
      const masked = mask(text);
      for (const word of words) expect(masked, text).not.toContain(word);
    }
  };

  it("reads a document whose first string follows numbers, literals and closed lists", () => {
    const starts: readonly (readonly JsonValue[])[] = [
      [1_700_000_000],
      [-1.5e-7, 0],
      [null],
      [true, false],
      [[]],
      [[1, [2, 3]], {}],
      Array.from({ length: 200 }, (_, index) => index),
    ];
    for (const start of starts) {
      for (const cmd of COMMANDS) {
        for (const json of [
          JSON.stringify([...start, { cmd, password: PHRASE }]),
          JSON.stringify([...start, cmd, { password: PHRASE }]),
          JSON.stringify([...start, { cmd, password: PHRASE }], null, 2),
        ]) {
          expect(JSON.parse(redactSecretsInText(json)), json).toBeInstanceOf(Array);
          expect(JSON.parse(redactSecretsInTextAndJson(json)), json).toBeInstanceOf(Array);
          expectMasked(json);
        }
      }
    }
    expect(
      redactSecretsInTextAndJson(`[[1,"${COMMANDS[0]}","row one"],[2,"plain","row two"]]`),
    ).toBe(`[[1,"mysql -uroot -p${R}","row one"],[2,"plain","row two"]]`);
  });

  it("reads the next field's name through its escaped quotes and backslashes", () => {
    for (const name of ['say "hi"', "path\\", '\\"', "long ".repeat(400)]) {
      const row = { cmd: COMMANDS[0]!, [name]: 1, password: PHRASE };
      const masked = { cmd: `mysql -uroot -p${R}`, [name]: 1, password: R };
      expect(JSON.parse(redactSecretsInTextAndJson(JSON.stringify(row))), name).toEqual(masked);
      expectMasked(JSON.stringify({ body: JSON.stringify(row) }));
    }
  });

  it("reads a document attached to a word, one after another, and one held in a string", () => {
    for (const cmd of COMMANDS) {
      const json = JSON.stringify({ cmd, password: PHRASE });
      const list = JSON.stringify([7, cmd, { password: PHRASE }]);
      for (const text of [
        `data:${json}`,
        `data:${list}`,
        `<pre>${json}</pre>`,
        `${JSON.stringify({ cmd })}${json}`,
        JSON.stringify([1, JSON.stringify(JSON.parse(list), null, "\t")]),
      ]) {
        expectMasked(text);
      }
      // JSON may also spell a quote as a unicode escape.
      expectMasked(JSON.stringify([1, json]).replaceAll('\\"', "\\u0022"), PHRASE.split(" "));
    }
  });

  it("opens no document at a bracket inside the credential a rule masks", () => {
    for (const odd of [
      `["x","${VALUE}`,
      `a["x","${VALUE}`,
      `[1,"x","${VALUE}`,
      `"["x","${VALUE}`,
    ]) {
      for (const text of [
        `postgres://u:${odd}@h/db`,
        `curl -u ada:${odd} https://h.test`,
        `mysql -u root -p${odd} app`,
        `Authorization: Bearer a${odd} sent`,
      ]) {
        expect(redactSecretsInText(text), text).not.toContain(VALUE);
        expect(redactSecretsInText(`say "hi", ${text}`), text).not.toContain(VALUE);
      }
    }
    // `\\n` is white space only in a document that a string holds.
    expect(redactSecretsInText(`{"a": 1} redis-cli -a a"\\n${VALUE} ping`)).not.toContain(VALUE);
  });

  it("keeps generated JSON parseable, with every value under a secret name masked", () => {
    let seed = 11;
    const next = (count: number): number => {
      seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0;
      return (seed >>> 8) % count;
    };
    const pick = <T>(items: readonly T[]): T => items[next(items.length)]!;
    const texts = [...COMMANDS, "row one", "", 'a "b"', "x, y", "[1", '","', "}{", "two\nlines"];
    const names = ["cmd", "note", 'say "hi"', "path\\", "a:b", "", "[", "a,b"];
    const write = (item: JsonValue): string =>
      JSON.stringify(item, null, pick([undefined, undefined, 2, "\t"]));
    const value = (depth: number): JsonValue => {
      const kind = next(depth > 3 ? 6 : 10);
      if (kind < 3) return pick(texts);
      if (kind < 6) return pick<JsonValue>([0, -1.5e-7, 1_700_000_000, null, true, [], {}]);
      if (kind < 8) return Array.from({ length: next(4) }, () => value(depth + 1));
      return kind === 8 ? write(value(depth + 1)) : record(depth);
    };
    const record = (depth: number): JsonValue => {
      const entries = Array.from({ length: next(4) }, () => [pick(names), value(depth + 1)]);
      entries.splice(next(entries.length + 1), 0, [pick(["password", "client_secret"]), PHRASE]);
      return Object.fromEntries(entries) as JsonValue;
    };
    for (let round = 0; round < 4_000; round += 1) {
      const json = write(Array.from({ length: 1 + next(4) }, () => value(1)));
      const masked = redactSecretsInTextAndJson(json);
      expect(() => JSON.parse(redactSecretsInText(json)), json).not.toThrow();
      expect(() => JSON.parse(masked), json).not.toThrow();
      for (const word of PHRASE.split(" ")) expect(masked, json).not.toContain(word);
    }
  });
});

describe("JSON that does not parse where it stands is masked member by member", () => {
  const PHRASE = "correct horse battery";
  const body = {
    user: "ada",
    password: PHRASE,
    apiKeys: [PLAIN, PHRASE],
    token: { value: PLAIN, type: "bearer" },
  };

  it("masks it after a prefix, before other words, over several lines, cut short, and inside a JSON string", () => {
    const pretty = JSON.stringify(body, null, 2);
    const texts = [
      `request failed ${pretty}`,
      `${pretty}\n    at send (client.js:1:2)`,
      `400 ${JSON.stringify(body)} (request 12)`,
      `${"word ".repeat(20)}${JSON.stringify(body)}`,
      JSON.stringify({ ...body, rows: "x ".repeat(200) }).slice(0, 300),
      `{"apiKeys":["${PLAIN}","${PHRASE}`,
      JSON.stringify({ body: JSON.stringify(body) }),
      `400 ${JSON.stringify({ outer: JSON.stringify({ body: JSON.stringify(body) }) })} (request 12)`,
      JSON.stringify({ ...body, rows: "x ".repeat(200_000) }),
    ];
    for (const text of texts) {
      const masked = redactSecretsInTextAndJson(text);
      expect(masked, text.slice(0, 80)).not.toContain(PLAIN);
      expect(masked, text.slice(0, 80)).not.toContain("horse");
      expect(redactSecretsInTextAndJson(masked), "a second pass changes nothing").toBe(masked);
    }
    expect(redactSecretsInTextAndJson(`400 ${JSON.stringify(body)} (request 12)`)).toBe(
      `400 ${JSON.stringify({ user: "ada", password: R, apiKeys: [R, R], token: { value: R, type: "bearer" } })} (request 12)`,
    );
  });

  it("masks a number, keeps a token count, and leaves other text byte for byte", () => {
    expect(redactSecretsInJsonText('x {"token": 778899, "maxTokens": 64} y')).toBe(
      `x {"token": "${R}", "maxTokens": 64} y`,
    );
    for (const text of [
      'he said "token" and left',
      'x {"a": "b \\" c", "secretRef": "vault://a"} y',
      "[a] [b] {c}",
    ]) {
      expect(redactSecretsInJsonText(text)).toBe(text);
    }
  });

  it("telemetry masks a document the window cuts", () => {
    const text = JSON.stringify({ password: PHRASE, rows: "y ".repeat(5_000) });
    expect(scrubTelemetryString(text)).not.toContain("horse");
    expect(scrubStackTrace(`Error: ${text}\n    at x (a.js:1:1)`)).not.toContain("horse");
  });
});

describe("YAML below a secret name", () => {
  it("masks nested values, lists over several lines, comments and passphrases, once", () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      [
        `token:\n  value: ${PLAIN}\n  type: bearer\nregion: us`,
        `token:\n  value: ${R}\n  type: bearer\nregion: us`,
      ],
      [
        `apiKeys: [\n  ${PLAIN},\n  ${PLAIN}\n]\nregion: us`,
        `apiKeys: [\n  ${R},\n  ${R}\n]\nregion: us`,
      ],
      [
        `Error: apiKeys:\n  - ${PLAIN}\n    at x (a.js:1:1)`,
        `Error: apiKeys:\n  - ${R}\n    at x (a.js:1:1)`,
      ],
      [`apiKeys: # ours\n  - ${PLAIN} # prod\n`, `apiKeys: # ours\n  - ${R} # prod\n`],
      [`apiKeys: [${PLAIN}] # prod`, `apiKeys: [${R}] # prod`],
      [`passwords:\n  - correct horse battery\n`, `passwords:\n  - ${R}\n`],
      [`db:\n  password: "correct horse battery"\n`, `db:\n  password: ${R}\n`],
      [`- apiKeys:\n    - ${PLAIN}\n  region: us`, `- apiKeys:\n    - ${R}\n  region: us`],
      [`apiKeys:\r\n  - ${PLAIN}\r\nregion: us\r\n`, `apiKeys:\r\n  - ${R}\r\nregion: us\r\n`],
    ];
    for (const [text, masked] of cases) {
      expect(redactSecretsInText(text)).toBe(masked);
      expect(redactSecretsInText(masked)).toBe(masked);
    }
  });

  it("keeps pretty-printed JSON parseable", () => {
    const text = JSON.stringify(
      { password: SPACED, apiKeys: [PLAIN], tokens: [PLAIN, PLAIN] },
      null,
      2,
    );
    expect(JSON.parse(redactSecretsInTextAndJson(text))).toEqual({
      password: R,
      apiKeys: [R],
      tokens: [R, R],
    });
    expect(JSON.parse(redactSecretsInText('{\n"apiKeys": ["a"]\n}'))).toEqual({ apiKeys: [R] });
  });
});

describe("argument lists: the password flag", () => {
  it("masks it attached, after login, and after a user flag; ports, folders and project names stay", () => {
    expect(
      redactSecretsInJsonValue({
        attached: ["mysql", `-p${PLAIN}`, "app"],
        login: ["docker", "login", "-u", "ada", "-p", PLAIN],
        user: ["-u", "root", "-p", PLAIN],
        published: ["run", "-u", "1000", "-p", "8080:80/tcp", "web"],
        project: ["compose", "-p", "myproj123", "exec", "-u", "root", "web"],
        release: ["mkdir", "-p", "release2024"],
        port: ["ssh", "-p", "2222", "host"],
        publish: ["docker", "run", "-p", "8080:80", "web"],
        folder: ["mkdir", "-p", "build/out"],
        rawTrailers: ["authorization", PLAIN],
      }),
    ).toEqual({
      attached: ["mysql", R, "app"],
      login: ["docker", "login", "-u", "ada", "-p", R],
      user: ["-u", "root", "-p", R],
      published: ["run", "-u", "1000", "-p", "8080:80/tcp", "web"],
      project: ["compose", "-p", "myproj123", "exec", "-u", "root", "web"],
      release: ["mkdir", "-p", "release2024"],
      port: ["ssh", "-p", "2222", "host"],
      publish: ["docker", "run", "-p", "8080:80", "web"],
      folder: ["mkdir", "-p", "build/out"],
      rawTrailers: ["authorization", R],
    });
  });
});

describe("time: a megabyte of any repeated text", () => {
  it("stays linear for the seeds each rule starts on", async () => {
    const seeds = [
      "\\",
      '\\"',
      '"',
      '"a":',
      '"key":"',
      '"token":[',
      '"token":{"',
      '\\"token\\":\\"',
      ".eyJ",
      "eyJabcdefgh.eyJ",
      "://",
      "a://",
      "a://b",
      "password=\\",
      "Authorization: Bearer \\",
      "-u a:",
      "mysql -p",
      "token:\n",
      "token:\n- a\n",
      "tokens: [\na,\n",
      "[",
      "{",
      "[\n",
      "- ",
      ":",
      " #",
      "\n",
      "secret-",
      "sk-a-",
      "hooks.slack.com/services/a/",
      'Authorization: Bearer "',
      "Authorization: Bearer '\"",
      'Authorization: Bearer \\"a',
      `{"a":"Authorization: Bearer b",`,
      '["Authorization: Bearer b',
      'Cookie: a="b',
      "'Cookie: \\'",
      'a://b"',
      '{"a://b',
      'mysql -p"',
      '[ [ [ "x" ',
      ', "',
      "[1,",
      "null,",
      "],[",
      ',"a\\"',
      'a["x',
      'a{"',
      '"\\n',
      "1+",
      "\\n",
      "redis-cli -a a;",
      'token=a\\"b',
      'token="a',
      fake("secret: ", 'Ab1cdefghijk"'),
      "\\u0022,",
      fake("LS0tLS1CRUd", "JTi"),
      '"authorization:',
      '{"id":1,"h":"authorization:abc"},',
      '\\"cookie:a',
      "'cookie:\"a",
      "secret=token: ",
      "token=Bearer abcdefgh",
      "mysql -ptoken: ",
      'token="a1b2c3d4&',
      "\\npassword:",
      'abcd1234.://password:\\"',
      "\\n{\\n",
    ];
    // JSON is read only in text that holds a credential, so each text ends with one.
    const credential = " Authorization: Bearer x";
    for (const seed of seeds) {
      const text = seed.repeat(Math.ceil(1_000_000 / seed.length)) + credential;
      const started = performance.now();
      redactSecretsInTextAndJson(text);
      expect(performance.now() - started, JSON.stringify(seed)).toBeLessThan(5_000);
      await new Promise(setImmediate);
    }
    const closing = `"[\\"x\\"${"]".repeat(1_000_000)}x${credential}`;
    const started = performance.now();
    redactSecretsInTextAndJson(closing);
    expect(performance.now() - started, "a run of closing brackets").toBeLessThan(5_000);
  }, 300_000);
});

describe("free text held in JSON: each line is read as it would be on its own", () => {
  const NAMED = [
    `client_secret: ${GENERATED}`,
    `X-Api-Key: ${GENERATED}`,
    `secret_key = ${GENERATED}`,
    `aws_secret_access_key ${GENERATED}`,
  ];
  // Each holds a value that a rule reads to the next white space, or to a quote or `&`.
  const READ_ON = [
    `Authorization: Token ${GENERATED}`,
    `Authorization: Basic ${GENERATED}`,
    `webhook: https://hooks.slack.com/services/T0/B0/${GENERATED}`,
    `blob: https://x.blob.test/c?sv=1&sig=${GENERATED}`,
    `https://api.example.test/v1?key=${GENERATED}`,
    `curl https://api.example.test -u ada:${GENERATED}`,
    `mysql -uroot -p${GENERATED}`,
    `sshpass -p ${GENERATED}`,
    `redis-cli -a ${GENERATED}`,
    `token=${GENERATED}`,
    `api_key=${GENERATED}`,
    `passphrase=${GENERATED}`,
    `postgres://ada:${GENERATED}@db.test/app`,
  ];
  const encoder = (): ContentEncoder => new ContentEncoder({ captureContent: true });
  const ways: ReadonlyArray<(content: string) => string> = [
    (content) => encoder().json({ path: "notes.txt", content }),
    (content) => encoder().text(JSON.stringify({ content }, null, 2)),
    (content) => redactSecretsInTextAndJson(JSON.stringify({ body: JSON.stringify({ content }) })),
    (content) => redactSecretsInTextAndJson(`Error: ${JSON.stringify([{ content }])}`),
    (content) => redactSecretsInTextAndJson(JSON.stringify(content)),
    (content) => redactSecretsInText(`content='${JSON.stringify(content).slice(1, -1)}' level=1`),
    (content) => redactSecretsInTextAndJson(JSON.stringify({ content, last: 1 }).slice(0, -14)),
  ];

  it("masks both values of two lines, for every pair of forms", () => {
    for (const first of [...READ_ON, ...NAMED]) {
      for (const second of [...NAMED, ...READ_ON]) {
        for (const line of ["\n", "\r\n", "\n  ", "\t"]) {
          const content = `${first}${line}${second}\n`;
          for (const mask of ways) expect(mask(content), content).not.toContain(GENERATED);
        }
      }
    }
  }, 60_000);

  it("masks every value of a line that holds several", () => {
    for (const first of READ_ON.slice(0, 9)) {
      for (const second of NAMED.slice(0, 2)) {
        expect(redactSecretsInText(`${first};${second}`), first).not.toContain(GENERATED);
      }
    }
    expect(redactSecretsInText(`mysql -pone;mysql -p${GENERATED}`)).not.toContain(GENERATED);
    expect(redactSecretsInText(`--password ${GENERATED}&token=${PLAIN} on`)).toBe(
      `--password ${R} on`,
    );
  });

  it("masks a known token shape at the start of a line", () => {
    for (const token of [fake("ghp_", "A1b2".repeat(9)), fake("sk-", "A1b2".repeat(9))]) {
      for (const mask of ways) expect(mask(`first\n${token}\nlast`)).not.toContain(token);
    }
  });

  it("masks a value through the quotes inside it, and stops at the quote around it", () => {
    const HALF = fake("other", "half7");
    for (const name of ["token=", "password=", "https://h.test/?key=", "passphrase=", "&sig="]) {
      for (const inner of ['"', "'", '""', '",', '"}', '"]!']) {
        const content = `note ?${name}${PLAIN}${inner}${HALF} end`;
        for (const document of [{ content }, [1, { content, next: ["b c", null] }]]) {
          const json = JSON.stringify(document);
          for (const text of [json, JSON.stringify({ body: json })]) {
            const masked = redactSecretsInTextAndJson(text);
            expect(masked, text).not.toContain(HALF);
            expect(masked, text).not.toContain(PLAIN);
            expect(() => JSON.parse(masked), text).not.toThrow();
          }
        }
      }
    }
    for (const name of ["token=", "password=", "https://h.test/?key=", "&sig=", "api_key="]) {
      for (const start of ['""', '"]', '":', '",', "''"]) {
        const json = JSON.stringify({ content: `?${name}${start}${GENERATED} end`, next: ["b"] });
        for (const text of [json, JSON.stringify({ body: json })]) {
          const masked = redactSecretsInTextAndJson(text);
          expect(masked, text).not.toContain(GENERATED);
          expect(() => JSON.parse(masked), text).not.toThrow();
        }
      }
    }
    expect(redactSecretsInText('open(token="", mode="rw", secret="",base_url="x")')).toBe(
      'open(token="", mode="rw", secret="",base_url="x")',
    );
    for (const [text, masked] of [
      [`password=${PLAIN}"${HALF} end`, `password=${R} end`],
      [`<a href="/?token=${PLAIN}">text</a>`, `<a href="/?token=${R}">text</a>`],
      [`{"c":"get(\\"/?token=${PLAIN}\\", 1)"}`, `{"c":"get(\\"/?token=${R}\\", 1)"}`],
      [`{"c":"get(\\"/?token=${PLAIN}\\",a)"}`, `{"c":"get(\\"/?token=${R}\\",a)"}`],
      [`{"c":"\\"/?token=${PLAIN}\\""}`, `{"c":"\\"/?token=${R}\\""}`],
      [`/?token=${PLAIN}&page=2`, `/?token=${R}&page=2`],
    ] as const) {
      expect(redactSecretsInText(text)).toBe(masked);
    }
  });

  it("reads a document whose start was cut off", () => {
    const PHRASE = "correct horse battery staple";
    for (const command of READ_ON.slice(0, 9)) {
      for (const document of [
        { cmd: `row one\n${command}`, password: PHRASE },
        [[`row one\n${command}`], { password: PHRASE }],
      ]) {
        const masked = redactSecretsInTextAndJson(JSON.stringify(document).slice(9));
        for (const word of PHRASE.split(" ")) expect(masked, command).not.toContain(word);
        expect(masked, command).not.toContain(GENERATED);
      }
    }
  });

  it("keeps generated documents of many lines parseable, with every value masked", () => {
    const PHRASE = "correct horse battery staple";
    const HALF = fake("other", "half7");
    let seed = 5;
    const next = (count: number): number => {
      seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0;
      return (seed >>> 8) % count;
    };
    const pick = <T>(items: readonly T[]): T => items[next(items.length)]!;
    const lines = [
      ...NAMED,
      ...READ_ON,
      `token=${PLAIN}"${HALF}`,
      `password=${PLAIN}""${HALF}`,
      `curl -H "Authorization: Token ${GENERATED}" https://h.test`,
      "row one",
      'say "hi"',
      "it's",
      "C:\\new\\table",
      "{",
      '["a',
      "a@b.test",
      "https://h.test/x",
    ];
    const text = (): string =>
      Array.from({ length: 1 + next(4) }, () => pick(lines)).join(
        pick(["\n", "\n", "\r\n", "\n  ", "\n- ", "\t"]),
      );
    const names = ["cmd", "note", 'say "hi"', "path\\", "a:b", "", "[", "two\nlines"];
    const write = (item: JsonValue): string =>
      JSON.stringify(item, null, pick([undefined, undefined, 2, "\t"]));
    const value = (depth: number): JsonValue => {
      const kind = next(depth > 3 ? 5 : 10);
      if (kind < 4) return text();
      if (kind === 4) return pick<JsonValue>([0, -1.5e-7, null, true, [], {}, ""]);
      if (kind < 7) return Array.from({ length: next(4) }, () => value(depth + 1));
      return kind < 9 ? write(value(depth + 1)) : record(depth);
    };
    const record = (depth: number): JsonValue => {
      const entries = Array.from({ length: 1 + next(3) }, () => [pick(names), value(depth + 1)]);
      entries.splice(next(entries.length + 1), 0, [pick(["password", "client_secret"]), PHRASE]);
      return Object.fromEntries(entries) as JsonValue;
    };
    // How many documents a value holds, those written in its strings included.
    const documents = (item: JsonValue): number => {
      if (typeof item === "string") {
        if (!/^\s*[[{]/.test(item)) return 0;
        try {
          return 1 + documents(JSON.parse(item) as JsonValue);
        } catch {
          return 0;
        }
      }
      if (item === null || typeof item !== "object") return 0;
      return Object.values(item).reduce<number>((sum, inner) => sum + documents(inner), 0);
    };
    for (let round = 0; round < 1_000; round += 1) {
      const json = write(record(1));
      const before = documents(json);
      const byRules = redactSecretsInText(json);
      for (const masked of [byRules, redactSecretsInTextAndJson(json), encoder().text(json)]) {
        for (const secret of [GENERATED, PLAIN, HALF]) expect(masked, json).not.toContain(secret);
        if (!masked.includes("[truncated")) expect(documents(masked), json).toBe(before);
        if (masked === byRules) continue;
        for (const word of PHRASE.split(" ")) expect(masked, json).not.toContain(word);
      }
    }
  }, 60_000);
});

describe("free text: what a value stands next to", () => {
  const SHORT = fake("hunter", "2x");
  const FIRST = [
    `Authorization: Token ${GENERATED}`,
    `curl https://api.example.test -u ada:${GENERATED}`,
    `mysql -uroot -p${SHORT}`,
    `sshpass -p ${SHORT}`,
    `redis-cli -a ${SHORT}`,
    `webhook: https://hooks.slack.com/services/T0/B0/${GENERATED}`,
    `blob: https://x.blob.test/c?sv=1&sig=${GENERATED}`,
    `token=${SHORT}`,
  ];
  const held = (content: string): string => JSON.stringify({ path: "x", content });

  it("keeps the names and documents that start the lines below a value", () => {
    for (const first of FIRST) {
      for (const line of ["\n", "\r\n", "\n\n", "\n  ", "\t"]) {
        for (const name of ["password", "client_secret", "DB_PASS"]) {
          for (const next of [`${name}: on`, `${name} = on`, `ok;${name}: on`, `--${name} on`]) {
            const masked = redactSecretsInTextAndJson(held(`${first}${line}${next}\nend`));
            const { content } = JSON.parse(masked) as { content: string };
            expect(content, masked).toContain(next.replace(/^ok;/, ""));
            expect(content, masked).not.toContain(SHORT);
            expect(content, masked).not.toContain(GENERATED);
            expect(content.split("\n").pop(), masked).toBe("end");
          }
        }
      }
      const phrase = "correct horse battery staple";
      for (const write of [JSON.stringify({ password: phrase }), `{ "password": "${phrase}" }`]) {
        const { content } = JSON.parse(redactSecretsInTextAndJson(held(`${first}\n${write}`)));
        const [, second] = (content as string).split("\n");
        expect(JSON.parse(second!), first).toEqual({ password: R });
      }
      const document = held(`${first}\\n|${JSON.stringify({ secret: GENERATED })}`);
      expect(redactSecretsInText(document), first).not.toContain(GENERATED);
    }
  });

  it("masks a value that goes on through a written line break, on its own and in JSON", () => {
    const tail = fake("tail", "9xyz");
    for (const text of [`password=ab\\n${tail} end`, `token=${SHORT}\\n${tail}\\r${tail} end`]) {
      for (const input of [text, held(text)]) {
        const masked = redactSecretsInTextAndJson(input);
        expect(masked, input).not.toContain(tail);
        expect(masked, input).not.toContain(SHORT);
        expect(masked, input).toContain(" end");
      }
    }
  });

  it("masks the value after a scheme or a name that a rule reads as the value", () => {
    const VALUE = fake("7f3a", "9c21d");
    for (const text of [
      ...["Bearer", "Basic", "Token", "bearer"].flatMap((scheme) => [
        `401 for token=${scheme} ${VALUE}`,
        `api_key=${scheme}  ${VALUE} sent`,
        `Authorization: Token ${scheme} ${VALUE}`,
      ]),
      `sshpass -p password: ${VALUE} ssh host`,
      `redis-cli -a token= "${VALUE}" ping`,
      `mysql -pclient_secret : ${VALUE}`,
      `sshpass -p --password ${VALUE} ssh host`,
      `sshpass -p password: token: ${VALUE}`,
    ]) {
      for (const input of [text, held(text), JSON.stringify([held(text), 1])]) {
        for (const mask of [redactSecretsInText, redactSecretsInTextAndJson]) {
          expect(mask(input), input).not.toContain(VALUE);
          expect(mask(mask(input)), input).toBe(mask(input));
          if (input !== text) expect(() => JSON.parse(mask(input)), input).not.toThrow();
        }
        expect(scrubTelemetryString(input), input).not.toContain(VALUE);
      }
    }
    for (const [text, masked] of [
      [`token=Bearer ${VALUE}`, `token=${R}`],
      ["secret=basic use only", `secret=${R} use only`],
      ['["sshpass -p password: ", "b", 5]', `["sshpass -p ${R} ", "b", 5]`],
      ['{"mysql -ppassword": 5}', `{"mysql -p${R}": 5}`],
    ] as const) {
      expect(redactSecretsInText(text)).toBe(masked);
    }
  });

  it("masks the value of a name that ends the word of another value", () => {
    for (const next of [`secret='${SHORT}'`, `secret = ${SHORT}`, `secret: "${SHORT}"`]) {
      for (const joint of ["|", "]", "%26", "\\u0022"]) {
        const text = `retry with private_key = ${SHORT}${joint}${next} end`;
        for (const input of [text, held(text)]) {
          expect(scrubTelemetryString(input), input).not.toContain(SHORT);
        }
        expect(redactSecretsInText(`token=${GENERATED}${joint}${next}`)).not.toContain(SHORT);
      }
    }
    expect(scrubTelemetryString("Unexpected token: none: expected a name")).toBe(
      "Unexpected <redacted-secret> expected a name",
    );
  });

  it("masks a quoted value whole, whatever marks it holds", () => {
    const parts = [fake("aB3xKqTn", "9wLm"), fake("yLdJ", "Dhja72")] as const;
    const encoder = new ContentEncoder({ captureContent: true });
    for (const mark of ["&", "&&", ";", ",", "#", "&x=", "?a=1&"]) {
      for (const quote of ['"', "'"]) {
        const value = `${quote}${parts.join(mark)}${quote}`;
        const texts = [
          `DB_PASSWORD=${value}`,
          `export API_TOKEN=${value} # ci`,
          `docker run -e DB_PASSWORD=${value} app`,
          `passphrase=${value}`,
        ];
        if (/^&+$/.test(mark)) texts.push(`DB_PASSWORD: ${value}`);
        for (const text of texts) {
          for (const input of [text, held(text), JSON.stringify({ body: held(text) })]) {
            for (const masked of [redactSecretsInTextAndJson(input), encoder.text(input)]) {
              for (const part of parts) expect(masked, input).not.toContain(part);
              if (input !== text) expect(() => JSON.parse(masked), input).not.toThrow();
            }
          }
        }
      }
    }
    expect(redactSecretsInText(`<a href="/?token=${PLAIN}&page=2">`)).toBe(
      `<a href="/?token=${R}&page=2">`,
    );
  });

  it("masks a value joined to a token shape by an equals sign", () => {
    const jwt = fake("eyJhbGciOiJub25lIn0", ".eyJzdWIiOiJmYWtlIn0", ".ZmFrZWZha2Vz");
    for (const next of [jwt, armor(fake("PRIVATE", " KEY"), "FAKEFAKE0123")]) {
      expect(redactSecretsInText(`--password ${GENERATED}=${next}`)).not.toContain(GENERATED);
    }
  });

  it("reads a masked header in code as a value, not as the start of a list", () => {
    const code = "{\n  Authorization: `Token token=${key}`,\n  Accept: `a/b`,\n};\nconst body = 1;";
    expect(redactSecretsInText(code).split("\n").slice(2)).toEqual(code.split("\n").slice(2));
  });

  it("reads the two sides of a condition in code as strings, not as a member", () => {
    const code = 'const label = ok ? "pass" : "fail";\nconst kind = b\n  ? "token"\n  : "word";';
    expect(redactSecretsInTextAndJson(code)).toBe(code);
    for (const text of [`code: {"pass" : "${PLAIN}" ...`, `is it? "password": "${PLAIN}"`]) {
      expect(redactSecretsInTextAndJson(text)).not.toContain(PLAIN);
    }
  });

  it("keeps the bracket that opens an object after a header's name in code", () => {
    const code = "  authorization: {\n    type: 'apiKey',\n  }";
    expect(redactSecretsInText(code)).toBe(code);
    expect(redactSecretsInTextAndJson(held(code))).toBe(held(code));
  });

  it("sends the first part of a long log that starts with a bracket", () => {
    const encoder = new ContentEncoder({ captureContent: true, maxValueChars: 200 });
    for (const lead of ["[INFO] ", "[2026-12-22T10:00:00Z] ", "[12:00:01] ", "{x} "]) {
      const log = `${lead}token=${GENERATED} started\n${"line\n".repeat(60_000)}`;
      expect(encoder.text(log).startsWith(`${lead}token=${R} started`), lead).toBe(true);
    }
    for (const lead of ['{"a":"', '[ "', "[1, ", "[[", "[{", "[true,", "[-1.5e3 ,", "{ }"]) {
      const json = `${lead}${" x".repeat(140_000)}`;
      expect(encoder.text(json), lead).toBe("[redacted oversized JSON]");
    }
  });
});

describe("free text: a name whose value stands on the next line, and names joined by a mark", () => {
  const VALUE = fake("correct", "horse");
  const nested = (text: string, depth: number): string =>
    depth === 0 ? text : JSON.stringify({ a: nested(text, depth - 1) });

  it("masks both parameters of a query, whatever their names are", () => {
    for (const first of ["session_key", "password", "db_secret", "key_data"]) {
      for (const next of ["credential", "private_key", "authorization", "client_secret"]) {
        for (const lead of ["", "https://a.test/cb?", "POST body "]) {
          const text = `${lead}${first}=evxavkr2x&${next}=${VALUE}`;
          expect(scrubTelemetryString(text), text).not.toMatch(/correcthorse|evxavkr2x/);
        }
      }
    }
    for (const next of [`private_key=${VALUE}`, `credential=${VALUE}&view=1`]) {
      const masked = redactSecretsInText(`session_key=evxavkr2x&${next}`);
      expect(masked).not.toMatch(/correcthorse|evxavkr2x/);
      expect(masked).toContain(`&${next.slice(0, next.indexOf("=") + 1)}`);
    }
  });

  it("telemetry masks the value below a name that has none", () => {
    for (const text of [
      `db:\n  db_secret:\n  password: ${VALUE}\n`,
      `[db]\nrefresh_token = \ntoken = ${VALUE}\n`,
      `bad config client_secret:  token: ${VALUE}`,
    ]) {
      expect(scrubTelemetryString(text), text).not.toContain(VALUE);
      expect(scrubStackTrace(`Error: ${text}`), text).not.toContain(VALUE);
    }
  });

  it("masks what a surface's own rules find, read in the text as it is", () => {
    const find = (text: string) => {
      const at = text.indexOf("pin ");
      return at === -1 ? [] : [[at + 4, at + 12] as const];
    };
    const text = `session_key=evxavkr2x&${"pin fourfour"} next`;
    expect(redactSecretsInText(text)).toContain("fourfour");
    expect(redactSecretsInText(text, { find })).not.toContain("fourfour");
    const json = JSON.stringify({ a: 'pin "four"x', token: null });
    expect(JSON.parse(redactSecretsInText(json, { find }))).toMatchObject({ token: null });
  });

  it("keeps a document held with its quotes written as escapes parseable", () => {
    const held = JSON.stringify({ m: `token: facgh3&wuzuyw\r\npassword: ${GENERATED}` });
    const text = `{"a":"${held.replaceAll("\\", "\\\\").replaceAll('"', "\\u0022")}"}`;
    expect(JSON.parse(JSON.parse(text).a).m).toContain(GENERATED);
    for (const mask of [redactSecretsInText, redactSecretsInTextAndJson]) {
      const masked = mask(text);
      expect(masked).not.toContain(GENERATED);
      expect(JSON.parse(JSON.parse(masked).a).m).toContain("password:");
    }
  });

  it("masks a value whole when the document spells its marks as escapes", () => {
    const text = String.raw`{"data":{"app.env":"DB_PASSWORD=Tr0ub\u0026dor3xyz\nMODE=prod\n"},"password":"abc"}`;
    const encoder = new ContentEncoder({ captureContent: true });
    for (const masked of [
      encoder.json({ content: text }),
      encoder.text(text),
      redactSecretsInTextAndJson(text),
      scrubTrajectPiiDeep([text]).scrubbed[0]!,
    ]) {
      expect(masked).not.toMatch(/Tr0ub|dor3xyz/);
    }
  });

  it("keeps the escapes of a document it masks", () => {
    const text = String.raw`{"html":"\u003cb\u003e a \u0026 b","password":"abc"}`;
    expect(redactSecretsInJsonText(text)).toBe(
      String.raw`{"html":"\u003cb\u003e a \u0026 b","password":"${R}"}`,
    );
  });

  it("keeps lists inside lists under a secret name parseable, over several lines", () => {
    const value = {
      token: [[PLAIN], { id: [PLAIN, 7, true] }, PLAIN],
      secret: [[], null],
      ok: "yes",
    };
    for (const indent of [undefined, 1, 2, "\t"]) {
      const masked = redactSecretsInText(JSON.stringify(value, null, indent));
      expect(JSON.parse(masked)).toMatchObject({ secret: [[], null], ok: "yes" });
    }
    const lines = `{\n"token": [["${PLAIN}"],\n["${PLAIN}", 7]\n],\n"secret": [\n  {\n    "on": true,\n    "n": 7,\n    "v": "${PLAIN}",\n    "w": 1\n  }\n]\n}`;
    const masked = redactSecretsInText(lines);
    expect(JSON.parse(masked)).toEqual({
      token: [[R], [R, 7]],
      secret: [{ on: true, n: 7, v: R, w: 1 }],
    });
  });

  it("keeps an empty quoted header value as it is, however deep it is held", () => {
    for (const text of [
      'authorization:""\nok',
      '-H "authorization: " -H "host: x"',
      'x\nauthorization:""',
    ]) {
      for (let depth = 0; depth < 5; depth += 1) {
        const held = nested(text, depth);
        expect(redactSecretsInText(held), held).toBe(held);
      }
    }
  });

  it("reads no login in a time format or in the ids a container runs as", () => {
    for (const text of [
      "date -u +%H:%M:%S",
      "docker run --user 1000:1000 img",
      "docker exec -u 0:0 c ls",
    ]) {
      expect(redactSecretsInText(text)).toBe(text);
      expect(redactSecretsInText(JSON.stringify({ cmd: text }))).toBe(
        JSON.stringify({ cmd: text }),
      );
    }
    for (const text of [
      `curl -u ${fake("1234:", "567890")} x`,
      `curl -u ada:${VALUE} x`,
      `curl --user ada:${VALUE}`,
    ]) {
      expect(redactSecretsInText(text), text).toMatch(/:\[redacted\]/);
    }
  });
});
