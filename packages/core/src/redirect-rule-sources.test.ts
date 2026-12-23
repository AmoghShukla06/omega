import { existsSync, readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/** The files that pick a fetch without the helper or a redirect rule in the same file, and what they send. */
const OTHER_RULE: Readonly<Record<string, string>> = {
  ...Object.fromEntries(
    [
      "airtable",
      "asana",
      "clickup",
      "confluence",
      "dropbox",
      "github",
      "gong",
      "google-calendar",
      "google-docs-tasks",
      "google-workspace",
      "hubspot",
      "intercom",
      "jira-linear",
      "microsoft-365",
      "monday",
      "notion",
      "salesforce",
      "slack",
      "stripe",
      "twitter",
      "zendesk",
      "zoom",
    ].map((name) => [
      `connectors/${name}.ts`,
      "The key is sent only as `Authorization`, which Fetch keeps to its host.",
    ]),
  ),
  "connectors/wikipedia-arxiv.ts": "Public services, sent without a key.",
  "deployments.ts": "A health check, sent without a key.",
  "env-proxy-fetch.ts": "A transport: its caller sets the redirect rule.",
  "futureagi-tracing.ts":
    "Wraps the exporter's fetch; futureagi-exporter.ts sets the redirect rule.",
  "harness-os/forge/github-app.ts":
    "The key is sent only as `Authorization`, which Fetch keeps to its host.",
  "model-http-fetch.ts": "The transports themselves; the providers wrap them.",
  "model-key-hint.ts": "Calls only a test's stand-in.",
  "model-transport-proxy.child.ts": "A test's child process.",
  "models.ts": "The one-key route: one-key-gateway.ts sets the redirect rule.",
  "openapi.ts": "fetchKeepingTraceOnOrigin applies the rule for a download.",
  "oss-telemetry/client.ts": "The body names a public project id, not a secret.",
  "otel-egress.ts": "otel-egress-delivery.ts sets the redirect rule.",
  "sap-ai-core-chat.ts":
    "Picked once for the model calls, which go through keepModelFetchOnHost, and for the token source, which goes through sameHostFetch.",
  "sdk-codegen.ts": "Text of a generated client, not a request.",
  "transcript-loaders.ts": "Reads public pages, sent without a key.",
  "vertex-auth.ts": "The token exchange.",
  "watsonx-chat.ts":
    "Picked once for the model calls, which go through keepModelFetchOnHost, and for the token source, which goes through sameHostFetch.",
  "web-search-providers.ts":
    "DuckDuckGo and SearXNG take no key; the keyed ports go through sameHostFetch.",
};

describe("requests that may carry a key", () => {
  it("each picks its fetch through the helper or sets a redirect rule", () => {
    const root = fileURLToPath(new URL(".", import.meta.url));
    const picks =
      /\?\? ?\(*(?:globalThis\.)?fetch\b|=> (?:globalThis\.)?fetch\(\w+, init\)|(?:globalModelFetch|defaultModelFetch|defaultFetch)\(\)/;
    const open: string[] = [];
    for (const file of readdirSync(root, { recursive: true })
      .map(String)
      .filter((name) => name.endsWith(".ts") && !/\.test\.ts$|fixture|^testing\//.test(name))
      .sort()) {
      const source = readFileSync(`${root}/${file}`, "utf8");
      const lines = source
        .split("\n")
        .filter((line) => picks.test(line) && !/^\s*(\*|\/\/|\/\*)/.test(line));
      if (lines.every((line) => /(?:sameHostFetch|keepModelFetchOnHost)\(/.test(line))) continue;
      if (
        /redirect: "(?:manual|error)"|sendEmbeddingRequest\(|this\.send = sameHostFetch\(/.test(
          source,
        )
      )
        continue;
      open.push(file);
    }
    expect(open).toEqual(Object.keys(OTHER_RULE).sort());
  });

  it("every package has the same copy of the rule", () => {
    const packages = fileURLToPath(new URL("../../", import.meta.url));
    const copies = readdirSync(packages)
      .map((name) => `${packages}${name}/src/same-host-fetch.ts`)
      .filter((file) => existsSync(file));
    expect(copies.length).toBeGreaterThanOrEqual(5);
    const rule = readFileSync(`${packages}core/src/same-host-fetch.ts`, "utf8");
    for (const file of copies) expect(readFileSync(file, "utf8") === rule, file).toBe(true);
  });
});
