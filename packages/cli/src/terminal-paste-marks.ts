import { writeSync } from "node:fs";
import { isatty } from "node:tty";
/**
 * Bracketed paste for the terminal the approval cards use: while it is on, the terminal puts a mark before and after
 * pasted text, so a card can tell a paste from typing however slowly it arrives. A terminal without it ignores the
 * request. It is turned off again however the process ends, except by a kill it cannot see.
 */
const PASTE_MARKS_ON = "\u001b[?2004h";
const PASTE_MARKS_OFF = "\u001b[?2004l";
/** Not SIGHUP: the terminal is gone then, and a listener would undo `nohup`. */
const FATAL_SIGNALS = ["SIGINT", "SIGTERM"] as const;
/** How many holders each terminal has, by its file descriptor. */
const holders = new Map<number, number>();
/** Written to the terminal itself, so an exiting process has sent it. */
function send(fd: number, sequence: string): void {
  try {
    writeSync(fd, sequence);
  } catch {
    // The terminal is gone.
  }
}
const allOff = (): void => {
  for (const fd of holders.keys()) send(fd, PASTE_MARKS_OFF);
};
/** With no other listener the signal ends the process without an `exit` event: restore the terminal, then let it. */
const onFatalSignal = (signal: NodeJS.Signals): void => {
  if (process.listenerCount(signal) > 1) return;
  allOff();
  if (process.stdin.isTTY) process.stdin.setRawMode(false);
  process.removeListener(signal, onFatalSignal);
  process.kill(process.pid, signal);
};
/** Asks the terminal behind `output` to mark pastes until the returned function is called. Nothing for another stream. */
export function holdPasteMarks(output: object): () => void {
  const fd = (output as { readonly fd?: unknown }).fd;
  if (typeof fd !== "number" || !isatty(fd)) return () => undefined;
  if (holders.size === 0) {
    process.on("exit", allOff);
    for (const signal of FATAL_SIGNALS) process.on(signal, onFatalSignal);
  }
  if (!holders.has(fd)) send(fd, PASTE_MARKS_ON);
  holders.set(fd, (holders.get(fd) ?? 0) + 1);
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    const left = holders.get(fd)! - 1;
    if (left > 0) {
      holders.set(fd, left);
      return;
    }
    send(fd, PASTE_MARKS_OFF);
    holders.delete(fd);
    if (holders.size > 0) return;
    process.removeListener("exit", allOff);
    for (const signal of FATAL_SIGNALS) process.removeListener(signal, onFatalSignal);
  };
}
