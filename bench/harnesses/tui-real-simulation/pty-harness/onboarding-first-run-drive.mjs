/**
 * FIRST RUN, for real. Drive `omega chat` in a REAL PTY as somebody who has never run it:
 * no `.omega/chat.config.json`, no `~/.omega/connect.json`, an empty workspace, and — critically —
 * an ENV ALLOWLIST rather than `...process.env`, so a provider key that happens to live in the
 * operator's shell cannot make a "brand new machine" simulation quietly false.
 *
 *   node onboarding-first-run-drive.mjs <label> [leg ...]
 *
 * Legs:
 *   coldstart   plain `omega chat`, nothing configured — the auto-onboard screen
 *   steps       walk /getstarted 1..N and read every screen
 *   picker      the model picker (step 3) and `/getstarted use <provider>`
 *   vertex      `/getstarted use vertex` — the house model, service-account auth
 *   satask      GOOGLE_APPLICATION_CREDENTIALS set: does onboarding SEE it?
 *   firsttask   type a real task with nothing configured — what does a new user get?
 *   persist     after `use`, relaunch in the same HOME and read the backend it starts on
 *
 * Screens are written to $DRIVE_OUT. Every capture is asserted against a source-derived marker or is
 * explicitly labelled exploratory; the structured report fails the run when an assertion fails.
 */
import { spawn } from "node-pty";
import { createLiveScreen } from "./live-screen.mjs";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildRunReport, classifyCapture, classifyLeg } from "./onboarding-first-run-drive-classifier.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "../../../..");
const LABEL = process.argv[2] ?? "run";
const REQUESTED = process.argv.slice(3);
const LEGS = new Set(REQUESTED.length > 0 ? REQUESTED : ["coldstart", "steps", "picker", "vertex"]);
const OUT = process.env.DRIVE_OUT ?? join(tmpdir(), `omega-onboarding-${LABEL}`);
mkdirSync(OUT, { recursive: true });

const ESC = "";
const CR = "\r";
const COLS = 110;
const ROWS = 42;
const VERTEX_MODEL = "gemini-3.5-flash";
const VERTEX_SELECTION = new RegExp(
  `Google Vertex AI[^\\n]*(?:selected \\(model ${VERTEX_MODEL}\\)|set as your provider \\(model ${VERTEX_MODEL}\\))`,
  "i"
);
const VERTEX_RELAUNCH = new RegExp(VERTEX_MODEL, "i");
const VERTEX_STATUS = new RegExp(`model:\\s*${VERTEX_MODEL}.*provider:\\s*vertex`, "i");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** OnboardingWizard arms skip with uppercase S; Enter confirms the pending action. */
async function confirmSkip(app, waitMs = 1200) {
  app.term.write("S");
  await sleep(250);
  app.term.write(CR);
  await sleep(waitMs);
}

/**
 * A brand-new machine's environment. NOT `...process.env`: this operator's shell can carry
 * ANTHROPIC_API_KEY / GOOGLE_APPLICATION_CREDENTIALS / OPENAI_API_KEY, and inheriting them would make
 * `detectProviders` report configured rows in a run whose whole premise is that nothing is configured.
 */
function cleanEnv(dir, extra = {}) {
  return {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: join(dir, "home"),
    OMEGA_HOME: join(dir, "home", ".omega"),
    TERM: "xterm-256color",
    LANG: "en_US.UTF-8",
    FORCE_COLOR: "1",
    ...extra
  };
}

function newWorkspace() {
  const dir = mkdtempSync(join(tmpdir(), "omega-firstrun-"));
  mkdirSync(join(dir, "work"), { recursive: true });
  mkdirSync(join(dir, "home"), { recursive: true });
  return dir;
}

function launch(dir, { args = [], env = {} } = {}) {
  const screen = createLiveScreen({ columns: COLS, rows: ROWS });
  let raw = "";
  const cli = process.env.OMEGA_CLI ?? join(REPO, "packages", "cli", "dist", "index.js");
  const term = spawn(process.execPath, [cli, "chat", ...args], {
    name: "xterm-256color",
    cols: COLS,
    rows: ROWS,
    cwd: join(dir, "work"),
    env: cleanEnv(dir, env)
  });
  let exited = false;
  term.onData((d) => { raw += d; screen.write(d); });
  term.onExit(() => { exited = true; });
  return {
    term,
    raw: () => raw,
    exited: () => exited,
    view: () => screen.drain(),
    async type(text, perCharMs = 8) {
      for (const ch of text) { term.write(ch); await sleep(perCharMs); }
    },
    async submit(text) {
      await this.type(text);
      await sleep(250);
      term.write(CR);
    },
    /**
     * Submit a SLASH command. Typing `/foo` opens the completion dropdown, which owns Enter — the
     * footer flips to "⏎ run command" and the keystroke picks a completion instead of sending the
     * line. Measured: `submit("/getstarted")` left `/onboard` sitting in the composer, and every
     * keystroke after it appended as text (`/onboard 2S`) while the wizard never opened.
     *
     * Esc dismisses the dropdown; the wait after it is not cosmetic. The Composer decodes ESC
     * followed by CR inside COMPOSER_ALT_ENTER_MS (40ms) as ⌥⏎ — a NEWLINE — because that is how a
     * live PTY delivers Option+Enter, so a back-to-back Esc+Enter types a newline rather than
     * sending. 300ms clears it with margin on a loaded machine.
     */
    async submitCommand(text) {
      await this.type(text);
      await sleep(250);
      term.write(ESC);
      await sleep(300);
      term.write(CR);
    },
    async waitFor(re, timeoutMs) {
      const end = Date.now() + timeoutMs;
      while (Date.now() < end && !exited) {
        if (re.test(await screen.drain())) return true;
        await sleep(200);
      }
      return false;
    },
    kill() { try { term.kill(); } catch { /* already gone */ } }
  };
}

const LEG_RESULTS = [];
let activeCaptures;

/** Write and classify a screen. Unchecked captures are rejected by the pure classifier. */
async function dump(app, name, expectOrOptions) {
  const view = await app.view();
  writeFileSync(join(OUT, `${name}-view.txt`), view);
  writeFileSync(join(OUT, `${name}-raw.txt`), app.raw());
  console.log(`\n================ ${name} ================`);
  console.log(view);
  const options = expectOrOptions instanceof RegExp ? { expect: expectOrOptions } : (expectOrOptions ?? {});
  const capture = classifyCapture({ name, view, ...options });
  activeCaptures.push(capture);
  console.log(`capture result: ${capture.status}${capture.reason ? ` (${capture.reason})` : ""}`);
  return view;
}

function reportResults() {
  const report = buildRunReport({ output: OUT, legs: LEG_RESULTS });
  for (const leg of LEG_RESULTS) {
    console.log(`leg result: ${leg.leg}=${leg.status}${leg.reason ? ` (${leg.reason})` : ""}`);
  }
  console.log(`\nONBOARDING_RUN_RESULT ${JSON.stringify(report)}`);
  if (report.exitCode !== 0) process.exitCode = report.exitCode;
}

/** Answer the trust ceremony with its SAFE outcome so the session can proceed. */
async function clearTrust(app) {
  if (await app.waitFor(/trust check|trust this directory/i, 25_000)) {
    app.term.write(ESC);
    await sleep(900);
    return true;
  }
  return false;
}

async function legColdstart() {
  const dir = newWorkspace();
  const app = launch(dir, {});
  // A new directory asks for trust first; setup, and the login menu over it when no model is
  // connected, open only after that answer.
  await clearTrust(app);
  await app.waitFor(/no AI model is connected|log in \/ add a provider/i, 30_000);
  await sleep(800);
  await dump(app, "01-coldstart-first-screen", /no AI model is connected yet|log in \/ add a provider/i);
  app.kill();
  await sleep(400);
  console.log(`config written: ${existsSync(join(dir, "work", ".omega", "chat.config.json"))}`);
}

async function legSteps() {
  const dir = newWorkspace();
  const app = launch(dir, { args: ["--no-onboarding", "--trust-directory", "trusted"] });
  await app.waitFor(/type a task|what do you want/i, 60_000);
  await sleep(1200);

  // WALK THE WIZARD THE WAY IT ACTUALLY WORKS.
  //
  // This loop used to submit `/getstarted 1` … `/getstarted 6` and dump six files, which read like
  // six steps. It was not. `slash.ts` routes `/getstarted` to the overlay and DROPS its arguments in
  // the default TUI, so every one of those was a bare `/getstarted`; the trailing digit was landing
  // in the overlay as a quick-pick by accident. Steps 4-6 were never rendered at all — step 3 opens
  // the auth-method menu, whose own `1-4 quick-pick` swallowed the next digit and fired browser
  // login, so the last three captures were the post-login chooser under a step-N filename.
  //
  // Open the wizard ONCE, take the guided path, then advance with `S` (skip step). Not Enter and not
  // `→`: on the login step both mean "connect a model" when no provider is configured, so advancing
  // with them opens a browser instead of showing the next screen.
  await app.submitCommand("/getstarted");
  await sleep(1500);
  await dump(app, "02-getstarted-00-chooser", /how do you want to start\?/i);
  app.term.write("2"); // guided path — "look around first"
  await sleep(300);
  app.term.write("\r"); // the digit only highlights the row
  await sleep(1500);

  // Six steps, six files, each named for the step it actually shows. The previous shape dumped the
  // CHOOSER as "step-1" and shifted every later file down by one, so the last step (6/6) was never
  // captured at all while six files sat on disk looking like a complete walk.
  for (const step of ["1", "2", "3", "4", "5", "6"]) {
    await dump(app, `02-getstarted-step-${step}`, new RegExp(`step ${step}/6`));
    await confirmSkip(app, 1500);
  }
  app.kill();
}

async function legPicker() {
  const dir = newWorkspace();
  const app = launch(dir, { args: ["--no-onboarding", "--trust-directory", "trusted"] });
  await app.waitFor(/type a task|what do you want/i, 60_000);
  await sleep(1200);

  // REACH THE MODEL STEP THE WAY A PERSON DOES.
  //
  // This used to `submit("/getstarted 3")` and dump the result as "03-model-picker". It never showed
  // the picker: `submit` does not dismiss the slash completion dropdown, which owns Enter, and
  // `slash.ts` drops `/getstarted`'s arguments in the default TUI anyway. The file on disk was the
  // opening chooser under a picker's name — the same way steps 4-6 were the post-login chooser under
  // theirs.
  //
  // Open once, take the guided path, then advance with `S` to step 3 (welcome -> login -> model).
  await app.submitCommand("/getstarted");
  await sleep(1500);
  app.term.write("2"); // guided
  await sleep(300);
  app.term.write("\r");
  await sleep(1200);
  await confirmSkip(app, 1000); // step 1 -> 2 (login)
  await confirmSkip(app, 1500); // step 2 -> 3 (model)
  await dump(app, "03-model-picker", /step 3\/6|enter use this model/i);

  // `/getstarted use <provider>` reaches the TEXT wizard only under `--classic`; in the default TUI
  // the overlay swallows the arguments. Drive it where it actually exists, so a failure here means
  // the command is broken rather than that it was never invoked.
  app.kill();
  const classic = launch(dir, { args: ["--classic", "--no-onboarding", "--trust-directory", "trusted"] });
  await classic.waitFor(/type a task|omega/i, 60_000);
  await sleep(1200);
  await classic.submit("/getstarted use anthropic");
  await sleep(2500);
  await dump(classic, "03b-use-anthropic-no-key", /selected \(model|One thing left/i);
  classic.kill();
}

async function legVertex() {
  const dir = newWorkspace();
  // `/getstarted use <provider>` is the classic/text wizard path; the default TUI owns slash completion.
  const app = launch(dir, { args: ["--classic", "--no-onboarding", "--trust-directory", "trusted"] });
  await app.waitFor(/type a task|omega/i, 60_000);
  await sleep(1200);
  await app.submit("/getstarted use vertex");
  await sleep(2500);
  await dump(app, "04-getstarted-use-vertex", VERTEX_SELECTION);
  await app.submit("/getstarted use vertex-ai");
  await sleep(2500);
  await dump(app, "04b-getstarted-use-vertex-ai-alias", VERTEX_SELECTION);
  app.kill();
}

async function legSaTask() {
  const sa = process.env.PROBE_SA_PATH;
  if (sa === undefined || !existsSync(sa)) {
    console.log(`EXPLORATORY satask — PROBE_SA_PATH unset or missing (${sa ?? "unset"})`);
    return { exploratory: "service-account leg requires an operator-supplied PROBE_SA_PATH" };
  }
  const dir = newWorkspace();
  const app = launch(dir, {
    args: ["--no-onboarding", "--trust-directory", "trusted"],
    env: { GOOGLE_APPLICATION_CREDENTIALS: sa }
  });
  await app.waitFor(/type a task|what do you want/i, 60_000);
  await sleep(1200);
  // Reach the model step the way a person does. `submit("/getstarted 3")` never got here: the slash
  // completion dropdown owns Enter, and `slash.ts` drops `/getstarted`'s arguments in the default
  // TUI — so this used to dump the opening chooser under a picker's filename, exactly like the
  // steps and picker legs did before 0b93fc93 / 898d0e3a.
  await app.submitCommand("/getstarted");
  await sleep(1500);
  app.term.write("2"); // guided
  await sleep(300);
  app.term.write("\r");
  await sleep(1200);
  await confirmSkip(app, 1000); // -> login step
  await confirmSkip(app, 1500); // -> model step
  await dump(app, "05-picker-with-service-account-set", /via env/i);
  app.kill();
}

async function legFirstTask() {
  const dir = newWorkspace();
  const app = launch(dir, { args: ["--trust-directory", "trusted"] });
  await app.waitFor(/omega|type a task|setup/i, 60_000);
  await sleep(3000);
  await dump(app, "06a-firsttask-before", /how do you want to start\?|type a task/i);
  await app.submit("what files are in this folder?");
  await sleep(12_000);
  await dump(app, "06b-firsttask-after", { exploratory: "Keyless task execution depends on the configured backend response; the pre-task screen is asserted above." });
  app.kill();
}

/**
 * The money screen: pick the house model in the wizard, quit, and relaunch — does the SECOND session
 * actually come up on it? `/getstarted use <x>` reaches the text wizard only in `--classic`
 * (slash.ts routes `/getstarted` to the overlay and drops its arguments in the default TUI).
 */
async function legPersist() {
  const sa = process.env.PROBE_SA_PATH;
  const saEnv = sa !== undefined && existsSync(sa) ? { GOOGLE_APPLICATION_CREDENTIALS: sa } : {};
  const dir = newWorkspace();
  const app = launch(dir, { args: ["--classic", "--no-onboarding", "--trust-directory", "trusted"], env: saEnv });
  await sleep(7000);
  await app.submit("/getstarted use vertex");
  await sleep(3000);
  await dump(app, "07a-persist-use-vertex", VERTEX_SELECTION);
  app.kill();
  await sleep(800);
  const cfgPath = join(dir, "work", ".omega", "chat.config.json");
  console.log(`\nchat.config.json exists=${existsSync(cfgPath)}`);
  if (existsSync(cfgPath)) console.log(readFileSync(cfgPath, "utf8"));
  // Second session: no --backend, no --model. Whatever it starts on came from the saved choice.
  const app2 = launch(dir, { args: ["--trust-directory", "trusted"], env: saEnv });
  await app2.waitFor(/type a task|what do you want|how do you want to start/i, 60_000);
  await sleep(5000);
  await dump(app2, "07b-persist-relaunch", VERTEX_RELAUNCH);
  await app2.submitCommand("/status");
  await sleep(4000);
  await dump(app2, "07c-persist-status", VERTEX_STATUS);
  app2.kill();
}

/**
 * The FIRST-RUN wizard's own model step, reached by keyboard exactly as a new user reaches it:
 * cold start → "2. look around first" (guided) → → → to the model step. This is the picker that
 * matters; `/getstarted 3`'s text picker is unreachable in the TUI (slash.ts routes `/getstarted`
 * to the overlay and DROPS its arguments).
 */
async function legWizardModelStep() {
  const dir = newWorkspace();
  const app = launch(dir, { env: process.env.PROBE_SA_PATH !== undefined && process.env.PROBE_WITH_SA === "1"
    ? { GOOGLE_APPLICATION_CREDENTIALS: process.env.PROBE_SA_PATH }
    : {} });
  await app.waitFor(/how do you want to start/i, 60_000);
  await sleep(1200);
  app.term.write("2");
  await sleep(300);
  app.term.write("\r");
  await sleep(1500);
  await dump(app, "08a-wizard-guided-welcome", /your terminal agent|step 1\/6/i);
  // `S` arms "skip step" and Enter confirms it. Right-arrow is NOT usable here: on the login step it
  // opens the auth-method menu instead of advancing, and the menu then swallows every further arrow.
  for (let i = 1; i <= 2; i += 1) {
    await confirmSkip(app);
    await dump(app, `08b-wizard-step-plus${i}`, new RegExp(`step ${i + 1}\\/6|${i === 1 ? "no model connected yet" : "choose where your agent thinks"}`, "i"));
  }
  app.kill();
}

/** `/model` — the same merged provider list, on the surface a returning user uses. */
async function legModelCommand() {
  const dir = newWorkspace();
  const app = launch(dir, {
    args: ["--no-onboarding", "--trust-directory", "trusted"],
    env: process.env.PROBE_WITH_SA === "1" && process.env.PROBE_SA_PATH !== undefined
      ? { GOOGLE_APPLICATION_CREDENTIALS: process.env.PROBE_SA_PATH }
      : {}
  });
  await app.waitFor(/type a task/i, 60_000);
  await sleep(1200);
  await app.submit("/model");
  await sleep(3000);
  await dump(app, "09-model-command-picker", /choose where your agent thinks from|no models available|model picker/i);
  app.kill();
}

/** Line mode (`--plain`) is the ONLY surface where `/getstarted <args>` reaches the text wizard. */
async function legPlainWizard() {
  const dir = newWorkspace();
  const app = launch(dir, {
    args: ["--classic", "--no-onboarding", "--trust-directory", "trusted"],
    env: process.env.PROBE_WITH_SA === "1" && process.env.PROBE_SA_PATH !== undefined
      ? { GOOGLE_APPLICATION_CREDENTIALS: process.env.PROBE_SA_PATH }
      : {}
  });
  await sleep(6000);
  await app.submit("/getstarted 3");
  await sleep(3000);
  await dump(app, "10a-plain-getstarted-3", /setup 3\/6|pick your AI|Pick your AI/i);
  await app.submit("/getstarted use vertex");
  await sleep(3000);
  await dump(app, "10b-plain-use-vertex", VERTEX_SELECTION);
  app.kill();
}

const LEG_FNS = {
  coldstart: legColdstart,
  wizardmodel: legWizardModelStep,
  modelcmd: legModelCommand,
  plainwizard: legPlainWizard,
  steps: legSteps,
  picker: legPicker,
  vertex: legVertex,
  satask: legSaTask,
  firsttask: legFirstTask,
  persist: legPersist
};

for (const leg of LEGS) {
  const fn = LEG_FNS[leg];
  if (fn === undefined) {
    const result = classifyLeg({ leg, captures: [], error: new Error(`unknown leg ${leg}`) });
    LEG_RESULTS.push(result);
    console.log(`leg result: ${leg}=fail (${result.reason})`);
    continue;
  }
  console.log(`\n########## LEG ${leg} ##########`);
  activeCaptures = [];
  try {
    const outcome = await fn();
    const result = classifyLeg({ leg, captures: activeCaptures, ...outcome });
    LEG_RESULTS.push(result);
  } catch (error) {
    LEG_RESULTS.push(classifyLeg({ leg, captures: activeCaptures, error }));
  } finally {
    activeCaptures = undefined;
  }
}
console.log(`\nscreens in ${OUT}`);
reportResults();
process.exit(process.exitCode ?? 0);
