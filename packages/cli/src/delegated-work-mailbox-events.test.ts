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
    expect(parser.undelivered).toBe(0);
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
    expect(parser.undelivered).toBe(2);
    expect(parser.errors.map((error) => [error.lineNumber, error.reason])).toEqual([
      [2, "worker event not delivered: still waiting 0.1 s after the worker ended"],
      [3, "worker event not delivered: still waiting 0.1 s after the worker ended"]
    ]);
    expect(stopped?.aborted).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(started).toEqual(["one", "two"]); // the third is never sent late, into whatever the command does next
    expect(parser.errors).toHaveLength(2);
  });
});
