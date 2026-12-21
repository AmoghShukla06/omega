import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AgentBuilderFirstRunPostureItem, JsonObject, ModelProvider } from "@omega/core";
import {
  findLiteralSecretsInAdapterManifest,
  refuseManifestCarryingLiteralSecrets,
} from "./adapter-manifest-secret-scan.js";
import { typedEchoSegments } from "./cli-main.js";
import { codeWorkerCommand } from "./code-worker-command.js";
import { codeWorkerShownFlagName } from "./code-worker-refusal-names.js";
import { CodexTransportError } from "./connect/backend.js";
import { declaredEnvNames } from "./dev/dev-models.js";
import { cutShaped, DATE_SHAPE, HEX_SHAPE, DIGEST_SHAPE } from "./display-cut.js";
import {
  isEnvironmentVariableName,
  looksLikeGeneratedToken,
  maskSecretShapes,
} from "./environment-variable-name.js";
import { checkFirstRunCredential } from "./first-run-checks.js";
import { firstRunCommand } from "./first-run-command.js";
import { keylessEnv } from "./hub/hub-runner.js";
import { maskServerPostBody, serverAuthSecretValues } from "./omega-server-client.js";
import {
  OutputMaskStream,
  restoreSharedStoreState,
  setSharedStoreReader,
  sharedStoreState,
} from "./output-mask-stream.js";
import { providerNamePassesWordTest } from "./provider-name-refusal.js";
import { toolSecretEnv } from "./scaffold-sandbox.js";
import { createSocietyExecutionRecorder } from "./society/execution-diagnostics.js";
import {
  hostSecretValues,
  redactSecretValues,
  secretEnvNameStrength,
  subagentRedactionSecrets,
} from "./subagent-env-policy.js";

// All production imports (including own-fields' intrinsic captures) finish BEFORE pollution.
// Target only the census patterns so unrelated dependencies, the runner and the separately owned
// chat classifiers are not being tested accidentally. Every assertion is boolean, with fixed copy;
// neither a failing assertion nor its label can print the synthetic credential text.
const modes = ["test-true", "test-false", "exec", "symbols", "string-replace", "combined"] as const;
type Mode = (typeof modes)[number];
const sourceGetter = Object.getOwnPropertyDescriptor(RegExp.prototype, "source")!.get!;
const flagsGetter = Object.getOwnPropertyDescriptor(RegExp.prototype, "flags")!.get!;
const apply = Reflect.apply;
const define = Object.defineProperty;
const patternKey = (pattern: RegExp): string =>
  `${apply(sourceGetter, pattern, [])}/${apply(flagsGetter, pattern, [])}`;

async function polluted<T>(
  patterns: readonly RegExp[],
  mode: Mode,
  run: () => T | Promise<T>,
): Promise<{ value: T; lateCalls: number }> {
  const probe = /ref1906-pollution-positive-control/g;
  const sources = new Set([...patterns, probe].map(patternKey));
  const matches = (value: unknown): boolean =>
    value instanceof RegExp && sources.has(patternKey(value));
  const restore: (() => void)[] = [];
  let lateCalls = 0;
  const replace = (
    target: object,
    key: PropertyKey,
    intercept: (receiver: unknown, args: unknown[]) => unknown,
  ): void => {
    const descriptor = Object.getOwnPropertyDescriptor(target, key)!;
    const original = descriptor.value as (...args: unknown[]) => unknown;
    define(target, key, {
      ...descriptor,
      value: function (this: unknown, ...args: unknown[]): unknown {
        const selected = target === String.prototype ? matches(args[0]) : matches(this);
        if (!selected) return apply(original, this, args);
        lateCalls += 1;
        return intercept(this, args);
      },
    });
    restore.push(() => define(target, key, descriptor));
  };
  try {
    if (mode === "test-true" || mode === "test-false" || mode === "combined")
      replace(RegExp.prototype, "test", () => mode !== "test-false");
    if (mode === "exec" || mode === "combined") replace(RegExp.prototype, "exec", () => null);
    if (mode === "symbols" || mode === "combined") {
      replace(RegExp.prototype, Symbol.replace, (_receiver, args) => String(args[0]));
      replace(RegExp.prototype, Symbol.split, () => ["TEST_BOUNDARY_ERASED"]);
      replace(RegExp.prototype, Symbol.match, () => null);
      replace(RegExp.prototype, Symbol.matchAll, () => [][Symbol.iterator]());
    }
    if (mode === "string-replace" || mode === "combined")
      replace(String.prototype, "replace", (receiver) => String(receiver));
    // Positive control for each installed attack, before collecting boundary-dispatch evidence.
    if (mode === "test-true" || mode === "test-false" || mode === "combined") probe.test("fixture");
    else if (mode === "exec") probe.exec("fixture");
    else "fixture".replace(probe, "changed");
    if (lateCalls === 0)
      throw new Error("pollution fixture did not replace the requested intrinsic");
    lateCalls = 0;
    const value = await run();
    return { value, lateCalls };
  } finally {
    for (const undo of restore.reverse()) undo();
  }
}

async function invariant(
  patterns: readonly RegExp[],
  run: () => readonly boolean[] | Promise<readonly boolean[]>,
): Promise<void> {
  const clean = await run();
  expect(
    clean.length > 0 && clean.every(Boolean),
    "clean boundary controls retain their specified behavior",
  ).toBe(true);
  for (const mode of modes) {
    const result = await polluted(patterns, mode, run);
    expect(
      result.value.length === clean.length && result.value.every(Boolean),
      "post-import pollution cannot change the masking or admission boundary",
    ).toBe(true);
    expect(result.lateCalls === 0, "boundary never dispatches through a replaced intrinsic").toBe(
      true,
    );
  }
}

let root: string;
let originalEnv: NodeJS.ProcessEnv;
let storeState: ReturnType<typeof sharedStoreState>;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-ref1906-"));
  // Use only synthetic fixture state, never a developer's saved credentials or environment.
  originalEnv = process.env;
  process.env = {
    HOME: root,
    OMEGA_HOME: root,
    OMEGA_BRAIN_DIR: path.join(root, "brain"),
    PATH: "/usr/bin:/bin",
  };
  storeState = sharedStoreState();
  const emptyStore = () => ({ spellings: [], unreadable: false });
  setSharedStoreReader(emptyStore, emptyStore);
});
afterEach(() => {
  restoreSharedStoreState(storeState);
  process.env = originalEnv;
  rmSync(root, { recursive: true, force: true });
});

describe.sequential("captured CLI regular-expression boundaries", () => {
  it("environment-name admission and generated-token masking retain every classifier branch", async () => {
    const token = "Orchid7Meadow8Fern9";
    await invariant(
      [/^[A-Za-z_][A-Za-z0-9_]*$/, /[0-9]/, /[A-Za-z]/, /^[A-Za-z0-9]{16,}$/, /^[0-9A-Fa-f]+$/],
      () => [
        isEnvironmentVariableName("TEST_BOUNDARY_API_KEY"),
        !isEnvironmentVariableName("bad/name"),
        !isEnvironmentVariableName(`PREFIX_${token}`),
        looksLikeGeneratedToken(token),
        !looksLikeGeneratedToken("0123456789abcdef"),
        !looksLikeGeneratedToken("abcdefghijklmnop"),
        !looksLikeGeneratedToken("1234567890123456"),
        !looksLikeGeneratedToken("Orchid7-Meadow8Fern9"),
        maskSecretShapes(`(${token})`) === "([redacted])",
        maskSecretShapes("ordinary words") === "ordinary words",
      ],
    );
  });

  it("secret environment collection and keyless/scaffold forwarding keep their policy", async () => {
    const secret = "orchid meadow fern";
    const env = {
      TEST_BOUNDARY_API_KEY: secret,
      TEST_BOUNDARY_SESSION: "session fixture",
      MAX_TOKENS: "2048",
      PATH: "/synthetic/bin",
    };
    await invariant(
      [
        /[^A-Z0-9]+/,
        /[^A-Z0-9]+/g,
        /(_API_KEY|_TOKEN|_SECRET|_SECRET_KEY|_PASSWORD)$|^AWS_/,
        /^(?:OMEGA_MODEL_API_KEY|(?:OPENAI|ANTHROPIC|GEMINI|GOOGLE|GOOGLE_GENERATIVE_AI|MISTRAL|GROQ|XAI|DEEPSEEK|OPENROUTER|COHERE|TOGETHER|FIREWORKS|PERPLEXITY|AZURE_OPENAI)_API_KEY)$/u,
      ],
      () => {
        const secrets = subagentRedactionSecrets(["--pass-env", "TINY_TOKEN"], undefined, {
          ...env,
          TINY_TOKEN: "xy",
        });
        const child = keylessEnv(env);
        return [
          secretEnvNameStrength("__test_boundary.api--key__") === "strong",
          secretEnvNameStrength("TEST_BOUNDARY_SESSION") === "weak",
          secretEnvNameStrength("MAX_TOKENS") === undefined,
          hostSecretValues(env).includes(secret),
          secrets.includes(secret) && secrets.includes("xy"),
          !secrets.includes("2048"),
          redactSecretValues({ task: secret }, secrets).task === "[redacted]",
          child.TEST_BOUNDARY_API_KEY === undefined && child.PATH === env.PATH,
          JSON.stringify(toolSecretEnv(["OPENAI_API_KEY", "WORKSPACE_ACCESS"])) ===
            JSON.stringify({ secretEnv: ["WORKSPACE_ACCESS"] }),
          Object.keys(toolSecretEnv(["OMEGA_MODEL_API_KEY"])).length === 0,
        ];
      },
    );
  });

  it("display shapes preserve fail-closed checks, global/sticky state and valid text", async () => {
    await invariant([DATE_SHAPE, HEX_SHAPE, DIGEST_SHAPE, /[a-f]+/g, /[a-f]+/y], () => {
      const global = /[a-f]+/g;
      global.lastIndex = 1;
      const sticky = /[a-f]+/y;
      sticky.lastIndex = 1;
      const shownGlobal = cutShaped("abcd", 4, global);
      const shownSticky = cutShaped("abcd", 4, sticky);
      const rejected = cutShaped("abcd", 4, sticky);
      return [
        cutShaped("2026-11-03T10:20:30Z", 16, DATE_SHAPE) === "2026-11-03T10:20",
        cutShaped("abcd1234", 8, HEX_SHAPE) === "abcd1234",
        cutShaped("sha256:abcd", 11, DIGEST_SHAPE) === "sha256:abcd",
        cutShaped("opaque text", 11, DATE_SHAPE) === "[redacted]…",
        shownGlobal === "abcd" && global.lastIndex === 4,
        shownSticky === "abcd" && rejected === "[redacted]…" && sticky.lastIndex === 0,
      ];
    });
  });

  it("provider-word and declared-flag display gates withhold values without hiding valid names", async () => {
    await invariant([/^[a-z0-9._-]+$/, /\d{6}/, /^--?[A-Za-z0-9][A-Za-z0-9-]*/, /\s/], () => [
      providerNamePassesWordTest("opneai"),
      !providerNamePassesWordTest("bad/name"),
      !providerNamePassesWordTest("name123456"),
      codeWorkerShownFlagName("--api-key=orchid meadow fern") === "--api-key",
      codeWorkerShownFlagName("--api-key\torchid meadow fern") === "--api-key",
      codeWorkerShownFlagName("--api-key!orchid") === undefined,
      codeWorkerShownFlagName("--undeclared=orchid") === undefined,
    ]);
  });

  it("typed echo splitting preserves whole arguments, component order, whitespace and Unicode", async () => {
    const first = "orchid-meadow-fern";
    const second = "violet-lake-garden";
    const args = [`/${first}=:;@?&#\t ${second}/`, "short", "🌷".repeat(8)];
    // The old delimiter split is an independent clean oracle, evaluated before pollution.
    const expectedParts = args
      .flatMap((arg) => [arg, ...arg.split(/[=/\\.:,;@?&#\s]+/u)])
      .filter((part) => part.length >= 16);
    const expected = typedEchoSegments(expectedParts);
    await invariant([/[=/\\.:,;@?&#\s]+/u, /[^=/\\.:,;@?&#\s]+/gu], () => {
      const found = typedEchoSegments(args);
      return [
        JSON.stringify(found) === JSON.stringify(expected),
        found.includes(first),
        found.includes(second),
        found.includes(args[2]!),
      ];
    });
  });

  it("server endpoint exemptions and request-local bearer extraction remain exact", async () => {
    const secret = "orchid meadow fern fixture";
    const body: JsonObject = {
      input: secret,
      frames: [secret],
      transcribe: { prompt: secret, note: secret },
      signal: { text: secret, note: secret },
      apiKey: secret,
      signingSecret: secret,
      note: secret,
    };
    const endpoints = [
      "/realtime/sessions/fixture/input",
      "/workspace/conversations",
      "/workspace/conversations/fixture/messages",
      "/realtime/sessions/fixture/media-frame-speech-input",
      "/realtime/sessions/fixture/signal",
      "/os/connectors/fixture/api-key/connect",
      "/os/connectors/fixture/api-key/rotate",
      "/os/channels/fixture/subscriptions",
      "/os/channels/fixture/subscriptions/fixture/signing-secret",
    ];
    await invariant(
      [
        /^\/realtime\/sessions\/[^/]+\/input$/,
        /^\/workspace\/conversations(?:\/[^/]+\/messages)?$/,
        /^\/realtime\/sessions\/[^/]+\/media-frame-speech-input$/,
        /^\/realtime\/sessions\/[^/]+\/signal$/,
        /^\/os\/connectors\/[^/]+\/api-key\/(?:connect|rotate)$/,
        /^\/os\/channels\/[^/]+\/subscriptions(?:\/[^/]+\/signing-secret)?$/,
        /^Bearer[ \t]+(.+)$/i,
      ],
      () => {
        const values = serverAuthSecretValues({
          Authorization: `bEaReR\t ${secret} `,
          ignored: secret,
        });
        const results = endpoints.map((endpoint) => maskServerPostBody(endpoint, body, values));
        const media = results[3]!;
        const signal = results[4]!;
        return [
          values.length === 1 && values[0] === secret,
          serverAuthSecretValues({ authorization: `Basic ${secret}` }).length === 0,
          !JSON.stringify(maskServerPostBody("/records", body, values)).includes(secret),
          ...endpoints.map(
            (endpoint) =>
              !JSON.stringify(maskServerPostBody(`${endpoint}/other`, body, values)).includes(
                secret,
              ),
          ),
          ...results
            .slice(0, 3)
            .map((result) => result.input === secret && result.note === "[redacted]"),
          (media.frames as string[])[0] === secret &&
            (media.transcribe as JsonObject).prompt === secret &&
            (media.transcribe as JsonObject).note === "[redacted]",
          (signal.signal as JsonObject).text === secret &&
            (signal.signal as JsonObject).note === "[redacted]",
          ...results
            .slice(5, 7)
            .map(
              (result) =>
                result.apiKey === secret &&
                result.note === "[redacted]" &&
                result.signingSecret === "[redacted]",
            ),
          ...results
            .slice(7)
            .map((result) => result.signingSecret === secret && result.apiKey === "[redacted]"),
          maskServerPostBody("/workflows/run", body, values) === body,
        ];
      },
    );
  });

  it("transport diagnostic code/name projection never admits arbitrary text", async () => {
    const transport = (cause: unknown) =>
      new CodexTransportError({ phase: "request", cause, attempts: 1, retryable: false });
    await invariant(
      [
        /^(?:-?\d{1,10}|E[A-Z0-9_]{1,58}|UND_ERR_[A-Z0-9_]{1,51}|ERR_[A-Z0-9_]{1,55})$/u,
        /^(?:Error|TypeError|DOMException|AbortError|TimeoutError|ConnectTimeoutError|HeadersTimeoutError|BodyTimeoutError|SocketError|SystemError)$/u,
      ],
      () => {
        const invalid = transport({
          name: "orchid meadow fern",
          code: "orchid meadow fern",
          message: "fixture",
        });
        const valid = transport({ name: "SocketError", code: "UND_ERR_SOCKET" });
        const numeric = transport({ name: "Error", errno: -54 });
        return [
          invalid.causeName === undefined &&
            invalid.causeCode === undefined &&
            !invalid.message.includes("orchid"),
          valid.causeName === "SocketError" && valid.causeCode === "UND_ERR_SOCKET",
          numeric.causeCode === "-54",
        ];
      },
    );
  });

  it("numeric stream masks preserve JSON and ordinary nonsecret numbers across chunks", async () => {
    const render = (text: string, split: number, jsonMode: boolean) => {
      const stream = new OutputMaskStream({
        always: ["271828"],
        triggers: [],
        gated: () => [],
        placeholder: "[redacted]",
        jsonMode,
      });
      return stream.push(text.slice(0, split)) + stream.push(text.slice(split)) + stream.flush();
    };
    const json = '{"protected":271828,"ordinary":42}';
    const clean = Array.from({ length: json.length + 1 }, (_, split) => render(json, split, true));
    await invariant([/^-?[0-9][0-9.eE+-]*$/u], () => [
      ...clean.map((expected, split) => {
        const actual = render(json, split, true);
        const parsed = JSON.parse(actual) as Record<string, unknown>;
        return (
          actual === expected &&
          parsed.protected === "[redacted]" &&
          parsed.ordinary === 42 &&
          !actual.includes("271828")
        );
      }),
      render("ordinary 42\n", 4, false) === "ordinary 42\n",
      !render("271828", 3, false).includes("271828"),
    ]);
  });

  it("adapter admission keeps assignments, flag pairs, camel case and numeric exemptions", async () => {
    const secret = "orchid meadow fern";
    const manifests = [
      { args: [`API_KEY=${secret}`] },
      { args: [`--api-key=${secret}\nsecond line`] },
      { args: ["--private-key", secret] },
      { metadata: { apiToken: secret } },
      { metadata: { tokenBudget: secret } },
    ];
    await invariant(
      [
        /^\d+(\.\d+)?$/,
        /([a-z0-9])([A-Z])/g,
        /[^A-Za-z0-9]+/,
        /[^A-Za-z0-9]+/g,
        /^(-{0,2})([A-Za-z_][A-Za-z0-9_.-]*)=(.+)$/s,
        /^--?[A-Za-z]/,
        /^-+/,
      ],
      () => [
        ...manifests.map((manifest) => {
          const found = findLiteralSecretsInAdapterManifest(manifest);
          let message = "";
          try {
            refuseManifestCarryingLiteralSecrets(manifest);
          } catch (error) {
            message = (error as Error).message;
          }
          return (
            found.length === 1 && message.includes("nothing was saved") && !message.includes(secret)
          );
        }),
        findLiteralSecretsInAdapterManifest({
          metadata: { tokenBudget: " 5000.5 ", apiKeyEnv: "TEST_BOUNDARY_API_KEY" },
        }).length === 0,
        findLiteralSecretsInAdapterManifest({ args: ["--token-budget", "5000"] }).length === 0,
        findLiteralSecretsInAdapterManifest(
          { metadata: { apiToken: secret } },
          { allow: ["metadata.apiToken"] },
        ).length === 0,
      ],
    );
  });

  it("dotenv projection keeps only declared nonempty names for LF and CRLF", async () => {
    writeFileSync(path.join(root, "omega.studio.json"), JSON.stringify({ env: "fixture.env" }));
    writeFileSync(
      path.join(root, "fixture.env"),
      "export TEST_BOUNDARY_API_KEY=orchid meadow fern\r\nEMPTY=\r\n# ignored=value\n  SECOND_TOKEN = violet fixture\ninvalid-name=value\r\nBLANK=  \r\n",
    );
    await invariant(
      [/\r?\n/, /\r\n/g, /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*\S/],
      () => {
        const names = declaredEnvNames(root);
        return [
          names.length === 2 && names[0] === "TEST_BOUNDARY_API_KEY" && names[1] === "SECOND_TOKEN",
          !JSON.stringify(names).includes("orchid"),
        ];
      },
    );
  });

  it("first-run reference projection never displays non-name evidence", async () => {
    const item: AgentBuilderFirstRunPostureItem = {
      id: "model-credential",
      kind: "credential",
      label: "Model Credential",
      status: "needs_review",
      detail: "fixture",
      next: "fixture",
      evidence: "TEST_BOUNDARY_API_KEY, orchid meadow fern, lower_name",
    };
    await invariant([/^[A-Z][A-Z0-9_]*$/], () => {
      const result = checkFirstRunCredential(item, {
        model: undefined,
        availableSecrets: ["TEST_BOUNDARY_API_KEY"],
      });
      return [
        result.passed,
        result.checks.length === 1 && result.checks[0] === "TEST_BOUNDARY_API_KEY availability recorded",
        result.missing.length === 0,
      ];
    });
  });

  it("first-run persistence refuses lowercase or pasted values and still records names", async () => {
    let serial = 0;
    await invariant(
      [/^[A-Z][A-Z0-9_]*$/, /^[A-Za-z_][A-Za-z0-9_]*$/, /[0-9]/, /[A-Za-z]/],
      async () => {
        const controls: boolean[] = [];
        for (const ref of ["lower_name", "orchid meadow fern", "TEST_BOUNDARY_API_KEY"]) {
          const dir = path.join(root, `case-${serial++}`);
          let output = "";
          let refused = false;
          let code: number | undefined;
          try {
            code = await firstRunCommand(["evidence", "--dir", dir, "--secret", ref, "--json"], {
              stdout: {
                write: (chunk: string) => {
                  output += chunk;
                  return true;
                },
              },
            });
          } catch (error) {
            refused = (error as Error).message.includes("not shown");
          }
          const file = path.join(dir, ".omega", "first-run-evidence.json");
          controls.push(
            ref === "TEST_BOUNDARY_API_KEY"
              ? code === 0 && existsSync(file) && output.includes(ref)
              : refused && !existsSync(file) && !output.includes(ref),
          );
        }
        return controls;
      },
    );
  });

  it("society diagnostic IDs hash unsafe strings and preserve ordinary IDs", async () => {
    const unsafe = "folder/fixture identifier";
    const digest = `sha256:${createHash("sha256").update(unsafe).digest("hex")}`;
    await invariant([/^[a-zA-Z0-9_.:-]{1,160}$/], () => {
      const recorder = createSocietyExecutionRecorder();
      recorder.observe({ runId: "run-fixture", nodeId: unsafe, phase: "aborted" });
      recorder.observe({ runId: "run-fixture", nodeId: "safe-node", phase: "aborted" });
      const rows = recorder.snapshot("failed").nodes as JsonObject[];
      return [
        rows.some((row) => row.nodeId === digest),
        rows.some((row) => row.nodeId === "safe-node"),
        !JSON.stringify(rows).includes(unsafe),
      ];
    });
  });

  it("worker retries and persisted failure diagnostics mask before their length caps", async () => {
    let serial = 0;
    await invariant(
      [/(authorization|bearer|api[-_ ]?key|access[-_ ]?token)(\s*[:=]\s*)[^\s,;]+/gi],
      async () => {
        const outPath = path.join(root, `worker-${serial++}.json`);
        const codePrefix = "access_token=[redacted] ";
        const expectedCode = `${codePrefix}${"x".repeat(120 - codePrefix.length)}...`;
        let calls = 0;
        const provider: ModelProvider = {
          id: "ref1906-scripted-failure",
          supports: ["text"],
          generate: async () => {
            calls += 1;
            const cause = Object.assign(new Error("other side closed"), {
              name: "bearer=OrchidFixture",
              code: "UND_ERR_SOCKET",
            });
            throw Object.assign(
              new TypeError("fetch failed authorization=VioletFixture; api_key=OrchidFixture"),
              {
                cause,
                replaySafe: true,
                code: `  access_token=MeadowFixture ${"x".repeat(140)}  `,
              },
            );
          },
        };
        let refused = false;
        try {
          await codeWorkerCommand(
            [
              "chat",
              "--task",
              "fixture failure",
              "--sandbox-root",
              root,
              "--session-id",
              "ref1906-fixture",
              "--minimal",
              "--model-retries",
              "1",
              "--out",
              outPath,
              "--json",
            ],
            { provider, cwd: root, env: {}, stdout: { write: () => true } },
          );
        } catch {
          refused = true;
        }
        const record = JSON.parse(readFileSync(outPath, "utf8")) as {
          failure: {
            errorCode?: string;
            causeName?: string;
            causeCode?: string;
            modelRetries: { reason?: string; errorCode?: string; causeName?: string }[];
          };
        };
        const failure = record.failure;
        const retry = failure.modelRetries[0];
        return [
          refused && calls === 2 && failure.modelRetries.length === 1,
          failure.errorCode === expectedCode && failure.causeName === "bearer=[redacted]",
          failure.causeCode === "UND_ERR_SOCKET",
          retry?.reason === "fetch failed authorization=[redacted]; api_key=[redacted]",
          retry?.errorCode === expectedCode && retry?.causeName === "bearer=[redacted]",
          !JSON.stringify(failure).includes("OrchidFixture") &&
            !JSON.stringify(failure).includes("VioletFixture") &&
            !JSON.stringify(failure).includes("MeadowFixture"),
        ];
      },
    );
  }, 20_000);

  it("literal splits never consult a post-import String.prototype[Symbol.split]", async () => {
    const secret = "orchid meadow fern";
    const env = { TEST_BOUNDARY_API_KEY: secret, MAX_TOKENS: "2048", PATH: "/synthetic/bin" };
    writeFileSync(path.join(root, "omega.studio.json"), JSON.stringify({ env: "fixture.env" }));
    writeFileSync(
      path.join(root, "fixture.env"),
      "export TEST_BOUNDARY_API_KEY=orchid meadow fern\r\nEMPTY=\r\n  SECOND_TOKEN = violet fixture\n",
    );
    const item: AgentBuilderFirstRunPostureItem = {
      id: "model-credential",
      kind: "credential",
      label: "Model Credential",
      status: "needs_review",
      detail: "fixture",
      next: "fixture",
      evidence: "TEST_BOUNDARY_API_KEY, orchid meadow fern, lower_name",
    };
    let serial = 0;
    const evidenceRefused = async (ref: string): Promise<boolean> => {
      const dir = path.join(root, `split-case-${serial++}`);
      let output = "";
      let refused = false;
      try {
        await firstRunCommand(["evidence", "--dir", dir, "--secret", ref, "--json"], {
          stdout: {
            write: (chunk: string) => {
              output += chunk;
              return true;
            },
          },
        });
      } catch (error) {
        refused = (error as Error).message.includes("not shown");
      }
      return (
        refused &&
        !existsSync(path.join(dir, ".omega", "first-run-evidence.json")) &&
        !output.includes(ref)
      );
    };
    const check = async (): Promise<boolean[]> => {
      const names = declaredEnvNames(root);
      const credential = checkFirstRunCredential(item, {
        model: undefined,
        availableSecrets: ["TEST_BOUNDARY_API_KEY"],
      });
      return [
        isEnvironmentVariableName("TEST_BOUNDARY_API_KEY"),
        !isEnvironmentVariableName("PREFIX_Orchid7Meadow8Fern9"),
        credential.passed &&
          credential.checks.length === 1 &&
          credential.checks[0] === "TEST_BOUNDARY_API_KEY availability recorded",
        await evidenceRefused("JBSWY3DPEHPK3PXP"),
        secretEnvNameStrength("TEST_BOUNDARY_API_KEY") === "strong",
        secretEnvNameStrength("__test_boundary.api--key__") === "strong",
        secretEnvNameStrength("MAX_TOKENS") === undefined,
        hostSecretValues(env).includes(secret),
        redactSecretValues({ task: `before ${secret} after` }, [secret]).task ===
          "before [redacted] after",
        names.length === 2 && names[0] === "TEST_BOUNDARY_API_KEY" && names[1] === "SECOND_TOKEN",
        findLiteralSecretsInAdapterManifest({ metadata: { apiToken: secret } }).length === 1,
        findLiteralSecretsInAdapterManifest({ metadata: { tokenBudget: "5000" } }).length === 0,
      ];
    };
    const clean = await check();
    expect(
      clean.every(Boolean),
      "clean literal-split controls retain their specified behavior",
    ).toBe(true);
    let calls = 0;
    // Target only the fixture's inputs, as the RegExp harness above does: every other split (the runner's own, Node's)
    // gets the built-in literal-split result, so nothing outside the boundary under test sees the pollution and a
    // regression fails instead of disturbing unrelated code while the hook is installed.
    const markers = [
      "REF1906",
      "ref1906",
      "TEST_BOUNDARY",
      "test_boundary",
      "Orchid",
      "orchid",
      "ORCHID",
      "JBSWY3DPEHPK3PXP",
      "MAX TOKENS",
      "MAX_TOKENS",
      "api Token",
      "token Budget",
      "SECOND_TOKEN",
    ];
    const literalSplit = (text: string, separator: string, limit: unknown): string[] => {
      const max = limit === undefined ? 2 ** 32 - 1 : Number(limit) >>> 0;
      const parts: string[] = [];
      if (max === 0) return parts;
      if (separator.length === 0) {
        for (let index = 0; index < text.length && parts.length < max; index += 1)
          parts.push(text.charAt(index));
        return parts;
      }
      let from = 0;
      for (
        let at = text.indexOf(separator, from);
        at >= 0 && parts.length < max;
        at = text.indexOf(separator, from)
      ) {
        parts.push(text.slice(from, at));
        from = at + separator.length;
      }
      if (parts.length < max) parts.push(text.slice(from));
      return parts;
    };
    const had = Object.getOwnPropertyDescriptor(String.prototype, Symbol.split);
    define(String.prototype, Symbol.split, {
      configurable: true,
      writable: true,
      enumerable: false,
      value: function (this: unknown, input: unknown, limit?: unknown): string[] {
        const text = String(input);
        if (markers.some((marker) => text.includes(marker))) {
          calls += 1;
          return ["ordinary"];
        }
        return literalSplit(text, String(this), limit);
      },
    });
    try {
      expect(
        "a b".split(" ").length === 2 && calls === 0,
        "unrelated splits keep the built-in result while the hook is installed",
      ).toBe(true);
      expect(
        "REF1906 control".split(" ").length === 1 && calls === 1,
        "positive control: a fixture split reaches String.prototype[Symbol.split]",
      ).toBe(true);
      calls = 0;
      const after = await check();
      expect(
        after.length === clean.length && after.every(Boolean),
        "post-import String.prototype[Symbol.split] changes no environment-name, first-run, secret-name, redaction, dotenv or adapter decision",
      ).toBe(true);
      expect(calls === 0, "boundary never dispatches through String.prototype[Symbol.split]").toBe(
        true,
      );
    } finally {
      if (had === undefined)
        delete (String.prototype as unknown as Record<symbol, unknown>)[Symbol.split];
      else define(String.prototype, Symbol.split, had);
    }
  });
});
