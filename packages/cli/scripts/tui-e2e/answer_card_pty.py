#!/usr/bin/env python3
"""Two approval cards on the CLI's shared answer reader, in a real pseudo-terminal.

usage: answer_card_pty.py <reader.js> <case>

A Node child asks card 1, then card 2, with the built reader; each card must be on screen before it is answered. The
child says on a pipe when a card's render has begun, so a case can send input before the card's first byte. Prints one
JSON line: {"answers": [{"line", "ending"}, ...], "typed": <card 2 was still open for the typed answer>}.
"""
import json, os, pty, select, sys, time, tty

reader, case = sys.argv[1], sys.argv[2]
CHILD = """
import { writeSync } from "node:fs";
import { pathToFileURL } from "node:url";
const [reader, side] = [process.argv[1], Number(process.argv[2])];
const { codeWorkerAnswerReader } = await import(pathToFileURL(reader).href);
const answers = [];
const busy = (ms) => { const until = performance.now() + ms; while (performance.now() < until) { /* hold the event loop */ } };
const input = codeWorkerAnswerReader(process.stdin);
for (const card of [1, 2]) {
  answers.push(await input.read(process.stdout, () => {
    writeSync(side, `render ${card}\\n`);
    busy(10);
    process.stdout.write(`CARD ${card} > `);
  }, 20_000, undefined, "card"));
}
input.close();
writeSync(side, `${JSON.stringify(answers)}\\n`);
"""
PASTES = {
    "paste-answers": b"o\r" * 6_144,
    "paste-text": b"a line of ordinary text\r" * 940,
    "paste-crlf": b"o\r\no\r\n",
}
side_read, side_write = os.pipe()
os.set_inheritable(side_write, True)
pid, terminal = pty.fork()
if pid == 0:
    os.execvp("node", ["node", "--input-type=module", "-e", CHILD, reader, str(side_write)])
os.close(side_write)
tty.setraw(terminal)

screen, side = b"", b""


def pump(until, seconds):
    """Read the screen and the pipe until `until()` holds."""
    global screen, side
    end = time.monotonic() + seconds
    while not until() and time.monotonic() < end:
        for fd in select.select([terminal, side_read], [], [], 0.002)[0]:
            try:
                data = os.read(fd, 65_536)
            except OSError:
                data = b""
            if fd == terminal:
                screen += data
            else:
                side += data
    return until()


def send(data):
    """Write everything, reading the screen meanwhile so neither side blocks."""
    os.set_blocking(terminal, False)
    while data:
        try:
            data = data[os.write(terminal, data[:4_096]):]
        except BlockingIOError:
            pump(lambda: False, 0.001)
    os.set_blocking(terminal, True)


assert pump(lambda: b"CARD 1 > " in screen, 30), "card 1 was not shown"
pump(lambda: False, 0.4)
if case == "before-first-byte":
    send(b"d\r")
    assert pump(lambda: b"render 2" in side, 10), "card 2 was not reached"
    send(b"o\r")
elif case == "typed":
    send(b"o\r\n")
else:
    send(PASTES[case])
assert pump(lambda: b"CARD 2 > " in screen, 10), "card 2 was not shown"
pump(lambda: False, 0.6)
still_open = b"[" not in side
if still_open:
    send(b"typed\r")
assert pump(lambda: b"]\n" in side, 10), "card 2 was not answered"
os.waitpid(pid, 0)
print(json.dumps({"answers": json.loads(side[side.index(b"["):]), "typed": still_open}))
