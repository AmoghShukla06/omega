import type { ModelProvider, ModelRequest, ModelResponse, ModelStreamEvent } from "@omega/core";
import { afterEach, describe, expect, it } from "vitest";
import { createWebChatServer, type WebChatServerHandle } from "./web-command.js";
import { createWebStreamText } from "./web-stream-text.js";

type Frame = Record<string, unknown>;

const isCheck = (request: ModelRequest): boolean =>
  request.messages.some(
    (message) => typeof message.content === "string" && message.content.includes("VERDICT:"),
  );

type Answer = {
  readonly words: readonly string[];
  readonly toolCalls?: ModelResponse["toolCalls"];
};

/** A model that streams `answers` in turn; `gate` holds each one after its first word. */
function scriptedModel(
  answers: readonly Answer[],
  gate: Promise<void> = Promise.resolve(),
): ModelProvider & { readonly seen: ModelRequest[] } {
  let next = 0;
  const seen: ModelRequest[] = [];
  return {
    id: "scripted-fixture",
    supports: ["text"],
    seen,
    async generate(): Promise<ModelResponse> {
      return { content: "VERDICT: CORRECT" };
    },
    async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
      if (isCheck(request)) {
        yield { kind: "model.stream.completed", response: { content: "VERDICT: CORRECT" } };
        return;
      }
      seen.push(request);
      const { words, toolCalls } = answers[Math.min(next++, answers.length - 1)]!;
      for (const [index, word] of words.entries()) {
        yield { kind: "model.stream.delta", content: word };
        if (index === 0) await gate;
      }
      yield {
        kind: "model.stream.completed",
        response: { content: words.join(""), ...(toolCalls !== undefined ? { toolCalls } : {}) },
      };
    },
  };
}

function framesOf(text: string): Frame[] {
  return text
    .split("\n\n")
    .filter((block) => block.startsWith("data: "))
    .map((block) => JSON.parse(block.slice(6)) as Frame);
}

/** What a reader of the stream shows once it is over. */
function shownBy(frames: readonly Frame[]): string {
  return frames.reduce(
    (text, frame) =>
      typeof frame.replace === "string"
        ? frame.replace
        : typeof frame.delta === "string"
          ? text + frame.delta
          : text,
    "",
  );
}

describe("omega web: a streamed answer is live", () => {
  let handle: WebChatServerHandle | undefined;
  afterEach(async () => {
    await handle?.close();
    handle = undefined;
  });
  const stream = (message: string): Promise<Response> =>
    fetch(`${handle!.url}/api/chat/stream`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: handle!.cookie },
      body: JSON.stringify({ message, sessionId: "s" }),
    });

  it("sends the first words while the model is still writing", async () => {
    let open!: () => void;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    handle = await createWebChatServer({
      provider: scriptedModel([{ words: ["Paris ", "is ", "the capital."] }], gate),
    });
    const reader = (await stream("What is the capital of France?")).body!.getReader();
    const first = await Promise.race([
      reader.read(),
      new Promise<undefined>((resolve) => setTimeout(resolve, 3_000)),
    ]);
    open();
    expect(first, "nothing arrived before the model finished").toBeDefined();
    let text = new TextDecoder().decode(first!.value);
    expect(framesOf(text)).toEqual([{ delta: "Paris " }]);
    for (let part = await reader.read(); !part.done; part = await reader.read())
      text += new TextDecoder().decode(part.value);
    const frames = framesOf(text);
    expect(shownBy(frames)).toBe("Paris is the capital.");
    expect(frames.at(-1)).toMatchObject({ done: true, reply: "Paris is the capital." });
  });

  it("takes back a draft the runtime withdrew, and keeps it out of the reply and the history", async () => {
    const model = scriptedModel([
      {
        words: ["Probably ", "Lyon."],
        toolCalls: [{ id: "call_1", name: "file_list", arguments: { path: "." } }],
      },
      { words: ["The capital ", "is Paris."] },
    ]);
    handle = await createWebChatServer({ provider: model });
    const frames = framesOf(await (await stream("What is the capital of France?")).text());
    expect(frames).toContainEqual({ delta: "Lyon." });
    expect(frames).toContainEqual({ replace: "" });
    expect(shownBy(frames)).toBe("The capital is Paris.");
    expect(frames.at(-1)).toMatchObject({ done: true, reply: "The capital is Paris." });
    model.seen.length = 0;
    await (await stream("Are you sure?")).text();
    const conversation = model.seen[0]!.messages.filter((entry) => entry.role !== "system").map(
      (entry) => entry.content,
    );
    expect(conversation).toEqual([
      "What is the capital of France?",
      "The capital is Paris.",
      "Are you sure?",
    ]);
  });
});

describe("createWebStreamText", () => {
  const events = (
    steps: readonly (readonly [string, boolean] | "withdraw")[],
    accepted: string,
  ) => {
    const frames: Frame[] = [];
    const text = createWebStreamText((frame) => frames.push({ ...frame }));
    for (const step of steps) {
      if (step === "withdraw")
        text.onEvent(
          {
            kind: "model.stream.retracted",
            metadata: { turn: 1, reason: "verification_not_passed" },
          },
          undefined,
        );
      else text.onEvent({ kind: "model.stream.delta", content: step[0] }, { provisional: step[1] });
    }
    return { reply: text.settle(accepted), frames };
  };

  it("keeps the text sent before the withdrawn draft", () => {
    const { reply, frames } = events(
      [["Looking. ", false], ["Wrong", true], "withdraw", ["Right", true]],
      "Right",
    );
    expect(reply).toBe("Looking. Right");
    expect(shownBy(frames)).toBe("Looking. Right");
  });

  it("sends an accepted answer that never streamed, or that differs from what did", () => {
    expect(events([], "All of it")).toEqual({
      reply: "All of it",
      frames: [{ delta: "All of it" }],
    });
    expect(events([["Draft", true], "withdraw"], "Accepted")).toEqual({
      reply: "Accepted",
      frames: [{ delta: "Draft" }, { replace: "" }, { delta: "Accepted" }],
    });
    expect(events([["Draft", false]], "Accepted")).toEqual({
      reply: "Accepted",
      frames: [{ delta: "Draft" }, { replace: "Accepted" }],
    });
  });
});
