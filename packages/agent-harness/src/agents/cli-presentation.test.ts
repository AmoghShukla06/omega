import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CreateOmegaAgentOptions, OmegaAgentApprovalHandler } from "./types.js";

const mocks = vi.hoisted(() => ({ create: vi.fn(), run: vi.fn(), stream: vi.fn(), close: vi.fn(), question: vi.fn(), terminalClose: vi.fn() }));
vi.mock("./create.js", () => ({ createOmegaAgent: mocks.create }));
vi.mock("node:readline/promises", () => ({ createInterface: () => ({ question: mocks.question, close: mocks.terminalClose }) }));
import { runOmegaAgentsCli } from "./cli.js";

const result = { status: "completed", output: "Fixture answer", persistence: "local", session: {
  id: "fixture", durable: true, revision: 1, messages: 2, restoredMessages: 0, execution: "idle",
} };
const args = ["run", "fixture task", "--model", "echo", "--workspace", "/fixture", "--approval", "prompt"];
const notice = "omega-agents: Starting run.\n";
const refusal = 'omega-agents: Denied "file_write".\nRun in an interactive terminal to answer the prompt.\n';
const receipts = "omega-agents: completed\nomega-agents: session fixture persisted (revision 1, 2 messages, 0 restored, idle)\n";
const ttyStreams = [process.stdin, process.stderr] as const;
const ttyDescriptors = ttyStreams.map((stream) => Object.getOwnPropertyDescriptor(stream, "isTTY"));
let stdout: string, stderr: string, options: CreateOmegaAgentOptions;

function tty(input: boolean, error: boolean) {
  Object.defineProperty(process.stdin, "isTTY", { configurable: true, value: input });
  Object.defineProperty(process.stderr, "isTTY", { configurable: true, value: error });
}
function approval(toolName = "file_write") {
  const request = { toolName, arguments: { path: "private-target.txt", content: "raw-argument-must-not-appear" } } as Parameters<OmegaAgentApprovalHandler>[0];
  return options.approval!(request, { signal: new AbortController().signal } as Parameters<OmegaAgentApprovalHandler>[1]);
}

beforeEach(() => {
  vi.resetAllMocks(); stdout = ""; stderr = ""; tty(true, true);
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => { stdout += String(chunk); return true; });
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => { stderr += String(chunk); return true; });
  mocks.create.mockImplementation(async (input: CreateOmegaAgentOptions) => {
    options = input;
    return { run: mocks.run, stream: mocks.stream, close: mocks.close };
  });
  mocks.run.mockResolvedValue(result);
  mocks.stream.mockImplementation(async function* () { yield { type: "finish", result }; });
  mocks.question.mockImplementation(async (prompt: string) => { process.stderr.write(prompt); return ""; });
});
afterEach(() => {
  vi.restoreAllMocks();
  ttyStreams.forEach((stream, index) => {
    const descriptor = ttyDescriptors[index];
    if (descriptor) Object.defineProperty(stream, "isTTY", descriptor);
    else Reflect.deleteProperty(stream, "isTTY");
  });
});

it("prints exactly one newline-terminated notice before awaiting a human TTY run", async () => {
  let complete!: (value: typeof result) => void;
  mocks.run.mockReturnValue(new Promise<typeof result>((resolve) => { complete = resolve; }));
  const running = runOmegaAgentsCli(args);
  let pending = "", pendingStdout = "";
  try {
    await vi.waitFor(() => expect(mocks.run).toHaveBeenCalledOnce());
    pending = stderr; pendingStdout = stdout;
  } finally { complete(result); await running; }
  expect(pending).toBe(notice);
  expect(pendingStdout).toBe("");
  expect(stderr).toBe(notice + receipts);
  expect(stdout).toBe("Fixture answer\n");
  expect(mocks.close).toHaveBeenCalledOnce();
});

it.each([[false, false], [false, true], [true, false]])("does not print a starting notice with stdin TTY=%s and stderr TTY=%s", async (input, error) => {
  tty(input, error);
  expect(await runOmegaAgentsCli(args)).toBe(0);
  expect(stderr).toBe(receipts);
  expect(stdout).toBe("Fixture answer\n");
});

it.each([["--json"], ["--stream"], ["--stream", "--json"]])("keeps machine output and stderr receipts unchanged for %j on a TTY", async (...flags) => {
  expect(await runOmegaAgentsCli([...args, ...flags])).toBe(0);
  expect(stderr).toBe(receipts);
  expect(stdout).toBe(JSON.stringify(flags.includes("--stream") ? { type: "finish", result } : result) + "\n");
});

it.each([[], ["--json"], ["--stream"], ["--stream", "--json"]])("names a non-TTY refusal without arguments and preserves run completion for %j", async (...flags) => {
  tty(false, true);
  const decisions: boolean[] = [];
  mocks.run.mockImplementation(async () => { decisions.push(await approval()); return result; });
  mocks.stream.mockImplementation(async function* () { decisions.push(await approval()); yield { type: "finish", result }; });
  expect(await runOmegaAgentsCli([...args, ...flags])).toBe(0);
  expect(decisions).toEqual([false]);
  expect(mocks.question).not.toHaveBeenCalled();
  expect(stderr).toBe(refusal + receipts);
  expect(stderr).not.toContain("private-target");
  expect(stderr).not.toContain("raw-argument");
  expect(stdout).toBe(flags.includes("--stream") ? JSON.stringify({ type: "finish", result }) + "\n"
    : flags.includes("--json") ? JSON.stringify(result) + "\n" : "Fixture answer\n");
});

it("escapes control characters in the denied tool name", async () => {
  tty(false, false);
  mocks.run.mockImplementation(async () => { expect(await approval("file_write\n\u001b[2J")).toBe(false); return result; });
  expect(await runOmegaAgentsCli(args)).toBe(0);
  expect(stderr).toContain('Denied "file_write\\n\\u001b[2J".\n');
  expect(stderr).not.toContain("\u001b");
  expect(stderr).not.toContain("raw-argument");
});

it.each(["", "n", "y"])("leaves the existing approval question last, with unchanged decision for %j", async (answer) => {
  const prompt = 'Approve file_write {"path":"private-target.txt","content":"raw-argument-must-not-appear"}? [y/N] ';
  let atQuestion = "", decision: boolean | undefined;
  mocks.question.mockImplementation(async (text: string) => { process.stderr.write(text); atQuestion = stderr; return answer; });
  mocks.run.mockImplementation(async () => { decision = await approval(); return result; });
  expect(await runOmegaAgentsCli(args)).toBe(0);
  expect(atQuestion).toBe(notice + prompt);
  expect(atQuestion).not.toMatch(/[\r\u001b]/);
  expect(decision).toBe(answer === "y");
  expect(mocks.question).toHaveBeenCalledOnce();
  expect(mocks.terminalClose).toHaveBeenCalledOnce();
});

it("writes out, in the approval question, every character a terminal would act on or not show", async () => {
  let asked = "";
  mocks.question.mockImplementation(async (text: string) => { asked = text; return "n"; });
  mocks.run.mockImplementation(async () => {
    const request = { toolName: "file_write\n\u009b2J", arguments: { path: "a\u009b2J\u202eb\u200bc\u2028d\u{e0041}" } } as unknown as Parameters<OmegaAgentApprovalHandler>[0];
    await options.approval!(request, { signal: new AbortController().signal } as Parameters<OmegaAgentApprovalHandler>[1]);
    return result;
  });
  expect(await runOmegaAgentsCli(args)).toBe(0);
  expect(asked).toBe('Approve file_write\\n\\u009b2J {"path":"a\\u009b2J\\u202eb\\u200bc\\u2028d\\udb40\\udc41"}? [y/N] ');
});

it.each([["failed", 1], ["canceled", 130]] as const)("keeps the %s exit status", async (status, code) => {
  mocks.run.mockResolvedValue({ ...result, status });
  expect(await runOmegaAgentsCli(args)).toBe(code);
  expect(stderr).toBe(notice + receipts.replace("completed", status));
});

it("keeps new presentation lines within 60 columns for a workspace write", async () => {
  tty(false, false);
  mocks.run.mockImplementation(async () => { await approval(); return result; });
  await runOmegaAgentsCli(args);
  expect(stderr.startsWith(refusal)).toBe(true);
  for (const line of [...refusal.trimEnd().split("\n"), notice.trimEnd()]) expect(line.length).toBeLessThanOrEqual(60);
});

it.each([
  [[], 500],
  [["--max-turns", "40"], 40],
  [["--max-model-calls", "14"], 12]
] as const)("names the turn limit in effect on stderr when a run stops there (%j), leaving stdout unchanged", async (limits, maxTurns) => {
  tty(false, false);
  const limited = { ...result, stopReason: "turn_limit" };
  mocks.run.mockResolvedValue(limited);
  expect(await runOmegaAgentsCli([...args, ...limits])).toBe(0);
  expect(stderr).toContain(`omega-agents: Stopped at the turn limit (maxTurns=${maxTurns}). Set --max-turns to raise it.\n`);
  expect(stdout).toBe("Fixture answer\n");
  stderr = ""; stdout = "";
  expect(await runOmegaAgentsCli([...args, ...limits, "--json"])).toBe(0);
  expect(stdout).toBe(JSON.stringify(limited) + "\n");
  expect(stderr).toContain(`(maxTurns=${maxTurns})`);
});

it("prints no turn-limit line when the run ended on its own", async () => {
  tty(false, false);
  await runOmegaAgentsCli(args);
  expect(stderr).not.toContain("turn limit");
});

it.each([
  ["refuted", "omega-agents: Verification: refuted — the run's verifier rejected this answer\n"],
  ["verified", "omega-agents: Verification: verified — the run's verifier accepted this answer\n"],
  ["unverified", "omega-agents: Verification: unverified — no verifier judged this answer\n"]
] as const)("prints one verification line for a %s verdict beside the unchanged completed status", async (verificationVerdict, line) => {
  tty(false, false);
  mocks.run.mockResolvedValue({ ...result, verificationVerdict });
  expect(await runOmegaAgentsCli(args)).toBe(0);
  expect(stderr).toBe(receipts.replace("completed\n", `completed\n${line}`));
  expect(stdout).toBe("Fixture answer\n");
});

it("prints no verification line when no verifier ran", async () => {
  tty(false, false);
  await runOmegaAgentsCli(args);
  expect(stderr).not.toContain("Verification:");
});
