// Sessions on chat/sessions-and-context: a first session with two turns and a title, then a second
// process that resumes it with --continue, lists the history, rewinds one turn, previews a
// compaction and lists the sessions; a third process resumes by title. Offline, on the echo backend.
// Prints one digest line per record. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/chat/ch1/sessions.ts
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { cleanEnv, omega, records, sandbox } from "./chat-cli.ts";

type Rec = Record<string, any>;

export function digest(record: Rec): string {
  if (typeof record.turn === "number") return `turn ${record.turn}: ${record.content}`;
  if (record.resume) return `resumed: ${record.restoredTurns} turn${record.restoredTurns === 1 ? "" : "s"} restored`;
  if (record.title) return `title: ${record.title.title}`;
  if (record.history) {
    const shown = record.history.results.map((r: Rec) => `${r.role} "${r.excerpt}"`).join(", ");
    return `history: ${record.history.turns} turn${record.history.turns === 1 ? "" : "s"}: ${shown}`;
  }
  if (record.rewind) {
    const { removedTurns, removedMessages, remainingMessages, modelTurn } = record.rewind;
    return `rewind: removed ${removedTurns} turn (${removedMessages} messages), ${remainingMessages} left, modelTurn=${modelTurn}`;
  }
  if (record.compact) {
    const { status, plan, safety } = record.compact;
    return `compact --dry-run: ${status}, ${plan.summarizeMessages} to summarize, ${plan.keepMessages} kept, modelSummaryCall=${safety.modelSummaryCall}`;
  }
  if (record.protocol === "omega-chat-sessions/v0") {
    return `sessions: ${record.sessions.map((s: Rec) => `"${s.title}" (${s.turns} turn${s.turns === 1 ? "" : "s"})`).join(", ")}`;
  }
  return Object.keys(record)[0] ?? "";
}

export async function main() {
  const box = sandbox();
  const env = cleanEnv(box.home);
  const chat = async (args: string[], lines: string[]) => {
    const run = await omega(["chat", "--backend", "echo", "--json", ...args], { cwd: box.project, env, input: `${lines.join("\n")}\n` });
    return records(run.stdout);
  };
  try {
    const out: string[] = [];
    const say = (header: string, all: Rec[]) => out.push(header, ...all.map((r) => `  ${digest(r)}`));
    say("$ omega chat --backend echo --json    # first process", await chat([], ["What changed in the last release?", "Draft the release notes", "/title release notes"]));
    out.push(`  .omega/chat-sessions.v2: ${readdirSync(join(box.project, ".omega", "chat-sessions.v2")).sort().join(", ")}`);
    say("$ omega chat --backend echo --json --continue    # second process", await chat(["--continue"], ["/history", "/rewind 1", "/compact --dry-run", "/sessions"]));
    say('$ omega chat --backend echo --json --continue="release notes"    # third process', await chat(["--continue=release notes"], ["/history"]));
    for (const line of out) console.log(line);
    return out;
  } finally {
    box.dispose();
  }
}

if (process.argv[1] === import.meta.filename) await main();
