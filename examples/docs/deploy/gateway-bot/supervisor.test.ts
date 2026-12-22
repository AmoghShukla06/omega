// The start script and the two service definitions in "Run it under a supervisor", taken from the page. The script runs
// with the bare environment a supervisor gives it, against the fake Telegram Bot API and a scripted model.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { startModelEndpoint } from "../web-gui/model-endpoint.ts";
import { OMEGA_BIN, runBot } from "./run-bot.ts";

const page = await readFile(
  join(import.meta.dirname, "../../../../docs/public-docs/deploy/gateway-bot.md"),
  "utf8",
);
const section = page.slice(
  page.indexOf("### Run it under a supervisor"),
  page.indexOf("### Stop and restart it"),
);

/** The body of the section's only fence in `language`. */
function block(language: string): string {
  const bodies = [
    ...section.matchAll(new RegExp(`^\`\`\`${language}\\n([\\s\\S]*?)^\`\`\`$`, "gm")),
  ].map((match) => match[1]!);
  assert.equal(bodies.length, 1, `one ${language} block`);
  return bodies[0]!;
}

test("the start script runs the bot in its own directory, and only its owner can read the token in it", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "omega-gateway-supervisor-"));
  const endpoint = await startModelEndpoint(() => "hello back");
  t.after(async () => {
    await endpoint.close();
    await rm(home, { recursive: true, force: true });
  });
  const made = spawnSync("bash", ["-c", block("bash")], {
    encoding: "utf8",
    env: { PATH: "/usr/bin:/bin", HOME: home },
  });
  assert.equal(made.status, 0, made.stderr);

  const script = join(home, ".config/omega-gateway/start.sh");
  const filled = block("sh")
    .replace("<directory of node>", dirname(process.execPath))
    .replace("<token from @BotFather>", "123456:FAKE-TOKEN")
    .replace("http://127.0.0.1:8000/v1", endpoint.baseUrl)
    .replace("<your user id>", "42");
  assert.doesNotMatch(filled, /<[a-z]/, "every placeholder is filled in");
  await writeFile(script, filled);
  assert.equal((await stat(script)).mode & 0o777, 0o700);
  await mkdir(join(home, ".local/bin"), { recursive: true });
  await writeFile(join(home, ".local/bin/omega"), `#!/bin/sh\nexec node "${OMEGA_BIN}" "$@"\n`, {
    mode: 0o755,
  });

  const run = await runBot({
    script,
    args: [],
    cwd: "/",
    home,
    logFile: join(home, "telegram.jsonl"),
    updates: [{ from: 42, text: "hello" }],
    env: {
      PATH: "/usr/bin:/bin",
      TELEGRAM_BOT_TOKEN: "",
      FAKE_TELEGRAM_ALLOW: new URL(endpoint.baseUrl).origin,
    },
  });
  assert.equal(run.code, 0, run.output);
  assert.match(run.output, /✓ live on telegram as my-model · allowlist: 42/);
  assert.match(
    run.output,
    /omega gateway — stopped\./,
    "the supervisor's SIGTERM reaches the bot through the script",
  );
  assert.deepEqual(run.sent, [{ chat: 42, text: "hello back" }]);
  assert.ok((await readdir(join(home, "omega-bot/.omega"))).includes("chat-sessions.v2"));
});

test("both service definitions start that script, restart it only after a failure, and hold no token", () => {
  const unit = block("ini");
  assert.match(unit, /^ExecStart=%h\/\.config\/omega-gateway\/start\.sh$/m);
  assert.match(unit, /^Restart=on-failure$/m);
  const plist = block("xml");
  assert.match(
    plist,
    /<key>ProgramArguments<\/key><array><string>\/Users\/you\/\.config\/omega-gateway\/start\.sh<\/string><\/array>/,
  );
  assert.match(plist, /<key>KeepAlive<\/key><dict><key>SuccessfulExit<\/key><false\/><\/dict>/);
  assert.doesNotMatch(unit + plist, /TOKEN/);
});
