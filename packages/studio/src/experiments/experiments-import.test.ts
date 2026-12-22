import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startStudioServer, StudioDevStore } from "../index.js";
import { importLocalStudioExperiment } from "./import.js";

function validOutcome(score = 0.8) {
  return {
    id: "local-exp-1",
    goal: "Evaluate prompt variants",
    completedAt: "2026-01-01T00:00:00.000Z",
    variantResults: [
      {
        variant: { id: "case-1", descriptor: { prompt: "v1", score } },
        score,
        passed: score >= 0.5,
      },
    ],
  };
}

describe("POST /studio/v1/experiments/import validation", () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  async function fixture() {
    const dir = await mkdtemp(join(tmpdir(), "omega-studio-exp-import-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const store = await StudioDevStore.open({ location: join(dir, "studio.sqlite") });
    cleanups.push(() => store.close());
    const token = randomBytes(32).toString("base64url");
    const server = await startStudioServer({
      token,
      devStore: store,
      project: {
        name: "import-validation",
        root: dir,
        source: "manifest",
        secretValues: [],
        entries: [],
      },
    });
    cleanups.push(() => server.close());

    const postImport = async (body: Record<string, unknown>) => {
      const response = await fetch(`${server.url}/studio/v1/experiments/import`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      });
      return { status: response.status, body: (await response.json()) as Record<string, unknown> };
    };

    const listExperiments = async () => {
      const response = await fetch(`${server.url}/studio/v1/experiments`, {
        headers: { authorization: `Bearer ${token}` },
      });
      return (await response.json()) as { experiments: unknown[] };
    };

    return { postImport, listExperiments };
  }

  it("rejects non-canonical entry provenance including path traversal, slashes, leading dots, invalid chars, and over-length values", async () => {
    const { postImport, listExperiments } = await fixture();
    const invalidEntries = [
      "../../other",
      "../secret",
      ".",
      "..",
      "./agent",
      ".hidden",
      "team/agent",
      "team\\agent",
      "bad id",
      "agent:1",
      "agent@1",
      " local-agent ",
      "",
      "a".repeat(65),
    ];

    for (const entry of invalidEntries) {
      const res = await postImport({
        dataset: "prompt_evals",
        entry,
        id: "exp-bad-entry",
        outcome: validOutcome(0.8),
      });
      expect(res.status, `entry=${JSON.stringify(entry)}`).toBe(400);
      expect(res.body.error).toMatchObject({
        code: "invalid_experiment",
        details: { path: "$.entry" },
      });
    }

    const listed = await listExperiments();
    expect(listed.experiments).toEqual([]);

    // Canonical entry ids (including dots/underscores/hyphens up to 64 chars) succeed.
    const maxLenEntry = `a${"b".repeat(63)}`;
    const ok = await postImport({
      dataset: "prompt_evals",
      entry: maxLenEntry,
      id: "exp-valid-entry",
      outcome: validOutcome(0.8),
    });
    expect(ok.status).toBe(201);
    expect(ok.body.entryId).toBe(maxLenEntry);
  });

  it("rejects negative scores before persistence and accepts non-negative boundary score 0", async () => {
    const { postImport, listExperiments } = await fixture();

    for (const badScore of [-1, -0.01, -1e-9]) {
      const res = await postImport({
        dataset: "prompt_evals",
        entry: "local-suite",
        id: "exp-neg-score",
        outcome: validOutcome(badScore),
      });
      expect(res.status, `score=${badScore}`).toBe(422);
      expect(res.body.error).toMatchObject({
        code: "invalid_experiment",
        details: { path: "$.outcome.variantResults[0].score" },
      });
      expect(String((res.body.error as { message?: string }).message)).toContain("non-negative");
    }

    const listedBefore = await listExperiments();
    expect(listedBefore.experiments).toEqual([]);

    const zeroOk = await postImport({
      dataset: "prompt_evals",
      entry: "local-suite",
      id: "exp-zero-score",
      outcome: validOutcome(0),
    });
    expect(zeroOk.status).toBe(201);
    expect(zeroOk.body.score).toBe(0);

    // Non-finite scores rejected before persistence
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(() =>
        importLocalStudioExperiment({} as never, {
          dataset: "prompt_evals",
          entry: "local-suite",
          id: "exp-nonfinite",
          outcome: validOutcome(bad),
        }),
      ).toThrow(/non-negative/);
    }
  });
});
