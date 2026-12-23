import type { ModelStreamEvent } from "@omega/core";

/** Where a stream event comes from: a run, its model turn and, for a nested agent, its namespace. */
export interface TurnTextSource {
  readonly runId?: string;
  readonly turn?: number;
  readonly ns?: readonly string[];
}

/** One model call. It is only ever compared by identity. */
interface ModelCall {
  readonly turn: number | undefined;
  completed: boolean;
}

interface CallText {
  readonly call: ModelCall;
  text: string;
}

/**
 * The text of one chat turn, kept per model call: `model.stream.retracted` withdraws the call it
 * comes from, never the text of an earlier call whose tools ran.
 *
 * The call is told by its run, turn and namespace, not by `model.stream.started` alone: a call
 * whose text was held back is withdrawn without any earlier event.
 */
export class ChatTurnText {
  private readonly current = new Map<string, ModelCall>();
  private streamedText: CallText[] = [];
  private completedText: CallText[] = [];
  private answerText = "";

  /** Streamed text the run did not withdraw. */
  get streamed(): string {
    return this.streamedText.map((entry) => entry.text).join("");
  }

  /** The last completed reply with text that the run did not withdraw. */
  get completed(): string {
    return this.completedText.at(-1)?.text ?? "";
  }

  /**
   * The last reply completed after the last withdrawal. Empty when none followed: the reply of a
   * finished turn is then only in the run's output, and an earlier reply must not stand in for it.
   */
  get answer(): string {
    return this.answerText;
  }

  clear(): void {
    this.current.clear();
    this.streamedText = [];
    this.completedText = [];
    this.answerText = "";
  }

  /** Follow the call an event belongs to. `text` is the event's own text, already flattened. */
  observe(event: ModelStreamEvent, text: string, source: TurnTextSource = {}): void {
    const call = this.callOf(event, source);
    if (event.kind === "model.stream.retracted") {
      this.streamedText = this.streamedText.filter((entry) => entry.call !== call);
      this.completedText = this.completedText.filter((entry) => entry.call !== call);
      this.answerText = "";
    } else if (event.kind === "model.stream.delta" && text.length > 0) {
      const last = this.streamedText.at(-1);
      if (last?.call === call) last.text += text;
      else this.streamedText.push({ call, text });
    } else if (event.kind === "model.stream.completed") {
      call.completed = true;
      if (text.length > 0) {
        this.completedText.push({ call, text });
        this.answerText = text;
      }
    }
  }

  private callOf(event: ModelStreamEvent, source: TurnTextSource): ModelCall {
    const key = JSON.stringify([source.runId ?? "", source.ns ?? []]);
    const known = this.current.get(key);
    // A nested agent started twice repeats its namespace and turn numbers, so a start after a
    // completed reply is a new call too.
    const starts = event.kind === "model.stream.started" && known?.completed === true;
    if (known !== undefined && known.turn === source.turn && !starts) return known;
    const call: ModelCall = { turn: source.turn, completed: false };
    this.current.set(key, call);
    return call;
  }
}
