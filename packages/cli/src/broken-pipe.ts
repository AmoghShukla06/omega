import { closedTerminalEndsProcess } from "./closed-terminal.js";

/** Streams that should end quietly when their reader disappears. */
export interface ErrorEventStream {
  readonly isTTY?: boolean;
  on(event: "error", listener: (error: NodeJS.ErrnoException) => void): unknown;
}

/** A closed pipe (EPIPE) or a gone terminal (EIO): the reader went away; nothing is wrong with the command. */
export function isReaderGone(error: NodeJS.ErrnoException): boolean {
  return error.code === "EPIPE" || error.code === "EIO";
}

/**
 * Avoid turning a closed terminal or pipe into an uncaught exception. Other stream errors are
 * deliberately re-thrown so they keep their normal crash and telemetry path. A program that finishes a shutdown of its
 * own when its terminal is gone (the full-screen chat) comes first: a plain exit here would cut that shutdown short.
 */
export function installBrokenPipeHandlers(
  streams: readonly ErrorEventStream[],
  exit: (code: number) => void = (code) => process.exit(code),
): void {
  const handleError = (stream: ErrorEventStream, error: NodeJS.ErrnoException): void => {
    if (closedTerminalEndsProcess(stream, error)) return;
    if (!isReaderGone(error)) {
      throw error;
    }
    exit(typeof process.exitCode === "number" ? process.exitCode : 0);
  };

  for (const stream of streams) {
    stream.on("error", (error) => handleError(stream, error));
  }
}
