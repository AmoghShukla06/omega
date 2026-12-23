import { describe, expect, it } from "vitest";
import {
  createDelegatedWorkMailboxWorkerEventStreamParser,
  delegatedWorkInteractiveTurnDefaultIntent,
  delegatedWorkMailboxWorkerEventLinePayload
} from "./delegated-work-mailbox-events.js";

describe("delegated-work mailbox worker event parser", () => {
  it("extracts prefixed event payloads without matching command-like text", () => {
    expect(delegatedWorkMailboxWorkerEventLinePayload("  OMEGA_TURN: {\"kind\":\"progress\"}", ["OMEGA_TURN"])).toEqual({
      prefix: "OMEGA_TURN",
      payload: "{\"kind\":\"progress\"}"
    });
    expect(delegatedWorkMailboxWorkerEventLinePayload("OMEGA_TURNED {\"kind\":\"progress\"}", ["OMEGA_TURN"])).toBeUndefined();
  });

  it("parses streamed worker question events across chunks", async () => {
    const delivered: string[] = [];
    const parser = createDelegatedWorkMailboxWorkerEventStreamParser([], async (event) => {
      delivered.push(`${event.kind}:${String(event.content)}`);
    });

    await parser.onChunk("stdout", "noise\nOMEGA_TURN: {\"kind\":\"question\",\"content\":\"Need API key?\",\"contextRefs\":\"ctx-a,ctx-b\"");
    await parser.onChunk("stdout", ",\"metadata\":{\"lane\":\"review\"}}\n");
    await parser.close();

    expect(delivered).toEqual(["question:Need API key?"]);
    expect(parser.errors).toEqual([]);
    expect(parser.events).toHaveLength(1);
    expect(parser.events[0]).toMatchObject({
      kind: "question",
      content: "Need API key?",
      contextRefs: ["ctx-a", "ctx-b"],
      source: "stdout",
      lineNumber: 2,
      index: 1,
      prefix: "OMEGA_TURN"
    });
    expect(parser.events[0]?.metadata).toMatchObject({
      lane: "review",
      workerEmitted: true,
      workerEventProtocol: "omega-worker-event-line/v0"
    });
  });

  it("maps interactive turn kinds to default mailbox intents", () => {
    expect(delegatedWorkInteractiveTurnDefaultIntent("question")).toBe("request");
    expect(delegatedWorkInteractiveTurnDefaultIntent("result")).toBe("response");
    expect(delegatedWorkInteractiveTurnDefaultIntent("review")).toBe("approval");
  });

  it("reads every chunk at once and waits for a slow delivery when it closes", async () => {
    const delivered: string[] = [];
    const parser = createDelegatedWorkMailboxWorkerEventStreamParser([], async (event) => {
      await new Promise((resolve) => setTimeout(resolve, 150));
      delivered.push(String(event.content));
    });
    void parser.onChunk("stdout", "OMEGA_TURN {\"kind\":\"progress\",\"content\":\"one\"}\nOMEGA_TURN {\"kind\":\"result\",");
    void parser.onChunk("stdout", "\"content\":\"two\"}\r\n");
    void parser.onChunk("stderr", "OMEGA_TURN {\"kind\":\"result\",\"content\":\"three\"}");
    expect(parser.events.map((event) => event.content)).toEqual(["one", "two"]);
    await parser.close();
    expect(delivered).toEqual(["one", "two", "three"]);
    expect(parser.errors).toEqual([]);
    expect(parser.undelivered).toEqual([]);
    expect(parser.gaveUp).toBe(false);
  });

  it("gives up on what is still waiting at the limit, says which events, and stops the delivery under way", async () => {
    const started: string[] = [];
    let stopped: AbortSignal | undefined;
    const parser = createDelegatedWorkMailboxWorkerEventStreamParser([], async (event, signal) => {
      started.push(String(event.content));
      if (event.content === "one") return;
      stopped = signal;
      await new Promise((_resolve, reject) => { signal.addEventListener("abort", () => { reject(signal.reason); }); });
    }, 100);
    const line = (content: string) => `OMEGA_TURN {"kind":"progress","content":"${content}"}\n`;
    void parser.onChunk("stdout", line("one") + line("two") + line("three"));
    const startedAt = Date.now();
    await parser.close();
    expect(Date.now() - startedAt).toBeLessThan(2_000);
    expect(parser.gaveUp).toBe(true);
    expect(parser.undelivered).toEqual(parser.errors);
    expect(parser.errors.map((error) => [error.lineNumber, error.reason])).toEqual([
      [2, "worker event not confirmed: no answer for 0.1 s, so it may or may not have arrived"],
      [3, "worker event not sent: the one before it had no answer for 0.1 s"]
    ]);
    expect(stopped?.aborted).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(started).toEqual(["one", "two"]); // the third is never sent late, into whatever the command does next
    expect(parser.errors).toHaveLength(2);
  });

  it("counts a failed delivery as undelivered, but not one that was confirmed before a later step failed", async () => {
    const parser = createDelegatedWorkMailboxWorkerEventStreamParser([], async (event, _signal, reached) => {
      if (event.kind === "question") reached("stored");
      if (event.content !== "fine") throw new Error("refused");
    });
    void parser.onChunk("stdout", ["question", "progress", "result"].map((kind, i) =>
      `OMEGA_TURN ${JSON.stringify({ kind, content: i === 1 ? "fine" : "bad" })}\n`).join(""));
    await parser.close();
    expect(parser.errors.map((error) => error.lineNumber)).toEqual([1, 3]);
    expect(parser.undelivered).toEqual([
      { source: "stdout", lineNumber: 3, linePreview: expect.any(String), reason: "worker event delivery failed: refused" }
    ]);
    expect(parser.unfinishedAnswers).toEqual([
      { source: "stdout", lineNumber: 1, linePreview: expect.any(String), reason: "worker event delivered, but answering it failed: refused" }
    ]);
    expect(parser.gaveUp).toBe(false);
  });

  it("keeps waiting while deliveries finish, also past the limit in total, and stops on silence after a confirmed one", async () => {
    const parser = createDelegatedWorkMailboxWorkerEventStreamParser([], async (event, _signal, reached) => {
      await new Promise((resolve) => setTimeout(resolve, 150));
      reached("stored");
      if (event.kind === "question") await new Promise(() => {});
    }, 600);
    const line = (kind: string) => `OMEGA_TURN {"kind":"${kind}","content":"x"}\n`;
    void parser.onChunk("stdout", line("progress").repeat(8) + line("question"));
    await parser.close();
    expect(parser.gaveUp).toBe(true);
    expect(parser.undelivered).toEqual([]);
    expect(parser.errors.map((error) => [error.lineNumber, error.reason])).toEqual([
      [9, "worker event delivered, but getting an answer to it had not finished after 0.6 s"]
    ]);
    expect(parser.unfinishedAnswers).toEqual(parser.errors);
  });

  it("gives a step its own time, also one that began before the worker ended, and only that step", async () => {
    const parser = createDelegatedWorkMailboxWorkerEventStreamParser([], async (event, _signal, reached) => {
      if (event.kind !== "question") return;
      reached("stored", 60_000);
      await new Promise((resolve) => setTimeout(resolve, 700));
      reached("answering");
      if (event.content === "silent") await new Promise(() => {});
      reached("stored");
    }, 300);
    const line = (kind: string, content: string) => `OMEGA_TURN {"kind":"${kind}","content":"${content}"}\n`;
    void parser.onChunk("stdout", line("question", "answered") + line("question", "silent") + line("result", "x"));
    await new Promise((resolve) => setTimeout(resolve, 50));
    const startedAt = Date.now();
    await parser.close();
    expect(Date.now() - startedAt).toBeLessThan(10_000);
    expect(parser.errors.map((error) => [error.lineNumber, error.reason])).toEqual([
      [2, "worker event delivered, but the answer to it is not confirmed: no answer for 0.3 s"],
      [3, "worker event not sent: the one before it had no answer for 0.3 s"]
    ]);
    expect(parser.undelivered.map((error) => error.lineNumber)).toEqual([3]);
    expect(parser.undeliveredAnswers.map((error) => error.lineNumber)).toEqual([2]);
  });

  it("says once that a step without a time limit is still going, and nothing about steps that end in time", async () => {
    const said: number[] = [];
    const parser = createDelegatedWorkMailboxWorkerEventStreamParser([], async (event, _signal, reached) => {
      reached("stored", Number.POSITIVE_INFINITY);
      await new Promise((resolve) => setTimeout(resolve, event.content === "slow" ? 700 : 20));
      reached("answering");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }, 200, (seconds) => { said.push(seconds); });
    const line = (content: string) => `OMEGA_TURN {"kind":"question","content":"${content}"}\n`;
    await parser.onChunk("stdout", line("fast") + line("slow") + line("fast")); // the worker still runs: nothing closes the parser
    expect(said).toEqual([0.2]);
    await parser.close();
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(said).toEqual([0.2]);
    expect(parser.errors).toEqual([]);
  });

  it("does not say that a server gave no answer when it was the answer that took too long", async () => {
    const parser = createDelegatedWorkMailboxWorkerEventStreamParser([], async (_event, _signal, reached) => {
      reached("stored", 100);
      await new Promise(() => {});
    }, 100);
    void parser.onChunk("stdout", ["question", "result"].map((kind) => `OMEGA_TURN {"kind":"${kind}","content":"x"}\n`).join(""));
    await parser.close();
    expect(parser.errors.map((error) => error.reason)).toEqual([
      "worker event delivered, but getting an answer to it had not finished after 0.2 s",
      "worker event not sent: getting an answer to the one before it had not finished after 0.2 s"
    ]);
  });
});
