// a fork, a version and the crumb name a step as the map's card does (its label: "Question", "Draft reply",
// "Warehouse check"), never its node id or kind ("input", "Draft", "Warehouse"). The walk's workflow: Question (input)
// -> Draft reply (agent) -> Warehouse check (wait) -> Reply (output).
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { StudioGraphDocument } from "@omega/studio-protocol/client";
import { forkName } from "../compare/run-compare.js";
import type { Turn, TurnVersion } from "../story/turn-model.js";
import { VersionsSwitcher } from "../story/VersionsSwitcher.js";
import { branchName, runVersionName } from "./fork-name.js";
import { mapStepName, StepNamesProvider, useStepName } from "./StepNames.js";
import { namesOf } from "./useBranchNames.js";

const graph = {
  nodes: [
    { id: "input", localId: "input", kind: "input", label: "Question" },
    { id: "draft", localId: "draft", kind: "agent", label: "Draft reply" },
    { id: "warehouse", localId: "warehouse", kind: "wait", label: "Warehouse check" },
    { id: "final", localId: "final", kind: "output", label: "Reply" },
    { id: "notes", localId: "notes", kind: "tool", label: null },
  ],
  edges: [],
} as unknown as StudioGraphDocument;
const name = (id: string) => mapStepName(graph, id);

describe("fork names use the map's step names", () => {
  it("names a fork's step by its map label, not its id in words", () => {
    expect(
      runVersionName({
        relation: "fork",
        editedNodeIds: ["draft"],
        edits: [{ key: "draft.content", value: "x" }],
        stepName: name,
      }),
    ).toBe("Fork: content changed at Draft reply");
    expect(
      runVersionName({
        relation: "fork",
        editedNodeIds: [],
        edits: [{ key: "input.question", value: "x" }],
        stepName: name,
      }),
    ).toBe("Fork: question changed at Question");
    expect(runVersionName({ relation: "fork", editedNodeIds: ["warehouse"], stepName: name })).toBe(
      "Fork: edited at Warehouse check",
    );
    expect(
      branchName(
        {
          relation: "fork",
          number: 3,
          editedNodeIds: ["draft"],
          edits: [{ key: "draft.content", value: "x" }],
          stepName: name,
        },
        3,
      ),
    ).toBe("Branch 3 · Fork: content changed at Draft reply");
    expect(
      forkName(
        { relation: "fork", parentRunId: "p", parentStep: 2, editedNodeIds: ["draft"] } as never,
        [],
        false,
        2,
        name,
      ),
    ).toBe("Fork: edited at Draft reply");
  });

  it("falls back to the id in words for a node with no label, or with no graph", () => {
    expect(mapStepName(graph, "notes")).toBe("Notes");
    expect(mapStepName(undefined, "draft")).toBe("Draft");
    expect(mapStepName(graph, "__start__")).toBe("Input");
  });

  it("the Runs list and history names (namesOf) take the map's names too", () => {
    const view = (id: string, lineage?: object) => ({
      id,
      steps: [],
      checkpoints: [],
      ...(lineage === undefined ? {} : { lineage }),
    });
    const name3 = namesOf(
      {
        threads: new Map([["t", [{ id: "a" }, { id: "b", parentRunId: "a", relation: "fork" }]]]),
        views: new Map([
          ["a", view("a")],
          [
            "b",
            view("b", {
              relation: "fork",
              parentRunId: "a",
              parentStep: 2,
              editedNodeIds: ["draft"],
            }),
          ],
        ]),
      } as unknown as Parameters<typeof namesOf>[0],
      name,
    ).get("b")?.name;
    expect(name3).toMatch(/Draft reply/);
    expect(name3).not.toMatch(/at Draft(?! reply)/);
  });

  it("the versions switcher inside an entry names the fork by the map's label", () => {
    const version = (
      runId: string,
      number: number,
      extra: Partial<TurnVersion> = {},
    ): TurnVersion =>
      ({
        runId,
        number,
        createdMs: number,
        relation: number === 1 ? "as-written" : "fork",
        parentNumber: number === 1 ? undefined : 1,
        ...extra,
      }) as TurnVersion;
    const turn = {
      number: 1,
      versions: [
        version("a", 1),
        version("b", 2, { editedNodeIds: ["input"], edits: [{ key: "input.input", value: "x" }] }),
      ],
    } as unknown as Turn;
    const html = renderToStaticMarkup(
      createElement(
        StepNamesProvider,
        { graph },
        createElement(VersionsSwitcher, {
          turn,
          version: turn.versions[1]!,
          onPick: () => undefined,
        }),
      ),
    );
    expect(html).toContain("Fork: input changed at Question");
    expect(html).not.toContain("changed at Input");
  });

  it("a surface outside an entry names a step by its id in words", () => {
    let said = "";
    function Probe() {
      said = useStepName()("draft");
      return null;
    }
    renderToStaticMarkup(createElement(Probe));
    expect(said).toBe("Draft");
    renderToStaticMarkup(createElement(StepNamesProvider, { graph }, createElement(Probe)));
    expect(said).toBe("Draft reply");
  });
});
