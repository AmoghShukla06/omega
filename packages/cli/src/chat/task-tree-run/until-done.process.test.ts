/**
 * SOC-T1-CLI conformance (F-TREE-07, F-TREE-08), through the BUILT CLI as a user meets it: `omega chat --no-tui`
 * on a pipe, with an OpenAI-compatible scripted model on 127.0.0.1 standing in for the LLM. The planner, the lanes,
 * the worktrees, the approval gate, the tools and the receipts are the real ones.
 *
 * - F-TREE-07: `/task-tree run` either drives a slow multi-wave tree to completion (`--until-done`, one line per
 *   node state change while it runs), or, where a limit stops it, says exactly that: which nodes still run and the
 *   command that continues it, and never a completed summary.
 * - F-TREE-08: a dependent lane starts from its dependency's work, and a review node runs on a read-only lane.
 *   When it cannot start (a conflict, or a dependency's checkout is gone), the `continue` line names a command
 *   that works: run next, it is not refused again.
 */
import { describe, expect, it } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import * as laneBase from "../background-worktree-base.js";

const CLI = resolve(import.meta.dirname, "../../../dist/index.js");

interface ScriptedRequest {
  readonly text: string;
  readonly lastUser: string;
  readonly toolResults: number;
  /** Tool results after the last user message: this turn's, in a conversation that holds earlier turns. */
  readonly toolResultsSinceUser: number;
  readonly toolResultTexts: readonly string[];
}
type ScriptedReply = { readonly text: string } | { readonly toolCall: { readonly name: string; readonly arguments: Record<string, unknown> } };
interface ScriptedRule {
  readonly name: string;
  readonly when: (request: ScriptedRequest) => boolean;
  readonly reply: (request: ScriptedRequest) => ScriptedReply;
  /** Delay before the reply, so a lane takes real time like a live model. */
  readonly delayMs?: number;
}

const FILES: Readonly<Record<string, string>> = {
  "README.md": "# sum\n\nAdds numbers.\n",
  "package.json": `${JSON.stringify({ name: "sum", type: "module", scripts: { test: "node --test" } }, null, 2)}\n`,
  "src/sum.js": "export const sum = (...values) => values.reduce((total, value) => total + value, 0);\n",
};

const inNode = (request: ScriptedRequest, id: string): boolean => request.lastUser.includes(`Node ${id}:`);
const call = (name: string, args: Record<string, unknown>): ScriptedReply => ({ toolCall: { name, arguments: args } });
const plannerRule = (plan: unknown): ScriptedRule => ({
  name: "planner",
  when: (request) => request.text.includes("Plan this Omega chat task"),
  reply: () => ({ text: JSON.stringify(plan) }),
});
const directRule = (evidenceNode: string): ScriptedRule => ({
  name: "direct",
  when: (request) => request.text.includes("omega-chat-direct-decision/v1"),
  reply: () => ({
    text: JSON.stringify({
      protocol: "omega-chat-direct-decision/v1",
      status: "complete",
      decision: "sum() adds numbers and the README says so.",
      evidenceUsed: [{ nodeId: evidenceNode, summary: "the README matches the code" }],
      remainingRisks: [],
      nextActions: [],
    }),
  }),
});

/** Three waves: a researcher lane, a researcher lane that depends on it, then a direct coordinator. No coder node, so the tree can complete without a merge. */
const WAVES_PLAN = {
  mode: "tree",
  rationale: "Read the code, cross-check the README against it, then decide.",
  nodes: [
    { id: "survey", title: "Read sum()", objective: "Read src/sum.js and report what sum() does.", role: "researcher", lane: "researcher", dependsOn: [], successCriteria: ["names the behaviour"], expectedEvidence: ["file references"] },
    { id: "crosscheck", title: "Cross-check the README", objective: "Read README.md and say whether it matches the survey.", role: "researcher", lane: "researcher", dependsOn: ["survey"], successCriteria: ["says match or mismatch"], expectedEvidence: ["file references"] },
    { id: "final", title: "Decide", objective: "Summarise what the lanes found.", role: "integrator", lane: "direct", dependsOn: ["crosscheck"], successCriteria: ["a summary"], expectedEvidence: ["lane receipts"] },
  ],
};
const LANE_DELAY_MS = 1_400;
const WAVES_RULES: readonly ScriptedRule[] = [
  plannerRule(WAVES_PLAN),
  { name: "survey read", when: (r) => inNode(r, "survey") && r.toolResults === 0, reply: () => call("file_read", { path: "src/sum.js" }), delayMs: LANE_DELAY_MS },
  { name: "survey report", when: (r) => inNode(r, "survey"), reply: () => ({ text: "sum() adds every argument it is given." }), delayMs: LANE_DELAY_MS },
  { name: "crosscheck read", when: (r) => inNode(r, "crosscheck") && r.toolResults === 0, reply: () => call("file_read", { path: "README.md" }), delayMs: LANE_DELAY_MS },
  { name: "crosscheck report", when: (r) => inNode(r, "crosscheck"), reply: () => ({ text: "The README matches: it says Adds numbers." }), delayMs: LANE_DELAY_MS },
  directRule("crosscheck"),
];
const WAVES_TASK = "Explain what sum() in src/sum.js does and whether README.md matches it";

/** A coder writes NOTE.md; a reviewer that depends on it reads NOTE.md back. */
const NOTE_TOKEN = "note-token-7f3a91";
const DEPENDENT_PLAN = {
  mode: "tree",
  rationale: "Write the note, then check it.",
  nodes: [
    { id: "draft", title: "Write NOTE.md", objective: `Write NOTE.md containing the line ${NOTE_TOKEN}.`, role: "coder", lane: "coder", dependsOn: [], successCriteria: ["NOTE.md exists"], expectedEvidence: ["the file diff"] },
    { id: "check", title: "Check NOTE.md", objective: "Read NOTE.md and confirm it holds the token the draft wrote.", role: "reviewer", lane: "coder", dependsOn: ["draft"], successCriteria: ["the token is confirmed"], expectedEvidence: ["file contents"] },
  ],
};
const DEPENDENT_RULES: readonly ScriptedRule[] = [
  plannerRule(DEPENDENT_PLAN),
  { name: "draft write", when: (r) => inNode(r, "draft") && r.toolResults === 0, reply: () => call("file_write", { path: "NOTE.md", content: `${NOTE_TOKEN}\n` }) },
  { name: "draft report", when: (r) => inNode(r, "draft"), reply: () => ({ text: "Wrote NOTE.md in this lane's worktree." }) },
  { name: "check read", when: (r) => inNode(r, "check") && r.toolResults === 0, reply: () => call("file_read", { path: "NOTE.md" }) },
  {
    name: "check report",
    when: (r) => inNode(r, "check"),
    reply: (r) => ({ text: r.toolResultTexts.join("\n").includes(NOTE_TOKEN) ? `SAW ${NOTE_TOKEN}` : "MISSING NOTE.md" }),
  },
];

/**
 * Two coders change the same README line; a reviewer depends on both. Its lane cannot start from both
 * checkouts (they conflict), and merging only one leaves the other in conflict with the workspace.
 */
const README_LINE = (words: string) => `# sum\n\nAdds numbers${words}.\n`;
const CONFLICT_PLAN = {
  mode: "tree",
  rationale: "Reword the README two ways, then review the result.",
  nodes: [
    { id: "left", title: "Reword left", objective: "Reword README.md's description, left.", role: "coder", lane: "coder", dependsOn: [], successCriteria: ["README.md reworded"], expectedEvidence: ["the file diff"] },
    { id: "right", title: "Reword right", objective: "Reword README.md's description, right.", role: "coder", lane: "coder", dependsOn: [], successCriteria: ["README.md reworded"], expectedEvidence: ["the file diff"] },
    { id: "join", title: "Review the README", objective: "Read README.md and say which rewordings it holds.", role: "reviewer", lane: "coder", dependsOn: ["left", "right"], successCriteria: ["names the rewordings"], expectedEvidence: ["file contents"] },
  ],
};
const MERGE_PROMPT = "Review this background-lane artifact";
const mergeOf = (r: ScriptedRequest, taskId: string): boolean => r.lastUser.includes(MERGE_PROMPT) && r.lastUser.includes(`Background task: ${taskId}`);
const CONFLICT_RULES: readonly ScriptedRule[] = [
  plannerRule(CONFLICT_PLAN),
  { name: "merge bg-1", when: (r) => mergeOf(r, "bg-1") && r.toolResultsSinceUser === 0, reply: () => call("file_write", { path: "README.md", content: README_LINE(", left") }) },
  { name: "merge bg-2 over bg-1", when: (r) => mergeOf(r, "bg-2") && r.toolResultsSinceUser === 0, reply: () => call("file_write", { path: "README.md", content: README_LINE(", left and right") }) },
  { name: "merge report", when: (r) => r.lastUser.includes(MERGE_PROMPT), reply: () => ({ text: "MERGED the lane into README.md." }) },
  { name: "left write", when: (r) => inNode(r, "left") && r.toolResults === 0, reply: () => call("file_write", { path: "README.md", content: README_LINE(", left") }) },
  { name: "left report", when: (r) => inNode(r, "left"), reply: () => ({ text: "Reworded README.md, left." }) },
  { name: "right write", when: (r) => inNode(r, "right") && r.toolResults === 0, reply: () => call("file_write", { path: "README.md", content: README_LINE(", right") }) },
  { name: "right report", when: (r) => inNode(r, "right"), reply: () => ({ text: "Reworded README.md, right." }) },
  { name: "join read", when: (r) => inNode(r, "join") && r.toolResults === 0, reply: () => call("file_read", { path: "README.md" }) },
  {
    name: "join report",
    when: (r) => inNode(r, "join"),
    reply: (r) => ({ text: r.toolResultTexts.join("\n").includes("left and right") ? "JOIN SAW left and right" : "JOIN SAW something else" }),
  },
];

/**
 * A coder rewords README.md (a tracked file); a reviewer that depends on it reads README.md back. The test removes
 * the coder's checkout before the reviewer starts, as the 24-hour sweep or a manual removal would.
 */
const GONE_TOKEN = "gone-token-5c2e18";
const GONE_PLAN = {
  mode: "tree",
  rationale: "Reword the README, then check it.",
  nodes: [
    { id: "draft", title: "Reword README.md", objective: `Add the line ${GONE_TOKEN} to README.md.`, role: "coder", lane: "coder", dependsOn: [], successCriteria: ["README.md holds the line"], expectedEvidence: ["the file diff"] },
    { id: "check", title: "Check README.md", objective: "Read README.md and confirm it holds the line the draft added.", role: "reviewer", lane: "coder", dependsOn: ["draft"], successCriteria: ["the line is confirmed"], expectedEvidence: ["file contents"] },
  ],
};
const GONE_README = `# sum\n\nAdds numbers.\n\n${GONE_TOKEN}\n`;
const GONE_RULES: readonly ScriptedRule[] = [
  plannerRule(GONE_PLAN),
  // The merge turn sees only the lane's artifact (its checkout is gone): it applies the change its diff excerpt holds.
  {
    name: "merge bg-1 from its recorded diff",
    when: (r) => mergeOf(r, "bg-1") && r.toolResultsSinceUser === 0,
    reply: (r) => r.lastUser.includes(`+${GONE_TOKEN}`) ? call("file_write", { path: "README.md", content: GONE_README }) : { text: "NO DIFF in the artifact." },
  },
  { name: "merge report", when: (r) => r.lastUser.includes(MERGE_PROMPT), reply: () => ({ text: "MERGED the lane into README.md." }) },
  { name: "draft write", when: (r) => inNode(r, "draft") && r.toolResults === 0, reply: () => call("file_write", { path: "README.md", content: GONE_README }) },
  { name: "draft report", when: (r) => inNode(r, "draft"), reply: () => ({ text: "Added the line to README.md in this lane's worktree." }) },
  { name: "check read", when: (r) => inNode(r, "check") && r.toolResults === 0, reply: () => call("file_read", { path: "README.md" }) },
  {
    name: "check report",
    when: (r) => inNode(r, "check"),
    reply: (r) => ({ text: r.toolResultTexts.join("\n").includes(GONE_TOKEN) ? `CHECK SAW ${GONE_TOKEN}` : "CHECK MISSING the line" }),
  },
];

/**
 * M-A, the SOC-T1-CLI-b verify's probe zz-verify-socb-newfile: a coder creates NOTES.md (a new,
 * untracked file); a reviewer that depends on it reads NOTES.md back. The test removes the coder's checkout, and the
 * merge turn, which sees only the artifact, finds no diff for the new file (`no_changes`). `/code <objective>` is the
 * main agent redoing the node's work in the workspace.
 */
const NEW_TOKEN = "new-file-token-7a1c";
const NEW_OBJECTIVE = `Create NOTES.md holding ${NEW_TOKEN}.`;
const NEW_PLAN = {
  mode: "tree",
  rationale: "Write NOTES.md, then check it.",
  nodes: [
    { id: "draft", title: "Write NOTES.md", objective: NEW_OBJECTIVE, role: "coder", lane: "coder", dependsOn: [], successCriteria: ["NOTES.md exists"], expectedEvidence: ["the file"] },
    { id: "check", title: "Check NOTES.md", objective: "Read NOTES.md and confirm it holds the token.", role: "reviewer", lane: "coder", dependsOn: ["draft"], successCriteria: ["confirmed"], expectedEvidence: ["file contents"] },
  ],
};
const CODE_PROMPT = "Work in code mode.";
const NEW_RULES: readonly ScriptedRule[] = [
  plannerRule(NEW_PLAN),
  {
    name: "merge bg-1 from its recorded diff",
    when: (r) => mergeOf(r, "bg-1") && r.toolResultsSinceUser === 0,
    reply: (r) => r.lastUser.includes(`+${NEW_TOKEN}`) ? call("file_write", { path: "NOTES.md", content: `${NEW_TOKEN}\n` }) : { text: "NO DIFF in the artifact." },
  },
  { name: "merge report", when: (r) => r.lastUser.includes(MERGE_PROMPT), reply: () => ({ text: "MERGED the lane into NOTES.md." }) },
  { name: "code write", when: (r) => r.lastUser.includes(CODE_PROMPT) && r.lastUser.includes(NEW_OBJECTIVE) && r.toolResultsSinceUser === 0, reply: () => call("file_write", { path: "NOTES.md", content: `${NEW_TOKEN}\n` }) },
  { name: "code report", when: (r) => r.lastUser.includes(CODE_PROMPT), reply: () => ({ text: "REDONE: NOTES.md is in the workspace." }) },
  { name: "draft write", when: (r) => inNode(r, "draft") && r.toolResults === 0, reply: () => call("file_write", { path: "NOTES.md", content: `${NEW_TOKEN}\n` }) },
  { name: "draft report", when: (r) => inNode(r, "draft"), reply: () => ({ text: "Created NOTES.md in this lane's worktree." }) },
  { name: "check read", when: (r) => inNode(r, "check") && r.toolResults === 0, reply: () => call("file_read", { path: "NOTES.md" }) },
  { name: "check report", when: (r) => inNode(r, "check"), reply: (r) => ({ text: r.toolResultTexts.join("\n").includes(NEW_TOKEN) ? `CHECK SAW ${NEW_TOKEN}` : "CHECK MISSING NOTES.md" }) },
];
/** A coder changes README.md and writes NOTES.md; the first merge turn applies README.md only, the next one is told what is left. */
const PART_RULES: readonly ScriptedRule[] = [
  plannerRule({
    mode: "tree",
    rationale: "Write two files, then check them.",
    nodes: [
      { id: "draft", title: "Write both", objective: "Reword README.md and write NOTES.md.", role: "coder", lane: "coder", dependsOn: [], successCriteria: ["both files"], expectedEvidence: ["the files"] },
      { id: "check", title: "Check NOTES.md", objective: "Read NOTES.md and confirm it holds the token.", role: "reviewer", lane: "coder", dependsOn: ["draft"], successCriteria: ["confirmed"], expectedEvidence: ["file contents"] },
    ],
  }),
  {
    name: "merge what is left",
    when: (r) => mergeOf(r, "bg-1") && r.toolResultsSinceUser === 0 && r.lastUser.includes("Still to apply: NOTES.md"),
    reply: () => call("file_write", { path: "NOTES.md", content: `${NEW_TOKEN}\n` }),
  },
  { name: "merge README.md only", when: (r) => mergeOf(r, "bg-1") && r.toolResultsSinceUser === 0, reply: () => call("file_write", { path: "README.md", content: GONE_README }) },
  { name: "merge report", when: (r) => r.lastUser.includes(MERGE_PROMPT), reply: () => ({ text: "MERGED one file." }) },
  { name: "draft README.md", when: (r) => inNode(r, "draft") && r.toolResults === 0, reply: () => call("file_write", { path: "README.md", content: GONE_README }) },
  { name: "draft NOTES.md", when: (r) => inNode(r, "draft") && r.toolResults === 1, reply: () => call("file_write", { path: "NOTES.md", content: `${NEW_TOKEN}\n` }) },
  { name: "draft report", when: (r) => inNode(r, "draft"), reply: () => ({ text: "Wrote both files in this lane's worktree." }) },
  { name: "check read", when: (r) => inNode(r, "check") && r.toolResults === 0, reply: () => call("file_read", { path: "NOTES.md" }) },
  {
    name: "check report",
    when: (r) => inNode(r, "check"),
    reply: (r) => ({ text: r.toolResultTexts.join("\n").includes(NEW_TOKEN) ? `CHECK SAW ${NEW_TOKEN}` : "CHECK MISSING the token" }),
  },
];

/** The control: the tracked-file lane of GONE_RULES, whose merge turn changes nothing (`no_changes`). No new file was lost. */
const GONE_NO_CHANGES_RULES: readonly ScriptedRule[] = [
  plannerRule(GONE_PLAN),
  { name: "merge bg-1 declines", when: (r) => mergeOf(r, "bg-1"), reply: () => ({ text: "NO DIFF applied." }) },
  ...GONE_RULES.filter((rule) => rule.name !== "planner" && !rule.name.startsWith("merge")),
];

/**
 * Lead ruling 255, the SOC-T1-CLI-b-c verify's probes V3 and V4: `omega chat` in `project/sub`. A coder lane's checkout
 * holds the whole repository, so it writes `laneFile` from the repository root: `sub/NOTES.md` is inside the
 * workspace, `NOTES.md` outside it. Its merge turn finds no diff (`no_changes`) and the file goes with its checkout. A
 * `/code` turn writes the file the refusal names, read from that chat's own workspace (`codeFile`, set by the test).
 */
const SUB_TOKEN = "sub-file-token-3d8e";
const SUB_OBJECTIVE = `Create NOTES.md holding ${SUB_TOKEN}.`;
const SUB_PLAN = {
  mode: "tree",
  rationale: "Write NOTES.md, then check it.",
  nodes: [
    { id: "draft", title: "Write NOTES.md", objective: SUB_OBJECTIVE, role: "coder", lane: "coder", dependsOn: [], successCriteria: ["NOTES.md exists"], expectedEvidence: ["the file"] },
    { id: "check", title: "Check NOTES.md", objective: "Read NOTES.md and confirm it holds the token.", role: "reviewer", lane: "coder", dependsOn: ["draft"], successCriteria: ["confirmed"], expectedEvidence: ["file contents"] },
  ],
};
const subfolderRules = (laneFile: string, codeFile: () => string): readonly ScriptedRule[] => [
  plannerRule(SUB_PLAN),
  { name: "merge bg-1 finds no diff", when: (r) => mergeOf(r, "bg-1") && r.toolResultsSinceUser === 0, reply: () => ({ text: "NO DIFF in the artifact." }) },
  { name: "merge report", when: (r) => r.lastUser.includes(MERGE_PROMPT), reply: () => ({ text: "MERGED nothing." }) },
  { name: "code write", when: (r) => r.lastUser.includes(CODE_PROMPT) && r.lastUser.includes(SUB_OBJECTIVE) && r.toolResultsSinceUser === 0, reply: () => call("file_write", { path: codeFile(), content: `${SUB_TOKEN}\n` }) },
  { name: "code report", when: (r) => r.lastUser.includes(CODE_PROMPT), reply: () => ({ text: "REDONE: the file is written." }) },
  { name: "draft write", when: (r) => inNode(r, "draft") && r.toolResults === 0, reply: () => call("file_write", { path: laneFile, content: `${SUB_TOKEN}\n` }) },
  { name: "draft report", when: (r) => inNode(r, "draft"), reply: () => ({ text: `Created ${laneFile} in this lane's worktree.` }) },
  { name: "check read", when: (r) => inNode(r, "check") && r.toolResults === 0, reply: () => call("file_read", { path: laneFile }) },
  { name: "check report", when: (r) => inNode(r, "check"), reply: (r) => ({ text: r.toolResultTexts.join("\n").includes(SUB_TOKEN) ? `CHECK SAW ${SUB_TOKEN}` : "CHECK MISSING NOTES.md" }) },
];
/** The files the `why` line of a `dependency_new_files_missing` refusal names: its last parenthesis. */
const namedFiles = (output: string): string => /^ {4}why {7}.*\(([^()]+)\)$/mu.exec(output)?.[1] ?? "";

const textOf = (message: { content?: unknown } | undefined): string => {
  const content = message?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((part) => (part as { text?: string })?.text ?? "").join(" ");
  return "";
};

const isInlineReminderMessage = (message: { role?: string; content?: unknown }): boolean => {
  if (message.role !== "user") return false;
  const text = textOf(message).trim();
  return text.startsWith("<system-reminder>") && text.endsWith("</system-reminder>");
};

async function startScriptedModel(rules: readonly ScriptedRule[]): Promise<{ readonly baseUrl: string; readonly server: Server }> {
  let n = 0;
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      let parsed: { messages?: { role?: string; content?: unknown }[]; stream?: boolean } = {};
      try { parsed = JSON.parse(body) as typeof parsed; } catch { /* empty body */ }
      const messages = Array.isArray(parsed.messages) ? parsed.messages : [];
      const users = messages.filter((m) => m.role === "user" && !isInlineReminderMessage(m));
      const results = messages.filter((m) => m.role === "tool");
      let lastUserIndex = -1;
      for (let index = messages.length - 1; index >= 0; index -= 1) {
        const message = messages[index]!;
        if (message.role === "user" && !isInlineReminderMessage(message)) {
          lastUserIndex = index;
          break;
        }
      }
      const request: ScriptedRequest = {
        text: messages.map(textOf).join("\n"),
        lastUser: users.length > 0 ? textOf(users[users.length - 1]) : "",
        toolResults: results.length,
        toolResultsSinceUser: messages.slice(lastUserIndex + 1).filter((m) => m.role === "tool").length,
        toolResultTexts: results.map(textOf),
      };
      const rule = rules.find((candidate) => candidate.when(request));
      const reply: ScriptedReply = rule !== undefined ? rule.reply(request) : { text: "Done." };
      n += 1;
      const usage = { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 };
      const toolCall = "toolCall" in reply
        ? { id: `call_${n}`, type: "function", function: { name: reply.toolCall.name, arguments: JSON.stringify(reply.toolCall.arguments) } }
        : undefined;
      const finish = toolCall !== undefined ? "tool_calls" : "stop";
      setTimeout(() => {
        if (parsed.stream !== true) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            choices: [{ index: 0, message: toolCall !== undefined ? { role: "assistant", content: null, tool_calls: [toolCall] } : { role: "assistant", content: "text" in reply ? reply.text : "" }, finish_reason: finish }],
            usage,
          }));
          return;
        }
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: toolCall !== undefined ? { role: "assistant", tool_calls: [{ index: 0, ...toolCall }] } : { role: "assistant", content: "text" in reply ? reply.text : "" } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: finish }], usage })}\n\n`);
        res.end("data: [DONE]\n\n");
      }, rule?.delayMs ?? 0);
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  return { baseUrl: `http://127.0.0.1:${port}/v1`, server };
}

const git = (cwd: string, ...args: string[]) =>
  spawnSync("git", ["-c", "user.name=Probe", "-c", "user.email=probe@example.invalid", ...args], { cwd, encoding: "utf8" });

interface ChatSession {
  readonly project: string;
  readonly root: string;
  /** Sends one line and resolves with the output printed after it once `until` matches (or the timeout passes). */
  send(line: string, until: RegExp, timeoutMs?: number): Promise<string>;
  /** Output chunks with the time each arrived. */
  readonly chunks: readonly { readonly at: number; readonly text: string }[];
  close(): Promise<void>;
}

/**
 * `omega chat` in a new project. With `sub`, the project also holds `<sub>/keep.md` and chat starts in that subfolder
 * (lead ruling 255: a workspace that is a subfolder of its repository).
 */
async function openChat(rules: readonly ScriptedRule[], options: { readonly sub?: string } = {}): Promise<ChatSession> {
  const root = mkdtempSync(join(tmpdir(), "soc-t1-cli-"));
  const project = join(root, "project");
  const files = options.sub !== undefined ? { ...FILES, [`${options.sub}/keep.md`]: "keep\n" } : FILES;
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(project, path)), { recursive: true });
    writeFileSync(join(project, path), text);
  }
  git(project, "init", "-q", "-b", "main");
  git(project, "add", "-A");
  git(project, "commit", "-q", "-m", "initial");
  return await startChat(rules, root, project, options.sub !== undefined ? join(project, options.sub) : project, "");
}

/** A second `omega chat` started in `cwd`, as a person opens one in another terminal; it gets its own fresh HOME, OMEGA_HOME and OMEGA_BRAIN_DIR. */
async function openChatAt(rules: readonly ScriptedRule[], cwd: string): Promise<ChatSession> {
  return await startChat(rules, mkdtempSync(join(tmpdir(), "soc-t1-cli-at-")), cwd, cwd, "-at");
}

async function startChat(rules: readonly ScriptedRule[], root: string, project: string, cwd: string, label: string): Promise<ChatSession> {
  for (const dir of ["home", "omega", "brain", "tmp"]) mkdirSync(join(root, dir), { recursive: true });
  const model = await startScriptedModel(rules);
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined || /^(OMEGA_MODEL|GOOGLE_|VERTEX|OPENROUTER|ANTHROPIC|OPENAI|GEMINI)/u.test(key)) continue;
    env[key] = value;
  }
  Object.assign(env, {
    HOME: join(root, "home"), OMEGA_HOME: join(root, "omega"), OMEGA_BRAIN_DIR: join(root, "brain"), TMPDIR: join(root, "tmp"),
    OMEGA_NO_UPDATE_CHECK: "1", OMEGA_TELEMETRY: "0", NO_COLOR: "1", TERM: "dumb", COLUMNS: "100", NODE_NO_WARNINGS: "1",
    OMEGA_MODEL_BASE_URL: model.baseUrl, OMEGA_MODEL: "scripted-model",
  });
  const child = spawn(process.execPath, [CLI, "chat", "--backend", "gateway", "--no-tui"], { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
  const chunks: { at: number; text: string }[] = [];
  let out = "";
  const onData = (data: Buffer) => { const text = data.toString("utf8"); out += text; chunks.push({ at: Date.now(), text }); };
  child.stdout.on("data", onData);
  child.stderr.on("data", onData);
  const exited = new Promise<void>((done) => child.on("close", () => done()));
  const waitFor = async (from: number, until: RegExp, timeoutMs: number): Promise<string> => {
    const started = Date.now();
    while (!until.test(out.slice(from)) && Date.now() - started < timeoutMs) {
      await new Promise((done) => setTimeout(done, 100));
    }
    await new Promise((done) => setTimeout(done, 300));
    return out.slice(from);
  };
  await waitFor(0, /What do you want to build|session chat-/u, 30_000);
  return {
    project,
    root,
    chunks,
    async send(line, until, timeoutMs = 60_000) {
      const from = out.length;
      child.stdin.write(`${line}\n`);
      return await waitFor(from, until, timeoutMs);
    },
    async close() {
      child.stdin.write("/exit\n");
      child.stdin.end();
      await Promise.race([exited, new Promise((done) => setTimeout(done, 15_000))]);
      if (child.exitCode === null) child.kill("SIGKILL");
      model.server.close();
      // Evidence for the lane report: the whole transcript, when asked for.
      const dumpDir = process.env.SOC_T1_CLI_TRANSCRIPT_DIR;
      if (dumpDir !== undefined && dumpDir.length > 0) {
        mkdirSync(dumpDir, { recursive: true });
        writeFileSync(join(dumpDir, `${expect.getState().currentTestName?.replace(/[^A-Za-z0-9-]+/gu, "_").slice(-80) ?? "chat"}${label}.txt`), out);
      }
    },
  };
}

/** The time the first chunk matching `pattern` arrived. */
function arrivedAt(session: ChatSession, pattern: RegExp): number | undefined {
  let text = "";
  for (const chunk of session.chunks) {
    text += chunk.text;
    if (pattern.test(text)) return chunk.at;
  }
  return undefined;
}

/** Polls `/tasks` until lane `id` is done. */
async function waitForLaneDone(session: ChatSession, id: string, timeoutMs = 30_000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const tasks = await session.send("/tasks", /background tasks:/u, 5_000);
    if (new RegExp(`${id}\\s+done`, "u").test(tasks)) return;
    await new Promise((done) => setTimeout(done, 500));
  }
  throw new Error(`${id} did not finish in ${timeoutMs} ms`);
}

/** Removes lane `id`'s checkout, as the 24-hour sweep or a person deleting it would; its branch and record stay. */
function removeLaneCheckout(project: string, id: string): string {
  const listed = git(project, "worktree", "list", "--porcelain").stdout.split("\n\n");
  const entry = listed.find((block) => new RegExp(`^branch refs/heads/omega/chat/[^\\n]*/${id}-`, "mu").test(block));
  const path = entry?.match(/^worktree (.+)$/mu)?.[1];
  if (path === undefined) throw new Error(`no checkout for ${id}: ${listed.join(" | ")}`);
  const removed = git(project, "worktree", "remove", "--force", path);
  if (removed.status !== 0) throw new Error(removed.stderr);
  return path;
}

/** The commands a `continue` line names, in order: `/merge-task bg-1, then /task-tree drive --until-done` gives two. */
function continueCommands(output: string): readonly string[] {
  const line = output.match(/^\s+continue\s{2}(.+)$/mu)?.[1];
  if (line === undefined) throw new Error(`no continue line in: ${output}`);
  return line.split(/, then |, /u).map((command) => command.trim());
}

describe("SOC-T1-CLI F-TREE-07: /task-tree run never looks done when it is not (built CLI, scripted model)", () => {
  it("F-TREE-07a: --until-done drives a slow three-wave tree to completion, one line per node state change as it happens", async () => {
    const chat = await openChat(WAVES_RULES);
    try {
      await chat.send("/mode auto-edit", /mode → auto-edit/u);
      const out = await chat.send(`/task-tree run ${WAVES_TASK} --route elastic --until-done`, /^\s+(done|not done) · /mu, 90_000);
      // One line per state change, for every node, in the order the waves ran.
      expect(out).toMatch(/survey: running -> done/u);
      expect(out).toMatch(/crosscheck: waiting -> ready/u);
      expect(out).toMatch(/crosscheck: ready -> running/u);
      expect(out).toMatch(/crosscheck: running -> done/u);
      expect(out).toMatch(/final: ready -> done/u);
      expect(out).toMatch(/^\s+done · 3 of 3 nodes done/mu);
      expect(out).not.toMatch(/not done/u);
      // Live: the first wave's line was printed well before the run finished, not in one block at the end.
      const firstChange = arrivedAt(chat, /survey: running -> done/u);
      const finished = arrivedAt(chat, /^\s+done · 3 of 3 nodes done/mu);
      expect(firstChange).toBeDefined();
      expect(finished).toBeDefined();
      expect(finished! - firstChange!).toBeGreaterThanOrEqual(1_500);
      const status = await chat.send("/task-tree", /nodes=\d+\/\d+ done/u);
      expect(status).toMatch(/nodes=3\/3 done/u);
    } finally {
      await chat.close();
    }
  }, 150_000);

  it("F-TREE-07b: a run its time budget stops says not done, names the running node and how to continue; the continue command finishes it", async () => {
    const chat = await openChat(WAVES_RULES);
    try {
      await chat.send("/mode auto-edit", /mode → auto-edit/u);
      const stopped = await chat.send(`/task-tree run ${WAVES_TASK} --route elastic --until-done --budget-ms 1500`, /^\s+(done|not done) · /mu, 60_000);
      expect(stopped).toMatch(/^\s+not done · the time budget \(1\.5s\) ran out · 0 of 3 nodes done/mu);
      expect(stopped).toMatch(/^\s+running\s+survey \(bg-1\)/mu);
      expect(stopped).toMatch(/^\s+waiting\s+crosscheck, final/mu);
      expect(stopped).toMatch(/^\s+continue\s+\/task-tree drive --until-done/mu);
      expect(stopped).not.toMatch(/^\s+done · /mu);
      const resumed = await chat.send("/task-tree drive --until-done", /^\s+(done|not done) · /mu, 90_000);
      expect(resumed).toMatch(/^\s+done · 3 of 3 nodes done/mu);
    } finally {
      await chat.close();
    }
  }, 150_000);

  it("F-TREE-07c: the bounded run (no --until-done) that stops with a lane running says not done and how to continue", async () => {
    const chat = await openChat(WAVES_RULES);
    try {
      await chat.send("/mode auto-edit", /mode → auto-edit/u);
      const out = await chat.send(`/task-tree run ${WAVES_TASK} --route elastic --wait-ms 2000 --max-steps 6`, /safety\s+operator command[^\n]*\n[\s\S]*?\n\n/u, 60_000);
      expect(out).toMatch(/task-tree run: started/u);
      expect(out).toMatch(/^\s+not done\s+0 of 3 nodes done · stopped: /mu);
      expect(out).toMatch(/^\s+running\s+survey \(bg-1\)/mu);
      expect(out).toMatch(/^\s+continue\s+\/task-tree drive --until-done/mu);
    } finally {
      await chat.close();
    }
  }, 120_000);
});

describe("SOC-T1-CLI F-TREE-08: a dependent lane starts from its dependency's work (built CLI, scripted model)", () => {
  it("F-TREE-08a: the reviewer that depends on the coder reads the coder's NOTE.md, on a read-only lane, and the project is untouched", async () => {
    const chat = await openChat(DEPENDENT_RULES);
    try {
      await chat.send("/mode auto-edit", /mode → auto-edit/u);
      await chat.send("/task-tree run Write NOTE.md with a token and check it --route elastic --wait-ms 2000 --max-steps 6", /safety\s+operator command/u, 60_000);
      await chat.send("/task-tree drive --wait-ms 2000 --max-steps 6", /safety\s+operator command/u, 60_000);
      const tasks = await chat.send("/tasks", /background tasks:[\s\S]*bg-2/u, 30_000);
      // The reviewer saw the coder's uncommitted file: its checkout came from bg-1's worktree, not from HEAD.
      expect(tasks).toMatch(new RegExp(`bg-2\\s+done\\s+researcher[\\s\\S]*?result\\s*: SAW ${NOTE_TOKEN}`, "u"));
      expect(tasks).not.toMatch(/MISSING NOTE\.md/u);
      // A read-only review lane needs no merge, and its clean checkout (and branch) was released; the coder's stays for review.
      const branches = git(chat.project, "branch", "--list", "omega/chat/*").stdout;
      expect(branches).toMatch(/\/bg-1-/u);
      expect(branches).not.toMatch(/\/bg-2-/u);
      // The coder's write stayed in its own worktree.
      expect(existsSync(join(chat.project, "NOTE.md"))).toBe(false);
      const tree = await chat.send("/task-tree", /nodes=\d+\/\d+ done/u);
      expect(tree).toMatch(/nodes=1\/2 done/u);
      expect(tree).toMatch(/merge\s+draft:merge_pending\/background -> \/merge-task bg-1/u);
    } finally {
      await chat.close();
    }
  }, 150_000);

  it("F-TREE-08b: two dependencies that changed the same line: --until-done names every merge the lane needs; after both merges it starts from the workspace and the tree is done", async () => {
    const chat = await openChat(CONFLICT_RULES);
    try {
      await chat.send("/mode auto-edit", /mode → auto-edit/u);
      const first = await chat.send("/task-tree run Reword the README two ways and review it --route elastic --until-done", /^\s+(done|not done) · /mu, 90_000);
      expect(first).toMatch(/^\s+why\s+join: dependency_base_conflict:bg-1 \(left\) \+ bg-2 \(right\)$/mu);
      expect(first).toMatch(/^\s+continue\s+\/merge-task bg-1, \/merge-task bg-2, then \/task-tree drive --until-done$/mu);
      expect(first).not.toMatch(/^\s+done · /mu);

      // Merging one is not enough: the other now conflicts with the workspace, and the continue line says so.
      await chat.send("/merge-task bg-1", /MERGED the lane/u, 60_000);
      const afterOne = await chat.send("/task-tree drive --until-done", /^\s+(done|not done) · /mu, 60_000);
      expect(afterOne).toMatch(/^\s+why\s+join: dependency_base_conflict:bg-2 \(right\) \+ the workspace, which holds the merge of bg-1$/mu);
      expect(afterOne).toMatch(/^\s+continue\s+\/merge-task bg-2, then \/task-tree drive --until-done$/mu);

      // After both merges the reviewer's lane starts from the workspace, which holds both rewordings.
      await chat.send("/merge-task bg-2", /MERGED the lane/u, 60_000);
      const done = await chat.send("/task-tree drive --until-done", /^\s+(done|not done) · /mu, 90_000);
      expect(done).toMatch(/^\s+done · 3 of 3 nodes done/mu);
      const tasks = await chat.send("/tasks", /background tasks:[\s\S]*bg-3/u, 30_000);
      expect(tasks).toMatch(/bg-3\s+done\s+researcher[\s\S]*?result\s*: JOIN SAW left and right/u);
    } finally {
      await chat.close();
    }
  }, 240_000);

  it("F-TREE-08c: a dependency's checkout is gone unmerged: the continue line names a command that works, and running it next finishes the tree (N3)", async () => {
    const chat = await openChat(GONE_RULES);
    try {
      await chat.send("/mode auto-edit", /mode → auto-edit/u);
      // No --wait-ms: the run dispatches the first wave (draft) and returns, so the reviewer has not started yet.
      await chat.send("/task-tree run Reword the README with a line and check it --route elastic", /^\s+(done|not done)\s{2}/mu, 60_000);
      await waitForLaneDone(chat, "bg-1");
      removeLaneCheckout(chat.project, "bg-1");

      const refused = await chat.send("/task-tree drive --until-done", /^\s+(done|not done) · /mu, 60_000);
      expect(refused).toMatch(/^\s+why\s+check: dependency_worktree_missing:bg-1$/mu);
      expect(refused).not.toMatch(/^\s+done · /mu);

      // Run exactly what the continue line says, in order. At 3966d979f it said only `/task-tree drive --until-done`,
      // which is refused the same way again (a dead end).
      const commands = continueCommands(refused);
      let last = "";
      for (const command of commands) {
        if (command.startsWith("/merge-task ")) {
          last = await chat.send(command, /MERGED the lane|NO DIFF/u, 60_000);
        } else {
          expect(command).toBe("/task-tree drive --until-done");
          last = await chat.send(command, /^\s+(done|not done) · /mu, 90_000);
        }
      }
      expect(last).not.toMatch(/dependency_worktree_missing/u);
      expect(last).toMatch(/^\s+done · 2 of 2 nodes done/mu);
      expect(commands).toEqual(["/merge-task bg-1", "/task-tree drive --until-done"]);
      // The merge applied what bg-1's artifact recorded, and the reviewer started from the workspace that holds it.
      expect(readFileSync(join(chat.project, "README.md"), "utf8")).toContain(GONE_TOKEN);
      const tasks = await chat.send("/tasks", /background tasks:[\s\S]*bg-2/u, 30_000);
      expect(tasks).toMatch(new RegExp(`bg-2\\s+done\\s+researcher[\\s\\S]*?result\\s*: CHECK SAW ${GONE_TOKEN}`, "u"));
    } finally {
      await chat.close();
    }
  }, 240_000);

  it("F-TREE-08d: the bounded run and the bounded drive name every merge after a dependency conflict; after both the tree finishes (N4)", async () => {
    // The SOC-T1-CLI repair check's probe zz-r1rv-bounded-conflict (B1): the bounded run's failure sits under its
    // result's `drive`, so its continue line needs firstFailure to look there (mutant R5).
    const chat = await openChat(CONFLICT_RULES);
    try {
      await chat.send("/mode auto-edit", /mode → auto-edit/u);
      const first = await chat.send("/task-tree run Reword the README two ways and review it --route elastic --wait-ms 3000 --max-steps 6", /^\s+(done|not done)\s{2}/mu, 90_000);
      expect(first).not.toMatch(/^\s+done\s{2}/mu);
      expect(first).toMatch(/^\s+not done\s{2}0 of 3 nodes done · stopped: drive_step_failed$/mu);
      expect(first).toMatch(/^\s+merge\s+left -> \/merge-task bg-1, right -> \/merge-task bg-2$/mu);
      expect(first).toMatch(/^\s+continue\s{2}\/merge-task bg-1, \/merge-task bg-2, then \/task-tree drive --until-done$/mu);
      await chat.send("/merge-task bg-1", /MERGED the lane/u, 60_000);
      const afterOne = await chat.send("/task-tree drive", /^\s+(done|not done)\s{2}/mu, 60_000);
      expect(afterOne).toMatch(/^\s+continue\s{2}\/merge-task bg-2, then \/task-tree drive --until-done$/mu);
      await chat.send("/merge-task bg-2", /MERGED the lane/u, 60_000);
      const done = await chat.send("/task-tree drive --until-done", /^\s+(done|not done) · /mu, 90_000);
      expect(done).toMatch(/^\s+done · 3 of 3 nodes done/mu);
    } finally {
      await chat.close();
    }
  }, 240_000);

  it("F-TREE-08e: after a no_changes merge of a lane whose new file went with its checkout, the dependent lane is refused and the tree is not done; the /code it names re-creates the file and the tree finishes with it (M-A)", async () => {
    const chat = await openChat(NEW_RULES);
    try {
      await chat.send("/mode auto-edit", /mode → auto-edit/u);
      await chat.send("/task-tree run Write NOTES.md with a token and check it --route elastic", /^\s+(done|not done)\s{2}/mu, 60_000);
      await waitForLaneDone(chat, "bg-1");
      removeLaneCheckout(chat.project, "bg-1");
      const gone = await chat.send("/task-tree drive --until-done", /^\s+(done|not done) · /mu, 60_000);
      expect(gone).toMatch(/^\s+why\s+check: dependency_worktree_missing:bg-1$/mu);
      expect(continueCommands(gone)).toEqual(["/merge-task bg-1", "/task-tree drive --until-done"]);
      // The merge turn sees only the artifact, whose diff holds no untracked file: it changes nothing.
      const merged = await chat.send("/merge-task bg-1", /merge receipt: merge-bg-1-\d+ · \w+/u, 60_000);
      expect(merged).toMatch(/merge receipt: merge-bg-1-\d+ · no_changes · 0 file edits/u);
      expect(merged).not.toMatch(/^ {4}(outside|continue) /mu);

      // At 1be21ece1 this drive started bg-2 from a workspace without NOTES.md and ended `done · 2 of 2 nodes done`.
      const refused = await chat.send("/task-tree drive --until-done", /^\s+(done|not done) · /mu, 60_000);
      expect(refused).toMatch(/^\s+not done · a drive step failed · 1 of 2 nodes done · /mu);
      expect(refused).toMatch(/^ {4}why {7}check: dependency_new_files_missing:bg-1 \(draft\): 1 new file not in the workspace \(NOTES\.md\)$/mu);
      expect(refused).toMatch(/^ {4}continue {2}\/code Create NOTES\.md holding new-file-token-7a1c\., then \/task-tree drive --until-done$/mu);
      expect(refused).not.toMatch(/^\s+done · /mu);
      expect(refused).not.toMatch(/\/task-tree run|\/merge-task/u);
      const before = await chat.send("/tasks", /background tasks:[^\n]*\n[\s\S]*?bg-1/u, 30_000);
      expect(before).not.toMatch(/bg-2/u);
      const status = await chat.send("/task-tree", /nodes=\d+\/\d+ done/u);
      expect(status).toMatch(/nodes=1\/2 done/u);

      // Run exactly what the continue line says, in order: neither is refused, and the file comes back.
      const line = refused.match(/^ {4}continue {2}(.+)$/mu)![1]!;
      const commands = line.split(", then ");
      expect(commands).toEqual([`/code ${NEW_OBJECTIVE}`, "/task-tree drive --until-done"]);
      const redone = await chat.send(commands[0]!, /REDONE/u, 60_000);
      expect(redone).not.toMatch(/dependency_new_files_missing|unknown command/iu);
      expect(readFileSync(join(chat.project, "NOTES.md"), "utf8")).toBe(`${NEW_TOKEN}\n`);
      const done = await chat.send(commands[1]!, /^\s+(done|not done) · /mu, 90_000);
      expect(done).not.toMatch(/dependency_new_files_missing/u);
      expect(done).toMatch(/^\s+done · 2 of 2 nodes done/mu);
      const tasks = await chat.send("/tasks", /background tasks:[\s\S]*bg-2/u, 30_000);
      expect(tasks).toMatch(new RegExp(`bg-2\\s+done\\s+researcher[\\s\\S]*?result\\s*: CHECK SAW ${NEW_TOKEN}`, "u"));
    } finally {
      await chat.close();
    }
  }, 240_000);

  it("F-TREE-08f: control: a no_changes merge of a lane that made no new file still lets the dependent lane start (M-A)", async () => {
    const chat = await openChat(GONE_NO_CHANGES_RULES);
    try {
      await chat.send("/mode auto-edit", /mode → auto-edit/u);
      await chat.send("/task-tree run Reword the README with a line and check it --route elastic", /^\s+(done|not done)\s{2}/mu, 60_000);
      await waitForLaneDone(chat, "bg-1");
      removeLaneCheckout(chat.project, "bg-1");
      await chat.send("/task-tree drive --until-done", /^\s+(done|not done) · /mu, 60_000);
      const merged = await chat.send("/merge-task bg-1", /merge receipt: merge-bg-1-\d+ · \w+/u, 60_000);
      expect(merged).toMatch(/merge receipt: merge-bg-1-\d+ · no_changes · 0 file edits/u);
      const done = await chat.send("/task-tree drive --until-done", /^\s+(done|not done) · /mu, 90_000);
      expect(done).not.toMatch(/dependency_new_files_missing/u);
      expect(done).toMatch(/^\s+done · 2 of 2 nodes done/mu);
      const tasks = await chat.send("/tasks", /background tasks:[\s\S]*bg-2/u, 30_000);
      expect(tasks).toMatch(/bg-2\s+done\s+researcher/u);
    } finally {
      await chat.close();
    }
  }, 240_000);

  it("F-TREE-08g: with git set to hide untracked files (status.showUntrackedFiles=no), a lane that only made a new file keeps its checkout and the dependent lane reads the file (M-A)", async () => {
    const chat = await openChat(NEW_RULES);
    try {
      git(chat.project, "config", "status.showUntrackedFiles", "no");
      await chat.send("/mode auto-edit", /mode → auto-edit/u);
      await chat.send("/task-tree run Write NOTES.md with a token and check it --route elastic", /^\s+(done|not done)\s{2}/mu, 60_000);
      await waitForLaneDone(chat, "bg-1");
      // Before, a plain `git status --short` printed nothing, so bg-1 read as clean: its checkout was released with
      // NOTES.md in it as it settled, bg-2 started from HEAD (CHECK MISSING NOTES.md), and after a no_changes
      // `/merge-task bg-1` the tree ended `done · 2 of 2 nodes done` with no NOTES.md anywhere.
      expect(git(chat.project, "branch", "--list", "omega/chat/*").stdout).toMatch(/\/bg-1-/u);
      const drive = await chat.send("/task-tree drive --until-done", /^\s+(done|not done) · /mu, 90_000);
      expect(drive).not.toMatch(/^\s+done · /mu);
      const tasks = await chat.send("/tasks", /background tasks:[\s\S]*bg-2/u, 30_000);
      expect(tasks).toMatch(new RegExp(`bg-2\\s+done\\s+researcher[\\s\\S]*?result\\s*: CHECK SAW ${NEW_TOKEN}`, "u"));
      expect(tasks).not.toMatch(/CHECK MISSING/u);
      // The read-only review lane's own checkout is still released when it settles clean.
      expect(git(chat.project, "branch", "--list", "omega/chat/*").stdout).not.toMatch(/\/bg-2-/u);
      const tree = await chat.send("/task-tree", /nodes=\d+\/\d+ done/u);
      expect(tree).toMatch(/merge\s+draft:merge_pending\/background -> \/merge-task bg-1/u);
    } finally {
      await chat.close();
    }
  }, 240_000);
});


/** Land filesystem and scope evidence in the certifying vitest log, not just the optional transcript dump. */
async function traceSubfolder(chat: ChatSession, stage: string, output?: string): Promise<string> {
  const workspaceRoot = join(chat.project, "sub");
  const scope = await laneBase.taskTreeWorkspaceScope(workspaceRoot);
  const lanes = git(chat.project, "worktree", "list", "--porcelain").stdout.split("\n\n")
    .filter((block) => /^branch refs\/heads\/omega\/chat\//mu.test(block))
    .map((block) => {
      const worktreePath = /^worktree (.+)$/mu.exec(block)?.[1] ?? "";
      const status = git(worktreePath, "status", "--short", "--untracked-files=normal").stdout.trim();
      const newFiles = laneBase.taskTreeUntrackedPaths(status);
      const checks = newFiles.map((file) => {
        const here = laneBase.taskTreeWorkspacePath(file, scope?.prefix ?? "");
        const candidate = here !== undefined ? join(workspaceRoot, here) : join(scope?.topLevel ?? chat.project, file);
        return { file, here, candidate, exists: existsSync(candidate) };
      });
      return { worktreePath, worktreeExists: existsSync(worktreePath), status, newFiles, checks };
    });
  const diagnostic = JSON.stringify({ platform: process.platform, stage, workspaceRoot, ...scope, lanes, output });
  console.log("UNTILDONE_PROCESS", diagnostic);
  return diagnostic;
}

describe("SOC-T1-CLI-d, lead ruling 255: a subfolder workspace (built CLI, scripted model)", () => {
  it("F-TREE-08h (a): a lost new file inside the subfolder is named from the subfolder; the /code that writes that name puts it where the check looks, and the tree finishes", async () => {
    let codeFile = "";
    const chat = await openChat(subfolderRules("sub/NOTES.md", () => codeFile), { sub: "sub" });
    try {
      await chat.send("/mode auto-edit", /mode → auto-edit/u);
      await chat.send("/task-tree run Write NOTES.md with a token and check it --route elastic", /^\s+(done|not done)\s{2}/mu, 60_000);
      await waitForLaneDone(chat, "bg-1");
      // DX8-B-001 preserves a no_changes lane. These cases need an actually lost checkout, like F-TREE-08e.
      await traceSubfolder(chat, "before-explicit-removal");
      const removed = removeLaneCheckout(chat.project, "bg-1");
      expect(existsSync(removed), `lost-checkout fixture still exists: ${removed}`).toBe(false);
      const merged = await chat.send("/merge-task bg-1", /merge receipt: merge-bg-1-\d+ · \w+/u, 60_000);
      await traceSubfolder(chat, "after-no-changes-merge");
      const refused = await chat.send("/task-tree drive --until-done", /^\s+(done|not done) · /mu, 60_000);
      const diagnostic = await traceSubfolder(chat, "after-drive", refused);
      expect(refused, diagnostic).toContain("dependency_new_files_missing:bg-1");
      // Run the continue line as it reads; the /code turn writes the name the refusal gives, from its workspace. At
      // a44fb949c that name was sub/NOTES.md (from the repository root), the turn wrote sub/sub/NOTES.md, and the
      // drive was refused again.
      codeFile = namedFiles(refused);
      const commands = (refused.match(/^ {4}continue {2}(.+)$/mu)?.[1] ?? "").split(", then ");
      const redone = await chat.send(commands[0]!, /REDONE|unknown command/u, 60_000);
      const done = await chat.send("/task-tree drive --until-done", /^\s+(done|not done) · /mu, 90_000);

      expect(merged).toMatch(/merge receipt: merge-bg-1-\d+ · no_changes · 0 file edits/u);
      expect(merged).not.toMatch(/^ {4}outside /mu);
      expect(refused).toMatch(/^ {4}why {7}check: dependency_new_files_missing:bg-1 \(draft\): 1 new file not in the workspace \(NOTES\.md\)$/mu);
      expect(commands).toEqual([`/code ${SUB_OBJECTIVE}`, "/task-tree drive --until-done"]);
      expect(redone).toMatch(/REDONE/u);
      expect(readFileSync(join(chat.project, "sub", "NOTES.md"), "utf8")).toBe(`${SUB_TOKEN}\n`);
      expect(existsSync(join(chat.project, "sub", "sub"))).toBe(false);
      expect(done).not.toMatch(/dependency_new_files_missing/u);
      expect(done).toMatch(/^\s+done · 2 of 2 nodes done/mu);
      const tasks = await chat.send("/tasks", /background tasks:[\s\S]*bg-2/u, 30_000);
      expect(tasks).toMatch(new RegExp(`bg-2\\s+done\\s+researcher[\\s\\S]*?result\\s*: CHECK SAW ${SUB_TOKEN}`, "u"));
    } finally {
      await chat.close();
    }
  }, 240_000);

  it("F-TREE-08i (b): a lost new file outside the subfolder: the refusal prints the repository root; its continue line, run as it reads (a chat at that root for the /code), lifts it and the tree finishes", async () => {
    let codeFile = "";
    const rules = subfolderRules("NOTES.md", () => codeFile);
    const chat = await openChat(rules, { sub: "sub" });
    let rootChat: ChatSession | undefined;
    try {
      await chat.send("/mode auto-edit", /mode → auto-edit/u);
      await chat.send("/task-tree run Write NOTES.md with a token and check it --route elastic", /^\s+(done|not done)\s{2}/mu, 60_000);
      await waitForLaneDone(chat, "bg-1");
      // DX8-B-001 preserves a no_changes lane. These cases need an actually lost checkout, like F-TREE-08e.
      await traceSubfolder(chat, "before-explicit-removal");
      const removed = removeLaneCheckout(chat.project, "bg-1");
      expect(existsSync(removed), `lost-checkout fixture still exists: ${removed}`).toBe(false);
      await chat.send("/merge-task bg-1", /merge receipt: merge-bg-1-\d+ · \w+/u, 60_000);
      await traceSubfolder(chat, "after-no-changes-merge");
      const refused = await chat.send("/task-tree drive --until-done", /^\s+(done|not done) · /mu, 60_000);
      const diagnostic = await traceSubfolder(chat, "after-drive", refused);
      expect(refused, diagnostic).toContain("dependency_new_files_missing:bg-1");
      codeFile = namedFiles(refused);
      const line = refused.match(/^ {4}continue {2}(.+)$/mu)?.[1] ?? "";
      // Run exactly what the line says, in order: `cd <root> && omega chat` opens a chat there, `in that chat` runs in
      // it, and the rest runs here. At a44fb949c the line was `/code ..., then /task-tree drive --until-done`: the /code
      // here wrote sub/NOTES.md, and the drive was refused again.
      let last = "";
      for (const command of line.split(", then ")) {
        const cd = /^cd (\S+) && omega chat$/u.exec(command)?.[1];
        const there = /^in that chat (.+)$/u.exec(command)?.[1];
        const here = /^in this chat (.+)$/u.exec(command)?.[1] ?? command;
        if (cd !== undefined) {
          rootChat = await openChatAt(rules, cd);
          await rootChat.send("/mode auto-edit", /mode → auto-edit/u);
        } else if (there !== undefined) {
          await rootChat!.send(there, /REDONE|unknown command/u, 60_000);
        } else {
          last = await chat.send(here, here.startsWith("/code ") ? /REDONE|unknown command/u : /^\s+(done|not done) · /mu, 90_000);
        }
      }
      await rootChat?.close();
      rootChat = undefined;

      const root = git(chat.project, "rev-parse", "--show-toplevel").stdout.trim();
      expect(refused).toMatch(/^\s+not done · a drive step failed · 1 of 2 nodes done · /mu);
      expect(refused).toContain(`    why       check: dependency_new_files_missing:bg-1 (draft): 1 new file not in the workspace, 1 outside it; paths from the repository root ${JSON.stringify(root)} (NOTES.md)`);
      expect(line).toBe(`cd ${root} && omega chat, then in that chat /code ${SUB_OBJECTIVE}, then in this chat /task-tree drive --until-done`);
      expect(readFileSync(join(chat.project, "NOTES.md"), "utf8")).toBe(`${SUB_TOKEN}\n`);
      expect(existsSync(join(chat.project, "sub", "NOTES.md"))).toBe(false);
      expect(last).not.toMatch(/dependency_new_files_missing/u);
      expect(last).toMatch(/^\s+done · 2 of 2 nodes done/mu);
      const tasks = await chat.send("/tasks", /background tasks:[\s\S]*bg-2/u, 30_000);
      expect(tasks).toMatch(new RegExp(`bg-2\\s+done\\s+researcher[\\s\\S]*?result\\s*: CHECK SAW ${SUB_TOKEN}`, "u"));
    } finally {
      await rootChat?.close();
      await chat.close();
    }
  }, 300_000);

  it("F-TREE-08j (b): /merge-task from the subfolder of a lane that wrote a file at the repository root says so and prints the same continue line as the refusal that follows", async () => {
    const chat = await openChat(subfolderRules("NOTES.md", () => "NOTES.md"), { sub: "sub" });
    try {
      await chat.send("/mode auto-edit", /mode → auto-edit/u);
      await chat.send("/task-tree run Write NOTES.md with a token and check it --route elastic", /^\s+(done|not done)\s{2}/mu, 60_000);
      await waitForLaneDone(chat, "bg-1");
      // DX8-B-001 preserves a no_changes lane. These cases need an actually lost checkout, like F-TREE-08e.
      await traceSubfolder(chat, "before-explicit-removal");
      const removed = removeLaneCheckout(chat.project, "bg-1");
      expect(existsSync(removed), `lost-checkout fixture still exists: ${removed}`).toBe(false);
      const merged = await chat.send("/merge-task bg-1", /merge receipt: merge-bg-1-\d+ · \w+/u, 60_000);
      await traceSubfolder(chat, "after-no-changes-merge");
      const refused = await chat.send("/task-tree drive --until-done", /^\s+(done|not done) · /mu, 60_000);
      const diagnostic = await traceSubfolder(chat, "after-drive", refused);
      expect(refused, diagnostic).toContain("dependency_new_files_missing:bg-1");

      const root = git(chat.project, "rev-parse", "--show-toplevel").stdout.trim();
      const line = `cd ${root} && omega chat, then in that chat /code ${SUB_OBJECTIVE}, then in this chat /task-tree drive --until-done`;
      expect(merged).toContain(`    outside   bg-1 changed 1 file outside this workspace, which this merge turn's file tools cannot write (NOTES.md; paths from the repository root ${JSON.stringify(root)})`);
      expect(merged).toContain(`    continue  ${line}`);
      expect(merged).toMatch(/merge receipt: merge-bg-1-\d+ · no_changes · 0 file edits/u);
      expect(refused.match(/^ {4}continue {2}(.+)$/mu)?.[1]).toBe(line);
    } finally {
      await chat.close();
    }
  }, 240_000);

  it("F-TREE-08k: a /merge-task that applied one of the lane's two files is applied in part: the reviewer waits, and the continue line finishes the merge and the tree", async () => {
    const chat = await openChat(PART_RULES);
    try {
      await chat.send("/mode auto-edit", /mode → auto-edit/u);
      await chat.send("/task-tree run Write two files and check them --route elastic", /^\s+(done|not done)\s{2}/mu, 60_000);
      await waitForLaneDone(chat, "bg-1");
      const merged = await chat.send("/merge-task bg-1", /kept bg-1|merge receipt: [^\n]+\n/u, 60_000);
      expect(merged).toMatch(/merge receipt: merge-bg-1-\d+ · applied in part · 1 file edit · left: NOTES\.md/u);

      const bounded = await chat.send("/task-tree drive", /merge_pending|waiting_or_running|bg-2/u, 60_000);
      expect(bounded).toContain("merge_pending");
      const refused = await chat.send("/task-tree drive --until-done", /^\s+(done|not done) · /mu, 60_000);
      expect(refused).toMatch(/^\s+not done · the rest waits for merge review · 0 of 2 nodes done/mu);
      expect(continueCommands(refused)).toEqual(["/merge-task bg-1", "/task-tree drive --until-done"]);
      const held = await chat.send("/tasks", /background tasks:[\s\S]*bg-1/u, 30_000);
      expect(held).toContain("merge   : applied in part · left: NOTES.md (/merge-task bg-1)");
      expect(held).not.toContain("bg-2");

      // The second merge turn is told what is left, so it writes NOTES.md; the tree then finishes.
      const rest = await chat.send("/merge-task bg-1", /merge receipt: [^\n]+\n/u, 60_000);
      expect(rest).toMatch(/merge receipt: merge-bg-1-\d+ · applied · 1 file edit$/mu);
      const done = await chat.send("/task-tree drive --until-done", /^\s+(done|not done) · /mu, 90_000);
      expect(done).toMatch(/^\s+done · 2 of 2 nodes done/mu);
      const tasks = await chat.send("/tasks", /background tasks:[\s\S]*bg-2/u, 30_000);
      expect(tasks).toMatch(new RegExp(`bg-2\\s+done\\s+researcher[\\s\\S]*?result\\s*: CHECK SAW ${NEW_TOKEN}`, "u"));
    } finally {
      await chat.close();
    }
  }, 240_000);
});
