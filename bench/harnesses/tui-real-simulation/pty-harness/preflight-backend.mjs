import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { outcome } from "./outcome.mjs";
import { preflightOuterTimeoutMs } from "./preflight-timeout.mjs";
import { collectExactScreenEvidence } from "./exact-screen-evidence.mjs";
import { bindExactTimelineEvidence, collectExactTimelineEvidence } from "./exact-timeline-evidence.mjs";
import { assertRequiredModelPolicy } from "./release-model-policy.mjs";
import { verifyPtyActionReceipt } from "./pty-action-log.mjs";
import {
  compareTerminalScreenModels,
  screenContentFingerprint,
} from "./screen-content-fingerprint.mjs";
import {
  tuiSimulationRunsDir,
  tuiSimulationWorkspaceDir,
} from "./runtime-paths.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const programDir = resolve(here, "..");
const stamp = new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14);

const defaultPrompt = "Reply with the exact token OMEGA_PREFLIGHT_OK and no other words.";
const commonBackends = [
  "echo",
  "gateway",
  "anthropic",
  "openai",
  "google",
  "groq",
  "openrouter",
  "deepseek",
  "xai",
];

const args = process.argv.slice(2);
const backends = [];
let timeout = Number(process.env.TUI_SIM_PREFLIGHT_TIMEOUT_MS ?? 60000);
let prompt = process.env.TUI_SIM_PREFLIGHT_PROMPT ?? defaultPrompt;
let label = process.env.TUI_SIM_PREFLIGHT_LABEL ?? `preflight-${stamp}`;
let outDir;
let allCommon = false;
let extraOmegaArgs = [];

for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === "--") {
    extraOmegaArgs = args.slice(i + 1);
    break;
  } else if (arg === "--timeout") {
    timeout = Number(args[++i] ?? timeout);
  } else if (arg === "--prompt") {
    prompt = args[++i] ?? prompt;
  } else if (arg === "--label") {
    label = args[++i] ?? label;
  } else if (arg === "--out-dir") {
    outDir = args[++i];
  } else if (arg === "--all-common") {
    allCommon = true;
  } else if (arg === "--help" || arg === "-h") {
    console.error("usage: node preflight-backend.mjs [backend...] [--all-common] [--timeout ms] [--label label] [--out-dir dir] [--prompt text] [-- extraOmegaArg...]");
    process.exit(2);
  } else if (arg.startsWith("--")) {
    console.error(`unknown option: ${arg}`);
    process.exit(2);
  } else {
    backends.push(arg);
  }
}

if (!Number.isFinite(timeout)) {
  console.error("preflight timeout must be a finite number");
  process.exit(2);
}

const selectedBackends = allCommon
  ? commonBackends
  : backends.length > 0
    ? backends
    : [process.env.TUI_SIM_BACKEND ?? "anthropic"];
const baseRunsDir = process.env.TUI_SIM_PREFLIGHT_RUNS_DIR ?? process.env.TUI_SIM_RUNS_DIR ?? tuiSimulationRunsDir();
const runDir = resolve(outDir ?? resolve(baseRunsDir, label));
const workspaceBase = resolve(process.env.TUI_SIM_WORKSPACE_DIR ?? tuiSimulationWorkspaceDir());
mkdirSync(runDir, { recursive: true });
mkdirSync(workspaceBase, { recursive: true });

try {
  assertRequiredModelPolicy(extraOmegaArgs);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(2);
}

function safeId(value) {
  return String(value ?? "backend").replace(/[^\w.-]+/g, "_").slice(0, 80);
}

function parseJsonOutput(stdout, stderr, fallback) {
  const text = (stdout || "").trim();
  if (text.length === 0) return { ...fallback };
  try {
    return JSON.parse(text);
  } catch {
    const lines = text.split("\n").filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        return JSON.parse(lines.slice(i).join("\n"));
      } catch {
        // Try the next earlier line as the start of the JSON object.
      }
    }
    return { ...fallback, parseError: (stdout || stderr || "").slice(-500) };
  }
}

function diagnose(outPath) {
  if (!existsSync(`${outPath}.txt`)) {
    return { diagError: "capture text file missing" };
  }
  const diagRun = spawnSync("node", [resolve(here, "diagnose.mjs"), `${outPath}.txt`, "-", "OMEGA_PREFLIGHT_OK"], {
    cwd: here,
    encoding: "utf8",
  });
  return parseJsonOutput(diagRun.stdout, diagRun.stderr, {
    diagStatus: diagRun.status,
    diagSignal: diagRun.signal,
    diagError: diagRun.error?.message,
  });
}

function timeline(outPath) {
  if (!existsSync(`${outPath}.txt`)) {
    return { timelineError: "capture text file missing" };
  }
  const timelinePath = `${outPath}.timeline.json`;
  const timelineRun = spawnSync("node", [resolve(here, "timeline.mjs"), `${outPath}.txt`, timelinePath], {
    cwd: here,
    encoding: "utf8",
  });
  const text = (timelineRun.stdout || "").trim();
  try {
    const parsed = JSON.parse(text || "{}");
    return { path: timelinePath, summary: parsed.summary };
  } catch {
    return {
      path: timelinePath,
      timelineStatus: timelineRun.status,
      timelineSignal: timelineRun.signal,
      timelineError: timelineRun.error?.message ?? (timelineRun.stderr || timelineRun.stdout || "").slice(-500),
    };
  }
}

function screenSnapshot(outPath) {
  if (!existsSync(outPath)) {
    return { snapshotError: "raw capture missing" };
  }
  const snapshotPath = `${outPath}.screen.json`;
  const snapshotRun = spawnSync("node", [resolve(here, "screen-snapshot.mjs"), outPath, snapshotPath], {
    cwd: here,
    encoding: "utf8",
  });
  const text = (snapshotRun.stdout || "").trim();
  try {
    const parsed = JSON.parse(text || "{}");
    return {
      path: snapshotPath,
      countsPartial: parsed.countsPartial === true,
      repaintCount: parsed.repaintCount,
      lineCount: parsed.final?.lineCount,
      frameCount: Array.isArray(parsed.frames) ? parsed.frames.length : undefined,
      ...(Array.isArray(parsed.final?.lines) ? { content: screenContentFingerprint(parsed.final.lines) } : {}),
    };
  } catch {
    return {
      path: snapshotPath,
      snapshotStatus: snapshotRun.status,
      snapshotSignal: snapshotRun.signal,
      snapshotError: snapshotRun.error?.message ?? (snapshotRun.stderr || snapshotRun.stdout || "").slice(-500),
    };
  }
}

const results = [];
for (const backend of selectedBackends) {
  const id = safeId(backend);
  const workspace = resolve(workspaceBase, `${label}-${id}`);
  mkdirSync(workspace, { recursive: true });
  const out = resolve(runDir, `${id}.raw`);
  process.stderr.write(`\n[preflight] backend=${backend} timeout=${timeout}ms\n`);

  const outerTimeout = preflightOuterTimeoutMs(timeout);

  const run = spawnSync("node", [resolve(here, "run-task.mjs"), prompt, String(timeout), out, ...extraOmegaArgs], {
    cwd: here,
    env: { ...process.env, TUI_SIM_BACKEND: backend, PTY_WS: workspace },
    encoding: "utf8",
    ...(outerTimeout !== undefined ? { timeout: outerTimeout } : {}),
  });
  const verdict = parseJsonOutput(run.stdout, run.stderr, {
    ok: false,
    runnerStatus: run.status,
    runnerSignal: run.signal,
    runnerError: run.error?.message,
  });
  const diag = diagnose(out);
  const exactScreen = collectExactScreenEvidence(out, {
    outPath: `${out}.xterm.json`,
    relativeTo: runDir,
    columns: process.env.TUI_SIM_COLS ?? 100,
    rows: process.env.TUI_SIM_ROWS ?? 40,
  });
  const inputActions = {
    ...verifyPtyActionReceipt(`${out}.actions.jsonl`, verdict.actions, {
      sizeBytes: exactScreen.capture?.rawBytes,
      sha256: exactScreen.capture?.rawSha256,
    }),
    path: `${id}.raw.actions.jsonl`,
  };
  const renderedTimeline = await collectExactTimelineEvidence(out, `${out}.actions.jsonl`, {
    outPath: `${out}.xterm-timeline.json.gz`,
    relativeTo: runDir,
    columns: process.env.TUI_SIM_COLS ?? 100,
    rows: process.env.TUI_SIM_ROWS ?? 40,
  });
  const exactTimeline = bindExactTimelineEvidence(renderedTimeline, exactScreen, inputActions);
  const screen = screenSnapshot(out);
  const screenModelAgreement = compareTerminalScreenModels(screen, exactScreen);
  const summary = outcome(verdict, diag, undefined, exactScreen, inputActions, exactTimeline);
  const result = {
    backend,
    verdict,
    diag,
    summary,
    timeline: timeline(out),
    screen,
    screenModelAgreement,
    exactScreen,
    inputActions,
    exactTimeline,
    out,
  };
  results.push(result);
  process.stderr.write(`  -> preflightOk=${summary.taskOk} uiOk=${summary.uiOk} terminal=${exactScreen.ok} actions=${inputActions.ok} frames=${exactTimeline.frameCount ?? 0} timeline=${exactTimeline.ok} reason=${summary.reason} answered=${diag.answered} providerError=${diag.providerError}\n`);
}

const usableBackends = results.filter((result) => result.summary.taskOk).map((result) => result.backend);
const output = {
  label,
  runDir,
  prompt,
  ok: usableBackends.length > 0,
  usableBackends,
  results,
};
writeFileSync(resolve(runDir, "preflight.json"), `${JSON.stringify(output, null, 2)}\n`);
console.log(JSON.stringify(output, null, 2));
process.exit(output.ok ? 0 : 1);
