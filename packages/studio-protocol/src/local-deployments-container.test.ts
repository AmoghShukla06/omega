// walk depui3 step 8: a local deployment the record shows live whose container Docker says is gone (no such container, or
// one that is not running) reads `unknown` with `container: "gone"`, so a console can say the container is not running. The
// builders set the key only on an unknown item and only for a gone container; an unreadable answer reads unknown with no key; a
// held stop and a record that is not live keep their state. The strict readers accept `container` only as "gone" on an unknown
// item, and the schema and the committed OpenAPI document name it as optional.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  parseStudioLocalDeploymentDetail, parseStudioLocalDeployments, STUDIO_COMPONENT_SCHEMAS, STUDIO_LOCAL_DEPLOYMENT_COMPONENT_SCHEMAS,
  studioLocalDeploymentDetailOf, studioLocalDeploymentOf
} from "./index.js";

type Builder = (...args: unknown[]) => Record<string, unknown>;
const listOf = studioLocalDeploymentOf as unknown as Builder;
const detailOf = studioLocalDeploymentDetailOf as unknown as Builder;

const ITEM = { name: "alpha", source: "local-docker", status: "unknown", url: "http://127.0.0.1:18761", currentRevision: 1, updatedAt: "2026-11-29T10:00:00.000Z", project: "fixture" };
const LIVE = { name: "alpha", port: 18761, current: 1, revisions: [{ revision: 1, createdAt: "2026-11-29T10:00:00.000Z", status: "live" }] };
const STOPPED = { ...LIVE, stopped: { at: "2026-11-29T11:00:00.000Z" } };
const NONE = { ...LIVE, current: null, revisions: [{ revision: 1, createdAt: "2026-11-29T10:00:00.000Z", status: "replaced" }] };
const TOKEN_ACTOR = { actor: "token", actorDisplayName: "the deployment token (Studio or the API)" };

describe("a local deployment whose container is gone", () => {
  it("reads unknown with container gone on the list item and the detail, with no run count", () => {
    for (const build of [listOf, detailOf]) {
      const answer = build(LIVE, [], "fixture", undefined, false, 4, "gone");
      expect(answer).toMatchObject({ name: "alpha", status: "unknown", container: "gone" });
      expect(Object.hasOwn(answer, "runCount")).toBe(false);
      const unreadable = build(LIVE, [], "fixture", undefined, true, 4, "gone");
      expect(unreadable).toMatchObject({ status: "unknown", container: "gone" });
    }
  });

  it("reads unknown with no container key when Docker's answer could not be read", () => {
    for (const build of [listOf, detailOf]) {
      const answer = build(LIVE, [], "fixture", undefined, true, 4);
      expect(answer).toMatchObject({ status: "unknown" });
      expect(Object.hasOwn(answer, "container")).toBe(false);
      expect(Object.hasOwn(answer, "runCount")).toBe(false);
    }
  });

  it("keeps a held stop stopped and a record that is not live in its recorded state, with no container key", () => {
    for (const build of [listOf, detailOf]) {
      const held = build(LIVE, [], "fixture", TOKEN_ACTOR, false, undefined, "gone");
      expect(held).toMatchObject({ status: "stopped", stoppedBy: TOKEN_ACTOR });
      expect(Object.hasOwn(held, "container")).toBe(false);
      for (const [record, status] of [[STOPPED, "stopped"], [NONE, "none"]] as const) {
        const answer = build(record, [], "fixture", undefined, false, undefined, "gone");
        expect(answer.status).toBe(status);
        expect(Object.hasOwn(answer, "container")).toBe(false);
      }
      const live = build(LIVE, [], "fixture", undefined, false, 3);
      expect(live).toMatchObject({ status: "live", runCount: 3 });
      expect(Object.hasOwn(live, "container")).toBe(false);
    }
  });

  it("is read on an unknown list item and detail, and left out where the answer has none", () => {
    expect(parseStudioLocalDeployments([{ ...ITEM, container: "gone" }])).toEqual([{ ...ITEM, container: "gone" }]);
    expect(parseStudioLocalDeploymentDetail({ ...ITEM, container: "gone", revisions: [] })).toEqual({ ...ITEM, container: "gone", revisions: [] });
    expect(Object.hasOwn(parseStudioLocalDeployments([ITEM])[0]!, "container")).toBe(false);
  });

  it("refuses container with any other value, or on an item that is not unknown, naming $[0].container", () => {
    for (const container of ["running", "unreadable", "", null, true, 1]) {
      expect(() => parseStudioLocalDeployments([{ ...ITEM, container }])).toThrow(/\$\[0\]\.container/);
    }
    for (const status of ["live", "stopped", "deploying", "failed", "none"]) {
      expect(() => parseStudioLocalDeployments([{ ...ITEM, status, container: "gone" }])).toThrow(/\$\[0\]\.container/);
      expect(() => parseStudioLocalDeploymentDetail({ ...ITEM, status, container: "gone", revisions: [] })).toThrow(/\$\.container/);
    }
  });

  it("is an optional string with the one value gone in the schema, the committed document and its local-deployments fragment", () => {
    type Schemas = Record<string, { required?: string[]; properties?: Record<string, unknown> }>;
    const committed = (file: string) => JSON.parse(readFileSync(new URL(`../openapi/${file}`, import.meta.url), "utf8")) as { components?: { schemas: Schemas }; schemas?: Schemas };
    const document = committed("studio-v1.openapi.json").components!.schemas;
    const fragment = committed("fragments/local-deployments.json").schemas!;
    for (const schemas of [STUDIO_COMPONENT_SCHEMAS as Schemas, STUDIO_LOCAL_DEPLOYMENT_COMPONENT_SCHEMAS as Schemas, document, fragment]) {
      for (const name of ["StudioLocalDeployment", "StudioLocalDeploymentDetail"]) {
        expect(schemas[name]!.properties!.container).toMatchObject({ type: "string", enum: ["gone"] });
        expect(typeof (schemas[name]!.properties!.container as { description?: unknown }).description).toBe("string");
        expect(schemas[name]!.required).not.toContain("container");
      }
    }
  });
});
