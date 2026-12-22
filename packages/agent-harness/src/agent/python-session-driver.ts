export const PYTHON_SESSION_PROTOCOL = "omega-python-session/v1";
export const PYTHON_SESSION_DRIVER_SOURCE: string = String.raw`
import codecs, json, os, queue, select, signal, socket, struct, subprocess, sys, threading, time, uuid
PROTOCOL = "omega-python-session/v1"
MAX_FRAME = 262144; MAX_OUTPUT_BYTES = 32768
# Reserve a per-job byte share and cap ALL records, including exited but undrained jobs.
MAX_JOBS = 64; MAX_RETAINED_BYTES = 2097152
LIMITS = json.loads(os.environ.get("OMEGA_PYTHON_SESSION_LIMITS", "{}"))
MAX_OUTPUT_BYTES = max(1, min(MAX_FRAME // 8, MAX_RETAINED_BYTES // MAX_JOBS, int(LIMITS.get("maxOutputBytes", MAX_OUTPUT_BYTES))))
def error(code, message=""): return {"ok": False, "error": {"code": code, "message": str(message)[:1024]}}
def cell_timeout(request, limits=LIMITS): return max(1, int(request.get("timeoutMs", limits.get("cellTimeoutMs", 120000)))) / 1000
def exact(fd, size, deadline):
    data = bytearray()
    while len(data) < size:
        if not select.select([fd], [], [], max(0, deadline - time.monotonic()))[0]: raise TimeoutError("frame deadline")
        if not (chunk := os.read(fd, size - len(data))): raise EOFError("session pipe closed")
        data.extend(chunk)
    return bytes(data)
def receive(fd, deadline):
    size = struct.unpack(">I", exact(fd, 4, deadline))[0]
    if size > MAX_FRAME: raise ValueError("frame too large")
    if not isinstance(value := json.loads(exact(fd, size, deadline)), dict): raise ValueError("expected JSON object")
    return value
def send(fd, value, deadline=None):
    deadline = deadline or time.monotonic() + 5; data = json.dumps(value, ensure_ascii=True).encode("utf-8")
    if len(data) > MAX_FRAME: raise ValueError("frame too large")
    data = struct.pack(">I", len(data)) + data
    while data:
        if not select.select([], [fd], [], max(0, deadline - time.monotonic()))[1]: raise TimeoutError("frame deadline")
        data = data[os.write(fd, data[:4096]):]
def terminate(process):
    try: os.killpg(process.pid, signal.SIGKILL)
    except ProcessLookupError: pass
    process.wait()  # Reap the leader even when descendants held its output pipe open.
def page(job, offset, limit):
    drained = job["drained"]
    with open(job["path"], "rb") as output:
        output.seek(offset); data = output.read(limit + 3); end = os.fstat(output.fileno()).st_size
    if offset > end or (data and 128 <= data[0] < 192): return error("invalid_offset")
    decoder = codecs.getincrementaldecoder("utf-8")()
    try: text = decoder.decode(data[:limit], final=drained and len(data) <= limit)
    except UnicodeDecodeError as exc: return error("invalid_utf8_output", exc)
    size = len(text.encode("utf-8"))
    if data and not size and len(data) > limit: return error("page_limit_too_small", "UTF-8 character needs a larger limit (up to 4)")
    return {"ok": True, "text": text, "nextOffset": offset + size, "eof": drained and offset + size >= end, "truncated": job["bytes"] > MAX_OUTPUT_BYTES}
def daemonize():
    reader, writer = os.pipe(); child = os.fork()
    if child:
        os.close(writer)
        try: exact(reader, 1, time.monotonic() + 5); return None
        finally: os.close(reader); os.waitpid(child, os.WNOHANG)
    os.close(reader); os.setsid()
    with open(os.devnull, "rb+") as null:
        for fd in (0, 1, 2): os.dup2(null.fileno(), fd)
    return writer
def supervisor(directory, ready_fd):
    os.umask(0o077); os.chmod(directory, 0o700); server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    server.bind(os.path.join(directory, "ctl.sock"))  # Do not replace a live supervisor.
    server.listen(32); server.settimeout(0.1)
    os.makedirs(os.path.join(directory, "jobs"), mode=0o700, exist_ok=True)
    # Later clients need the supervisor defaults even when their exec environment differs.
    with open(os.path.join(directory, "limits.json"), "w") as output: json.dump(LIMITS, output)
    jobs, state, lock, finished = {}, {}, threading.RLock(), threading.Event(); cells = queue.Queue(maxsize=max(1, int(LIMITS.get("maxQueuedCells", 32))))
    def cleanup():
        for job in jobs.values(): terminate(job["process"]); os.unlink(job["path"])
        if state.get("kernel") is not None: terminate(state["kernel"])
        jobs.clear(); state["kernel"] = None
    def reset():
        cleanup(); state.update(generation=uuid.uuid4().hex, issued=0)
        # The kernel reads the generation file and OMEGA_PY_SESSION_DIR at start: publish both before it starts.
        with open(os.path.join(directory, "generation.tmp"), "w") as output: output.write(state["generation"])
        os.replace(os.path.join(directory, "generation.tmp"), os.path.join(directory, "generation"))
        kernel_env = dict(os.environ, OMEGA_PY_SESSION_DIR=directory, OMEGA_PY_MAX_OUTPUT_BYTES=str(MAX_OUTPUT_BYTES))
        state["kernel"] = subprocess.Popen([sys.executable, "-I", "-u", os.path.join(directory, "kernel.py"), directory, state["generation"]], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, start_new_session=True, bufsize=0, env=kernel_env)
    def drain(job):
        with job["process"].stdout as stream, job["spool"] as output:
            while chunk := stream.read(8192): output.write(chunk[:max(0, MAX_OUTPUT_BYTES - output.tell())]); job["bytes"] += len(chunk)
        job["process"].wait(); job["drained"] = True
    def worker():
        while True:
            request, ready, reply, deadline = cells.get()
            with lock: child, stale = state["kernel"], request.get("generation") != state["generation"]
            try:
                if stale: reply.update(error("stale_generation"))
                elif child is None or child.poll() is not None: reply.update(error("kernel_lost", "reset required"))
                elif deadline <= time.monotonic(): reply.update(error("cell_timeout", "expired in queue"))
                else:
                    send(child.stdin.fileno(), request, deadline); reply.update(receive(child.stdout.fileno(), deadline))
            except (OSError, EOFError, ValueError) as exc:
                with lock:
                    if state["kernel"] is child: terminate(child); state["kernel"] = None
                reply.update(error("cell_timeout" if isinstance(exc, TimeoutError) else "kernel_lost", exc))
            finally: ready.set(); cells.task_done()
    def dispatch(request):
        op = request.get("op")
        with lock:
            if state.get("closing"): return error("session_unavailable")
            if request.get("generation") != state["generation"]: return error("stale_generation")
            if op == "ping": return {"ok": True} if state["kernel"] is not None and state["kernel"].poll() is None else error("kernel_lost")
            if op == "reset": reset(); return {"ok": True, "generation": state["generation"]}
            if op == "shutdown": state["closing"] = True; cleanup(); return {"ok": True}
            if op == "exec":
                ready, reply = threading.Event(), {}; deadline = time.monotonic() + cell_timeout(request)
                try: cells.put_nowait((request, ready, reply, deadline))
                except queue.Full: return error("queue_full")
            elif op == "start":
                if sum(job["process"].poll() is None for job in jobs.values()) >= int(LIMITS.get("maxLiveJobs", 16)): return error("job_limit")
                if len(jobs) >= MAX_JOBS:
                    expired = next((key for key, job in jobs.items() if job["drained"]), None)
                    if expired is None: return error("job_limit")
                    terminate(jobs[expired]["process"]); os.unlink(jobs[expired]["path"]); del jobs[expired]
                state["issued"] += 1; handle = state["generation"] + "-" + str(state["issued"]); path = os.path.join(directory, "jobs", handle + ".out")
                spool = open(path, "wb", buffering=0); process = None
                try:
                    process = subprocess.Popen(request["command"], shell=isinstance(request["command"], str), stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, start_new_session=True, bufsize=0)
                    jobs[handle] = {"process": process, "path": path, "spool": spool, "killed": False, "drained": False, "bytes": 0}
                    threading.Thread(target=drain, args=(jobs[handle],), daemon=True).start()
                except BaseException:
                    try:
                        if process is not None: terminate(process)
                    finally: jobs.pop(handle, None); spool.close(); os.unlink(path)
                    raise
                return {"ok": True, "handle": handle}
            elif op in ("poll", "wait", "kill", "output"):
                job = jobs.get(request.get("handle"))
                if job is None:
                    prefix, _, serial = str(request.get("handle", "")).rpartition("-"); expired = prefix == state["generation"] and serial.isdecimal() and 0 < int(serial) <= state["issued"]
                    return error("output_expired" if expired and op == "output" else "handle_expired" if expired else "unknown_handle")
                process = job["process"]
                if op == "kill": terminate(process); job["killed"] = True
                elif op == "output": return page(job, max(0, int(request.get("offset", 0))), max(1, min(8192, int(request.get("limit", 8192)))))
            else: return error("invalid_op")
        if op == "exec": ready.wait(); return reply
        if op == "wait":
            try: process.wait(timeout=max(0, int(request.get("timeoutMs", 0))) / 1000)
            except subprocess.TimeoutExpired: pass
        code = process.poll(); return {"ok": True, "state": "killed" if job["killed"] else "running" if code is None else "exited", **({"exit": code} if code is not None else {})}
    def serve(connection):
        with connection:
            request, reply = {}, error("session_unavailable")
            try: request = receive(connection.fileno(), time.monotonic() + 5); reply = dispatch(request)
            except Exception as exc: reply = error("session_unavailable", exc)
            with lock:
                if request.get("op") != "reset" and request.get("generation") != state["generation"]: reply = error("stale_generation")
                reply = dict(reply, protocol=PROTOCOL, generation=reply.get("generation", state["generation"]), requestId=request.get("requestId"))
            try: send(connection.fileno(), reply)
            except (OSError, ValueError): pass
            if request.get("op") == "shutdown" and reply.get("ok"): finished.set()
    reset(); threading.Thread(target=worker, daemon=True).start(); os.write(ready_fd, b"1"); os.close(ready_fd)
    while not finished.is_set():
        for job in jobs.copy().values(): job["process"].poll()  # Reap independently of pipe EOF.
        try: connection, _ = server.accept(); threading.Thread(target=serve, args=(connection,), daemon=True).start()
        except socket.timeout: continue
    server.close(); os.unlink(os.path.join(directory, "ctl.sock"))
def client(directory):
    try:
        raw = sys.stdin.buffer.readline(MAX_FRAME + 1)
        if len(raw) > MAX_FRAME: raise ValueError("request too large")
        request = json.loads(raw)
        if "generation" not in request:
            with open(os.path.join(directory, "generation")) as current: request["generation"] = current.read().strip()
        with open(os.path.join(directory, "limits.json")) as current: limits = json.load(current)
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as connection:
            connection.settimeout(5); connection.connect(os.path.join(directory, "ctl.sock")); send(connection.fileno(), request)
            reply = receive(connection.fileno(), time.monotonic() + max(120, cell_timeout(request, limits)) + 5)
    except Exception as exc: reply = error("session_unavailable", exc)
    print(json.dumps(reply, ensure_ascii=True))
if sys.argv[1] == "client": client(sys.argv[2])
elif sys.argv[1] == "supervisor" and (ready_fd := daemonize()) is not None: supervisor(sys.argv[2], ready_fd)
`;
