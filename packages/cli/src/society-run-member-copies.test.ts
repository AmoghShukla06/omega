/**
 * `omega society run --member-copies`: the flag's help and refusals, and a fixed-route run on a scripted model in a
 * temporary workspace, where members write files in their own copies and one end card decides whether they reach
 * the workspace. Every model is scripted; no network, no sleeps.
 */
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SOCIETY_GOAL_PLANNER_AGENT_ID, type ModelProvider, type ModelRequest, type ModelResponse } from "@omega/core";
import type { ChatConfirmRequest } from "./chat/types.js";
import { societyCommand } from "./society-command.js";
import { runSocietyRunSubcommand, type SocietyModelResolution, type SocietyRunIo } from "./society-run-command.js";

let home: string;
let workspace: string;
beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), "omega-society-mc-home-"));
  workspace = await mkdtemp(path.join(tmpdir(), "omega-society-mc-ws-"));
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
  await rm(workspace, { recursive: true, force: true });
});

type Io = SocietyRunIo;

function cap(extra: Partial<Io> = {}) {
  let out = "";
  let err = "";
  const io: Io = {
    stdout: { write: (chunk: string) => { out += chunk; return true; } },
    stderr: { write: (chunk: string) => { err += chunk; return true; } },
    env: { HOME: home, OMEGA_HOME: home, OMEGA_BRAIN_DIR: home },
    resolveModel: async () => ({ ok: true, provider: scriptedMemberModel() }),
    ...extra
  };
  return { io, out: () => out, err: () => err };
}

const textOf = (content: ModelRequest["messages"][number]["content"]): string =>
  typeof content === "string" ? content : content.map((part) => ("text" in part ? String(part.text) : "")).join("");
const promptOf = (request: ModelRequest): string => request.messages.map((m) => textOf(m.content)).join("\n");

const FILES = { alpha: "alpha-note.txt", beta: "beta-note.txt" } as const;

/** Plans two independent subtasks; each member writes its own file with one file_write call, then answers. */
function scriptedMemberModel(): ModelProvider {
  return {
    id: "scripted-member-model",
    supports: ["text"],
    async generate(request: ModelRequest): Promise<ModelResponse> {
      const usage = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };
      if (request.agent.id === SOCIETY_GOAL_PLANNER_AGENT_ID) {
        return { content: JSON.stringify({ mode: "society", rationale: "two independent notes", subtasks: [
          { id: "alpha", objective: `Write the file ${FILES.alpha} with the line alpha`, role: "implement", dependsOn: [], successCriterion: `${FILES.alpha} exists` },
          { id: "beta", objective: `Write the file ${FILES.beta} with the line beta`, role: "implement", dependsOn: [], successCriterion: `${FILES.beta} exists` }
        ] }), usage };
      }
      const prompt = promptOf(request);
      const offered = request.tools.some((tool) => tool.name === "file_write");
      const wrote = request.messages.some((m) => m.role === "tool");
      const file = prompt.includes(`Write the file ${FILES.alpha}`) ? FILES.alpha : prompt.includes(`Write the file ${FILES.beta}`) ? FILES.beta : undefined;
      if (offered && !wrote && file !== undefined) {
        return { content: "", toolCalls: [{ id: `call-${file}`, name: "file_write", arguments: { path: file, content: `${file.split("-")[0]}\n` } }], usage };
      }
      if (prompt.includes("Propose the specialist roster")) return { content: "writer-one, writer-two", usage };
      return { content: file !== undefined ? `Wrote ${file}.` : "Both notes were written: alpha-note.txt and beta-note.txt.", usage };
    }
  };
}

interface CopiesReport { memberCopies?: { runId: string; approved: boolean; applied: string[]; conflicts: string[]; kept: string | null; status: string } }

describe("omega society run --member-copies: help and refusals", () => {
  it("help lists --member-copies and --max-concurrent-subtasks <n>, and the usage line shows both", async () => {
    const c = cap();
    expect(await societyCommand(["run", "--help"], c.io)).toBe(0);
    expect(c.out()).toContain("--member-copies");
    expect(c.out()).toContain("--max-concurrent-subtasks <n>");
    expect(c.out()).toContain("[--max-concurrent-subtasks <n>] [--member-copies]");
  });

  it("--max-concurrent-subtasks without --member-copies takes any width; a bad one exits 2 before any model is resolved", async () => {
    const resolveModel = vi.fn(async (): Promise<SocietyModelResolution> => ({ ok: true, provider: scriptedMemberModel() }));
    const c = cap({ resolveModel });
    expect(await societyCommand(["run", "--goal", "x", "--max-concurrent-subtasks", "0"], c.io)).toBe(2);
    expect(c.err()).toContain("--max-concurrent-subtasks needs a whole number of members at once of at least 1");
    expect(resolveModel).not.toHaveBeenCalled();
  });

  it.each(["1", "33", "two", "2.5"])("--max-concurrent-subtasks out of 2-32 exits 2: %s", async (value) => {
    const resolveModel = vi.fn(async (): Promise<SocietyModelResolution> => ({ ok: true, provider: scriptedMemberModel() }));
    const c = cap({ resolveModel });
    expect(await societyCommand(["run", "--goal", "x", "--member-copies", "--max-concurrent-subtasks", value], c.io)).toBe(2);
    expect(c.err()).toContain("--max-concurrent-subtasks needs a whole number from 2 to 32");
    expect(resolveModel).not.toHaveBeenCalled();
  });

  it("--member-copies on the elastic route exits 2", async () => {
    const resolveModel = vi.fn(async (): Promise<SocietyModelResolution> => ({ ok: true, provider: scriptedMemberModel() }));
    const c = cap({ resolveModel });
    expect(await societyCommand(["run", "--goal", "x", "--route", "elastic", "--member-copies"], c.io)).toBe(2);
    expect(c.err()).toContain("elastic");
    expect(resolveModel).not.toHaveBeenCalled();
  });
});

// The first run loads the whole society and chat stack, which alone takes several seconds.
describe("omega society run --member-copies: a fixed-route run in a temporary workspace", { timeout: 90_000 }, () => {
  const goal = "Write the two note files";
  const args = ["run", "--goal", goal, "--model", "x:y", "--member-copies", "--json"];

  function recorder(denyEndCard: boolean) {
    const requests: ChatConfirmRequest[] = [];
    const confirm = async (request: ChatConfirmRequest): Promise<boolean> => {
      requests.push(request);
      return !(denyEndCard && request.tool === "society_member_copies");
    };
    return { requests, confirm, endCards: () => requests.filter((r) => r.tool === "society_member_copies"), memberCards: () => requests.filter((r) => r.tool !== "society_member_copies") };
  }

  it("approving the end card applies each member's file to the workspace", async () => {
    await writeFile(path.join(workspace, "keep.txt"), "kept\n", "utf8");
    const rec = recorder(false);
    const c = cap({ resolveModel: async () => ({ ok: true, provider: scriptedMemberModel() }), confirm: rec.confirm, workspaceRoot: workspace, isTty: false });
    expect(await runSocietyRunSubcommand(args.slice(1), c.io), c.err()).toBe(0);
    expect(rec.endCards()).toHaveLength(1);
    expect(rec.endCards()[0]).toMatchObject({ kind: "file_edit", tool: "society_member_copies" });
    expect(rec.memberCards().length).toBeGreaterThanOrEqual(2);
    expect(await readFile(path.join(workspace, FILES.alpha), "utf8")).toBe("alpha\n");
    expect(await readFile(path.join(workspace, FILES.beta), "utf8")).toBe("beta\n");
    expect(await readFile(path.join(workspace, "keep.txt"), "utf8")).toBe("kept\n");
    const report = JSON.parse(c.out()) as CopiesReport;
    expect(report.memberCopies?.approved).toBe(true);
    expect(report.memberCopies?.status.startsWith("Merged")).toBe(true);
    expect(report.memberCopies?.applied).toEqual(expect.arrayContaining([FILES.alpha, FILES.beta]));
  });

  it("denying the end card leaves the workspace unchanged and keeps the staged copy", async () => {
    await writeFile(path.join(workspace, "keep.txt"), "kept\n", "utf8");
    const rec = recorder(true);
    const c = cap({ resolveModel: async () => ({ ok: true, provider: scriptedMemberModel() }), confirm: rec.confirm, workspaceRoot: workspace, isTty: false });
    await runSocietyRunSubcommand(args.slice(1), c.io);
    expect(rec.endCards()).toHaveLength(1);
    expect(rec.memberCards().length).toBeGreaterThanOrEqual(2);
    expect(existsSync(path.join(workspace, FILES.alpha))).toBe(false);
    expect(existsSync(path.join(workspace, FILES.beta))).toBe(false);
    expect((await readdir(workspace)).filter((name) => name !== ".omega").sort()).toEqual(["keep.txt"]);
    const report = JSON.parse(c.out()) as CopiesReport;
    expect(report.memberCopies?.approved).toBe(false);
    expect(typeof report.memberCopies?.kept).toBe("string");
    expect(existsSync(report.memberCopies!.kept!)).toBe(true);
    expect(report.memberCopies?.applied).toEqual([]);
  });

  it("without --member-copies the --json report has no memberCopies key", async () => {
    const c = cap({ resolveModel: async () => ({ ok: true, provider: scriptedMemberModel() }), workspaceRoot: workspace });
    expect(await runSocietyRunSubcommand(["--goal", goal, "--model", "x:y", "--json"], c.io)).toBe(0);
    const report = JSON.parse(c.out()) as Record<string, unknown>;
    expect(report).toHaveProperty("route", "fixed");
    expect("memberCopies" in report).toBe(false);
    expect(existsSync(path.join(workspace, ".omega"))).toBe(false);
  });
});
