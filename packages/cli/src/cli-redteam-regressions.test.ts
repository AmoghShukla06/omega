import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { authCommand, loginCommand } from "./auth-command.js";
import { subscribeCliCommand } from "./auth/cli-commands.js";
import { createGatewayChatProvider } from "./chat/gateway-billed-cost.js";
import { chatCommand } from "./chat-command.js";
import { chatLaunchError } from "./chat-command/tui-routing.js";
import { resolveConnectBackend } from "./connect/backend.js";
import { OmegaConnectStore } from "./connect/store.js";
import { inspectFastAuthStatus } from "./startup-fast-path.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const cliBin = path.resolve(here, "../dist/index.js");

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("CLI & PTY TUI red-team regressions (B-P1-01..06, B-P2-02..03)", () => {
  it("B-P1-01 & B-P2-03: guards expiresAt overflow (1e20) and rejects empty credential object as configured:false", async () => {
    const home = makeTempDir("omega-auth-exp-");
    mkdirSync(path.join(home, ".omega"), { recursive: true });
    writeFileSync(
      path.join(home, ".omega", "connect.json"),
      JSON.stringify({
        credentials: {
          openai: { apiKey: ["sk", "test", "12345678901234567890"].join("-"), expiresAt: 1e20 },
          anthropic: {}
        }
      }),
      "utf8"
    );

    const status = inspectFastAuthStatus({ HOME: home }, home);
    const openai = status.vendors.find((v) => v.vendor === "openai");
    const anthropic = status.vendors.find((v) => v.vendor === "anthropic");
    expect(openai?.configured).toBe(true);
    expect(openai?.expiresAt).toBeUndefined();
    expect(anthropic?.configured).toBe(false);

    // Subprocess check against built CLI bin (fast path + --json)
    const proc = spawnSync(process.execPath, [cliBin, "auth", "status", "--json"], {
      env: { ...process.env, HOME: home, OMEGA_HOME: path.join(home, ".omega"), OPENAI_API_KEY: "", ANTHROPIC_API_KEY: "" },
      encoding: "utf8",
      timeout: 10_000
    });
    expect(proc.status).toBe(0);
    const parsed = JSON.parse(proc.stdout) as { vendors: Array<{ vendor: string; configured: boolean; expiresAt?: string }> };
    expect(parsed.vendors.find((v) => v.vendor === "openai")?.configured).toBe(true);
    expect(parsed.vendors.find((v) => v.vendor === "openai")?.expiresAt).toBeUndefined();
    expect(parsed.vendors.find((v) => v.vendor === "anthropic")?.configured).toBe(false);
  });

  it("B-P1-02: honors OPENAI_BASE_URL for openai backend instead of contacting api.openai.com", async () => {
    const home = makeTempDir("omega-oai-base-");
    let hitLocalCount = 0;
    const server = createServer((req, res) => {
      hitLocalCount += 1;
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "chatcmpl-local-1",
            object: "chat.completion",
            model: "gpt-4o-mini",
            choices: [{ index: 0, message: { role: "assistant", content: "local-proxy-reply" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 }
          })
        );
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    try {
      const env: NodeJS.ProcessEnv = {
        HOME: home,
        OPENAI_API_KEY: ["sk", "dummy", "1234567890abcdef1234"].join("-"),
        OPENAI_BASE_URL: `http://127.0.0.1:${port}/v1`
      };
      const resolved = await resolveConnectBackend({
        vendor: "openai",
        model: "gpt-4o-mini",
        store: new OmegaConnectStore({ env }),
        env
      });
      expect(resolved.ok).toBe(true);
      if (resolved.ok) {
        const reply = await resolved.provider.generate({
          agent: { id: "test", name: "test", model: "gpt-4o-mini", instructions: "", tools: [], modalities: ["text"] },
          messages: [{ role: "user", content: "hello local proxy" }],
          tools: [],
          modalities: ["text"]
        });
        expect(hitLocalCount).toBe(1);
        expect(String(reply.content)).toContain("local-proxy-reply");
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("B-P1-03: --max-retries 0 executes at most 1 HTTP request on 429, 500, and 503", async () => {
    for (const statusCode of [429, 500, 503]) {
      let hits = 0;
      const server = createServer((req, res) => {
        hits += 1;
        req.resume();
        req.on("end", () => {
          res.writeHead(statusCode, { "content-type": "application/json", "retry-after": "1" });
          res.end(JSON.stringify({ error: { message: `Simulated HTTP ${statusCode}` } }));
        });
      });

      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;

      try {
        const provider = createGatewayChatProvider(
          {
            OMEGA_MODEL_BASE_URL: `http://127.0.0.1:${port}/v1`,
            OMEGA_MODEL_API_KEY: ["sk", "dummy", "1234567890abcdef1234"].join("-")
          },
          "gpt-4o-mini",
          { maxRetries: 0 }
        );
        await expect(
          provider.generate({
            agent: { id: "test", name: "test", model: "gpt-4o-mini", instructions: "", tools: [], modalities: ["text"] },
            messages: [{ role: "user", content: "hello" }],
            tools: [],
            modalities: ["text"]
          })
        ).rejects.toThrow();
        expect(hits, `Expected exactly 1 request on HTTP ${statusCode} with maxRetries=0`).toBe(1);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }
  });

  it("B-P1-04 & B-P1-05 & B-P2-02: rejects unknown flags on login/auth/subscribe/version/help, empty chat prompts, and preserves --json stdout parity", async () => {
    // 1. omega login --bogus exits 2 immediately (no hang)
    const loginErr: string[] = [];
    const loginRc = await loginCommand(["--bogus"], {
      stdout: { write: () => true },
      stderr: { write: (s) => (loginErr.push(s), true) },
      env: {}
    });
    expect(loginRc).toBe(2);
    expect(loginErr.join("")).toMatch(/Unknown login option/i);

    // 2. omega chat -p "" and omega chat "" rejected with exit 2 (not interactive hang)
    const emptyFlag = chatLaunchError(["-p", ""]);
    expect(emptyFlag?.exitCode).toBe(2);
    expect(emptyFlag?.message).toMatch(/prompt must not be empty/i);
    const emptyPositional = chatLaunchError([""]);
    expect(emptyPositional?.exitCode).toBe(2);
    const emptyJson = chatLaunchError(["--json", "-p", ""]);
    expect(emptyJson?.exitCode).toBe(2);
    expect(JSON.parse(emptyJson!.message)).toMatchObject({ ok: false });

    // 3. omega chat --json --bogus-flag emits valid JSON on stdout (no plain-text stdout pollution)
    const chatOut: string[] = [];
    const chatRc = await chatCommand(["--json", "--bogus-flag", "hi"], {
      stdout: { write: (s) => (chatOut.push(typeof s === "string" ? s : Buffer.from(s).toString("utf8")), true) },
      env: {}
    });
    expect(chatRc).toBe(1);
    const chatParsed = JSON.parse(chatOut.join("")) as { ok: boolean; error: string };
    expect(chatParsed.ok).toBe(false);
    expect(chatParsed.error).toMatch(/--bogus-flag/);

    // 4. omega auth status --json --invalid emits valid JSON and exits 2
    const authOut: string[] = [];
    const authRc = await authCommand(["status", "--json", "--invalid"], {
      stdout: { write: (s) => (authOut.push(s), true) },
      stderr: { write: () => true },
      env: {}
    });
    expect(authRc).toBe(2);
    expect(JSON.parse(authOut.join(""))).toMatchObject({ ok: false });

    // 5. omega auth status --json (valid) emits valid JSON via authCommand too
    const authValidOut: string[] = [];
    const authValidRc = await authCommand(["status", "--json"], {
      stdout: { write: (s) => (authValidOut.push(s), true) },
      env: {}
    });
    expect(authValidRc).toBe(0);
    expect(Array.isArray((JSON.parse(authValidOut.join("")) as { vendors: unknown[] }).vendors)).toBe(true);

    // 6. omega subscribe --bogus exits 2
    const subRc = await subscribeCliCommand(["--bogus"], {
      stdout: { write: () => true },
      stderr: { write: () => true },
      env: {}
    });
    expect(subRc).toBe(2);

    // 7. omega --version --invalid & omega --help --invalid exit 2
    const verProc = spawnSync(process.execPath, [cliBin, "--version", "--invalid"], { encoding: "utf8", timeout: 10_000 });
    expect(verProc.status).toBe(2);
    const helpProc = spawnSync(process.execPath, [cliBin, "--help", "--invalid"], { encoding: "utf8", timeout: 10_000 });
    expect(helpProc.status).toBe(2);
  }, 30_000);

  it("B-P1-06: real POSIX PTY TUI exits cleanly (rc=0) on 2x Ctrl+C during fresh launch AND on Ctrl+D on empty idle prompt", () => {
    const ws1 = makeTempDir("omega-pty-ctrlc-");
    const home1 = makeTempDir("omega-pty-home1-");
    const ws2 = makeTempDir("omega-pty-ctrld-");
    const home2 = makeTempDir("omega-pty-home2-");

    const runPtyCase = (mode: "ctrlc2" | "ctrld", ws: string, home: string) => {
      const pyScript = `
import fcntl, os, pty, select, signal, struct, sys, termios, time

mode = sys.argv[1]
node_bin = sys.argv[2]
cli_bin = sys.argv[3]
ws = sys.argv[4]
home = sys.argv[5]

pid, fd = pty.fork()
if pid == 0:
    os.chdir(ws)
    os.environ["HOME"] = home
    os.environ["OMEGA_HOME"] = os.path.join(home, ".omega")
    os.environ["TERM"] = "xterm-256color"
    # On a CI runner Ink draws nothing until it ends, so the card would never show
    os.environ.pop("CI", None)
    os.environ.pop("CONTINUOUS_INTEGRATION", None)
    os.execv(node_bin, [node_bin, cli_bin, "chat", "--backend", "echo"])

fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", 30, 100, 0, 0))
buf = bytearray()

def drain(duration):
    end = time.time() + duration
    while time.time() < end:
        r, _, _ = select.select([fd], [], [], 0.05)
        if r:
            try:
                chunk = os.read(fd, 8192)
                if not chunk:
                    break
                buf.extend(chunk)
            except OSError:
                break

# A start can take long on a busy machine, so wait for what the screen shows, not for a fixed time.
def wait_for(texts, since, missing):
    end = time.time() + 40.0
    while time.time() < end:
        drain(0.1)
        if any(text in buf[since:] for text in texts):
            return
        if os.waitpid(pid, os.WNOHANG)[0] == pid:
            print(missing + " (the process ended)")
            sys.exit(98)
    os.kill(pid, signal.SIGKILL)
    os.waitpid(pid, 0)
    print(missing)
    sys.exit(98)

# The launch trust card: raw mode is active
wait_for([b"trust this directory", b"run reduced"], 0, "TRUST_QUESTION_NOT_SHOWN")

if mode == "ctrlc2":
    # The second press comes when the screen asks for it, so a busy process cannot read both as one key
    asked = len(buf)
    os.write(fd, b"\\x03")
    wait_for([b"press Ctrl-C again"], asked, "SECOND_PRESS_HINT_NOT_SHOWN")
    os.write(fd, b"\\x03")
else:
    # Dismiss launch trust card with Esc, wait for idle composer, then send Ctrl+D
    asked = len(buf)
    os.write(fd, b"\\x1b")
    wait_for([b"type a task"], asked, "IDLE_COMPOSER_NOT_SHOWN")
    os.write(fd, b"\\x04")

deadline = time.time() + 6.0
rc = None
while time.time() < deadline:
    drain(0.1)
    wpid, status = os.waitpid(pid, os.WNOHANG)
    if wpid == pid:
        rc = os.waitstatus_to_exitcode(status)
        break

if rc is None:
    try:
        os.kill(pid, signal.SIGKILL)
        os.waitpid(pid, 0)
    except Exception:
        pass
    print("TIMEOUT_ALIVE")
    sys.exit(99)

print(f"EXITED_RC={rc}")
sys.exit(0 if rc == 0 else rc)
`;
      return spawnSync("python3", ["-c", pyScript, mode, process.execPath, cliBin, ws, home], {
        encoding: "utf8",
        timeout: 100_000
      });
    };

    const resCtrlC = runPtyCase("ctrlc2", ws1, home1);
    expect(resCtrlC.stdout.trim(), `2x Ctrl+C PTY output: stdout=${resCtrlC.stdout} stderr=${resCtrlC.stderr}`).toBe("EXITED_RC=0");
    expect(resCtrlC.status).toBe(0);

    const resCtrlD = runPtyCase("ctrld", ws2, home2);
    expect(resCtrlD.stdout.trim(), `Ctrl+D PTY output: stdout=${resCtrlD.stdout} stderr=${resCtrlD.stderr}`).toBe("EXITED_RC=0");
    expect(resCtrlD.status).toBe(0);
  }, 210_000);
});
