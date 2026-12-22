/**
 * A full-screen chat that is terminated, hung up or loses its terminal mid-answer: the real CLI process in a real
 * terminal, and a server that stops sending in the middle of the reply.
 */
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
const CLI = path.resolve(import.meta.dirname, "../../../dist/index.js");
/** Runs the chat in a terminal, sends one message, and ends the chat once the partial reply is on screen. */
const DRIVER = String.raw`
import fcntl, json, os, pty, select, signal, struct, sys, termios, time
how, command = sys.argv[1], sys.argv[2:]
pid, master = pty.fork()
if pid == 0:
  os.execv(command[0], command)
fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack('HHHH', 40, 110, 0, 0))
seen = b''
def read(seconds):
  global seen
  if select.select([master], [], [], seconds)[0]:
    try: seen += os.read(master, 65536)
    except OSError: time.sleep(seconds)
def until(marker, seconds):
  deadline = time.monotonic() + seconds
  while marker not in seen and time.monotonic() < deadline: read(0.1)
  return marker in seen
ready = until(b'type a task', 60)
# Keys typed while the composer is still mounting are dropped, so the message is typed again until it is answered.
for attempt in range(6):
  if not ready: break
  for keys in (b'\x15', b'capital?', b'\r'): # each its own read, as typed keys are
    os.write(master, keys)
    until(b'PARTIALTEXT', 0.4)
  if until(b'PARTIALTEXT', 8): break
if b'PARTIALTEXT' not in seen:
  os.kill(pid, signal.SIGKILL)
  sys.exit('no reply on screen: ' + seen[-3000:].decode('utf-8', 'replace'))
if how == 'close': os.close(master)
else: os.kill(pid, getattr(signal, how))
deadline = time.monotonic() + 20
while True:
  done, status = os.waitpid(pid, os.WNOHANG)
  if done: break
  if time.monotonic() > deadline: os.kill(pid, signal.SIGKILL)
  if how == 'close': time.sleep(0.05)
  else: read(0.05)
print(json.dumps(os.waitstatus_to_exitcode(status)))
`;
/** The rows of the one session record in `workspace`. */
function savedRows(workspace: string): unknown {
  const records = path.join(workspace, ".omega", "chat-sessions.v2", "records");
  const file = readdirSync(records).filter((name) => name.endsWith(".json"))[0]!;
  const record = JSON.parse(readFileSync(path.join(records, file), "utf8")) as {
    metadata: { transcript: unknown };
  };
  return record.metadata.transcript;
}
describe.skipIf(process.platform === "win32")("the reply so far", () => {
  it.each([
    ["SIGTERM", 143, []],
    ["SIGHUP", 129, []],
    ["close", 129, []],
    // A node flag makes the CLI start by its full entry point instead of the fast one for chat.
    ["close", 129, ["--no-warnings"]],
  ])(
    "is saved when the chat ends by %s (exit code %i, node flags %j)",
    async (how, exitCode, nodeFlags) => {
      const root = mkdtempSync(path.join(tmpdir(), "omega-signal-save-"));
      const server = createServer((request, response) => {
        request.resume();
        if (request.method !== "POST") return void response.end('{"object":"list","data":[]}');
        response.setHeader("content-type", "text/event-stream");
        const delta = { role: "assistant", content: "The capital of France is PARTIALTEXT and " };
        response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta }] })}\n\n`);
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      try {
        const home = path.join(root, "home");
        const workspace = path.join(root, "workspace");
        mkdirSync(home);
        mkdirSync(workspace);
        const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
        writeFileSync(
          path.join(home, "models.json"),
          JSON.stringify({
            version: 1,
            providers: { fxa: { baseUrl, auth: { env: "FXA_KEY" }, defaultModel: "m-one" } },
            models: [{ id: "m-one", provider: "fxa" }],
          }),
        );
        const chat = ["chat", "--tui", "--backend", "fxa", "--model", "m-one", "--no-onboarding"];
        const trust = ["--trust-directory", "trusted"];
        const { stdout } = await promisify(execFile)(
          "python3",
          ["-I", "-c", DRIVER, how, process.execPath, ...nodeFlags, CLI, ...chat, ...trust],
          {
            cwd: workspace,
            env: {
              PATH: process.env.PATH,
              HOME: home,
              OMEGA_HOME: home,
              LANG: "C.UTF-8",
              TERM: "xterm-256color",
              FXA_KEY: "a",
              OMEGA_NO_UPDATE_CHECK: "1",
              OMEGA_MODELS_DEV_REFRESH: "0",
              OMEGA_TELEMETRY: "0",
            },
          },
        );
        // Its own exit code, not a death by the signal: the shutdown ran to its end.
        expect(JSON.parse(stdout)).toBe(exitCode);
        expect(savedRows(workspace)).toMatchObject([
          { role: "user", content: "capital?" },
          {
            role: "assistant",
            content: expect.stringContaining("The capital of France is PARTIALTEXT"),
          },
        ]);
      } finally {
        server.closeAllConnections();
        server.close();
        rmSync(root, { recursive: true, force: true });
      }
    },
    100_000,
  );
});
