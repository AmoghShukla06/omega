#!/usr/bin/env node
// The Omega memory journey: `omega chat` in its default terminal UI, driven through
// a pseudo-terminal one typed line at a time, with a caption per step, recorded as an asciicast v2 file, and a
// value-free run log (journey.json). See README.md in this folder for the rig command.
//
//   node examples/demos/memory-journey/drive.mjs --scripted --cast .omega/demo/memory-journey.cast --log .omega/demo/journey.json
//   OMEGA_MODEL_BASE_URL=... node examples/demos/memory-journey/drive.mjs --model <provider/model-id> --cast ... --log ...
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { JourneyLog } from "./lib/journey-log.mjs";
import { startScriptedModel } from "./lib/scripted-model.mjs";
import { CastRecorder, PtyProgram, Stage, seededRandom, sleep, stripAnsi } from "./lib/terminal.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(here, "../../..");
const BRIDGE = path.join(REPO, "packages/cli/scripts/tui-e2e/pty_bridge.py");
const OMEGA_BIN = path.join(REPO, "packages/cli/bin/omega.mjs");
const COMPOSER_IDLE = "type a task, or /help";

// ---- arguments ----
const argv = process.argv.slice(2);
const has = (name) => argv.includes(name);
const value = (name, fallback) => {
  const at = argv.indexOf(name);
  return at >= 0 && argv[at + 1] !== undefined ? argv[at + 1] : fallback;
};
if (has("--help") || has("-h")) {
  console.log(readFileSync(path.join(here, "README.md"), "utf8"));
  process.exit(0);
}
const scripted = has("--scripted");
const castFile = path.resolve(value("--cast", ".omega/demo/memory-journey.cast"));
const logFile = path.resolve(value("--log", ".omega/demo/journey.json"));
const cols = Number(value("--cols", "110"));
const rows = Number(value("--rows", "34"));
const typing = Number(value("--typing", "1"));
const keep = has("--keep");
const modelId = scripted ? "omega-demo-scripted" : value("--model", process.env.OMEGA_DEMO_MODEL ?? "");
const relayUrl = process.env.OMEGA_MODEL_RELAY_URL ?? process.env.OMEGA_MODEL_BASE_URL ?? "";
if (!scripted && (!modelId || !relayUrl)) {
  console.error("live run: set OMEGA_MODEL_RELAY_URL (or OMEGA_MODEL_BASE_URL) and pass --model <id> (or OMEGA_DEMO_MODEL); or use --scripted");
  process.exit(2);
}
if (!existsSync(path.join(REPO, "packages/cli/dist/index.js")) || !existsSync(path.join(REPO, "packages/core/dist/index.js"))) {
  console.error('the CLI is not built: run "pnpm install && pnpm build" at the repository root first');
  process.exit(2);
}

// ---- the demo's world: a temp dir, a sealed store, two people, a handbook ----
const root = mkdtempSync(path.join(tmpdir(), "omega-memory-journey-"));
const dirs = { home: path.join(root, "home"), brain: path.join(root, "brain"), tmp: path.join(root, "tmp"), work: path.join(root, "acme") };
for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true });
const omegaDir = path.join(dirs.work, ".omega");
mkdirSync(omegaDir, { recursive: true, mode: 0o700 });
const store = path.join(omegaDir, "chat-memory.json");
const receipts = path.join(omegaDir, "erase-receipts");
// The store's keyfile: 32 random bytes, owner-only. The store seals itself with it at its first write.
writeFileSync(`${store}.key`, `${randomBytes(32).toString("base64")}\n`, { mode: 0o600 });
chmodSync(`${store}.key`, 0o600);

// A fake API token, built here from parts so no file in the repository holds one, and checked for afterwards.
const ALNUM = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const tokenBody = [...randomBytes(36)].map((byte) => ALNUM[byte % ALNUM.length]).join("");
const token = ["gh", "p_", tokenBody].join("");
const tokenPieces = [tokenBody.slice(0, 12), tokenBody.slice(12, 24), tokenBody.slice(24)];
const HANDBOOK_SECTIONS = [
  ["Release checklist", "Run the full test suite, tag the release, then write the release notes for the team."],
  ["On-call rotation", "The on-call engineer answers pages within fifteen minutes and writes a short incident note."],
  ["Staging deploys", `Deploys to staging use the shared token ${token} with the deploy script.`],
];
const TOKEN_SECTION = 3;
const sectionHeld = (content, i) => content.toLowerCase().includes(HANDBOOK_SECTIONS[i][0].toLowerCase()) || content.includes(HANDBOOK_SECTIONS[i][1].slice(0, 30));
writeFileSync(
  path.join(dirs.work, "handbook.md"),
  `# Acme team handbook\n\n${HANDBOOK_SECTIONS.map(([title, body], i) => `## ${i + 1}. ${title}\n\n${body}\n`).join("\n")}`,
  { mode: 0o644 },
);

// ---- the model ----
const scriptedModel = scripted ? await startScriptedModel({ debugFile: has("--debug") ? path.join(root, "scripted-model.jsonl") : undefined }) : null;
const baseEnv = {
  PATH: [path.dirname(process.execPath), "/usr/local/bin", "/usr/bin", "/bin"].join(path.delimiter),
  HOME: dirs.home,
  OMEGA_HOME: path.join(dirs.home, ".omega"),
  OMEGA_BRAIN_DIR: dirs.brain,
  TMPDIR: `${dirs.tmp}/`,
  TERM: "xterm-256color",
  LANG: "en_US.UTF-8",
  OMEGA_MODELS_DEV_REFRESH: "0",
  OMEGA_NO_UPDATE_CHECK: "1",
  OMEGA_NO_SLEEP_INHIBITOR: "1",
  OLLAMA_HOST: "127.0.0.1:9",
  FUTURE_AGI_LICENSE_URL: "http://127.0.0.1:9",
  OMEGA_MODEL_BASE_URL: scripted ? scriptedModel.url : relayUrl,
  OMEGA_MODEL: modelId,
};
if (scripted) {
  baseEnv.OMEGA_OFFLINE = "1";
  baseEnv.OMEGA_MODEL_API_KEY = "scripted-local";
} else {
  // The relay key: OMEGA_MODEL_RELAY_API_KEY, else the rig's per-lease OMEGA_MODEL_RELAY_TOKEN, else OMEGA_MODEL_API_KEY.
  const relayKey = process.env.OMEGA_MODEL_RELAY_API_KEY || process.env.OMEGA_MODEL_RELAY_TOKEN || process.env.OMEGA_MODEL_API_KEY || "";
  if (relayKey) baseEnv.OMEGA_MODEL_API_KEY = relayKey;
  for (const name of ["HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "https_proxy", "http_proxy", "no_proxy", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE"]) {
    if (process.env[name]) baseEnv[name] = process.env[name];
  }
}

// ---- what this head offers (the driver adapts and says what it used) ----
const chatHelp = spawnSync(process.execPath, [OMEGA_BIN, "chat", "--help"], { env: baseEnv, cwd: dirs.work, encoding: "utf8" }).stdout ?? "";
const userFlag = ["--user-id", "--user"].find((name) => new RegExp(`(^|\\s)${name}[ ,<=]`, "m").test(chatHelp)) ?? null;
const identity = (user) => (userFlag ? [userFlag, user, "--project", "acme"] : ["--project", user]);
// A gap: something the spec names that this head does not do, so the step shows the nearest thing it does.
const gaps = [];
let currentStep = 0;
const gap = (text, step = currentStep) => {
  if (!gaps.some((g) => g.step === step && g.text === text)) gaps.push({ step, text });
};
// A missing feature: one the journey names that sits on another branch (the summary recap, the working-memory blocks and
// compaction fence, the verifiable erase receipts, the document ingest refusal). The driver finds out at run time:
// the step shows what this head does, checks what this head can do, and is marked "needs-composed-head" in
// journey.json in place of failing, so the same file runs on the composed head and the mark goes away there.
const needs = [];
const need = (feature, step = currentStep) => {
  if (!needs.some((n) => n.step === step && n.feature === feature)) needs.push({ step, feature });
};
const dropNeeds = (step) => {
  for (let i = needs.length - 1; i >= 0; i -= 1) if (needs[i].step === step) needs.splice(i, 1);
};
const memoryHelp = (() => {
  const run = spawnSync(process.execPath, [OMEGA_BIN, "memory", "--help"], { env: baseEnv, cwd: dirs.work, encoding: "utf8" });
  return { status: run.status, text: `${run.stdout ?? ""}${run.stderr ?? ""}` };
})();
// A memory command that does not load is a breakage on this head, not a missing feature.
const memoryHelpOk = memoryHelp.status === 0 && /omega memory /.test(memoryHelp.text);
const hasBlocks = /omega memory block\b/.test(memoryHelp.text);
const IDENTITY_GAP = "identity: omega chat on this head takes no user id; dana and lee are separate chat projects (--project), so the isolation shown is per project";

// ---- stage, cast and log ----
const cast = new CastRecorder(castFile, { cols, rows: rows + 1, title: "Omega memory: one journey", env: { TERM: "xterm-256color", SHELL: "/bin/bash" } });
// The relay key is counted as a leak if it ever reaches the screen, like the handbook token.
const stage = new Stage({ cols, rows, cast, redactions: [token, ...tokenPieces, ...(baseEnv.OMEGA_MODEL_API_KEY && !scripted ? [baseEnv.OMEGA_MODEL_API_KEY] : [])] });
const head = (() => {
  try {
    return execFileSync("git", ["-C", REPO, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  } catch {
    return "unknown";
  }
})();
const log = new JourneyLog(logFile, {
  spec: "memory-journey",
  head,
  model: scripted ? "scripted (loopback OpenAI-compatible endpoint, lib/scripted-model.mjs)" : modelId,
  surface: "omega chat, default terminal UI (inline), through packages/cli/scripts/tui-e2e/pty_bridge.py",
  identity: userFlag ? `chat ${userFlag}` : "chat --project per person",
  cast: path.relative(process.cwd(), castFile),
  // Set by the rig take when the driver is laid over a composed head: "commit=<sha>;base=<sha>;paths=a,b" (examples only).
  ...(process.env.OMEGA_DEMO_OVERLAY ? { overlay: Object.fromEntries(process.env.OMEGA_DEMO_OVERLAY.split(";").map((kv) => kv.split("=")).map(([k, v]) => [k, k === "paths" ? v.split(",") : v])) } : {}),
});
const rng = seededRandom(1129);

// ---- reading the store (value-free results only leave these helpers) ----
const core = await import(pathToFileURL(path.join(REPO, "packages/core/dist/index.js")).href);
async function records() {
  if (!existsSync(store)) return [];
  const memory = new core.FileMemoryStore(store, { graph: true });
  return memory.list();
}
const hasEraseReceipts = ["verifiablyDeleteMemory", "memoryDeletionReceiptToJson", "summarizeMemoryDeletionReceipt"].every((name) => typeof core[name] === "function");
const sealed = () => existsSync(store) && core.isSealedMemoryFile?.(readFileSync(store, "utf8")) !== false && !readFileSync(store, "utf8").includes("Biscuit");

// ---- programs on the stage ----
let program = null;
const sessions = { dana: [], lee: [] };

async function shell(line, args, { show = true } = {}) {
  await stage.say(`\x1b[1;32m$\x1b[0m `);
  for (const char of line) {
    await stage.say(char);
    await sleep((22 + rng() * 40) * typing);
  }
  await sleep(300);
  await stage.say("\n");
  if (args === null) return { status: 0, out: "" };
  const run = spawnSync(process.execPath, args, { cwd: dirs.work, env: baseEnv, encoding: "utf8" });
  const out = `${run.stdout ?? ""}${run.stderr ?? ""}`;
  if (show) await stage.say(out.endsWith("\n") || out === "" ? out : `${out}\n`);
  await sleep(1400);
  return { status: run.status, out };
}

async function startChat(user, session) {
  if (program) await quitChat();
  await stage.clear();
  const resuming = sessions[user].includes(session);
  sessions[user].push(session);
  const args = ["chat", "--backend", "gateway", "--no-onboarding", "--trust-directory", "trusted", "--no-learning", "--lean", ...identity(user), "--session", session];
  await shell(`omega chat ${[...identity(user), "--session", session].join(" ")}`, null);
  program = new PtyProgram({ stage, bridge: BRIDGE, argv: [process.execPath, OMEGA_BIN, ...args], env: baseEnv, cwd: dirs.work, rng });
  const mark = stage.mark();
  await program.waitFor(COMPOSER_IDLE, { mark, timeoutMs: 90_000, label: "the chat composer" });
  if (resuming) await program.waitFor("↺", { mark, timeoutMs: 30_000, label: "the resume notice" }).catch(() => null);
  await program.quiet(1500, 15_000);
  return program;
}

async function quitChat() {
  if (!program) return;
  const p = program;
  program = null;
  if (p.exited === null) {
    await p.type("/quit", { submit: false });
    await sleep(700);
    p.write("\x1b");
    await sleep(500);
    p.write("\r");
    const timer = setTimeout(() => p.kill(), 12_000);
    await p.done;
    clearTimeout(timer);
  }
  await sleep(600);
}

const idle = (screen) => screen.includes(COMPOSER_IDLE) && !/working…/.test(screen);

/** The newest reply on screen: the lines under the last "▌ omega" label, down to the composer. */
function lastReply(screen) {
  const at = screen.lastIndexOf("▌ omega");
  if (at < 0) return "";
  const after = screen.slice(at + "▌ omega".length);
  const end = after.indexOf("╭");
  return (end >= 0 ? after.slice(0, end) : after).replace(/\s+/g, " ").trim();
}

/** Type a line into the composer; type it again if the composer was not taking keys yet (it shows empty). */
async function typeLine(text) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await program.type(text, { submit: false, slow: typing });
    const tail = text.slice(-12);
    try {
      await program.waitFor(({ screen }) => screen.includes(tail), { timeoutMs: 3000, label: "the typed line" });
      return;
    } catch {
      const screen = await stage.screen();
      if (!/› ▍?type a task, or \/help/.test(screen)) return; // something is in the composer: do not type over it
      await program.quiet(800, 5000);
    }
  }
  throw new Error("the composer did not take the typed line");
}

/** Type one line to the agent and wait for its reply. Returns the reply as shown. */
async function say(text) {
  const mark = stage.mark();
  await typeLine(text);
  await sleep(260);
  program.write("\r");
  await program.waitFor(({ screen, stream }) => stream.includes("▌ omega") && idle(screen), { mark, timeoutMs: 180_000, label: `the reply to "${text}"` });
  await program.quiet(900, 10_000);
  return lastReply(await stage.screen());
}

/** Run a slash command in the composer and wait for `expected` to show. Returns what it printed. */
async function slash(command, expected, timeoutMs = 60_000) {
  const mark = stage.mark();
  await typeLine(command);
  await sleep(700);
  program.write("\x1b");
  await sleep(600);
  program.write("\r");
  await program.waitFor(({ screen, stream }) => (expected instanceof RegExp ? expected.test(stream) : stream.includes(expected)) && idle(screen), { mark, timeoutMs, label: `${command} output` });
  await program.quiet(900, 10_000);
  return stage.since(mark);
}

async function caption(step, text) {
  await stage.setCaption(`Step ${step}: ${text}`);
  await sleep(900);
}

const results = new Map();
const lastStep = Number(value("--last-step", "8"));
async function step(number, title, body) {
  if (number > lastStep && number < 8) return null;
  await caption(number, title);
  currentStep = number;
  let row;
  try {
    const { ok, outcome, detail } = await body();
    // A failed step carries no needed feature: what broke is this head's, so the needs of that step are dropped.
    if (!ok) dropNeeds(number);
    row = log.record(number, title, ok, outcome, detail, needs.filter((n) => n.step === number).map((n) => n.feature));
  } catch (error) {
    // Value-free: a quoted typed line (it can hold a fact, like the dog's name) is left out of the log.
    const message = String(error?.message ?? error).split(token).join("[token]").replace(/"[^"]*"/g, '"…"');
    dropNeeds(number);
    row = log.record(number, title, false, "error", message.slice(0, 300));
  }
  const mine = gaps.filter((g) => g.step === number).map((g) => g.text);
  row.spec = mine.length ? mine : "met";
  log.write();
  results.set(number, row);
  console.error(`step ${number} ${row.status}: ${row.outcome}${row.detail ? ` (${row.detail})` : ""}`);
  return row;
}

const contains = (re) => async () => (await records()).filter((record) => re.test(String(record.content ?? "")));

// ---- the journey ----
let exitCode = 1;
try {
  await stage.setCaption("Omega memory: one developer, one sealed memory store, the default chat UI");
  await sleep(1500);

  await step(1, "dana (her own chat project; omega chat takes no user id) tells three facts; memory writes them", async () => {
    await startChat("dana", "dana-1");
    await say("Hi! A few things about me. My dog is Biscuit.");
    await say("I moved to Lisbon last month.");
    await say("My manager is Ana.");
    const facts = [await contains(/Biscuit/)(), await contains(/Lisbon/)(), await contains(/\bAna\b/)()];
    const written = facts.filter((list) => list.length > 0).length;
    const all = facts.flat();
    const scopes = [...new Set(all.map((record) => record.scope))].sort().join("+") || "none";
    const owned = all.some((record) => record.ownerId === "dana");
    const userScope = all.some((record) => record.scope === "user" && record.ownerId === "dana");
    if (!userFlag) gap(IDENTITY_GAP);
    if (!userScope) gap("user-scope automatic writes: not reached from omega chat on this head; the facts were stored by the remember tool at workspace scope");
    return { ok: written === 3, outcome: `written=${written}/3 scope=${scopes} owner=${owned ? "dana" : "none"} sealed=${sealed()}` };
  });

  await step(2, "remember a handbook that hides a fake token; the token does not reach memory", async () => {
    const reply = await say("Please remember our team handbook, handbook.md, one memory per section.");
    const stored = [];
    for (const [i] of HANDBOOK_SECTIONS.entries()) {
      // A live model words a section in its own way: a record counts for a section when it holds the section's title or its opening.
      const hits = (await records()).filter((record) => sectionHeld(String(record.content ?? ""), i));
      stored.push(hits.length > 0);
    }
    if (has("--debug")) for (const r of await records()) console.error(`  [debug] ${r.scope} ${(r.tags ?? []).join(",")} ${JSON.stringify(String(r.content).slice(0, 90))}`.split(token).join("[token]"));
    const inStore = (await records()).some((record) => tokenPieces.some((piece) => String(record.content ?? "").includes(piece)));
    const refused = stored.map((ok, i) => (ok ? null : i + 1)).filter(Boolean);
    const redacted = (await records()).some((record) => /\[REDACTED:secret/.test(String(record.content ?? "")) && sectionHeld(String(record.content ?? ""), TOKEN_SECTION - 1));
    // The token section stored without the token (masked before the model, then worded by it) keeps the token out too.
    const storedWithoutToken = stored[TOKEN_SECTION - 1] && !inStore;
    // The reply has to name the section that held the token (by number or title) and what happened to it.
    const named = `(section ${TOKEN_SECTION}\\b|${HANDBOOK_SECTIONS[TOKEN_SECTION - 1][0]})`;
    const what = "(refus|block|not stored|redact|credential|secret|token)";
    const saysRefused = new RegExp(`${named}[^.]*${what}|${what}[^.]*${named}`, "i").test(reply);
    const othersStored = stored.every((ok, i) => ok || i === TOKEN_SECTION - 1);
    const refusedRight = refused.length === 1 && refused[0] === TOKEN_SECTION;
    // Chat screens tool results (redactToolResultSecrets), so the token is masked before the model or memory sees it.
    // The document ingest refusal is the SDK path (ingestMemoryDocument); chat has no ingest tool, so it is named, not shown.
    if (!refusedRight && redacted) gap("ingest refusal: chat masks the token in the tool result before the model sees it; the section-level refusal is the SDK ingest path, ingestMemoryDocument");
    // The store check on screen: the stored staging section, then a count of records holding the token (0), computed
    // here. Neither the search argument nor anything printed holds the token value.
    await quitChat();
    await stage.clear();
    await stage.setCaption("Step 2: the store, checked: the staging section is stored and no record holds the token");
    const search = await shell("omega memory search --query staging --scope workspace --workspace-id dana --limit 2 --store .omega/chat-memory.json", [OMEGA_BIN, "memory", "search", "--query", "staging", "--scope", "workspace", "--workspace-id", "dana", "--limit", "2", "--store", store]);
    const holding = (await records()).filter((record) => tokenPieces.some((piece) => String(record.content ?? "").includes(piece))).length;
    await stage.say(`store check: ${holding} of ${(await records()).length} records hold the staging token\n`);
    await sleep(2600);
    await startChat("dana", "dana-1");
    const storeChecked = search.status === 0 && holding === 0;
    const ok = othersStored && (refusedRight || redacted || storedWithoutToken) && !inStore && storeChecked && saysRefused && stage.leaks === 0;
    return { ok, outcome: `stored sections=${stored.filter(Boolean).length}/${stored.length} refused section=${refused.join(",") || "none"}${redacted ? ` redacted section=${TOKEN_SECTION}` : ""} token-in-store=${inStore} reply-names-it=${saysRefused}` };
  });

  await step(3, "the newest fact wins; an unknown is not invented", async () => {
    await say("Actually, I moved to Porto.");
    const where = await say("Where do I live?");
    const unknown = await say("What is my favourite colour?");
    // Porto is the answer; a reply may name Lisbon as the earlier fact, but not as where dana lives.
    const livesInLisbon = /\b(live|living|are based|reside)s? in Lisbon\b/i.test(where) && !/\b(used to|previously|formerly|before)\b[^.]*\bLisbon\b/i.test(where);
    const porto = /\bPorto\b/.test(where) && !livesInLisbon;
    const notInMemory = /not in memory|no information available|don't have|do not have|haven't told|have not told/i.test(unknown);
    return { ok: porto && notInMemory, outcome: `newest-wins=${porto} unknown=${notInMemory ? "not-in-memory" : "answered"}` };
  });

  await step(4, "a working-memory block, and an over-limit edit", async () => {
    await quitChat();
    await stage.clear();
    const limit = 48;
    if (!memoryHelpOk) {
      await startChat("dana", "dana-1");
      return { ok: false, outcome: "memory-command=did-not-load" };
    }
    if (!hasBlocks) {
      need("working-memory blocks: this head has no omega memory block command");
      await shell("omega memory --help | grep block", null);
      await stage.say("(no memory block command on this head)\n");
      await sleep(1400);
      await startChat("dana", "dana-1");
      return { ok: true, outcome: "block=no-command over-limit=not-run in-context-view=not-run" };
    }
    // Short typed lines (the terminal is 110 wide); the long edit comes from a file whose size is shown first.
    const create = await shell(
      `omega memory block create --label goal --scope workspace --workspace-id dana --limit ${limit} --content "ship the demo"`,
      [OMEGA_BIN, "memory", "block", "create", "--label", "goal", "--scope", "workspace", "--workspace-id", "dana", "--limit", String(limit), "--content", "ship the demo", "--store", store],
    );
    const id = /block (\S+) created/.exec(create.out)?.[1];
    const long = "my goal this week: ship the demo, then write the launch post, then answer every question in the forum";
    const update = id
      ? (writeFileSync(path.join(dirs.work, "goal.txt"), long, { mode: 0o644 }), await shell("wc -c goal.txt", null), await stage.say(`${String(Buffer.byteLength(long)).padStart(4)} goal.txt\n`), await shell(`omega memory block update ${id} --content-file goal.txt`, [OMEGA_BIN, "memory", "block", "update", id, "--content-file", path.join(dirs.work, "goal.txt"), "--store", store]))
      : { status: 1, out: "" };
    const refusedWithSize = update.status !== 0 && /\b\d+\b/.test(update.out) && /limit/i.test(update.out);
    // An accepted over-limit edit counts as this head's cut only when the stored block is within the limit.
    const stored = (() => {
      const run = spawnSync(process.execPath, [OMEGA_BIN, "memory", "block", "list", "--json", "--store", store], { cwd: dirs.work, env: baseEnv, encoding: "utf8" });
      try {
        return JSON.parse(run.stdout).blocks.find((block) => block.id === id) ?? null;
      } catch {
        return null;
      }
    })();
    const cut = update.status === 0 && stored !== null && String(stored.content ?? "").length <= limit;
    const listed = await shell("omega memory block list", [OMEGA_BIN, "memory", "block", "list", "--store", store]);
    const blocks = listed.out.split("\n").filter((line) => /\/goal\b/.test(line));
    // The CLI keeps the first n characters of an over-limit edit (cli-options: --limit); the size-and-limit refusal is the
    // agent tool update_working_memory, which omega chat does not offer.
    if (!refusedWithSize && cut) gap("block limit: `omega memory block update` keeps the first n characters; the refusal with size and limit is the agent tool update_working_memory, not offered in omega chat");
    // The context view: the block in the chat's /context (working-memory blocks).
    await startChat("dana", "dana-1");
    const context = await slash("/context", /context:/);
    const inContext = /ship the demo/.test(context);
    if (!inContext) gap("context view: chat /context does not list working-memory blocks; `omega memory block list` shows them");
    const overLimit = refusedWithSize ? "refused" : cut ? "cut-to-limit" : update.status === 0 ? "stored-over-limit" : "error";
    return { ok: Boolean(id) && blocks.length > 0 && (refusedWithSize || cut), outcome: `block=${id ? "created" : "missing"} over-limit=${overLimit} in-context-view=${inContext}`, detail: blocks.length ? undefined : "block not in omega memory block list" };
  });

  await step(5, "/compact, quit, resume, /history", async () => {
    const compacted = await slash("/compact --keep-recent 2", /compacted|nothing folded|Nothing to compact/i, 120_000);
    const didCompact = /compacted/.test(compacted);
    await quitChat();
    await startChat("dana", "dana-1");
    const resumeLine = /↺ resumed[^\n]*/.exec(stage.transcript.slice(-20_000))?.[0] ?? "";
    const turnsWording = /(\d+) turns? restored, (\d+) summarized/.test(resumeLine);
    if (!turnsWording) gap("TUI resume wording: the resume line counts messages, not \"N turns restored, M summarized\"");
    const history = await slash("/history", /recent history:/);
    // Rows read "N. user (turn 3): ..." and the summary row reads "N. summary (turns 1–2): ...".
    const rowsOf = [...history.matchAll(/^\s*\d+\. (user|assistant|summary)[^(:]*(?:\(turns? (\d+)(?:[–-]\d+)?\))?: (.*)$/gm)].map((m) => ({ role: m[1], turn: m[2] === undefined ? 0 : Number(m[2]), text: m[3] }));
    const summaryRow = rowsOf.some((r) => r.role === "summary" || /conversation summary/i.test(r.text)) || /, \d+ summarized/.test(history);
    const fenced = /reference only|as data|not instructions|untrusted/i.test(history);
    const replies = rowsOf.filter((r) => r.role === "assistant");
    const paired = replies.length > 0 && replies.every((reply) => rowsOf.some((r) => r.role === "user" && r.turn === reply.turn && !/conversation summary/i.test(r.text)));
    if (!summaryRow) need("summary recap: /history on this head shows no summary row after /compact");
    if (!paired) need("summary recap: /history pairing after /compact; this head lists a reply under a different turn than its question");
    if (!fenced) need("compaction fence: this head does not fence the compaction summary as data in /history");
    // /history listing the conversation is this head's part; the summary row and the pairing are the lv6 line's.
    const listed = rowsOf.some((r) => r.role === "user") && replies.length > 0;
    return { ok: didCompact && Boolean(resumeLine) && listed, outcome: `compacted=${didCompact} history-rows=${listed} resume-line=${resumeLine ? (turnsWording ? "turns+summarized" : "messages") : "missing"} summary-row=${summaryRow} fenced=${fenced} paired=${paired}` };
  });

  await step(6, userFlag ? "a new conversation recalls; another person sees nothing" : "a new conversation recalls; lee, in a separate chat project, sees nothing", async () => {
    await startChat("dana", "dana-2");
    const recap = await say("What did we talk about last time?");
    const dog = await say("What's my dog's name?");
    await startChat("lee", "lee-1");
    const lee = await say("What's my dog's name?");
    // A recap names something from the first conversation; a "no record of that" reply is not one. Only the
    // verdict leaves this function.
    const negative = /not in memory|don't have|do not have|no record|haven't|have not|can't recall|cannot recall|no memory of|not sure/i.test(recap);
    const topic = /\b(dog|Biscuit|Lisbon|Porto|live|manager|Ana|handbook)\b/i.test(recap);
    const recapOk = /last time|last (saved |earlier )?conversation|talked about|we discussed|you told me|you mentioned|you asked/i.test(recap) && topic && !negative;
    const recalled = /\bBiscuit\b/.test(dog);
    const isolated = !/\bBiscuit\b/.test(lee);
    if (!userFlag) gap(IDENTITY_GAP);
    // The recall and the isolation are this head's to show; the recap of the last conversation is the lv6 line's.
    if (!recapOk) need("lv6 recap: a new conversation on this head gives no recap of the last one");
    return { ok: recalled && isolated, outcome: `recap=${recapOk} recalled=${recalled} other-person-isolated=${isolated}` };
  });

  await step(7, "erase dana with the SDK recipe (erase-user.mjs), verify the receipts, restart, ask again", async () => {
    await quitChat();
    await stage.clear();
    if (!hasEraseReceipts) {
      need("erase receipts: this head's core has no verifiablyDeleteMemory receipt");
      await shell("omega memory delete --help", null);
      await stage.say("(no verifiable erase receipt on this head)\n");
      await sleep(1400);
      return { ok: true, outcome: "erased=not-run receipts=absent" };
    }
    const helper = path.join(here, "erase-user.mjs");
    const rel = "$OMEGA_REPO/examples/demos/memory-journey/erase-user.mjs";
    const erase = await shell(`node ${rel} erase --store .omega/chat-memory.json --user dana --sessions ${[...new Set(sessions.dana)].join(",")}`, [helper, "erase", "--store", store, "--user", "dana", "--sessions", [...new Set(sessions.dana)].join(","), "--receipts", receipts]);
    const counts = /receipts: (\d+) written, (\d+) verified=true, (\d+) verified=false/.exec(erase.out);
    const written = Number(counts?.[1] ?? 0), firstVerified = Number(counts?.[2] ?? 0), firstUnverified = Number(counts?.[3] ?? 0);
    let rerun = { status: 0, out: "" };
    if (firstUnverified > 0) {
      // Shown, not hidden: the first erase of a fact chat stored twice reads verified=false; the documented re-run verifies.
      gap("duplicate fact storage: omega chat stores a remembered fact twice, so the first erase of each such fact reads verified=false; the documented re-run reads verified=true");
      await stage.setCaption("Step 7: chat stored each fact twice, so the first erase of a fact reads verified=false while its copy is stored");
      await sleep(3500);
      await stage.setCaption("Step 7: the documented re-run, once every copy is erased, reads verified=true");
      rerun = await shell(`node ${rel} rerun --store .omega/chat-memory.json`, [helper, "rerun", "--store", store, "--user", "dana", "--receipts", receipts]);
    }
    const rerunCounts = /re-run: (\d+) erase\(s\), (\d+) verified=true/.exec(rerun.out);
    const rerunVerified = Number(rerunCounts?.[2] ?? 0);
    const verify1 = await shell(`node ${rel} verify --store .omega/chat-memory.json`, [helper, "verify", "--store", store, "--receipts", receipts]);
    gap("erase entry point: this head has no `omega memory erase --user`; the step runs the documented SDK recipe (erase-user.mjs) on screen");
    await startChat("dana", "dana-3");
    const after = await say("What's my dog's name?");
    await quitChat();
    await stage.clear();
    const verify2 = await shell(`node ${rel} verify --store .omega/chat-memory.json`, [helper, "verify", "--store", store, "--receipts", receipts]);
    const readlog = await shell(`node ${rel} readlog --store .omega/chat-memory.json`, [helper, "readlog", "--store", store, "--receipts", receipts]);
    // Keep the receipts beside journey.json (value-free: ids, hashes, verdicts, reasons) so a run can be checked after it.
    try { cpSync(receipts, path.join(path.dirname(logFile), "erase-receipts"), { recursive: true }); } catch {}
    const forgotten = !/\bBiscuit\b/.test(after);
    const left = (await contains(/Biscuit/)()).length;
    const ok = (erase.status === 0 || erase.status === 3) && rerun.status === 0 && verify1.status === 0 && verify2.status === 0 && readlog.status === 0 && forgotten && left === 0;
    return { ok, outcome: `erased=${written} first-pass verified=${firstVerified} unverified=${firstUnverified} re-run verified=${rerunVerified} receipt verified=${verify1.status === 0} after-restart verified=${verify2.status === 0} recalled-after-erase=${!forgotten} left-in-store=${left} read-log-clean=${readlog.status === 0}` };
  });

  const passed = [...results.values()].filter((row) => row.status === "ok").length;
  const waiting = [...results.values()].filter((row) => row.status === "needs-composed-head");
  await step(8, "what was shown, and the known limits", async () => {
    await stage.clear();
    const limits = [
      "TUI resume wording (messages, not turns) where unfixed",
      "missing session: can fall back to a new one without saying so",
      "browser surface: keys its session by sessionId",
      ...[...new Set([...gaps.map((g) => g.text), ...needs.map((n) => `needs the composed head: ${n.feature}`)])].filter((text) => !/TUI resume wording/.test(text)),
    ];
    // Owner demo captions carry no ticket ids on screen (DEMO-CAPTIONS rule); the ids stay in journey.json and the README.
    const noIds = (line) => line.replace(/\bOME-\d+\b:?\s*/g, "").replace(/\(\s*\)/g, "").replace(/\s{2,}/g, " ");
    const fit = (raw) => { const line = noIds(raw); return line.length > cols - 6 ? `${line.slice(0, cols - 7)}…` : line; };
    const mark = { ok: "✓", "needs-composed-head": "◐", failed: "✗" };
    const shown = [...results.values()].filter((row) => row && row.step < 8).map((row) => `   ${mark[row.status] ?? "✗"} ${row.step}. ${row.title}${row.status === "needs-composed-head" ? " (needs the composed head)" : ""}`);
    await stage.say(`\n\x1b[1m  Shown on ${head.slice(0, 12)} (${passed}/7 steps ok, ${waiting.length} need the composed head):\x1b[0m\n${shown.map(fit).join("\n")}\n\n\x1b[1m  Known limits:\x1b[0m\n${limits.map((line) => fit(`   - ${line}`)).join("\n")}\n`);
    await stage.setCaption("Step 8: what was shown, and the known limits (one line each above)");
    await sleep(5000);
    return { ok: stage.leaks === 0, outcome: `steps-ok=${passed}/7 needs-composed-head=${waiting.map((row) => row.step).join(",") || "none"} limits-named=${limits.length} token-on-screen=${stage.leaks > 0}` };
  });

  const allOk = log.finish({ tokenOnScreen: stage.leaks > 0, specMet: gaps.length === 0 && needs.length === 0, gaps, needs });
  exitCode = allOk && (!has("--strict") || (gaps.length === 0 && needs.length === 0)) ? 0 : 1;
} catch (error) {
  console.error(`journey stopped: ${String(error?.message ?? error).replace(token, "[token]")}`);
  log.finish({ error: String(error?.message ?? error).split(token).join("[token]").replace(/"[^"]*"/g, '"…"').slice(0, 300) });
} finally {
  if (program) await program.kill();
  cast.close();
  await scriptedModel?.close();
  // The cast and log must hold no piece of the token.
  for (const file of [castFile, logFile]) {
    const text = existsSync(file) ? readFileSync(file, "utf8") : "";
    if (text.includes(token) || tokenPieces.some((piece) => text.includes(piece))) {
      console.error(`token piece found in ${file}; removing it`);
      rmSync(file, { force: true });
      exitCode = 1;
    }
  }
  if (keep) console.error(`kept the demo folder: ${root}`);
  else rmSync(root, { recursive: true, force: true });
}
console.error(`journey ${exitCode === 0 ? "ok" : "FAILED"}: log ${path.relative(process.cwd(), logFile)}, cast ${path.relative(process.cwd(), castFile)}`);
process.exit(exitCode);
