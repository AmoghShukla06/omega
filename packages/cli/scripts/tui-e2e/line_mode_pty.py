#!/usr/bin/env python3
"""Drive `omega chat --classic` (the readline line source) under a real PTY.

Usage: line_mode_pty.py <cli-index.js> <workspace> <home> <steps-json>
Each step is ["send", text] (escape sequences as \\xNN / \\n / \\t are decoded), ["wait", needle, seconds],
["sleep", seconds] or ["exit", seconds] (wait for the child to exit and record its exit status).
Prints a JSON object { "ok": bool, "failedWait": str|null, "exitStatus": int|null, "transcript": str,
"pasteMode": "on"|"off"|null }. Exits 0 when every wait was met.
pasteMode is the last bracketed-paste switch the child wrote, read after SIGTERM ended it.
LINE_PTY_BACKEND names another backend than echo; its model comes from the environment.
LINE_PTY_ARGS (JSON list) replaces the backend and model arguments.
"""
import fcntl, json, os, pty, re, select, struct, sys, termios, time

cli, workspace, home, steps_json = sys.argv[1:5]
steps = json.loads(steps_json)
env = {k: v for k, v in os.environ.items() if k in ("PATH", "LANG")}
env.update(HOME=home, TERM="xterm-256color", OMEGA_PRODUCT_ROOT="/nonexistent-noee", NO_COLOR="1")
env.update(json.loads(os.environ.get("LINE_PTY_ENV", "{}")))
name = os.environ.get("LINE_PTY_BACKEND", "echo")
backend = ["--backend", name] + (["--model", "echo"] if name == "echo" else [])
pid, fd = pty.fork()
if pid == 0:
    os.chdir(workspace)
    extra = json.loads(os.environ.get("LINE_PTY_ARGS", "null")) or backend
    os.execvpe("node", ["node", cli, "chat", "--classic", "--no-onboarding", *extra], env)
fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", 40, 120, 0, 0))
buf = b""

ok = True
failed = None
mark = 0
exit_status = None
for step in steps:
    if step[0] == "sleep":
        time.sleep(step[1])
        continue
    if step[0] == "exit":
        end = time.time() + step[1]
        while time.time() < end and exit_status is None:
            ready, _, _ = select.select([fd], [], [], 0.05)
            if ready:
                try:
                    buf += os.read(fd, 65536)
                except OSError:
                    pass
            done, status = os.waitpid(pid, os.WNOHANG)
            if done == pid:
                exit_status = os.waitstatus_to_exitcode(status)
        if exit_status is None:
            ok = False
            failed = "<exit>"
            break
        continue
    if step[0] == "send":
        mark = len(buf)
        os.write(fd, step[1].encode().decode("unicode_escape").encode("latin1"))
        t_end = time.time() + 0.3
        while time.time() < t_end:
            ready, _, _ = select.select([fd], [], [], 0.05)
            if ready:
                try:
                    buf += os.read(fd, 65536)
                except OSError:
                    break
    else:
        # wait only on output produced since the last send
        start = mark
        end = time.time() + step[2]
        found = False
        while time.time() < end:
            ready, _, _ = select.select([fd], [], [], 0.05)
            if ready:
                try:
                    data = os.read(fd, 65536)
                except OSError:
                    found = step[1].encode() in buf[start:]
                    break
                if not data:
                    found = step[1].encode() in buf[start:]
                    break
                buf += data
            if step[1].encode() in buf[start:]:
                found = True
                break
        if not found:
            ok = False
            failed = step[1]
            break
if exit_status is None:
    try:
        os.kill(pid, 15)
    except ProcessLookupError:
        pass
t_end = time.time() + 10
while time.time() < t_end:
    ready, _, _ = select.select([fd], [], [], 0.2)
    if not ready:
        continue
    try:
        data = os.read(fd, 65536)
    except OSError:
        break
    if not data:
        break
    buf += data
on, off = buf.rfind(b"\x1b[?2004h"), buf.rfind(b"\x1b[?2004l")
paste_mode = None if on == off else "on" if on > off else "off"
text = re.sub(r"\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07", "", buf.decode("utf8", "replace"))
print(json.dumps({"ok": ok, "failedWait": failed, "exitStatus": exit_status, "transcript": text, "pasteMode": paste_mode}))
sys.exit(0 if ok else 1)
