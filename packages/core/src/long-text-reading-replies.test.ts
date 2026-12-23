import { describe, expect, it, vi } from "vitest";

import { PcaeInvariantEngine } from "./pcae-kernel.js";
import { agentAnswerRequestsUserInput } from "./agent-task-refusal.js";
import { failureSignature } from "./anti-thrash-guard.js";
import { normalizeDocumentText } from "./document-text.js";
import { defaultNormalize } from "./held-out-answer-verifier.js";
import { extractJsonFromReply } from "./json-reply.js";
import { scrubTelemetryString } from "./oss-telemetry/scrub.js";
import { normalizeCitationUrl } from "./research-grounding.js";
import { renderCompactionTranscript } from "./runtime-context-manager.js";
import { extractSalientDiagnosticHunks } from "./salience-output-compressor.js";
import {
  redactSecretsForRendering,
  redactSecretsInText,
  redactSecretValuesInText,
  secretValueShape,
} from "./secret-redaction.js";
import { oneLine } from "./society-emergence.js";
import { parseUnderstanding } from "./understand-first.js";

vi.setConfig({ testTimeout: 60_000 });

/** Fails when a text four times as long takes far more than four times as long. */
function growsWithTheText(
  read: (text: string) => unknown,
  make: (count: number) => string,
  count = 6_000,
): void {
  const best = (text: string): number => {
    let fastest = Number.POSITIVE_INFINITY;
    for (let run = 0; run < 3; run += 1) {
      const start = performance.now();
      read(text);
      fastest = Math.min(fastest, performance.now() - start);
    }
    return fastest;
  };
  let seen = "";
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const short = best(make(count));
    const long = best(make(count * 4));
    if (long <= Math.max(8 * short, 25)) return;
    seen += ` ${short.toFixed(1)} -> ${long.toFixed(1)} ms;`;
  }
  expect.fail(`the time grew faster than the text:${seen}`);
}

const transcript = (text: string): string =>
  renderCompactionTranscript([{ role: "user", content: text }]);
const invariants = new PcaeInvariantEngine([{ id: "inv.pii", kind: "pii_non_interference" }]);
const checkArguments = (memo: string): unknown =>
  invariants.verify(["inv.pii"], {
    tenantId: "tenant",
    toolName: "ledger.post",
    effect: {
      effectClass: "irreversible",
      maxSpendMicroUsd: 0,
      readScopes: [],
      requiredInvariants: ["inv.pii"],
      toolName: "ledger.post",
      writeScopes: [],
    },
    args: { memo },
    nowMs: 0,
  });
const line = (word: string): string => `-----${word} PRIVATE KEY-----`;
const header = line("BEGIN");

const LONG: ReadonlyArray<readonly [string, (text: string) => unknown, (count: number) => string]> =
  [
    [
      "a reply is searched for JSON",
      (text) => extractJsonFromReply(text),
      (n) => `\`\`\`${" ".repeat(n)}x`,
    ],
    [
      "a reply with blank space inside is searched for JSON",
      (text) => extractJsonFromReply(text),
      (n) => `\`\`\`a${" ".repeat(n)}b`,
    ],
    ["a plan is read from a reply", parseUnderstanding, (n) => "{ ".repeat(n)],
    ["a final question is looked for", agentAnswerRequestsUserInput, (n) => `a${" ?".repeat(n)}b?`],
    ["an answer is compared", defaultNormalize, (n) => `a${".".repeat(n)}b`],
    ["a citation is read", normalizeCitationUrl, (n) => `a${")".repeat(n)}b`],
    ["a failure is reduced to its words", failureSignature, (n) => "ab".repeat(n)],
    ["a document is normalised", normalizeDocumentText, (n) => `a${" ".repeat(n)}b`],
    ["a text is put on one line", oneLine, (n) => `a${" ".repeat(n)}b`],
    [
      "a tool result is searched for file positions",
      (text) => extractSalientDiagnosticHunks(text, 0, text.length),
      (n) => "a.b".repeat(n),
    ],
    ["secrets are masked in key headers", redactSecretsInText, (n) => header.repeat(n / 3)],
    ["secret values are masked in short words", redactSecretValuesInText, (n) => "sk-a-".repeat(n)],
    ["a crash text is masked", (text) => scrubTelemetryString(text), (n) => "a.".repeat(n)],
    ["arguments are checked for addresses", checkArguments, (n) => `${"a.".repeat(n)}1`],
    ["role headers in a transcript are escaped", transcript, (n) => `${"\n".repeat(n)}x`],
  ];

describe("a very long text", () => {
  it.each(LONG)("%s in step with its length", (_name, read, make) => growsWithTheText(read, make));
});

describe("what a text reads as", () => {
  it("finds an address in arguments", () => {
    expect(checkArguments("write to a.b@c.example now")).toMatchObject({ allPassed: false });
    expect(checkArguments("write to a.b at c.example")).toMatchObject({ allPassed: true });
  });
  it("finds JSON in a fence with any blank space around it", () => {
    for (const reply of [
      '```json\n\n {"a":1} \n\n```',
      '```{"a":1}```',
      'Here:\n```JSON  \n{"a":1}\n```\ndone',
      '```\n{"a":1}\n```',
    ]) {
      expect(extractJsonFromReply(reply)).toMatchObject({ ok: true, value: { a: 1 } });
    }
  });

  it("masks each key block and each user name in an address", () => {
    const block = `${header}\nabc\n${line("END")}`;
    expect(redactSecretsInText(`a ${block} b ${block} c ${header} d`)).toBe(
      `a [redacted private key] b [redacted private key] c ${header} d`,
    );
    expect(
      redactSecretsInText("see x-https://me:word@h.example and ftp://you@h.example"),
    ).not.toMatch(/word|you/);
  });

  it("masks a key block after lines that share their dashes", () => {
    const words = (kind: string): string => line(kind).slice(5);
    const block = `${header}\nabcdefghijkl\n${line("END")}`;
    for (const before of [
      `${header}\nmnopqrstuvwx\n${header}${words("END")}`,
      `${line("END")}${words("BEGIN")}`,
      `${header}${words("END")}`,
      `${line("END RSA")}${words("BEGIN RSA")}\n${line("END")}`,
    ]) {
      const text = `${before}\n${block}\nlast words`;
      for (const shown of [
        redactSecretValuesInText(text),
        redactSecretsInText(text),
        redactSecretsForRendering({ text }).text,
      ]) {
        expect(shown).not.toContain("abcdefghijkl");
        expect(shown).toContain("last words");
      }
      expect(secretValueShape(text)).toBe("private-key");
    }
    expect(redactSecretValuesInText(`${header}${words("END")} kept`)).toBe(
      `${header}${words("END")} kept`,
    );
  });
  it("escapes a role header only at the start of a line and only when it closes on that line", () => {
    const shown = transcript("a [user] b\n [user] c\n[tool x\n]\n\t[assistant: 1] d\n[userland]");
    expect(shown).toContain(
      "a [user] b\n \\[user] c\n[tool x\n]\n\t\\[assistant: 1] d\n[userland]",
    );
  });

  it("keeps the words of a failure and drops its paths", () => {
    expect([...failureSignature("error reading /tmp/x.ts then C:\\dir failed")]).toEqual([
      ...failureSignature("error reading then failed"),
    ]);
  });
});
