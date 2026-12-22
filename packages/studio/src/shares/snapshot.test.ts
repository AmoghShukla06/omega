import { describe, expect, it } from "vitest";
import { REDACTED_PLACEHOLDER as R } from "@omega/core";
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
