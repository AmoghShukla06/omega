/**
 * `omega society run --member-copies` at a terminal, with no injected `confirm`: the approval cards a person answers,
 * what reaches the workspace after approve, deny and a mix of both, and the exit code. The terminal is a pair of
 * streams that say they are TTYs, answered card by card; every model is scripted, with no network.
 */
import { existsSync } from "node:fs";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  SOCIETY_GOAL_PLANNER_AGENT_ID,
  type JsonObject,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
} from "@omega/core";
import {
  runSocietyRunSubcommand,
  type SocietyModelResolution,
  type SocietyRunIo,
} from "./society-run-command.js";

let home: string;
let workspace: string;
beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), "omega-society-mct-home-"));
  workspace = await mkdtemp(path.join(tmpdir(), "omega-society-mct-ws-"));
  await writeFile(path.join(workspace, "keep.txt"), "kept\n", "utf8");
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
  await rm(workspace, { recursive: true, force: true });
});

type Step = { readonly name: string; readonly arguments: JsonObject };
const write = (file: string, content: string): Step => ({
  name: "file_write",
  arguments: { path: file, content },
});

const textOf = (content: ModelRequest["messages"][number]["content"]): string =>
  typeof content === "string"
    ? content
    : content.map((part) => ("text" in part ? String(part.text) : "")).join("");

/** Plans one subtask per name; the member that gets it makes its calls one after another, then answers. */
function membersThatCall(
  plan: Readonly<Record<string, readonly Step[]>>,
  toolResults: string[] = [],
): ModelProvider {
  const usage = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };
  return {
    id: "scripted-member-model",
    supports: ["text"],
    async generate(request: ModelRequest): Promise<ModelResponse> {
      if (request.agent.id === SOCIETY_GOAL_PLANNER_AGENT_ID) {
        return {
          content: JSON.stringify({
            mode: "society",
            rationale: "independent parts",
            subtasks: Object.keys(plan).map((name) => ({
              id: name,
              objective: `Do part <${name}>`,
              role: "implement",
              dependsOn: [],
              successCriterion: `part ${name} is done`,
            })),
          }),
          usage,
        };
      }
      const prompt = request.messages.map((message) => textOf(message.content)).join("\n");
      if (prompt.includes("Propose the specialist roster"))
        return { content: "writer-one, writer-two", usage };
      const name = Object.keys(plan).find((candidate) =>
        prompt.includes(`Assigned society subtask:\nDo part <${candidate}>`),
      );
      if (name === undefined || !request.tools.some((tool) => tool.name === "file_write"))
        return { content: "The parts were worked on.", usage };
      const results = request.messages.filter((message) => message.role === "tool");
      if (results.length > 0) toolResults.push(textOf(results.at(-1)!.content));
      const step = plan[name]![results.length];
      return step === undefined
        ? { content: `Part ${name} is finished.`, usage }
        : {
            content: "",
            toolCalls: [
              { id: `call-${name}-${results.length}`, name: step.name, arguments: step.arguments },
            ],
            usage,
          };
    },
  };
}

interface Terminal {
  readonly io: NonNullable<SocietyRunIo["terminal"]>;
  /** Each card's text, in the order they were shown. */
  readonly cards: string[];
  /** The most cards that were ever waiting for an answer at the same time. */
  readonly mostOpen: () => number;
}

/** A person at a terminal: `answer` gets each card's text and returns the line to type (undefined: types nothing). */
function terminal(answer: (card: string) => string | undefined): Terminal {
  const stdin = Object.assign(new PassThrough(), { isTTY: true });
  const stdout = Object.assign(new PassThrough(), { isTTY: true });
  const cards: string[] = [];
  let shown = "",
    open = 0,
    most = 0;
  stdout.on("data", (chunk: Buffer) => {
    shown += chunk.toString("utf8");
    for (
      let end = shown.indexOf("(default: deny) >");
      end >= 0;
      end = shown.indexOf("(default: deny) >")
    ) {
      const card = shown.slice(0, end);
      shown = shown.slice(end + "(default: deny) >".length);
      cards.push(card);
      open += 1;
      most = Math.max(most, open);
      const line = answer(card);
      if (line !== undefined)
        setTimeout(() => {
          open -= 1;
          stdin.write(`${line}\r`);
        }, 30);
    }
  });
  return { io: { stdin, stdout }, cards, mostOpen: () => most };
}

const isEndCard = (card: string): boolean => card.includes("society_member_copies");

async function run(
  provider: ModelProvider,
  at: Terminal | undefined,
  extra: readonly string[] = [],
  resolve = async (): Promise<SocietyModelResolution> => ({ ok: true, provider }),
) {
  let out = "",
    err = "";
  const code = await runSocietyRunSubcommand(
    ["--goal", "Do the parts", "--model", "x:y", "--member-copies", "--json", ...extra],
    {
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
      env: { HOME: home, OMEGA_HOME: home, OMEGA_BRAIN_DIR: home, NO_COLOR: "1" },
      resolveModel: resolve,
      workspaceRoot: workspace,
      terminal: at?.io ?? { stdin: new PassThrough(), stdout: new PassThrough() },
    },
  );
  return {
    code,
    err,
    report: (out === "" ? undefined : JSON.parse(out)) as {
      deliverable: boolean;
      terminatedBy: string | null;
      result: string;
      memberCopies: { approved: boolean; applied: string[]; kept: string | null; status: string };
    },
  };
}

const filesIn = async (): Promise<string[]> =>
  (await readdir(workspace)).filter((name) => name !== ".omega").sort();

// The first run loads the whole society and chat stack, which alone takes several seconds.
describe("omega society run --member-copies at a terminal", { timeout: 90_000 }, () => {
  it.each(["fixed", "tree"])(
    "shows one card at a time, each naming its member, then applies what was approved (--route %s)",
    async (route) => {
      const at = terminal(() => "o");
      const { code, err, report } = await run(
        membersThatCall({
          alpha: [write("alpha.txt", "alpha\n")],
          beta: [write("beta.txt", "beta\n")],
        }),
        at,
        ["--route", route],
      );
      expect(code, err).toBe(0);
      const memberCards = at.cards.filter((card) => !isEndCard(card));
      expect(memberCards).toHaveLength(2);
      const names = memberCards.map((card) => /from +: society member (\S+)/u.exec(card)?.[1]);
      expect(names.every((name) => name !== undefined)).toBe(true);
      expect(new Set(names).size).toBe(2);
      expect(at.mostOpen()).toBe(1);
      const endCards = at.cards.filter(isEndCard);
      expect(endCards).toHaveLength(1);
      expect(at.cards.at(-1)).toBe(endCards[0]);
      expect(endCards[0]).toContain("added    alpha.txt");
      expect(endCards[0]).toContain("added    beta.txt");
      expect(await readFile(path.join(workspace, "alpha.txt"), "utf8")).toBe("alpha\n");
      expect(await readFile(path.join(workspace, "beta.txt"), "utf8")).toBe("beta\n");
      expect(report.memberCopies.applied).toEqual(["alpha.txt", "beta.txt"]);
      expect(report).toMatchObject({ deliverable: true, terminatedBy: null });
    },
  );

  it("applies the approved files and never a declined one", async () => {
    const at = terminal((card) => (card.includes("write beta.txt") ? "d" : "o"));
    const { code } = await run(
      membersThatCall({
        alpha: [write("alpha.txt", "alpha\n")],
        beta: [write("beta.txt", "beta\n")],
      }),
      at,
    );
    expect(code).toBe(0);
    const end = at.cards.find(isEndCard);
    expect(end).toContain("added    alpha.txt");
    expect(end).not.toContain("beta.txt");
    expect(await filesIn()).toEqual(["alpha.txt", "keep.txt"]);
  });

  it("keeps the approved version when another member's write of the same file is declined", async () => {
    const at = terminal((card) =>
      card.includes("+ from beta") || card.includes("+from beta") ? "d" : "o",
    );
    const { code } = await run(
      membersThatCall({
        alpha: [write("keep.txt", "from alpha\n")],
        beta: [write("keep.txt", "from beta\n")],
      }),
      at,
    );
    expect(code).toBe(0);
    expect(await readFile(path.join(workspace, "keep.txt"), "utf8")).toBe("from alpha\n");
  });

  it("a declined write cannot be made through the member's shell", async () => {
    const at = terminal((card) => (card.includes("write alpha.txt") ? "d" : "o"));
    const { code, report } = await run(
      membersThatCall({
        alpha: [
          write("alpha.txt", "alpha\n"),
          { name: "shell", arguments: { command: "echo alpha > alpha.txt" } },
        ],
        beta: [write("beta.txt", "beta\n")],
      }),
      at,
    );
    expect(code).toBe(0);
    expect(at.cards.some((card) => card.includes("echo alpha"))).toBe(false);
    expect(await filesIn()).toEqual(["beta.txt", "keep.txt"]);
    expect(report.memberCopies.applied).toEqual(["beta.txt"]);
  });

  it("a member's next card shows the change against the file as its own copy has it", async () => {
    const at = terminal(() => "o");
    const { code } = await run(
      membersThatCall({
        alpha: [write("keep.txt", "first\n"), write("keep.txt", "second\n")],
        beta: [write("beta.txt", "beta\n")],
      }),
      at,
    );
    expect(code).toBe(0);
    const second = at.cards.find((card) => /\+ ?second/u.test(card));
    expect(second).toMatch(/- ?first/u);
    expect(second).not.toMatch(/- ?kept/u);
    expect(await readFile(path.join(workspace, "keep.txt"), "utf8")).toBe("second\n");
  });

  it("shows a long new file whole, so it can be approved", async () => {
    const lines = Array.from({ length: 120 }, (_, index) => `line ${index + 1}`);
    const at = terminal(() => "o");
    const { code } = await run(
      membersThatCall({
        alpha: [write("long.txt", `${lines.join("\n")}\n`)],
        beta: [write("beta.txt", "beta\n")],
      }),
      at,
    );
    expect(code).toBe(0);
    expect(at.cards.find((card) => card.includes("write long.txt"))).toContain("line 120");
    expect(await readFile(path.join(workspace, "long.txt"), "utf8")).toBe(`${lines.join("\n")}\n`);
  });

  it("a run whose every write was declined is not a success", async () => {
    const at = terminal(() => "d");
    const { code, report } = await run(
      membersThatCall({
        alpha: [write("alpha.txt", "alpha\n")],
        beta: [write("beta.txt", "beta\n")],
      }),
      at,
    );
    expect(code).toBe(1);
    expect(at.cards.filter(isEndCard)).toHaveLength(0);
    expect(report).toMatchObject({
      deliverable: false,
      terminatedBy:
        "nothing was applied to this directory: 2 member writes or commands were refused and no file changed",
    });
    expect(await filesIn()).toEqual(["keep.txt"]);
  });

  it.each(["fixed", "tree"])(
    "a run whose members proposed no change is a success, and asks nothing (--route %s)",
    async (route) => {
      const at = terminal(() => "o");
      const { code, err, report } = await run(membersThatCall({ alpha: [], beta: [] }), at, [
        "--route",
        route,
      ]);
      expect(code, err).toBe(0);
      expect(at.cards).toHaveLength(0);
      expect(report).toMatchObject({ deliverable: true, terminatedBy: null });
      expect(report.memberCopies).toMatchObject({ applied: [], kept: null });
      expect(await filesIn()).toEqual(["keep.txt"]);
    },
  );
  it("a refused command with no file change is not a success: the command could have written files", async () => {
    const at = terminal(() => "d");
    const { code, report } = await run(
      membersThatCall({
        alpha: [{ name: "shell", arguments: { command: "node --version" } }],
        beta: [],
      }),
      at,
    );
    expect(at.cards).toHaveLength(1);
    expect(code).toBe(1);
    expect(report).toMatchObject({
      deliverable: false,
      terminatedBy:
        "nothing was applied to this directory: 1 member write or command was refused and no file changed",
    });
  });
  it("an approved command that changes no file leaves nothing to apply and is a success", async () => {
    const at = terminal(() => "o");
    const { code, report } = await run(
      membersThatCall({
        alpha: [{ name: "shell", arguments: { command: "node --version" } }],
        beta: [],
      }),
      at,
    );
    expect(at.cards).toHaveLength(1);
    expect(code).toBe(0);
    expect(report).toMatchObject({ deliverable: true, terminatedBy: null });
  });
  it.each(["fixed", "tree"])(
    "an approved change that could not be merged is not a success (--route %s)",
    async (route) => {
      const at = terminal(() => "o");
      const { code, report } = await run(
        membersThatCall({
          alpha: [{ name: "shell", arguments: { command: "pwd > where.txt" } }],
          beta: [],
        }),
        at,
        ["--route", route],
      );
      // Core sends the unmerged part to a follow-up team, whose member asks again.
      expect(at.cards.some((card) => card.includes("pwd > where.txt"))).toBe(true);
      expect(at.cards.filter(isEndCard)).toHaveLength(0);
      expect(code).toBe(1);
      expect(report.deliverable).toBe(false);
      expect(report.memberCopies.status).toMatch(
        /A change in \d+ member cop(?:y|ies) could not be merged/u,
      );
      expect(report.memberCopies.status).not.toContain("No file changed");
      expect(await filesIn()).toEqual(["keep.txt"]);
    },
  );
  it.each([
    ["throws", write("keep.txt/alpha.txt", "alpha\n")],
    [
      "answers ok: false",
      {
        name: "edit_file",
        arguments: { path: "keep.txt", oldString: "not in the file", newString: "changed" },
      },
    ],
  ])("an approved write whose tool %s is not a success", async (_how, step) => {
    const results: string[] = [];
    const at = terminal(() => "o");
    const { code, report } = await run(membersThatCall({ alpha: [step], beta: [] }, results), at);
    expect(at.cards, results.join("\n")).toHaveLength(1);
    expect(code).toBe(1);
    expect(report).toMatchObject({
      deliverable: false,
      terminatedBy:
        "nothing was applied to this directory: 1 member write failed and no file changed",
    });
    expect(await filesIn()).toEqual(["keep.txt"]);
  });
  it("a write that failed and then went through is a success", async () => {
    const at = terminal(() => "o");
    const { code, report } = await run(
      membersThatCall({
        alpha: [write("keep.txt/alpha.txt", "alpha\n"), write("alpha.txt", "alpha\n")],
        beta: [],
      }),
      at,
    );
    expect(code).toBe(0);
    expect(report.memberCopies.applied).toEqual(["alpha.txt"]);
  });
  it("denying the end card applies nothing, keeps the staged copy and is not a success", async () => {
    const at = terminal((card) => (isEndCard(card) ? "d" : "o"));
    const { code, report } = await run(
      membersThatCall({
        alpha: [write("alpha.txt", "alpha\n")],
        beta: [write("beta.txt", "beta\n")],
      }),
      at,
    );
    expect(code).toBe(1);
    expect(report).toMatchObject({
      deliverable: false,
      terminatedBy: "nothing was applied to this directory: the staged changes were not applied",
    });
    expect(report.memberCopies).toMatchObject({ approved: false, applied: [] });
    expect(existsSync(report.memberCopies.kept!)).toBe(true);
    expect(await filesIn()).toEqual(["keep.txt"]);
  });

  it("a card nobody answers closes at the time limit, and nobody is said to have declined", async () => {
    const results: string[] = [];
    const at = terminal(() => undefined);
    const { code, report } = await run(
      membersThatCall(
        { alpha: [write("alpha.txt", "alpha\n")], beta: [write("beta.txt", "beta\n")] },
        results,
      ),
      at,
      ["--max-seconds", "4"],
    );
    expect(code).toBe(1);
    expect(at.cards).toHaveLength(1);
    expect(report.terminatedBy).toBe("stopped at the 4 s time limit (--max-seconds)");
    expect(`${report.result}\n${results.join("\n")}`).not.toMatch(/declined|chose deny/iu);
    expect(await filesIn()).toEqual(["keep.txt"]);
  });

  it("with no terminal and no host to ask, refuses before any model is resolved", async () => {
    const resolve = vi.fn(
      async (): Promise<SocietyModelResolution> => ({ ok: true, provider: membersThatCall({}) }),
    );
    const { code, err } = await run(membersThatCall({}), undefined, [], resolve);
    expect(code).toBe(2);
    expect(err).toContain(
      "--member-copies asks you to approve each write and command, and there is no terminal to ask at",
    );
    expect(err).not.toMatch(/declined/iu);
    expect(resolve).not.toHaveBeenCalled();
    expect(existsSync(path.join(workspace, ".omega"))).toBe(false);
  });
});
