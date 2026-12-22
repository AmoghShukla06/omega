// an interrupt takes the `respond` decision with a `response` instruction (approval and tool rows), and the
// parser, the decision lists, the conformance components and the generated OpenAPI agree on it.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { StudioProtocolError } from "./errors.js";
import {
  parseStudioInterruptResolveRequest, parseStudioInterruptsResolveRequest, STUDIO_INTERRUPT_DECISIONS, STUDIO_INTERRUPT_DECISIONS_BY_KIND
} from "./interrupt.js";
import { STUDIO_CONTROL_COMPONENT_SCHEMAS } from "./conformance/components-controls.js";

type ObjectSchema = { properties: Record<string, ObjectSchema & { type?: string; enum?: string[] }>; required?: string[]; items?: ObjectSchema };

function refusal(run: () => unknown): StudioProtocolError {
  try { run(); } catch (error) { if (error instanceof StudioProtocolError) return error; throw error; }
  throw new Error("expected a StudioProtocolError");
}

describe("interrupt respond decision", () => {
  it("parses { decision: respond, response }, alone and in a batch", () => {
    expect(parseStudioInterruptResolveRequest({ decision: "respond", response: "x" })).toEqual({ decision: "respond", response: "x" });
    expect(parseStudioInterruptResolveRequest({ decision: "respond", response: "Use blue-green.", reason: "Wrong script" }))
      .toEqual({ decision: "respond", response: "Use blue-green.", reason: "Wrong script" });
    expect(parseStudioInterruptsResolveRequest({ resolutions: [{ interruptId: "i1", decision: "respond", response: "x" }] }))
      .toEqual({ resolutions: [{ interruptId: "i1", decision: "respond", response: "x" }] });
  });

  it("takes a response of exactly 16384 UTF-8 bytes", () => {
    const response = "é".repeat(8_192);
    expect(new TextEncoder().encode(response).length).toBe(16_384);
    expect(parseStudioInterruptResolveRequest({ decision: "respond", response })).toEqual({ decision: "respond", response });
  });

  it("refuses a response that is not a string, or longer than 16384 UTF-8 bytes, as 400 on response", () => {
    for (const response of [1, null, { text: "x" }, ["x"], "a".repeat(16_385), "é".repeat(8_192) + "a"]) {
      const error = refusal(() => parseStudioInterruptResolveRequest({ decision: "respond", response }));
      expect(error.status).toBe(400);
      expect(error.code).toBe("invalid_request");
      expect(error.details?.field).toBe("response");
    }
  });

  it("names response among the keys a request may set when it refuses an unknown key", () => {
    const error = refusal(() => parseStudioInterruptResolveRequest({ decision: "respond", response: "x", instruction: "y" }));
    expect(error.status).toBe(400);
    expect(error.details?.field).toBe("instruction");
    expect(error.message).toContain("response");
  });

  it("lists respond for approval and tool interrupts only", () => {
    expect(STUDIO_INTERRUPT_DECISIONS).toContain("respond");
    expect(STUDIO_INTERRUPT_DECISIONS_BY_KIND.approval).toEqual(["approve", "reject", "respond"]);
    expect(STUDIO_INTERRUPT_DECISIONS_BY_KIND.tool).toEqual(["approve", "reject", "respond"]);
    expect(STUDIO_INTERRUPT_DECISIONS_BY_KIND.wait).toEqual(["answer"]);
    expect(STUDIO_INTERRUPT_DECISIONS_BY_KIND.breakpoint).toEqual(["continue"]);
  });

  it("advertises edit as an interrupt action, not a request or resolution verb", () => {
    const schemas = STUDIO_CONTROL_COMPONENT_SCHEMAS as unknown as Record<string, ObjectSchema>;
    expect(schemas.StudioInterrupt!.properties.decisions!.items).toMatchObject({ enum: expect.arrayContaining(["edit"]) });
    expect(schemas.StudioInterruptResolveRequest!.properties.decision?.enum).not.toContain("edit");
    expect(schemas.StudioInterruptResolution!.properties.decision?.enum).not.toContain("edit");
    expect(refusal(() => parseStudioInterruptResolveRequest({ decision: "edit", edits: {} })).details?.field).toBe("decision");
  });

  it("the components and the generated OpenAPI declare an optional response string and the respond decision", () => {
    const document = JSON.parse(readFileSync(new URL("../openapi/studio-v1.openapi.json", import.meta.url), "utf8")) as {
      components: { schemas: Record<string, ObjectSchema> };
    };
    for (const schemas of [STUDIO_CONTROL_COMPONENT_SCHEMAS as unknown as Record<string, ObjectSchema>, document.components.schemas]) {
      const request = schemas.StudioInterruptResolveRequest!;
      expect(request.properties.response?.type).toBe("string");
      expect(request.required ?? []).not.toContain("response");
      expect(request.properties.decision?.enum).toContain("respond");
      const item = schemas.StudioInterruptsResolveRequest!.properties.resolutions!.items!;
      expect(item.properties.response?.type).toBe("string");
      expect(item.required ?? []).not.toContain("response");
      const resolution = schemas.StudioInterruptResolution!;
      expect(resolution.properties.response?.type).toBe("string");
      expect(resolution.required ?? []).not.toContain("response");
    }
  });
});
