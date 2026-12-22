#!/usr/bin/env python3
"""Two approval cards on the CLI's shared answer reader, in a real pseudo-terminal.

usage: answer_card_pty.py <reader.js> <case>

A Node child asks card 1, then card 2, with the built reader; each card must be on screen before it is answered. The
child says on a pipe when a card's render has begun, so a case can send input before the card's first byte. Prints one
JSON line: {"answers": [{"line", "ending"}, ...], "typed": <card 2 was still open for the typed answer>, "marks":
<whether paste marks were left on or off>}. The case "sigterm" ends the child at card 1 instead, and says how it ended
and whether the terminal is back in line mode.
"""
import json, os, pty, select, signal, sys, termios, time, tty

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
if case != "sigterm":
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


def marks():
    """Whether the terminal was last asked to mark pastes."""
    return "on" if screen.rfind(b"\x1b[?2004h") > screen.rfind(b"\x1b[?2004l") else "off"
assert pump(lambda: b"CARD 1 > " in screen, 30), "card 1 was not shown"
pump(lambda: False, 0.4)
if case == "before-first-byte":
    send(b"d\r")
    assert pump(lambda: b"render 2" in side, 10), "card 2 was not reached"
    send(b"o\r")
elif case == "typed":
    send(b"o\r\n")
elif case == "slow-marked-paste":
    # What a terminal sends for a paste once it was asked for marks; a slow line cuts the first mark in two.
    assert marks() == "on", "the card did not ask for paste marks"
    for part in [b"\x1b[20", b"0~o\r", b"o\r", b"o\r", b"o\r\x1b[201~"]:
        send(part)
        pump(lambda: False, 0.05 if part == b"\x1b[20" else 0.4)
    send(b"first\r")
elif case == "begun-early":
    send(b"d\r")
    assert pump(lambda: b"render 2" in side, 10), "card 2 was not reached"
    send(b"g")
    assert pump(lambda: b"CARD 2 > " in screen, 10), "card 2 was not shown"
    pump(lambda: False, 0.5)
    send(b"o\r")
elif case == "long-line":
    send(b"x" * 50_000)
    pump(lambda: False, 0.3)
    send(b"\r")
    assert pump(lambda: b"not taken as an answer" in screen, 5), "the long line held up the card"
    pump(lambda: False, 0.4)
    send(b"first\r")
elif case == "sigterm":
    assert marks() == "on", "the card did not ask for paste marks"
    os.kill(pid, signal.SIGTERM)
    pump(lambda: marks() == "off", 5)
    status = os.waitpid(pid, 0)[1]
    print(json.dumps({"marks": marks(), "signal": os.WTERMSIG(status), "line mode": bool(termios.tcgetattr(terminal)[3] & termios.ICANON)}))
    sys.exit()
else:
    send(PASTES[case])
assert pump(lambda: b"CARD 2 > " in screen, 10), "card 2 was not shown"
pump(lambda: False, 0.6)
still_open = b"[" not in side
if still_open:
    send(b"typed\r")
assert pump(lambda: b"]\n" in side, 10), "card 2 was not answered"
pump(lambda: marks() == "off", 2)
os.waitpid(pid, 0)
print(json.dumps({"answers": json.loads(side[side.index(b"["):]), "typed": still_open, "marks": marks()}))
