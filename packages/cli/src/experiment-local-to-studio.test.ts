import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startStudioServer, StudioDevStore } from "@omega/studio";
import { afterEach, describe, expect, it } from "vitest";
import { experimentCommand } from "./experiment-command.js";

describe("local CLI experiment results imported into Studio comparison", () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  async function studioFixture() {
    const dir = await mkdtemp(join(tmpdir(), "omega-local-exp-studio-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const store = await StudioDevStore.open({ location: join(dir, "studio.sqlite") });
    cleanups.push(async () => {
      await store.close();
    });
    const token = randomBytes(32).toString("base64url");
    const server = await startStudioServer({
      token,
      devStore: store,
      project: {
        name: "local-exp-e2e",
        root: dir,
        source: "manifest",
        secretValues: [],
        entries: [],
      },
    });
    cleanups.push(() => server.close());
    const tokenFile = join(dir, "token");
    await writeFile(tokenFile, `${token}\n`, { mode: 0o600 });

    const run = async (...args: string[]) => {
      let stdout = "";
      let stderr = "";
      const code = await experimentCommand(args, {
        stdout: {
          write: (chunk: string | Uint8Array) => {
            stdout += String(chunk);
            return true;
          },
        },
        stderr: {
          write: (chunk: string | Uint8Array) => {
            stderr += String(chunk);
            return true;
          },
        },
      });
      return { code, stdout, stderr };
    };
    return { dir, url: server.url, token, tokenFile, run };
  }

  it("connects local `omega experiment run` results to Studio list, get, compare, and inspect with stable identity and provenance", async () => {
    const f = await studioFixture();
    const conn = ["--server", f.url, "--token-file", f.tokenFile];

    const baselineVariants = join(f.dir, "baseline-variants.json");
    const candidateVariants = join(f.dir, "candidate-variants.json");
    await writeFile(
      baselineVariants,
      JSON.stringify([
        { id: "case-a", name: "Case A", descriptor: { prompt: "v1", score: 0 } },
        { id: "case-b", name: "Case B", descriptor: { prompt: "v1", score: 0.5 } },
      ]),
    );
    await writeFile(
      candidateVariants,
      JSON.stringify([
        { id: "case-a", name: "Case A", descriptor: { prompt: "v2", score: 1 } },
        { id: "case-b", name: "Case B", descriptor: { prompt: "v2", score: 0.9 } },
      ]),
    );

    const localBaseline = await f.run(
      "run",
      "--goal",
      "Prompt v1 baseline",
      "--variants",
      baselineVariants,
      "--json",
    );
    expect(localBaseline.code, localBaseline.stderr).toBe(0);
    const savedBaselinePath = join(f.dir, "baseline-result.json");
    await writeFile(savedBaselinePath, localBaseline.stdout, "utf8");

    const imported = await f.run(
      "import",
      savedBaselinePath,
      "--dataset",
      "prompt_evals",
      "--workflow",
      "local-prompt-suite",
      "--id",
      "local-base-1",
      "--json",
      ...conn,
    );
    expect(imported.code, imported.stderr).toBe(0);
    const baseExp = JSON.parse(imported.stdout) as Record<string, unknown>;
    expect(baseExp).toMatchObject({
      protocol: "studio-experiments/1",
      id: "local-base-1",
      dataset: "prompt_evals",
      entryId: "local-prompt-suite",
      status: "completed",
      preset: { id: "local-cli", name: "Prompt v1 baseline", version: 1 },
      total: 2,
      done: 2,
      scored: 2,
      passed: 1,
    });

    const reimported = await f.run(
      "import",
      savedBaselinePath,
      "--dataset",
      "prompt_evals",
      "--workflow",
      "local-prompt-suite",
      "--id",
      "local-base-1",
      ...conn,
    );
    expect(reimported.code, reimported.stderr).toBe(0);
    expect(reimported.stdout).toContain("Already imported local experiment local-base-1");

    const uploadedCand = await f.run(
      "run",
      "--goal",
      "Prompt v2 candidate",
      "--variants",
      candidateVariants,
      "--upload",
      "--dataset",
      "prompt_evals",
      "--workflow",
      "local-prompt-suite",
      "--id",
      "local-cand-2",
      "--json",
      ...conn,
    );
    expect(uploadedCand.code, uploadedCand.stderr).toBe(0);
    const candPayload = JSON.parse(uploadedCand.stdout) as {
      studioExperiment: Record<string, unknown>;
    };
    expect(candPayload.studioExperiment).toMatchObject({
      id: "local-cand-2",
      dataset: "prompt_evals",
      entryId: "local-prompt-suite",
      status: "completed",
      passed: 2,
    });

    const listed = await f.run("list", "--json", ...conn);
    expect(listed.code, listed.stderr).toBe(0);
    const ids = (
      JSON.parse(listed.stdout) as { experiments: Array<{ id: string }> }
    ).experiments.map((e) => e.id);
    expect(ids).toContain("local-base-1");
    expect(ids).toContain("local-cand-2");

    const fetched = await f.run("get", "local-cand-2", "--json", ...conn);
    expect(fetched.code, fetched.stderr).toBe(0);
    expect(JSON.parse(fetched.stdout)).toMatchObject({
      id: "local-cand-2",
      results: [
        { rowId: "case-a", score: 1, passed: true },
        { rowId: "case-b", score: 0.9, passed: true },
      ],
    });

    const compared = await f.run(
      "compare",
      "local-cand-2",
      "--baseline",
      "local-base-1",
      "--json",
      ...conn,
    );
    expect(compared.code, compared.stderr).toBe(0);
    const cmp = JSON.parse(compared.stdout) as Record<string, unknown>;
    expect(cmp).toMatchObject({
      protocol: "studio-experiments/1",
      baselineId: "local-base-1",
      candidateId: "local-cand-2",
      verdict: "better",
      rows: [
        { rowId: "case-a", direction: "improved", scoreDelta: 1 },
        { rowId: "case-b", direction: "improved", scoreDelta: 0.4 },
      ],
    });

    const inspected = await f.run("inspect", "local-cand-2", "--baseline", "local-base-1", ...conn);
    expect(inspected.code, inspected.stderr).toBe(0);
    expect(inspected.stdout).toContain("case-a");
    expect(inspected.stdout).toContain("case-b");

    const conflict = await f.run(
      "run",
      "--goal",
      "Different results on existing id",
      "--variants",
      candidateVariants,
      "--upload",
      "--dataset",
      "prompt_evals",
      "--workflow",
      "local-prompt-suite",
      "--id",
      "local-base-1",
      ...conn,
    );
    expect(conflict.code).toBe(1);
    expect(conflict.stderr).toContain("409");
    expect(conflict.stderr).not.toContain(f.token);
  });

  it("documents import/--upload in help and reports actionable errors for unsupported or blocked inputs", async () => {
    const f = await studioFixture();
    const conn = ["--server", f.url, "--token-file", f.tokenFile];

    const help = await f.run("--help");
    expect(help.code).toBe(0);
    expect(help.stdout).toContain("omega experiment import");
    expect(help.stdout).toContain("--upload");

    const emptyVariants = join(f.dir, "empty.json");
    await writeFile(emptyVariants, "[]");
    const blockedUpload = await f.run(
      "run",
      "--goal",
      "Empty run",
      "--variants",
      emptyVariants,
      "--upload",
      "--dataset",
      "prompt_evals",
      "--workflow",
      "local-prompt-suite",
      ...conn,
    );
    expect(blockedUpload.code).toBe(1);
    expect(blockedUpload.stderr).toContain("blocked local experiment runs");

    const blockedFile = join(f.dir, "blocked.json");
    await writeFile(
      blockedFile,
      JSON.stringify({
        outcome: {
          id: "exp-blocked",
          goal: "g",
          blocked: true,
          blockedReason: "no variants",
          variantResults: [],
        },
      }),
    );
    const blockedImport = await f.run(
      "import",
      blockedFile,
      "--dataset",
      "prompt_evals",
      "--workflow",
      "local-prompt-suite",
      ...conn,
    );
    expect(blockedImport.code).toBe(2);
    expect(blockedImport.stderr).toContain("Blocked local experiment runs");

    const dupFile = join(f.dir, "dup.json");
    await writeFile(
      dupFile,
      JSON.stringify({
        outcome: {
          id: "exp-dup",
          goal: "dup test",
          variantResults: [
            { variant: { id: "v1", descriptor: { score: 0.5 } }, score: 0.5, passed: true },
            { variant: { id: "v1", descriptor: { score: 0.8 } }, score: 0.8, passed: true },
          ],
        },
      }),
    );
    const dupImport = await f.run(
      "import",
      dupFile,
      "--dataset",
      "prompt_evals",
      "--workflow",
      "local-prompt-suite",
      ...conn,
    );
    expect(dupImport.code).toBe(2);
    expect(dupImport.stderr).toContain("Duplicate variant id");

    const missingDs = await f.run(
      "run",
      "--goal",
      "g",
      "--variants",
      emptyVariants,
      "--upload",
      "--workflow",
      "w",
    );
    expect(missingDs.code).toBe(2);
    expect(missingDs.stderr).toContain("--dataset");
  });

  it("rejects invalid --workflow entry provenance and negative scores before upload or persistence", async () => {
    const f = await studioFixture();
    const conn = ["--server", f.url, "--token-file", f.tokenFile];

    const validFile = join(f.dir, "valid-outcome.json");
    await writeFile(
      validFile,
      JSON.stringify({
        outcome: {
          id: "exp-valid-1",
          goal: "Valid run",
          variantResults: [
            { variant: { id: "v1", descriptor: { score: 0.7 } }, score: 0.7, passed: true },
          ],
        },
      }),
    );

    const invalidWorkflows = [
      "../../other",
      ".",
      "..",
      ".hidden",
      "team/workflow",
      "bad workflow",
      "a".repeat(65),
    ];
    for (const wf of invalidWorkflows) {
      const imp = await f.run(
        "import",
        validFile,
        "--dataset",
        "prompt_evals",
        "--workflow",
        wf,
        ...conn,
      );
      expect(imp.code, `workflow=${wf}`).toBe(2);
      expect(imp.stderr).toContain("--workflow");
    }

    // Negative scores rejected by `omega experiment import`
    for (const negScore of [-1, -0.01]) {
      const negFile = join(f.dir, `neg-${String(negScore).replace(".", "_")}.json`);
      await writeFile(
        negFile,
        JSON.stringify({
          outcome: {
            id: "exp-neg-1",
            goal: "Negative score run",
            variantResults: [
              {
                variant: { id: "v1", descriptor: { score: negScore } },
                score: negScore,
                passed: false,
              },
            ],
          },
        }),
      );
      const imp = await f.run(
        "import",
        negFile,
        "--dataset",
        "prompt_evals",
        "--workflow",
        "local-prompt-suite",
        ...conn,
      );
      expect(imp.code, `negScore=${negScore}`).toBe(2);
      expect(imp.stderr).toContain("non-negative");
    }

    // Negative descriptor.score rejected by `omega experiment run --upload` before persistence
    const negVariants = join(f.dir, "neg-variants.json");
    await writeFile(
      negVariants,
      JSON.stringify([{ id: "neg-case", name: "Neg", descriptor: { score: -1 } }]),
    );
    const runUploadNeg = await f.run(
      "run",
      "--goal",
      "Negative descriptor score",
      "--variants",
      negVariants,
      "--upload",
      "--dataset",
      "prompt_evals",
      "--workflow",
      "local-prompt-suite",
      "--id",
      "exp-neg-upload",
      ...conn,
    );
    expect(runUploadNeg.code).toBe(1);
    expect(runUploadNeg.stderr).toContain("non-negative");

    // Invalid --workflow rejected by `omega experiment run --upload`
    const runUploadBadWf = await f.run(
      "run",
      "--goal",
      "Traversal workflow",
      "--variants",
      negVariants,
      "--upload",
      "--dataset",
      "prompt_evals",
      "--workflow",
      "../../other",
      ...conn,
    );
    expect(runUploadBadWf.code).toBe(2);
    expect(runUploadBadWf.stderr).toContain("--workflow");

    // Verify nothing was persisted to Studio
    const listed = await f.run("list", "--json", ...conn);
    expect(listed.code, listed.stderr).toBe(0);
    expect((JSON.parse(listed.stdout) as { experiments: unknown[] }).experiments).toEqual([]);
  });
});
