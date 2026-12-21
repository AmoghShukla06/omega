import { describe, expect, it } from "vitest";
import {
  createAskUserController,
  askUserForm,
  createAskUserTool,
  type AskUserRequest,
} from "./ask-user.js";

const request: AskUserRequest = {
  id: "question-1",
  question: "Which database should we use?",
  options: [
    { label: "SQLite", value: "sqlite" },
    { label: "Postgres", value: "postgres" },
  ],
  multiSelect: false,
  allowFreeText: true,
};

describe("ask_user", () => {
  it("turns choices into the existing native form contract", () => {
    expect(askUserForm(request)).toMatchObject({
      id: "question-1",
      source: "ask_user",
      message: "Which database should we use?",
      fields: [
        { name: "answer", kind: "enum", required: true },
        { name: "free_text", kind: "string", required: false },
      ],
    });
  });

  it("returns no_user_present without opening a pending request when headless", async () => {
    const tool = createAskUserTool();
    const result = await tool.execute({ question: "Continue?" }, {
      signal: new AbortController().signal,
    } as never);
    expect(result).toMatchObject({ ok: false, reason: "no_user_present" });
  });

  it("resolves the same request when the form answer arrives", async () => {
    const controller = createAskUserController();
    const seen: string[] = [];
    controller.onAskUser((form) => seen.push(form.id));
    const pending = controller.requestAskUser(request);
    await Promise.resolve();
    expect(seen).toEqual(["question-1"]);
    controller.resolveAskUser("question-1", { action: "accept", content: { answer: "postgres" } });
    await expect(pending).resolves.toEqual({ ok: true, answer: "postgres" });
    expect(controller.pendingAskUsers()).toEqual([]);
  });

  it("cancels a blocked request when its turn is aborted", async () => {
    const controller = createAskUserController();
    controller.onAskUser(() => undefined);
    const abort = new AbortController();
    const pending = controller.requestAskUser(request, abort.signal);
    abort.abort();
    await expect(pending).resolves.toEqual({ ok: false, reason: "canceled" });
  });

  it("supports checkbox answers", async () => {
    const controller = createAskUserController();
    controller.onAskUser(() => undefined);
    const multi = { ...request, multiSelect: true };
    const pending = controller.requestAskUser(multi);
    controller.resolveAskUser("question-1", {
      action: "accept",
      content: { option_0: true, option_1: false, free_text: "DuckDB" },
    });
    await expect(pending).resolves.toEqual({ ok: true, answers: ["sqlite", "DuckDB"] });
  });
});
