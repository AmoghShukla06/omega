/**
 * `omega society run --member-copies` on a large or read-only workspace. A real swarm run could not copy Omega's own
 * repository: the 20,000-file limit had no flag, the copies had to go in `<cwd>/.omega` (EACCES on a read-only
 * checkout), and on either failure `--json` printed nothing at all.
 *
 * - `--copies-max-files` and `--copies-max-mb` set the limits, to any value or `unlimited`.
 * - `--copies-dir` puts the copies elsewhere; on a read-only workspace they go to Omega's home by default.
 * - A run that fails before its result still prints one JSON report under `--json`, with the error.
 *
 * Every model is scripted; members write one file each, and the end card is approved.
 */
import { existsSync } from "node:fs";
import { chmod, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  SOCIETY_GOAL_PLANNER_AGENT_ID,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
} from "@omega/core";
import { runSocietyRunSubcommand, type SocietyRunIo } from "./society-run-command.js";

let home: string;
let workspace: string;
beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), "omega-society-limits-home-"));
  workspace = await mkdtemp(path.join(tmpdir(), "omega-society-limits-ws-"));
  for (let i = 0; i < 5; i += 1)
    await writeFile(path.join(workspace, `file-${i}.txt`), `file ${i}\n`, "utf8");
});
afterEach(async () => {
  await chmod(workspace, 0o755).catch(() => undefined);
  await rm(home, { recursive: true, force: true });
  await rm(workspace, { recursive: true, force: true });
});

const promptOf = (request: ModelRequest): string =>
  request.messages
    .map((m) =>
      typeof m.content === "string"
        ? m.content
        : m.content.map((part) => ("text" in part ? String(part.text) : "")).join(""),
    )
    .join("\n");

/** Plans two subtasks; each member writes its note with one file_write call, then answers. */
function writerModel(): ModelProvider {
  return {
    id: "scripted-writer",
    supports: ["text"],
    async generate(request: ModelRequest): Promise<ModelResponse> {
      const usage = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };
      if (request.agent.id === SOCIETY_GOAL_PLANNER_AGENT_ID) {
        return {
          content: JSON.stringify({
            mode: "society",
            rationale: "two notes",
            subtasks: [
              {
                id: "alpha",
                objective: "Write the file alpha.txt",
                role: "implement",
                dependsOn: [],
                successCriterion: "alpha.txt exists",
              },
              {
                id: "beta",
                objective: "Write the file beta.txt",
                role: "implement",
                dependsOn: [],
                successCriterion: "beta.txt exists",
              },
            ],
          }),
          usage,
        };
      }
      const prompt = promptOf(request);
      const file = prompt.includes("Write the file alpha.txt")
        ? "alpha.txt"
        : prompt.includes("Write the file beta.txt")
          ? "beta.txt"
          : undefined;
      if (
        request.tools.some((tool) => tool.name === "file_write") &&
        !request.messages.some((m) => m.role === "tool") &&
        file !== undefined
      ) {
        return {
          content: "",
          toolCalls: [
            {
              id: `call-${file}`,
              name: "file_write",
              arguments: { path: file, content: `${file}\n` },
            },
          ],
          usage,
        };
      }
      if (prompt.includes("Propose the specialist roster"))
        return { content: "writer-one, writer-two", usage };
      return {
        content:
          file !== undefined
            ? `Wrote ${file}.`
            : "Both notes were written: alpha.txt and beta.txt.",
        usage,
      };
    },
  };
}

function cap() {
  let out = "";
  let err = "";
  const io: SocietyRunIo = {
    stdout: {
      write: (chunk: string) => {
        out += chunk;
        return true;
      },
    },
    stderr: {
      write: (chunk: string) => {
        err += chunk;
        return true;
      },
    },
    env: { HOME: home, OMEGA_HOME: home, OMEGA_BRAIN_DIR: home },
    resolveModel: async () => ({ ok: true, provider: writerModel() }),
    confirm: async () => true,
    workspaceRoot: workspace,
    isTty: false,
  };
  return { io, out: () => out, err: () => err };
}

const RUN = ["--goal", "Write the two note files", "--model", "x:y", "--member-copies", "--json"];

describe("omega society run --member-copies: limits, where the copies go, and --json on a failure", {
  timeout: 90_000,
}, () => {
  it("--copies-max-files 3 refuses a 5-file workspace with one JSON report naming the limit (exit 1); 10 runs it", async () => {
    const refused = cap();
    expect(await runSocietyRunSubcommand([...RUN, "--copies-max-files", "3"], refused.io)).toBe(1);
    const report = JSON.parse(refused.out()) as {
      deliverable: boolean;
      error?: string;
      terminatedBy: string;
    };
    expect(report.deliverable).toBe(false);
    expect(report.error).toMatch(/more than maxFiles \(3\) files/u);
    expect(report.terminatedBy).toMatch(/^the run failed: /u);
    expect(refused.err()).toMatch(/^society run: .*maxFiles \(3\)/u);

    const allowed = cap();
    expect(
      await runSocietyRunSubcommand(
        [...RUN, "--copies-max-files", "10", "--copies-max-mb", "unlimited"],
        allowed.io,
      ),
      allowed.err(),
    ).toBe(0);
    expect(await readFile(path.join(workspace, "alpha.txt"), "utf8")).toBe("alpha.txt\n");
  });

  it("--copies-dir puts the run's folder outside the workspace: nothing is made in it but the applied files", async () => {
    const copies = path.join(home, "copies");
    const c = cap();
    expect(await runSocietyRunSubcommand([...RUN, "--copies-dir", copies], c.io), c.err()).toBe(0);
    expect(existsSync(path.join(workspace, ".omega"))).toBe(false);
    expect((await readdir(workspace)).sort()).toEqual(
      ["alpha.txt", "beta.txt", ...Array.from({ length: 5 }, (_, i) => `file-${i}.txt`)].sort(),
    );
    expect(existsSync(copies)).toBe(true);
  });

  // chmod does not make a directory read-only for root or on Windows.
  it.skipIf(process.getuid?.() === 0 || process.platform === "win32")(
    "on a read-only workspace the copies go to Omega's home, and the members still work in them",
    async () => {
      await chmod(workspace, 0o555);
      const c = cap();
      const code = await runSocietyRunSubcommand(RUN, c.io);
      // Nothing can be applied to a read-only workspace, but the run itself ran in copies under Omega's home.
      expect(c.err()).not.toMatch(/EACCES.*\.omega/u);
      expect(JSON.parse(c.out())).toHaveProperty("route", "fixed");
      expect(existsSync(path.join(workspace, ".omega"))).toBe(false);
      expect(existsSync(path.join(home, "society-copies"))).toBe(true);
      expect([0, 1]).toContain(code);
    },
  );

  it("refuses a copies folder inside the workspace (outside its .omega), and the copies flags without --member-copies (exit 2)", async () => {
    const inside = cap();
    expect(
      await runSocietyRunSubcommand(
        [...RUN, "--copies-dir", path.join(workspace, "copies")],
        inside.io,
      ),
    ).toBe(2);
    expect(inside.err()).toMatch(/must be outside the workspace, or in its \.omega folder/u);
    const without = cap();
    expect(
      await runSocietyRunSubcommand(["--goal", "x", "--copies-max-files", "5"], without.io),
    ).toBe(2);
    expect(without.err()).toBe(
      "society run: --copies-dir, --copies-max-files and --copies-max-mb need --member-copies.\n",
    );
  });
});
