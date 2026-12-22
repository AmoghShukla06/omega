import { describe, expect, it } from "vitest";
import { REDACTED_PLACEHOLDER as R, UNWALKABLE_JSON_MARKER } from "@omega/core";
import { redactedSnapshot, servedSnapshot } from "./snapshot.js";

// Unprefixed, with no vendor shape and in no manifest: only a field name at or above it marks it a secret.
const KEY = "fake-unprefixed-value";
const shared = (tree: unknown): unknown => JSON.parse(redactedSnapshot(tree, undefined));

describe("run share snapshot: a secret name masks every string below it", () => {
  it("masks each string of an array", () => {
    expect(shared({ apiKeys: [KEY, KEY], password: [KEY] })).toEqual({
      apiKeys: [R, R],
      password: [R],
    });
  });

  it("masks nested objects at every depth and keeps their keys", () => {
    expect(
      shared({ token: { value: KEY, meta: { inner: { deep: KEY, deeper: [KEY] } } } }),
    ).toEqual({ token: { value: R, meta: { inner: { deep: R, deeper: [R] } } } });
  });

  it("masks objects and arrays inside an array", () => {
    expect(
      shared({ secrets: [{ name: "primary", value: KEY }, [KEY, { note: KEY }], null] }),
    ).toEqual({ secrets: [{ name: R, value: R }, [R, { note: R }], null] });
  });

  it("keeps numbers below a container that only shares a secret's name, and masks its strings", () => {
    expect(
      shared({
        usage: { tokens: { input: 10, output: 2 } },
        passwordPolicy: { minLength: 12, rule: KEY },
      }),
    ).toEqual({
      usage: { tokens: { input: 10, output: 2 } },
      passwordPolicy: { minLength: 12, rule: R },
    });
  });

  it("masks key material by name", () => {
    expect(
      shared({
        privateKey: KEY,
        signingKey: KEY,
        encryption_key: KEY,
        sshPrivateKey: { pem: KEY },
      }),
    ).toEqual({ privateKey: R, signingKey: R, encryption_key: R, sshPrivateKey: { pem: R } });
  });

  it("keeps a scalar apiKey masked, withholds headers, and leaves names that only point at a key readable", () => {
    const tree = {
      apiKey: KEY,
      headers: { "x-custom": KEY },
      keyId: "k1",
      publicKey: "fake-public",
      privateKeyId: "k2",
      tokenCount: 3,
      maxTokens: 64,
      note: "plain text",
    };
    expect(shared(tree)).toEqual({
      apiKey: R,
      keyId: "k1",
      publicKey: "fake-public",
      privateKeyId: "k2",
      tokenCount: 3,
      maxTokens: 64,
      note: "plain text",
    });
  });

  it("masks a nested secret again when a stored snapshot is served", () => {
    const stored = JSON.stringify({
      spans: [{ attributes: { api_key_list: [KEY], auth: { accessToken: { value: KEY } } } }],
    });
    const served = servedSnapshot(stored, undefined);
    expect(JSON.stringify(served)).not.toContain(KEY);
    expect(served).toEqual({
      spans: [{ attributes: { api_key_list: [R], auth: { accessToken: { value: R } } } }],
    });
  });

  it("masks a credential that holds quotes, in a stored snapshot too", () => {
    const value = ["hunter", "2xx"].join("");
    const notes = [
      `Authorization: Bearer "${value}"`,
      `Authorization: Bearer '${value}'`,
      `Authorization: Bearer \\"${value}\\"`,
      `curl -H 'Authorization: Bearer '"${value}" https://api.example.test`,
      `Authorization: Bearer a",${value}`,
      `postgres://u:a",${value}@h/db`,
    ];
    const tree = { spans: notes.map((note) => ({ note, body: JSON.stringify({ note, n: 1 }) })) };
    for (const out of [shared(tree), servedSnapshot(JSON.stringify(tree), undefined)]) {
      expect(JSON.stringify(out)).not.toContain(value);
      for (const span of (out as { spans: { body: string }[] }).spans) {
        expect(JSON.parse(span.body)).toMatchObject({ n: 1 });
      }
    }
  });

  it("masks the bytes and digits of a secret, and keeps the numbers of a setting about one", () => {
    expect(
      shared({
        privateKey: { type: "Buffer", data: [11, 22, 33] },
        password: [1, 2, 3, 4],
        credentialValue: { pin: 4321 },
        passwordPolicy: { minLength: 12 },
        usage: { tokens: { input: 10 } },
      }),
    ).toEqual({
      privateKey: { type: R, data: [R, R, R] },
      password: [R, R, R, R],
      credentialValue: { pin: R },
      passwordPolicy: { minLength: 12 },
      usage: { tokens: { input: 10 } },
    });
  });

  it("masks a secret named by a value: name/value pairs, header tuples and the argument after a flag", () => {
    expect(
      shared({
        variables: [
          { name: "DB_PASSWORD", value: KEY },
          { Key: "api_key", Value: KEY },
          { name: "region", value: "us" },
          { name: "maxTokens", value: 64 },
          { name: "primary", key: "api_key", value: KEY },
        ],
        requestHeaders: [
          ["Authorization", KEY],
          ["accept", "json"],
        ],
        args: ["login", "--password", KEY, "--user", "ada"],
      }),
    ).toEqual({
      variables: [
        { name: "DB_PASSWORD", value: R },
        { Key: "api_key", Value: R },
        { name: "region", value: "us" },
        { name: "maxTokens", value: 64 },
        { name: "primary", key: "api_key", value: R },
      ],
      requestHeaders: [
        ["Authorization", R],
        ["accept", "json"],
      ],
      args: ["login", "--password", R, "--user", "ada"],
    });
  });

  it("withholds a field however its name is spelt", () => {
    expect(
      shared({ "e\u200Bnv": { mode: "x" }, user_email: "ada", "Auth-User": "ada", kept: 1 }),
    ).toEqual({ kept: 1 });
  });

  it("reads a name through punctuation, compatibility forms and zero-width characters", () => {
    const fullWidth = "\uFF50\uFF41\uFF53\uFF53\uFF57\uFF4F\uFF52\uFF44";
    const zeroWidth = "pass\u200Bword";
    expect(
      shared({
        "private.key": KEY,
        [fullWidth]: KEY,
        [zeroWidth]: KEY,
        "secret.ref": "vault-entry",
        "public.key": "fake-public",
      }),
    ).toEqual({
      "private.key": R,
      [fullWidth]: R,
      [zeroWidth]: R,
      "secret.ref": "vault-entry",
      "public.key": "fake-public",
    });
  });

  it("keeps a name masked when folding it would read it as a reference to a secret", () => {
    const spellings = [
      "secret(ref)",
      "secret-ref.",
      "secretref\u200B",
      "api_key[ref]",
      "password ref!",
    ];
    const tree = Object.fromEntries(spellings.map((name) => [name, KEY]));
    const masked = Object.fromEntries(spellings.map((name) => [name, R]));
    expect(shared(tree)).toEqual(masked);
    expect(servedSnapshot(redactedSnapshot(tree, undefined), undefined)).toEqual(masked);
    expect(shared({ "secret(ref)": [KEY, { inner: KEY }], "secret-ref.": 42 })).toEqual({
      "secret(ref)": [R, { inner: R }],
      "secret-ref.": R,
    });
    expect(
      shared({ args: ["--secret(ref)", KEY], vars: [{ name: "api_key[ref]", value: KEY }] }),
    ).toEqual({
      args: ["--secret(ref)", R],
      vars: [{ name: "api_key[ref]", value: R }],
    });
    const references = {
      secretRef: "vault-entry",
      secret_ref: "vault-entry",
      SECRET_REF: "vault-entry",
      "secret.ref": "vault-entry",
      apiKeyRef: "vault-entry",
      credentialRefs: ["vault-entry"],
    };
    expect(shared(references)).toEqual(references);
  });

  it("reads a name through a combining mark", () => {
    expect(shared({ "password\u0307": [KEY, 7], "secret\u0301": 7 })).toEqual({
      "password\u0307": [R, R],
      "secret\u0301": R,
    });
    expect(shared({ "password\u0307": 7 })).toEqual({ "password\u0307": R });
  });
});

describe("run share snapshot: secrets held in data, text and other container names", () => {
  it("masks JSON held as a string by the share's own rules inside it", () => {
    const result = JSON.stringify({
      db: { password: "not a real pass" },
      headers: { "X-Auth-Key": KEY },
      rows: 2,
    });
    const tree = shared({ steps: [{ output: result }] }) as { steps: Array<{ output: string }> };
    expect(tree.steps[0]!.output).not.toContain(KEY);
    expect(tree.steps[0]!.output).not.toContain("not a real pass");
    expect(JSON.parse(tree.steps[0]!.output)).toEqual({ db: { password: R }, rows: 2 });
  });

  it("withholds header, cookie and env containers under any name", () => {
    expect(
      shared({
        url: "https://api.example.test",
        requestHeaders: { "X-Auth-Key": KEY },
        responseHeaders: { "ocp-apim-subscription-key": KEY },
        envVars: { SMTP_PASSWD: KEY },
        env_vars: { DB_PASS: KEY },
        processEnv: { OMEGA_STORE_KEY: KEY },
        setCookies: [KEY],
      }),
    ).toEqual({ url: "https://api.example.test" });
  });

  it("masks name/value pairs and the credential spellings the core names", () => {
    expect(
      shared({
        params: [
          { name: "X-Api-Key", value: KEY },
          { name: "Accept", value: "text/plain" },
        ],
        tuples: [["X-Api-Key", KEY]],
        passwd: KEY,
        pwd: KEY,
        bearer: KEY,
        "http.request.header.authorization": KEY,
      }),
    ).toEqual({
      params: [
        { name: "X-Api-Key", value: R },
        { name: "Accept", value: "text/plain" },
      ],
      tuples: [["X-Api-Key", R]],
      passwd: R,
      pwd: R,
      bearer: R,
      "http.request.header.authorization": R,
    });
  });
});

describe("run share snapshot: the text rules read JSON text whole, keys included", () => {
  // Joined at run time so no scanner reads a credential-shaped literal in this file.
  const join = (...parts: string[]): string => parts.join("");
  const PEM_BODY = [join("MIIEfake", "BODY0123456789abcdef"), join("Zq8fake", "KEY4v9w2mN7xR0123")];
  const PEM = [
    join("-----BEGIN ", "RSA PRIVATE KEY-----"),
    ...PEM_BODY,
    join("-----END ", "RSA PRIVATE KEY-----"),
  ].join("\n");
  const PROJECT_KEY = join("sk-proj-", "a1B2c3D4e5F6g7H8i9J0k1L2");
  const GITHUB_TOKEN = join("ghp_", "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789");
  const DB_PASS = join("fakedb", "pass42");
  const DB_URL = join("postgres://app:", DB_PASS, "@db.example.test:5432/app");
  // Both ways a share's tree is redacted: at creation, and again on every read of the stored copy.
  const both = (tree: Record<string, unknown>): string[] => [
    redactedSnapshot(tree, undefined),
    JSON.stringify(servedSnapshot(JSON.stringify(tree), undefined)),
  ];

  it("masks a private key split over the lines of a JSON array", () => {
    for (const out of both({ answer: JSON.stringify({ lines: PEM.split("\n") }) })) {
      expect(out).not.toContain("BEGIN RSA PRIVATE KEY");
      expect(out).not.toContain("END RSA PRIVATE KEY");
      for (const line of PEM_BODY) expect(out).not.toContain(line);
    }
  });

  it("masks token-shaped and credential-URL keys, in JSON text and in the tree", () => {
    const keyed = { [PROJECT_KEY]: 1, [GITHUB_TOKEN]: "x", [DB_URL]: true };
    for (const out of both({ answer: JSON.stringify(keyed), spans: [{ attributes: keyed }] })) {
      expect(out).not.toContain(PROJECT_KEY);
      expect(out).not.toContain(GITHUB_TOKEN);
      expect(out).not.toContain(DB_PASS);
      expect(out).toContain("db.example.test");
    }
  });

  it("withholds JSON text too deep to walk behind the core's marker instead of refusing the share", () => {
    const deep = `{"password":"opensesame","d":${"[".repeat(20_000)}${"]".repeat(20_000)}}`;
    for (const out of both({ answer: deep, title: "kept" })) {
      expect(JSON.parse(out)).toEqual({ answer: UNWALKABLE_JSON_MARKER, title: "kept" });
    }
  });
});

describe("run share snapshot: text that needs no masking is kept as written", () => {
  it("returns JSON text unchanged when nothing in it is masked", () => {
    const pretty = JSON.stringify({ rows: 2, note: "plain" }, null, 2);
    expect(shared({ output: pretty })).toEqual({ output: pretty });
    expect(shared({ nextPageToken: null, done: true })).toEqual({
      nextPageToken: null,
      done: true,
    });
  });
});

describe("run share snapshot: the shared pair, argument and name rules", () => {
  it("masks numbers under a token name, in a pair and in a tuple, and keeps token counts", () => {
    expect(
      shared({
        token: 123456,
        vars: [
          { name: "api_token", value: 123456 },
          { name: "maxTokens", value: 64 },
        ],
        tuples: [["otp_token", 4321]],
        usage: { inputTokens: 10 },
      }),
    ).toEqual({
      token: R,
      vars: [
        { name: "api_token", value: R },
        { name: "maxTokens", value: 64 },
      ],
      tuples: [["otp_token", R]],
      usage: { inputTokens: 10 },
    });
  });

  it("masks every pair shape, tuples of three and a program's password flag, and keeps each pair's name", () => {
    expect(
      shared({
        pairs: [
          { header: "Authorization", value: KEY },
          { field: "password", value: KEY },
          { k: "api_key", v: KEY },
          { name: "DB_PASSWORD", val: KEY },
          { name: "api_key", values: [KEY, KEY] },
          { key: "region", value: "us" },
        ],
        tuples: [["X-Api-Key", KEY, "x"]],
        args: ["mysql", "-u", "root", "-p", KEY],
      }),
    ).toEqual({
      pairs: [
        { header: "Authorization", value: R },
        { field: "password", value: R },
        { k: "api_key", v: R },
        { name: "DB_PASSWORD", val: R },
        { name: "api_key", values: [R, R] },
        { key: "region", value: "us" },
      ],
      tuples: [["X-Api-Key", R, R]],
      args: ["mysql", "-u", "root", "-p", R],
    });
  });

  it("masks credential names that stand alone", () => {
    const names = ["pwd", "pass", "jwt", "key", "auth", "bearer"];
    expect(shared(Object.fromEntries(names.map((name) => [name, KEY])))).toEqual(
      Object.fromEntries(names.map((name) => [name, R])),
    );
  });

  it("masks JSON text by key before a header rule can take its closing quote", () => {
    const phrase = "correct horse battery staple";
    const bearer = ["fakefake", "fakefake0123"].join("");
    const answer = JSON.stringify({ note: `Authorization: Bearer ${bearer}`, password: phrase });
    const out = JSON.stringify(shared({ answer }));
    expect(out).not.toContain(phrase);
    expect(out).not.toContain(bearer);
  });

  it("keeps the shell's working directory readable", () => {
    const env = { variables: { PWD: "/srv/app", OLDPWD: "/srv", DB_PWD: KEY } };
    expect(shared(env)).toEqual({ variables: { PWD: "/srv/app", OLDPWD: "/srv", DB_PWD: R } });
  });

  it("masks JSON that follows other words or spans lines, the same on every read", () => {
    const body = { password: "correct horse battery", apiKeys: [KEY] };
    const tree = {
      a: `400 ${JSON.stringify(body)} (request 12)`,
      b: `failed ${JSON.stringify(body, null, 2)}`,
      c: `apiKeys:\n  - ${KEY}\n`,
    };
    const stored = redactedSnapshot(tree, undefined);
    expect(stored).not.toContain("horse");
    expect(stored).not.toContain(KEY);
    expect(servedSnapshot(stored, undefined)).toEqual(JSON.parse(stored));
  });

  it("serves a megabyte of crafted text in linear time", () => {
    for (const seed of ["secretkey", "password ", "eyJ-", " ", "a-"]) {
      const stored = JSON.stringify({
        answer: `${seed.repeat(Math.ceil(1_000_000 / seed.length))}id`,
      });
      const started = performance.now();
      servedSnapshot(stored, undefined);
      expect(performance.now() - started, JSON.stringify(seed)).toBeLessThan(5_000);
    }
  }, 300_000);
});
