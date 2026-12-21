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
});
