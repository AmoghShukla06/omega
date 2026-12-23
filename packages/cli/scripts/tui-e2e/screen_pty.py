#!/usr/bin/env python3
"""Drive the full-screen chat TUI under a real PTY and return every byte it wrote.

Usage: screen_pty.py <spec-json>

The spec is one JSON object:
  argv     the command to run (argv[0] is looked up on the spec's PATH)
  cwd      its working directory
  env      its whole environment (nothing is inherited from this process)
  cols     terminal width; rows terminal height
  steps    a list, run in order:
             ["send", text]            write text to the terminal (\\xNN, \\r, \\t escapes are decoded)
             ["wait", needle, seconds] wait until needle appears in the output, ANSI sequences removed,
                                       after the end of the previous wait's match
             ["sleep", seconds]        keep reading for that long
             ["quiet", seconds, max]   read until the output has been quiet that long (at most max)
             ["resize", cols, rows]    change the terminal's size (the program gets SIGWINCH)
             ["mark"]                  record the current byte offset

Prints {"ok", "failedWait", "marks", "raw"}: marks holds one byte offset of the raw output per wait
(the moment it matched) and per mark step, in step order, and raw is every byte the program wrote,
base64. The caller replays raw in a terminal emulator of the same size to read the screen. The child
is sent SIGTERM at the end (SIGKILL 3 s later if it is still running).
"""
import base64
import fcntl
import json
import os
import pty
import re
import select
import signal
import struct
import sys
import termios
import time

ANSI = re.compile(rb"\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()][0-9A-Za-z]|\x1b[=>78DEHMNOZc]")

spec = json.loads(sys.argv[1])
pid, fd = pty.fork()
if pid == 0:
    os.chdir(spec["cwd"])
    os.execvpe(spec["argv"][0], spec["argv"], spec["env"])
fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", spec["rows"], spec["cols"], 0, 0))

buf = bytearray()
last_output = time.time()


def pump(seconds):
    """Read whatever arrives within `seconds`; False once the child closed the terminal."""
    global last_output
    ready, _, _ = select.select([fd], [], [], seconds)
    if not ready:
        return True
    try:
        data = os.read(fd, 65536)
    except OSError:
        return False
    if not data:
        return False
    buf.extend(data)
    last_output = time.time()
    return True


def match_end(needle, start):
    """The raw offset just past the first match of needle at or after start (ANSI removed), else None."""
    at = buf.find(needle, start)
    if at >= 0:
        return at + len(needle)
    if needle not in ANSI.sub(b"", bytes(buf[start:])):
        return None
    # The match spans escape sequences: the shortest raw prefix whose plain text holds it, to 64 bytes.
    stop = start + len(needle)
    while needle not in ANSI.sub(b"", bytes(buf[start:stop])):
        stop = min(stop + 64, len(buf))
    return stop


ok = True
failed = None
marks = []
search_from = 0
alive = True
for step in spec["steps"]:
    kind = step[0]
    if kind == "send":
        os.write(fd, step[1].encode().decode("unicode_escape").encode("latin1"))
        end = time.time() + 0.2
        while alive and time.time() < end:
            alive = pump(0.05)
    elif kind == "sleep":
        end = time.time() + step[1]
        while alive and time.time() < end:
            alive = pump(0.05)
    elif kind == "quiet":
        end = time.time() + step[2]
        while alive and time.time() < end and time.time() - last_output < step[1]:
            alive = pump(0.05)
    elif kind == "resize":
        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", step[2], step[1], 0, 0))
        last_output = time.time()
    elif kind == "mark":
        marks.append(len(buf))
    elif kind == "wait":
        needle = step[1].encode()
        end = time.time() + step[2]
        found = None
        while True:
            found = match_end(needle, search_from)
            if found is not None:
                break
            if not alive or time.time() >= end:
                break
            alive = pump(0.05)
        if found is None:
            ok = False
            failed = step[1]
            break
        marks.append(found)
        search_from = found

try:
    os.kill(pid, signal.SIGTERM)
except ProcessLookupError:
    pass
end = time.time() + 3
while alive and time.time() < end:
    alive = pump(0.05)
try:
    if os.waitpid(pid, os.WNOHANG) == (0, 0):
        os.kill(pid, signal.SIGKILL)
        os.waitpid(pid, 0)
except (ChildProcessError, ProcessLookupError):
    pass
print(json.dumps({"ok": ok, "failedWait": failed, "marks": marks, "raw": base64.b64encode(bytes(buf)).decode()}))
sys.exit(0 if ok else 1)
