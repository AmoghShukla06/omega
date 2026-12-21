// (JOURNEY-STUDIO step 5): on a fork of a fork, the breadcrumb and the rail name the conversation by the fork's own
// latest input (77), not by the first question the conversation was asked (42).

import { describe, expect, it } from "vitest";
import { conversationTitle } from "../home/conversation-title.js";
import { titleRun } from "./title-run.js";
import { threadTitle } from "./thread-words.js";

const ID = "thread_303ec8b2-69ae-46ae-8ceb-989985d33f6f";
const runs = [
  { id: "run_original", parentRunId: undefined, relation: undefined },
  { id: "run_fork", parentRunId: "run_original", relation: "fork" as const },
  { id: "run_fork_of_fork", parentRunId: "run_fork", relation: "fork" as const },
];
const inputs = new Map([
  ["run_original", "Where is my order 42?"],
  ["run_fork", "Where is my order 77?"],
  ["run_fork_of_fork", "Where is my order 77?"],
]);
const thread = { id: ID, name: ID, runs };

describe("a fork of a fork is named by its own latest input", () => {
  it("the rail label reads 77 from the newest branch of the first turn", () => {
    const run = titleRun(thread);
    expect(run).toBe("run_fork_of_fork");
    expect(threadTitle(thread, inputs.get(run!))).toBe("Where is my order 77?");
  });

  it("the breadcrumb reads 77 on the fork of a fork it shows", () => {
    const run = titleRun(thread, "run_fork_of_fork");
    expect(conversationTitle(thread, inputs.get(run!))).toBe("Where is my order 77?");
  });

  it("the breadcrumb follows the branch shown back to the original", () => {
    expect(titleRun(thread, "run_original")).toBe("run_original");
  });

  it("a later turn leaves the title on the first turn's branch", () => {
    const more = {
      ...thread,
      runs: [...runs, { id: "run_turn_2", parentRunId: undefined, relation: undefined }],
    };
    expect(titleRun(more, "run_turn_2")).toBe("run_fork_of_fork");
  });

  it("a conversation with a name of its own reads nothing", () => {
    expect(titleRun({ ...thread, name: "Refund" })).toBeUndefined();
  });
});
