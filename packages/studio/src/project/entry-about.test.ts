// What Home's agent card may say about an entry (entry-about.ts): only what the project declares, never invented.
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { STUDIO_COMPONENT_SCHEMAS, StudioClient, validateStudioJsonSchema } from "@omega/studio-protocol";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { loadStudioProject } from "./entry-loader.js";
import { coerceStudioEntryInput, projectEntryAbout, studioEntryAbout, workflowReadsInputField } from "./entry-about.js";
import { discoverStudioProject } from "./manifest.js";

const SAMPLES = fileURLToPath(new URL("../../samples/support-desk", import.meta.url));

describe("an entry's about fields", () => {
  it("the samples: each declares one sentence; the text inputs declare their examples; the form declares none", async () => {
    const { project } = await loadStudioProject(discoverStudioProject(SAMPLES), { importModule: (url) => import(url) });
    expect(project.entries.map((entry) => [entry.id, projectEntryAbout(entry)])).toEqual([
      ["support", {
        description: "Answers order questions; asks before it writes a file or issues a refund.",
        examples: ["My order A-1001 never arrived", "My mugs from order A-1002 arrived broken. Can I get my money back?", "Where is my order A-1003?"]
      }],
      ["research-team", {
        description: "Two agents gather Acme's numbers and policies in parallel; a third writes.",
        examples: ["Should Acme offer free returns?", "Summarise this week's support tickets"]
      }],
      ["order-router", { description: "Sends each order to the fast or slow lane, then syncs it to a CRM." }],
      ["draft-review", {
        description: "Writes an announcement and revises it until the critic approves (at most 3 passes), then publishes it or hands it to an editor.",
        examples: ["Announce that Acme now opens on Saturdays and Sundays, 10:00 to 16:00, from 1 November", "Tell customers refunds now arrive within 3 days instead of 10"]
      }]
    ]);
  });

  it("served: GET /studio/v1/entries carries each entry's about fields, and every entry still meets the strict StudioEntry schema", async () => {
    const { project } = await loadStudioProject(discoverStudioProject(SAMPLES), { importModule: (url) => import(url) });
    const devStore = await StudioDevStore.open({ location: ":memory:" });
    const server = await startStudioServer({ project, devStore });
    try {
      const client = new StudioClient({ baseUrl: server.url, token: server.token });
      const { entries } = await client.entries();
      expect(entries.map((entry) => [entry.id, entry.description, entry.examples])).toEqual(
        project.entries.map((entry) => { const about = projectEntryAbout(entry); return [entry.id, about.description, about.examples]; }));
      expect(entries.find((entry) => entry.id === "support")?.examples?.[0]).toBe("My order A-1001 never arrived");
      const document = { components: { schemas: STUDIO_COMPONENT_SCHEMAS } };
      for (const entry of entries) expect(validateStudioJsonSchema({ $ref: "#/components/schemas/StudioEntry" }, entry, document)).toEqual([]);
      expect(await client.entry("order-router")).toMatchObject({ description: "Sends each order to the fast or slow lane, then syncs it to a CRM." });
    } finally {
      await server.close();
      devStore.close();
    }
  });

  it("nothing declared, nothing said; a description too long for one line is left out, never cut; at most three examples", () => {
    expect(studioEntryAbout(undefined, undefined)).toEqual({});
    expect(studioEntryAbout("  ", { type: "object" })).toEqual({});
    expect(studioEntryAbout("x".repeat(241), undefined)).toEqual({});
    expect(studioEntryAbout("Answers  questions.\n", undefined)).toEqual({ description: "Answers questions." });
    expect(studioEntryAbout(undefined, { type: "string", examples: ["a", "b", "a", "c", "d", 4] })).toEqual({ examples: ["a", "b", "c"] });
    // Root examples as objects give the one text field's value; a form with several fields gives none.
    expect(studioEntryAbout(undefined, { type: "object", properties: { q: { type: "string" } }, examples: [{ q: "Hi?" }] })).toEqual({ examples: ["Hi?"] });
    expect(studioEntryAbout(undefined, {
      type: "object", properties: { order_id: { type: "string", examples: ["A-1"] }, country: { type: "string" } }, required: ["order_id", "country"]
    })).toEqual({});
  });
});

describe("coerceStudioEntryInput", () => {
  // A workflow whose tool step reads `{{input.message}}` (as the support sample does), and one whose agent step takes
  // the whole input (as the serve fixture's greeter does).
  const readsMessage = { id: "support", steps: [{ id: "lookup", kind: "tool", arguments: { message: "{{input.message}}" } }] };
  const wholeInput = { id: "greet", steps: [{ id: "input", kind: "input" }, { id: "greeter", kind: "agent" }, { id: "final", kind: "output" }] };

  it("maps plain-string input and listed examples to the single required text field the workflow reads", () => {
    const schema = {
      type: "object",
      required: ["message"],
      properties: {
        message: { type: "string", examples: ["My order A-1001 never arrived"] },
        priority: { type: "string" }
      }
    };
    const about = studioEntryAbout("Support", schema);
    expect(about.examples).toEqual(["My order A-1001 never arrived"]);
    for (const example of about.examples ?? []) {
      expect(coerceStudioEntryInput(example, schema, readsMessage)).toEqual({ message: example });
    }
    expect(coerceStudioEntryInput("hello", schema, readsMessage)).toEqual({ message: "hello" });
    expect(coerceStudioEntryInput({ message: "already object" }, schema, readsMessage)).toEqual({ message: "already object" });
  });

  it("leaves a plain string unchanged for a one-text-field object schema whose workflow takes the whole input", () => {
    const schema = { type: "object", properties: { name: { type: "string" } }, required: ["name"] };
    expect(coerceStudioEntryInput("Ada", schema, wholeInput)).toBe("Ada");
    expect(coerceStudioEntryInput("Ada", schema, undefined)).toBe("Ada");
    expect(coerceStudioEntryInput({ name: "Ada" }, schema, wholeInput)).toEqual({ name: "Ada" });
  });

  it("leaves plain-string input untouched when the schema expects a string, multiple fields, or is absent", () => {
    expect(coerceStudioEntryInput("hello", undefined, readsMessage)).toBe("hello");
    expect(coerceStudioEntryInput("hello", { type: "string" }, readsMessage)).toBe("hello");
    expect(
      coerceStudioEntryInput("hello", {
        type: "object",
        required: ["a", "b"],
        properties: { a: { type: "string" }, b: { type: "string" } }
      }, { steps: [{ input: "{{input.a}} {{input.b}}" }] })
    ).toBe("hello");
  });

  it("matches only a template that reads exactly that field", () => {
    expect(workflowReadsInputField({ input: "{{ input.message }}" }, "message")).toBe(true);
    expect(workflowReadsInputField({ input: "{{input.messages}}" }, "message")).toBe(false);
    expect(workflowReadsInputField({ input: "{{nodes.input.message}}" }, "message")).toBe(false);
    expect(workflowReadsInputField({ input: "input.message" }, "message")).toBe(false);
    const circular: Record<string, unknown> = { input: "{{input.message}}" };
    circular.self = circular;
    expect(workflowReadsInputField(circular, "message")).toBe(true);
    expect(workflowReadsInputField({ steps: [{ arguments: [{ text: "{{input.message}}" }] }] }, "message")).toBe(true);
  });
});
