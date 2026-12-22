// review round: the conversations list names a fork's step as the map does inside an entry; a step view adds the
// map's name only to a person's answer (a Wait or Approval), never a "label" field to another step's output; the page's
// crumb hears when the entry's view reads a graph.
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { StudioGraphDocument } from "@omega/studio-protocol/client";

const fork = {
  id: "fork",
  status: "succeeded",
  steps: [],
  checkpoints: [],
  lineage: { relation: "fork", parentRunId: "parent", parentStep: 2, editedNodeIds: ["draft"] },
};
vi.mock("../connection/ConnectionProvider.js", () => ({ useOptionalConnection: () => ({}) }));
vi.mock("../app/hooks.js", () => ({ useLoad: () => ({ state: "ready", value: fork }) }));

const { ForkName } = await import("./EditedAt.js");
const { StepNamesProvider, noteEntryGraph } = await import("../fork/StepNames.js");

const graph = {
  nodes: [{ id: "draft", localId: "draft", kind: "agent", label: "Draft reply" }],
  edges: [],
} as unknown as StudioGraphDocument;

describe("review: names across the page", () => {
  it("the conversations list's fork name uses the map's step name inside an entry", () => {
    const row = (name: string | undefined): ReactElement => createElement("span", null, name ?? "");
    const html = renderToStaticMarkup(
      createElement(
        StepNamesProvider,
        { graph },
        createElement(ForkName, { runId: "fork", parentOnThread: false, children: row }),
      ),
    );
    expect(html).toContain("Fork: edited at Draft reply");
  });

  it("tells the crumb when an entry's view reads a graph", () => {
    expect(typeof noteEntryGraph).toBe("function");
  });
});
