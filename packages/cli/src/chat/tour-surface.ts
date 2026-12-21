import type { ChatSlashCommand } from "../chat-slash-registry.js";
import type { ChatCommandIo } from "./types.js";
import { writeOut } from "./utils.js";
import { chatStyle, resolveChatColor, sectionRule } from "./theme.js";
import { chatOutputColumns } from "./terminal-io.js";
import {
  buildWorkflowCockpitSummary,
  formatWorkflowCockpitSummary,
  type ChatWorkflowCockpitSummary
} from "./workflow-cockpit-summary.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

/**
 * `/tour` — a short, premium, step-by-step guided tour of what omega can do (the first-run onboarding the
 * operator asked for). Stateless and interactive: `/tour` starts at step 1 and each card tells you the
 * exact next command (`/tour 2`, …), so navigation needs no persistent state. Receipt-only: it never
 * starts a model turn, runs shell, writes, or touches the network — it just teaches.
 */

export const CHAT_TOUR_PROTOCOL = "omega-chat-tour/v0";

export interface TourSlashCommandInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly getLastWorkflowReceipt?: () => ChatWorkflowTurnReceipt | undefined;
}

interface TourStep {
  readonly title: string;
  readonly body: readonly string[];
  /** A concrete thing to try right now. */
  readonly tryIt?: string;
}

const TOUR_STEPS: readonly TourStep[] = [
  {
    title: "Welcome to omega",
    body: [
      "Your agent for this repo, in the terminal. It reads, edits, runs, reviews, and remembers —",
      "and it can even build its own tools when it's missing one."
    ],
    tryIt: "just type what you want, e.g.  explain how this project is structured"
  },
  {
    title: "Talk & work",
    body: [
      "Type a task and the agent plans, uses tools, and streams the answer.",
      "Steer the mode: /ask (read-only), /code (implement), /plan (reviewable plan)."
    ],
    tryIt: "/ask what does the chat command loop do?"
  },
  {
    title: "Forge — the agent builds its own tools",
    body: [
      "When the toolbox lacks something, the agent can write + self-test + adopt a NEW tool and call",
      "it the same session. Enable with --forge-tools; check status anytime with /forge."
    ],
    tryIt: "/forge        (then: omega chat --forge-tools to turn it on)"
  },
  {
    title: "Review a real diff",
    body: [
      "Scope a code review to an actual git diff and get a colored, grounded review —",
      "the working tree, the staged set, a base branch, or one commit."
    ],
    tryIt: "/review --uncommitted"
  },
  {
    title: "Inspect project memory",
    body: [
      "Use /memory to inspect stored project records and /recall to search for a specific fact,",
      "and /correct: line mode can save; capture defaults to on.\n  --no-learning turns capture off.\n  Full-screen sends a message; no convention capture."
    ],
    tryIt: "/memory        ·  /correct <convention text>"
  },
  {
    title: "Work with a team",
    body: [
      "Choose a repeatable team route with /workflow, or hand a focused task to a specialist with /delegate.",
      "A team can research, implement, and report back while you keep the overall goal in view."
    ],
    tryIt: "/workflow     ·  /delegate coder implement the fix"
  },
  {
    title: "Finish a unit of work",
    body: [
      "Before you call a task done, review the actual diff and package the result for the next person or session.",
      "That makes the handoff explicit instead of leaving the work stranded in chat history."
    ],
    tryIt: "/review --uncommitted   ·  /handoff"
  },
  {
    title: "Sessions & evals",
    body: [
      "Every chat is a resumable session. List them, then jump back by number.",
      "Score the last reply against a check with /eval (the score moves with the reply)."
    ],
    tryIt: "/sessions   ·  /resume 1   ·  /eval contains <text>"
  },
  {
    title: "You're set",
    body: [
      "That's the tour. /help lists everything; /home is your launcher.",
      "Now — what do you want to build?"
    ]
  }
];

interface ParsedTour {
  readonly step: number;
  readonly json: boolean;
  readonly exit: boolean;
}

function parseTourArgs(line: string, json: boolean): ParsedTour {
  const rest = line.replace(/^\/tour\b/, "").trim();
  const wantsJson = json || /(^|\s)--json(\s|$)/.test(rest);
  const body = rest.replace(/(^|\s)--json(\s|$)/, " ").trim();
  const exit = /^(skip|done|exit|q|quit)$/i.test(body);
  const n = /^\d+$/.test(body) ? Number.parseInt(body, 10) : 1;
  const step = Math.min(Math.max(n, 1), TOUR_STEPS.length);
  return { step, json: wantsJson, exit };
}

export function runTour(io: ChatCommandIo, line: string, json: boolean, workflowCockpit?: ChatWorkflowCockpitSummary): void {
  const parsed = parseTourArgs(line, json);
  if (parsed.exit) {
    if (parsed.json) {
      writeOut(io, `${JSON.stringify({
        tour: {
          protocol: CHAT_TOUR_PROTOCOL,
          status: "exited",
          ...(workflowCockpit !== undefined ? { workflowCockpit } : {}),
          modelTurn: false
        }
      })}\n`);
    } else {
      const s = chatStyle(resolveChatColor(io));
      const workflowLine = workflowCockpit !== undefined
        ? `\n  ${s.muted(`cockpit ${formatWorkflowCockpitSummary(workflowCockpit)}`)}`
        : "";
      writeOut(io, `\n  ${s.muted("tour skipped — /help for everything, /tour to resume.")}${workflowLine}\n`);
    }
    return;
  }
  const index = parsed.step - 1;
  const step = TOUR_STEPS[index]!;
  const total = TOUR_STEPS.length;
  if (parsed.json) {
    writeOut(io, `${JSON.stringify({
      tour: {
        protocol: CHAT_TOUR_PROTOCOL,
        step: parsed.step,
        total,
        title: step.title,
        body: step.body,
        ...(step.tryIt !== undefined ? { tryIt: step.tryIt } : {}),
        next: parsed.step < total ? `/tour ${parsed.step + 1}` : null,
        ...(workflowCockpit !== undefined ? { workflowCockpit } : {}),
        modelTurn: false
      }
    })}\n`);
    return;
  }
  const s = chatStyle(resolveChatColor(io));
  const width = Math.min(chatOutputColumns(io) ?? 64, 64);
  const lines: string[] = [
    "",
    `  ${sectionRule(`tour ${parsed.step}/${total}`, width, s)}`,
    `  ${s.accent(s.bold(step.title))}`,
    "",
    ...step.body.map((b) => `  ${s.muted(b)}`)
  ];
  if (step.tryIt !== undefined) {
    lines.push("", `  ${s.dim("try")}  ${s.accent(step.tryIt)}`);
  }
  if (workflowCockpit !== undefined) {
    lines.push("", `  ${s.dim("cockpit")}  ${s.muted(formatWorkflowCockpitSummary(workflowCockpit))}`);
  }
  const nav = parsed.step < total
    ? `next: /tour ${parsed.step + 1}   ·   /tour skip`
    : "done — /help for everything";
  lines.push("", `  ${s.muted(nav)}`, "");
  writeOut(io, lines.join("\n"));
}

export function createTourSlashCommands<Ctx>(input: TourSlashCommandInput): readonly ChatSlashCommand<Ctx>[] {
  return [
    {
      name: "/tour",
      summary: "take a 2-minute guided tour of what omega can do — /tour [step]",
      acceptsArgs: true,
      source: "builtin",
      run: (line) => runTour(input.io, line, input.json, tourWorkflowCockpit(input))
    }
  ];
}

function tourWorkflowCockpit(input: Pick<TourSlashCommandInput, "getLastWorkflowReceipt">): ChatWorkflowCockpitSummary | undefined {
  const receipt = input.getLastWorkflowReceipt?.();
  return receipt !== undefined ? buildWorkflowCockpitSummary(receipt) : undefined;
}
