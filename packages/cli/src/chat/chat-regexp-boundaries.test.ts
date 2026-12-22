import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { LocalSandbox, ToolApprovalRequest } from "@omega/core";
import { makeChatApproveTool } from "./approval-gate.js";
import { credentialAssignmentIsProse } from "./credential-assignment-context.js";
import { credentialLikeKeys, readEnvKeyNames } from "./import-config.js";
import { redactSensitiveText } from "./local-diagnostics.js";
import { withholdRedactedText } from "./withhold-redacted.js";

// Imports, including own-fields' intrinsic captures, finish before any mutation. Only the
// owned census patterns are attacked: held modules and unrelated runner regexes are controls,
// not claims of coverage. String hooks intercept RegExp arguments, never literal-string splits.
// Credentials exist only as runtime-generated synthetic data; assertions and labels contain
// booleans and fixed messages, so neither Vitest values nor source frames can disclose them.
const modes = ["test-true", "test-false", "exec", "symbols", "strings", "combined"] as const;
type Mode = (typeof modes)[number];
const apply = Reflect.apply;
const define = Object.defineProperty;
const sourceGetter = Object.getOwnPropertyDescriptor(RegExp.prototype, "source")!.get!;
const flagsGetter = Object.getOwnPropertyDescriptor(RegExp.prototype, "flags")!.get!;
const keyOf = (pattern: RegExp): string =>
  `${apply(sourceGetter, pattern, [])}/${apply(flagsGetter, pattern, [])}`;
const restorers: (() => void)[] = [];
function restoreIntrinsics(): void {
  while (restorers.length > 0) restorers.pop()!();
}

async function polluted(
  pattern: RegExp,
  mode: Mode,
  run: () => readonly boolean[] | Promise<readonly boolean[]>,
): Promise<{ checks: readonly boolean[]; lateCalls: number }> {
  const probe = /ref1906-chat-positive-control/g;
  const selected = new Set([keyOf(pattern), keyOf(probe)]);
  const matches = (value: unknown): boolean =>
    value instanceof RegExp && selected.has(keyOf(value));
  let lateCalls = 0;
  const patch = (
    target: object,
    key: PropertyKey,
    intercept: (receiver: unknown, args: unknown[]) => unknown,
  ): void => {
    const descriptor = Object.getOwnPropertyDescriptor(target, key)!;
    const original = descriptor.value as (...args: unknown[]) => unknown;
    const replacement = function (this: unknown, ...args: unknown[]): unknown {
      if (!(target === String.prototype ? matches(args[0]) : matches(this)))
        return apply(original, this, args);
      lateCalls += 1;
      return intercept(this, args);
    };
    define(target, key, { ...descriptor, value: replacement });
    restorers.push(() => define(target, key, descriptor));
    const before = lateCalls;
    apply(
      replacement,
      target === String.prototype ? "fixture" : probe,
      target === String.prototype ? [probe, "changed"] : ["fixture", "changed"],
    );
    if (lateCalls !== before + 1) throw new Error("requested pollution hook did not activate");
  };
  try {
    if (mode === "test-true" || mode === "test-false" || mode === "combined")
      patch(RegExp.prototype, "test", () => mode !== "test-false");
    if (mode === "exec" || mode === "combined") patch(RegExp.prototype, "exec", () => null);
    if (mode === "symbols" || mode === "combined") {
      patch(RegExp.prototype, Symbol.replace, (_receiver, args) => String(args[0]));
      patch(RegExp.prototype, Symbol.match, () => null);
      patch(RegExp.prototype, Symbol.matchAll, () => [][Symbol.iterator]());
      patch(RegExp.prototype, Symbol.split, () => []);
    }
    if (mode === "strings" || mode === "combined") {
      patch(String.prototype, "replace", (receiver) => String(receiver));
      patch(String.prototype, "match", () => null);
      patch(String.prototype, "matchAll", () => [][Symbol.iterator]());
      patch(String.prototype, "split", () => []);
    }
    lateCalls = 0;
    const checks = await run();
    return { checks, lateCalls };
  } finally {
    restoreIntrinsics();
  }
}

async function invariant(
  pattern: RegExp,
  run: () => readonly boolean[] | Promise<readonly boolean[]>,
): Promise<void> {
  const safeRun = async (): Promise<readonly boolean[]> => {
    try {
      return await run();
    } catch {
      return [false];
    }
  };
  const clean = await safeRun();
  expect(
    clean.length > 0 && clean.every(Boolean),
    "clean boundary controls retain their specified behavior",
  ).toBe(true);
  for (const mode of modes) {
    const result = await polluted(pattern, mode, safeRun);
    expect(
      result.checks.length === clean.length && result.checks.every(Boolean),
      "post-import pollution cannot change the owned boundary",
    ).toBe(true);
    expect(
      result.lateCalls === 0,
      "owned boundary never dispatches through a replaced intrinsic",
    ).toBe(true);
  }
}

let root: string;
let synthetic: string;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-ref1906-chat-"));
  synthetic = `synthetic-${randomBytes(16).toString("hex")}`;
});
afterEach(() => {
  restoreIntrinsics();
  rmSync(root, { recursive: true, force: true });
});

const assignmentSites = [
  { label: "colon separator", pattern: /^\\?["']?[^\S\r\n]*:/u },
  { label: "quoted value", pattern: /^\\?["']?[^\S\r\n]*:[^\S\r\n]*\\?["']/u },
  { label: "phrase tail", pattern: /[a-z]+[^\S\r\n]$/u },
  { label: "sentence continuation", pattern: /^[^\S\r\n]+[^\s,;}\]]/u },
];
const importSites = [
  { label: "dotenv line splitting", pattern: /\r?\n/ },
  { label: "export normalization", pattern: /^export\s+/ },
  { label: "dotenv name validation", pattern: /^[A-Za-z_][A-Za-z0-9_]*$/ },
  {
    label: "credential name selection",
    pattern: /(_API_KEY|_TOKEN|_SECRET|_KEY|APIKEY|PASSWORD|CREDENTIAL)$/i,
  },
];

describe.sequential("owned chat regular-expression boundaries", () => {
  for (const site of assignmentSites) {
    it(`preserves assignment masking and prose at the ${site.label} site`, async () => {
      const cases = [
        { before: "Check saved ", separatorAndValue: ": run", after: " the command.", prose: true },
        {
          before: "please set ",
          separatorAndValue: `=${synthetic}`,
          after: " before retrying",
          prose: false,
        },
        {
          before: "the saved ",
          separatorAndValue: `: \"${synthetic}\"`,
          after: " before retrying",
          prose: false,
        },
        {
          before: "the saved ",
          separatorAndValue: `: '${synthetic}'`,
          after: " before retrying",
          prose: false,
        },
        {
          before: "the saved ",
          separatorAndValue: `\\\": \\\"${synthetic}`,
          after: " before retrying",
          prose: false,
        },
        { before: "", separatorAndValue: `: ${synthetic}`, after: " and more", prose: false },
        { before: '{"', separatorAndValue: `: ${synthetic}`, after: " and more", prose: false },
        { before: "the saved ", separatorAndValue: `: ${synthetic}`, after: "", prose: false },
        {
          before: "the saved ",
          separatorAndValue: `: ${synthetic}`,
          after: ", next",
          prose: false,
        },
        { before: "the saved ", separatorAndValue: `: ${synthetic}`, after: " }", prose: false },
        {
          before: "the saved\n",
          separatorAndValue: `: ${synthetic}`,
          after: " and more",
          prose: false,
        },
        {
          before: "the saved ",
          separatorAndValue: `: ${synthetic}`,
          after: "\nnext",
          prose: false,
        },
      ];
      await invariant(site.pattern, () => [
        ...cases.map(({ prose, ...input }) => credentialAssignmentIsProse(input) === prose),
        redactSensitiveText(`please set password=${synthetic} before retrying`) ===
          "please set password=[redacted] before retrying",
        redactSensitiveText("Check saved credentials: run the command.") ===
          "Check saved credentials: run the command.",
      ]);
    });
  }

  for (const site of importSites) {
    it(`keeps the import preview names-only at the ${site.label} site`, async () => {
      const file = path.join(root, "fixture.env");
      writeFileSync(
        file,
        [
          ` export RL1906_API_KEY = ${synthetic}\r`,
          `export\tRL1906_TOKEN=${synthetic}`,
          `export SECOND_SECRET = ${synthetic}\r`,
          `# ignored=${synthetic}`,
          `invalid-name=${synthetic}`,
          `9INVALID=${synthetic}`,
          `PATH=${synthetic}`,
          `RL1906_API_KEY=${synthetic}`,
          "EMPTY=",
          "no assignment",
          "",
          "\r",
        ].join("\n"),
      );
      const expected = [
        "RL1906_API_KEY",
        "RL1906_TOKEN",
        "SECOND_SECRET",
        "PATH",
        "RL1906_API_KEY",
        "EMPTY",
      ];
      const selected = ["RL1906_API_KEY", "RL1906_TOKEN", "SECOND_SECRET", "RL1906_API_KEY"];
      await invariant(site.pattern, () => {
        const names = readEnvKeyNames(file);
        const credentials = credentialLikeKeys(names);
        return [
          JSON.stringify(names) === JSON.stringify(expected),
          JSON.stringify(credentials) === JSON.stringify(selected),
          !JSON.stringify(names).includes(synthetic),
          readEnvKeyNames(path.join(root, "absent.env")).length === 0,
          credentialLikeKeys([
            "PASSWORD",
            "CREDENTIAL",
            "APP_APIKEY",
            "app_key",
            "PATH",
            "TOKEN_LIMIT",
          ]).join(",") === "PASSWORD,CREDENTIAL,APP_APIKEY,app_key",
        ];
      });
    });
  }

  it("withholds multiword credentials without erasing existing markers or safe text", async () => {
    const inputs = [
      `password=${synthetic} trailing private words`,
      `[redacted] password=${synthetic} trailing private words`,
      `[redacted-key] [redacted-jwt] password=${synthetic} trailing private words`,
    ];
    await invariant(/\[redacted/g, () => [
      ...inputs.map((input) => withholdRedactedText(input) === "[redacted]"),
      withholdRedactedText("already [redacted] and [redacted-key]") ===
        "already [redacted] and [redacted-key]",
      withholdRedactedText("path /Users/fixture/work") === "path ~/work",
      withholdRedactedText("tokenBudget=42") === "tokenBudget=42",
      withholdRedactedText("") === "",
    ]);
  });

  it("selects sensitive approval arguments and preserves ordinary consent details", async () => {
    await invariant(
      /(?:api[_-]?key|authorization|credential|password|passwd|secret|token)/i,
      async () => {
        const controls: boolean[] = [];
        for (const key of [
          "api_key",
          "api-key",
          "Authorization",
          "credential",
          "password",
          "passwd",
          "secret",
          "token",
        ]) {
          let preview: string | undefined;
          const approve = makeChatApproveTool(
            {
              confirm: async (request) => {
                preview = request.command;
                return false;
              },
            },
            false,
            {} as LocalSandbox,
            true,
            () => [],
          );
          const request = {
            id: "ref1906-approval",
            callId: "ref1906-call",
            toolName: "fixture_tool",
            arguments: { [key]: synthetic, note: "ordinary text", count: 2 },
            reason: "fixture approval",
            risk: "high",
          } as ToolApprovalRequest;
          const decision = await approve(request);
          controls.push(
            !decision.approved,
            preview !== undefined &&
              preview.includes(`${key}=\"<redacted>\"`) &&
              preview.includes('note="ordinary text"') &&
              preview.includes("count=2") &&
              !preview.includes(synthetic),
          );
        }
        return controls;
      },
    );
  });
});
