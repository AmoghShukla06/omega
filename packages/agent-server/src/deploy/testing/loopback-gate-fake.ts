// A local Docker daemon for the loopback bearer gate (local-docker-ops.ts loopbackBearerGate), for tests whose synthetic Docker
// predates the gate. Wrapped outermost around such a runner, it answers the gate's three reads as a local daemon would:
// - `docker context inspect`: a local unix socket.
// - `docker port <container> SERVE_CONTAINER_PORT/tcp`: 127.0.0.1:<the host port the container was run with>, while it runs.
// - `docker container inspect --format {{.State.Status}} <container>`: "running", while it runs.
// It learns each container from the calls it passes through (run --detach, create, start, stop, kill, rm, rename) and the ids
// Docker reports for it. Every other call, and a gate read for a container it does not hold as running, goes to the wrapped runner.
// The gate's reads it answers do not reach the wrapped runner, so its call log holds only the calls it held before the gate.
// Gate failures are not modelled here: local-docker-bearer-gate.test.ts covers them.
import type { DockerResult, DockerRunner } from "../docker-runner.js";
import { SERVE_CONTAINER_PORT } from "../dockerfile.js";

const wrapped = new WeakMap<DockerRunner, DockerRunner>();

/** The gate-answering runner around `docker`: one per runner, so wrapping the same runner again keeps what it learned. */
export function loopbackGateFake(docker: DockerRunner): DockerRunner {
  const known = wrapped.get(docker);
  if (known !== undefined) return known;
  const gated = gateAnswers(docker);
  wrapped.set(docker, gated);
  wrapped.set(gated, gated);
  return gated;
}

function gateAnswers(docker: DockerRunner): DockerRunner {
  const containers: { names: Set<string>; ids: Set<string>; port: number | undefined; running: boolean }[] = [];
  // Newest first: a name or id Docker gave again belongs to the container that holds it last.
  const find = (ref: string | undefined) => ref === undefined ? undefined
    : [...containers].reverse().find((item) => item.names.has(ref) || item.ids.has(ref));
  const ok = (stdout: string): DockerResult => ({ code: 0, stdout, stderr: "" });
  const learnId = (item: (typeof containers)[number], stdout: unknown) => {
    const text = String(stdout ?? "").trim();
    if (/^[0-9a-f]{64}$/u.test(text)) { item.ids.add(text); return; }
    try {
      const id = (JSON.parse(text) as { id?: unknown } | null)?.id;
      if (typeof id === "string" && /^[0-9a-f]{64}$/u.test(id)) item.ids.add(id);
    } catch { /* not an identity answer */ }
  };
  return async (args, options) => {
    if (args[0] === "context" && args[1] === "inspect") return ok("unix:///var/run/docker.sock\n");
    if (args[0] === "port" && args[2] === `${SERVE_CONTAINER_PORT}/tcp`) {
      const item = find(args[1]);
      if (item?.running === true && item.port !== undefined) return ok(`127.0.0.1:${item.port}\n`);
    }
    if (args[0] === "container" && args[1] === "inspect" && args.length === 5 && args[2] === "--format" && args[3] === "{{.State.Status}}" &&
      find(args[4])?.running === true) return ok("running\n");
    const result = await docker(args, options);
    if (result === undefined || result === null || result.code !== 0) return result;
    if ((args[0] === "run" && args.includes("--detach")) || args[0] === "create") {
      const name = args.includes("--name") ? args[args.indexOf("--name") + 1] : undefined;
      const publish = args.includes("--publish") ? args[args.indexOf("--publish") + 1] : undefined;
      const match = publish === undefined ? null : /^127\.0\.0\.1:([0-9]+):([0-9]+)$/u.exec(publish);
      const item = { names: new Set(name === undefined ? [] : [name]), ids: new Set<string>(),
        port: match !== null && Number(match[2]) === SERVE_CONTAINER_PORT ? Number(match[1]) : undefined, running: args[0] === "run" };
      learnId(item, result.stdout);
      for (const other of containers) {
        if (name !== undefined) other.names.delete(name);
        for (const id of item.ids) other.ids.delete(id);
      }
      containers.push(item);
    } else if (args[0] === "start" || args[0] === "stop" || args[0] === "kill") {
      const item = find(args.at(-1));
      if (item !== undefined) item.running = args[0] === "start";
    } else if (args[0] === "rm") {
      for (const ref of args.slice(1)) {
        const item = find(ref);
        if (item !== undefined) containers.splice(containers.indexOf(item), 1);
      }
    } else if (args[0] === "rename") {
      const item = find(args[1]);
      if (item !== undefined && args[2] !== undefined) { item.names.delete(args[1]!); item.names.add(args[2]); }
    } else if (args[0] === "container" && args[1] === "inspect") {
      const item = find(args.at(-1));
      if (item !== undefined) learnId(item, result.stdout);
    }
    return result;
  };
}
