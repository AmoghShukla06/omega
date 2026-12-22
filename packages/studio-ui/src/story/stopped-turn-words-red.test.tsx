// one wording for a turn a stop ended, in Studio and in the Slack reply. Slack's reply says "This request was
// stopped before it finished."; Studio says "Stopped before it finished." where a sentence is shown and "Stopped" where a
// one-word status is (the turn's status chip, the run line, thread rows, home rows, Chat, the Runs filter, steps, calls and
// subagents). The turn's cancelled note keeps Studio's "Cancelled after N steps." (and "Cancelled." before the view loads).
// Studio cannot tell a deployment's emergency stop from a person's own Stop (neither carries a cancellation reason), so
// every cancelled turn reads this way. The run status value stays "cancelled". Unit assertions on the word
// tables and sentences, and on the Slack reply's source text; not browser, Slack or live-server evidence.
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { TOOL_STATUS_WORDS } from "../calls/call-words.js";
import { threadLook } from "../home/home-model.js";
import { withdrawnWords } from "../interrupts/DecisionCard.js";
import { NODE_STATUS_LOOK, runStatusLook } from "../run/status.js";
import { RunsFilters } from "../runs/runs-frame.js";
import { SUBAGENT_STATUS_WORDS } from "../subagents/subagent-rows.js";
import { runLine } from "./run-line.js";
import { cancelledNote } from "./TurnView.js";

const PHRASE = "Stopped before it finished";
const here = dirname(fileURLToPath(import.meta.url));
const source = (path: string) => readFileSync(resolve(here, path), "utf8");

describe("a stopped turn reads the same in Studio and Slack", () => {
  it("the Slack reply to a stopped run says it was stopped before it finished", () => {
    const channel = source("../../../agent-server/src/serve/mounts/channel-send.ts");
    const reply = /cancelled: "([^"]*)"/.exec(channel)?.[1];
    expect(reply).toBe(
      "This request was stopped before it finished. Send your message again the same way to run it.",
    );
    expect(reply!.toLowerCase()).toContain(PHRASE.toLowerCase());
  });

  it("a stopped turn's note keeps Studio's Cancelled words with the steps it finished (the Studio owner's ruling for next-core-10)", () => {
    expect(cancelledNote(0)).toBe("Cancelled before a step finished.");
    expect(cancelledNote(1)).toBe("Cancelled after 1 step.");
    expect(cancelledNote(3)).toBe("Cancelled after 3 steps.");
  });

  it("a one-word status says Stopped: the status chip, thread and home rows, Chat, steps and the run line", () => {
    expect(runStatusLook("cancelled").word).toBe("Stopped");
    expect(NODE_STATUS_LOOK.cancelled.word).toBe("Stopped");
    expect(threadLook({ status: "idle", lastRunStatus: "cancelled" })?.word).toBe("Stopped");
    expect(runLine({ status: "cancelled", totals: undefined }).word).toBe("Stopped");
    expect(TOOL_STATUS_WORDS.cancelled).toBe("Stopped");
    expect(SUBAGENT_STATUS_WORDS.cancelled).toBe("Stopped");
  });

  it("the Runs filter names the stopped runs Stopped and keeps the cancelled status value", () => {
    const html = renderToStaticMarkup(<RunsFilters status="" project="" />);
    expect(html).toContain('<option value="cancelled">Stopped</option>');
    expect(html).not.toContain("Cancelled");
  });

  it("a decision a stopped turn withdrew says the turn was stopped before it finished", () => {
    expect(withdrawnWords("2026-11-19T12:00:00.000Z", "cancelled", false)).toMatch(
      /^Nothing to decide: this turn was stopped before it finished, at /,
    );
  });

  it("the step view, the emergency stop's confirm and its notes name the same phrase, with no Cancelled", () => {
    expect(source("../inspector/StepView.tsx")).toContain(`${PHRASE}.`);
    const stop = source("../app/StopControls.tsx");
    expect(stop).toContain(`each shows ${PHRASE}, and a channel reply says the same.`);
    expect(stop).not.toMatch(/Cancelled|cancelled\./);
  });
});
