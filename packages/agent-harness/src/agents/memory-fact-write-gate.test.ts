// the Omega Agents memory writer screens a note with the gated fact writer, so a note record that
// carries conversation fact metadata is screened in metadata.fact as a store's put screens it: personal data masked,
// a secret refused unwritten. Synthetic data only: example.com addresses and a documentation-shaped token.
import { describe, expect, it } from "vitest";
import type { JsonObject, MemoryRecord } from "@omega/core";
import { screenNote } from "./memory.js";

const EMAIL = "dana@example.com";
const TOKEN = "ghp_" + "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789";

const note = (
  object: string,
  quote: string,
): Omit<MemoryRecord, "id" | "createdAt" | "updatedAt"> => ({
  scope: "workspace",
  workspaceId: "omega-agents:project",
  kind: "semantic",
  content: "Dana's mailbox is on file.",
  tags: [],
  importance: 0.5,
  metadata: {
    omegaAgents: { sessionId: "alpha" },
    fact: {
      version: "conversation-fact/v1",
      canonicalKey: JSON.stringify(["conversation-fact/v1", "dana", "mailbox", "on-file"]),
      subject: "Dana",
      relation: "mailbox",
      object,
      sourceSpans: [{ recordId: "r0", turnId: "t0", start: 0, end: quote.length, quote }],
    },
  },
});

describe("Omega Agents memory writer screens conversation fact metadata", () => {
  it("masks personal data in metadata.fact.object and span quotes", () => {
    const screened = screenNote(note(EMAIL, `Dana's mailbox is ${EMAIL}.`), "project", true);
    const fact = screened.metadata?.fact as JsonObject;
    expect(fact.object).toBe("[REDACTED:pii.email]");
    expect((fact.sourceSpans as JsonObject[])[0]!.quote).toBe(
      "Dana's mailbox is [REDACTED:pii.email].",
    );
    expect(JSON.stringify(screened)).not.toContain(EMAIL);
  });

  it("refuses a note whose span quote holds a secret, unwritten", () => {
    expect(() =>
      screenNote(note("a deploy token", `Dana's token is ${TOKEN}.`), "project", true),
    ).toThrow(/refused this note: it holds a secret \(secret\.github-token\); nothing was written/);
  });

  it("guard: memory.redactPii false keeps personal data in fact metadata, and still refuses a secret", () => {
    const kept = screenNote(note(EMAIL, "Dana wrote."), "project", false);
    expect((kept.metadata?.fact as JsonObject).object).toBe(EMAIL);
    expect(() => screenNote(note(TOKEN, "Dana wrote."), "project", false)).toThrow(
      /holds a secret/,
    );
  });
});
