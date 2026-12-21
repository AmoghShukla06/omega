import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { tuiSimulationRunsDir } from "./runtime-paths.mjs";
import { readOpenAiOauthReadiness } from "./connect-oauth-readiness.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const programDir = resolve(here, "..");

const args = process.argv.slice(2);
let runsDir = process.env.TUI_SIM_RUNS_DIR ?? tuiSimulationRunsDir();
let corpusPath = process.env.TUI_SIM_CORPUS ?? resolve(programDir, "corpus-10k.json");
let seed = Number(process.env.TUI_SIM_NEXT_SEED ?? 4);
let count = Number(process.env.TUI_SIM_NEXT_COUNT ?? 4);
let outPath;
let jsonOnly = false;

for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === "--runs-dir") {
    runsDir = args[++i] ?? runsDir;
  } else if (arg === "--corpus") {
    corpusPath = args[++i] ?? corpusPath;
  } else if (arg === "--seed") {
    seed = Number(args[++i] ?? seed);
  } else if (arg === "--count") {
    count = Number(args[++i] ?? count);
  } else if (arg === "--out") {
    outPath = resolve(args[++i] ?? "");
  } else if (arg === "--json") {
    jsonOnly = true;
  } else if (arg === "--help" || arg === "-h") {
    console.error("usage: node provider-doctor.mjs [--runs-dir dir] [--corpus path] [--seed n] [--count n] [--out path] [--json]");
    process.exit(2);
  } else {
    console.error(`unknown option: ${arg}`);
    process.exit(2);
  }
}

runsDir = resolve(runsDir);
corpusPath = resolve(corpusPath);

const backendEnvVars = {
  echo: [],
  codex: ["OPENAI_API_KEY"],
  gateway: ["OMEGA_GATEWAY_URL", "OMEGA_GATEWAY_API_KEY"],
  anthropic: ["ANTHROPIC_API_KEY", "OMEGA_ANTHROPIC_MODEL"],
  openai: ["OPENAI_API_KEY", "OMEGA_OPENAI_MODEL"],
  google: ["GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_APPLICATION_CREDENTIALS", "GOOGLE_CLOUD_PROJECT", "OMEGA_GOOGLE_MODEL"],
  groq: ["GROQ_API_KEY", "OMEGA_GROQ_MODEL"],
  openrouter: ["OPENROUTER_API_KEY", "OMEGA_OPENROUTER_MODEL"],
  deepseek: ["DEEPSEEK_API_KEY", "OMEGA_DEEPSEEK_MODEL"],
  xai: ["XAI_API_KEY", "OMEGA_XAI_MODEL"],
};

const backendOrder = [
  "echo",
  "codex",
  "gateway",
  "anthropic",
  "openai",
  "google",
  "groq",
  "openrouter",
  "deepseek",
  "xai",
];

const authPaths = [
  "~/.codex/auth.json",
  "~/.codex/config.toml",
  "~/.omega/auth.json",
  "~/.omega/providers.json",
  "~/.config/omega/auth.json",
  ".omega/auth.json",
  ".omega/providers.json",
  ...(process.env.OMEGA_PROVIDERS_FILE ? ["$OMEGA_PROVIDERS_FILE"] : []),
];

function expandPath(path) {
  if (path === "$OMEGA_PROVIDERS_FILE") return process.env.OMEGA_PROVIDERS_FILE;
  if (path.startsWith("~/")) return resolve(homedir(), path.slice(2));
  return resolve(programDir, path);
}

function parseJsonFile(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

function topLevelKeys(value) {
  if (Array.isArray(value)) return [`array(${value.length})`];
  if (value !== null && typeof value === "object") return Object.keys(value).sort();
  return [];
}

function authFileSignals() {
  return authPaths.map((label) => {
    const path = expandPath(label);
    const exists = path !== undefined && existsSync(path);
    let size = 0;
    let keys = [];
    let providerIds = [];
    if (exists) {
      try {
        size = statSync(path).size;
      } catch {
        size = 0;
      }
      const parsed = parseJsonFile(path);
      if (parsed !== undefined) {
        keys = topLevelKeys(parsed);
        if (Array.isArray(parsed.providers)) {
          providerIds = parsed.providers
            .map((provider) => String(provider?.id ?? provider?.name ?? provider?.vendor ?? ""))
            .filter(Boolean)
            .slice(0, 20);
        }
      } else if (String(path).endsWith(".toml")) {
        keys = readFileSync(path, "utf8")
          .split("\n")
          .map((line) => line.trim())
          .filter((line) => /^[A-Za-z0-9_.-]+\s*=/.test(line))
          .map((line) => line.split("=")[0].trim())
          .slice(0, 50);
      } else {
        keys = ["unparseable"];
      }
    }
    return { label, path, exists, size, keys, ...(providerIds.length > 0 ? { providerIds } : {}) };
  });
}

function envSignal(names) {
  return Object.fromEntries(names.map((name) => [name, Boolean(process.env[name])]));
}

function runProgressReport(targetRunsDir = runsDir) {
  const run = spawnSync("node", [
    resolve(here, "progress-report.mjs"),
    "--json",
    "--runs-dir",
    targetRunsDir,
    "--corpus",
    corpusPath,
    "--seed",
    String(seed),
    "--count",
    String(count),
  ], {
    cwd: here,
    encoding: "utf8",
  });
  if (run.status !== 0 || run.error !== undefined) {
    throw new Error(run.error?.message ?? `progress-report exited ${run.status}: ${(run.stderr || run.stdout || "").slice(-1000)}`);
  }
  return JSON.parse(run.stdout || "{}");
}

function isMockBackend(backend) {
  const value = String(backend ?? "").toLowerCase();
  return value === "echo" || value.includes("probe") || value.includes("mock") || value.includes("fixture");
}

function textFor(result) {
  return [
    result?.reason,
    result?.answerPreview,
    result?.providerError === true ? "provider-error" : "",
  ].filter(Boolean).join(" ");
}

function classify(backend, result, openAiOauth) {
  if (result?.taskOk === true) return isMockBackend(backend) ? "mock-control" : "usable";
  if (result === undefined && (backend === "codex" || backend === "openai") && openAiOauth?.verified === true) {
    return "credential-ready-no-model-proof";
  }
  if (result === undefined) return "backend-unconfigured";
  const text = textFor(result);
  if (/chat-app subscription login has no api|invalid authentication|authentication_error|rejected this sign-in|unauthorized|401\b/i.test(text)) {
    return "api-auth-rejected";
  }
  if (/couldn'?t reach|fetch failed|network|econnreset|econnrefused|etimedout|enotfound|gateway timeout|unreachable/i.test(text)) {
    return "provider-unreachable";
  }
  if (/backend unavailable|setup required|setup-required|no backend|not configured|missing api key|missing credential/i.test(text)) {
    return "backend-unconfigured";
  }
  if (/\b429\b|rate.?limit|usage.?limit|quota|overloaded|too many requests/i.test(text)) {
    return "rate-limited";
  }
  return "unknown-provider-error";
}

function nextAction(backend, category, localSignals) {
  const envNames = Object.keys(localSignals.env ?? {});
  const envHint = envNames.length > 0 ? envNames.join(" or ") : "the provider credential";
  if (category === "usable") return "Run the next four-task live batch with this backend, high effort, full tool access, an explicit retry budget, and no harness timeout.";
  if (category === "mock-control") return "Keep as a TUI/control backend only; it does not prove live model task quality.";
  if (category === "credential-ready-no-model-proof") {
    return "Stored OpenAI OAuth is ready and redacted, but no model request has been made. Run an explicitly approved live preflight to verify provider acceptance.";
  }
  if (category === "api-auth-rejected") {
    if (backend === "codex" || backend === "openai") {
      return "Use an OpenAI API-capable key/profile for Omega, or a Codex/OAuth credential that the provider accepts for API calls; the current ChatGPT subscription login is rejected for API use.";
    }
    return `Configure a valid API-capable credential for ${backend}; the current sign-in/key is rejected by the provider.`;
  }
  if (category === "provider-unreachable") return "Check the provider/gateway URL, network/proxy/DNS, and rerun the backend preflight.";
  if (category === "backend-unconfigured") return `Set ${envHint}, add an Omega provider profile, or run the matching omega auth login flow, then rerun preflight.`;
  if (category === "rate-limited") return "Wait for quota reset, raise the provider limit, reduce concurrency, or switch to another live backend.";
  return "Open the latest preflight artifact, inspect the provider error text, fix the backend setup, and rerun preflight.";
}

function backendReport(backend, latestByBackend, authFiles, openAiOauth) {
  const result = latestByBackend[backend];
  const oauthApplies = backend === "codex" || backend === "openai";
  const oauthReadyWithoutModelProof = result === undefined && oauthApplies && openAiOauth?.verified === true;
  const localSignals = {
    env: envSignal(backendEnvVars[backend] ?? []),
    authFiles: authFiles.filter((file) => file.exists).map((file) => ({
      label: file.label,
      path: file.path,
      keys: file.keys,
      ...(file.providerIds ? { providerIds: file.providerIds } : {}),
    })),
    ...(oauthApplies ? { openAiOauth } : {}),
  };
  const category = classify(backend, result, openAiOauth);
  return {
    backend,
    latestStatus: result?.taskOk === true ? "pass" : oauthReadyWithoutModelProof ? "credential-ready" : "missing",
    category,
    evidence: result === undefined ? {
      reason: oauthReadyWithoutModelProof
        ? "stored OpenAI OAuth is ready; no current model preflight artifact"
        : "no current preflight artifact",
    } : {
      reason: result.reason ?? "unknown",
      providerError: result.providerError === true,
      answerPreview: result.answerPreview ?? "",
      file: result.file,
    },
    localSignals,
    nextAction: nextAction(backend, category, localSignals),
  };
}

function providerStability(progress) {
  const organs = progress.progress?.organs ?? {};
  const recentFailures = Array.isArray(progress.recentFailures) ? progress.recentFailures : [];
  const recentProviderFailures = recentFailures.filter((failure) => {
    const text = [
      failure?.reason,
      failure?.answerPreview,
      failure?.providerError === true ? "provider-error" : "",
    ].filter(Boolean).join(" ");
    return failure?.providerError === true || /fetch failed|couldn'?t reach|provider-error|rate.?limit|usage.?limit|quota/i.test(text);
  });
  const recentFetchFailed = recentProviderFailures.filter((failure) =>
    /fetch failed|couldn'?t reach/i.test(String(failure?.answerPreview ?? failure?.reason ?? ""))
  );
  const counts = {
    batchProviderErrors: Number(organs.providerErrors ?? 0),
    timelineProviderErrors: Number(organs.timelineProviderErrors ?? 0),
    timelineFailovers: Number(organs.timelineFailovers ?? 0),
    timelineProviderRetries: Number(organs.timelineProviderRetries ?? 0),
    timelineProviderRecoveries: Number(organs.timelineProviderRecoveries ?? 0),
    recentProviderFailures: recentProviderFailures.length,
    recentFetchFailed: recentFetchFailed.length,
  };
  const hasInstability =
    counts.batchProviderErrors > 0 ||
    counts.timelineProviderErrors > 0 ||
    counts.timelineFailovers > 0 ||
    counts.recentProviderFailures > 0;
  return {
    status: hasInstability ? "unstable-history" : "no-recent-provider-errors",
    counts,
    recent: recentProviderFailures.slice(-6).map((failure) => ({
      id: failure.id,
      category: failure.category,
      family: failure.family,
      reason: failure.reason,
      providerError: failure.providerError === true,
      answerPreview: String(failure.answerPreview ?? "").slice(0, 180),
      artifact: failure.artifact,
    })),
    nextAction: hasInstability
      ? "Preflights are not enough for long-turn quality: run live batches with an explicit retry budget, capture provider failures in timelines, and compare Codex/OpenAI backends if fetch failures continue."
      : "No recent provider instability is visible in the scanned run history.",
  };
}

function compactHuman(report) {
  const lines = [
    `provider doctor: overall=${report.overall}`,
    `latest usable non-mock: ${report.latestUsableNonMock.length > 0 ? report.latestUsableNonMock.join(", ") : "none"}`,
    `provider stability: ${report.stability?.status ?? "unknown"} - ${report.stability?.nextAction ?? ""}`,
    "",
  ];
  for (const backend of report.backends) {
    const artifact = backend.evidence.file
      ? ` (${relative(programDir, backend.evidence.file).replace(/\\/g, "/")})`
      : "";
    lines.push(`${backend.backend}: ${backend.latestStatus} / ${backend.category} - ${backend.evidence.reason}${artifact}`);
    lines.push(`  next: ${backend.nextAction}`);
  }
  return `${lines.join("\n")}\n`;
}

let output;
try {
  const progress = runProgressReport();
  const authFiles = authFileSignals();
  const openAiOauth = readOpenAiOauthReadiness({ cwd: programDir });
  const preflightRunsDir = process.env.TUI_SIM_PREFLIGHT_RUNS_DIR
    ? resolve(process.env.TUI_SIM_PREFLIGHT_RUNS_DIR)
    : undefined;
  let fallbackByBackend = {};
  if (preflightRunsDir !== undefined && preflightRunsDir !== resolve(runsDir) && existsSync(preflightRunsDir)) {
    try {
      const preflightProgress = runProgressReport(preflightRunsDir);
      fallbackByBackend = preflightProgress.progress?.preflightEvidence?.latestByBackend ?? {};
    } catch {
      fallbackByBackend = {};
    }
  }
  const latestByBackend = { ...fallbackByBackend, ...(progress.progress?.preflightEvidence?.latestByBackend ?? {}) };
  const backends = Array.from(new Set([...backendOrder, ...Object.keys(latestByBackend)])).map((backend) =>
    backendReport(backend, latestByBackend, authFiles, openAiOauth)
  );
  const latestUsableNonMock = backends
    .filter((backend) => backend.category === "usable")
    .map((backend) => backend.backend);
  const stability = providerStability(progress);
  output = {
    generatedAt: new Date().toISOString(),
    runsDir,
    corpusPath,
    seed,
    count,
    overall: latestUsableNonMock.length > 0 ? "ready" : "blocked",
    latestUsableNonMock,
    stability,
    localSignals: {
      env: envSignal(Array.from(new Set(Object.values(backendEnvVars).flat()))),
      authFiles,
      openAiOauth,
    },
    summary: {
      preflightArtifacts: progress.captures?.preflightArtifacts ?? 0,
      probeArtifacts: progress.captures?.probeArtifacts ?? 0,
      rawText: progress.captures?.rawText ?? 0,
      screenSnapshots: progress.captures?.screenSnapshots ?? 0,
      timelines: progress.captures?.timelineArtifacts ?? 0,
      currentMissingGates: [
        ...(progress.coverage?.requiredCategoryCoverage ?? []),
        ...(progress.coverage?.gates ?? []),
      ].filter((gate) => gate.status !== "pass").map((gate) => gate.id),
    },
    backends,
    nextBatch: progress.nextBatch,
  };
} catch (error) {
  output = {
    generatedAt: new Date().toISOString(),
    runsDir,
    corpusPath,
    seed,
    count,
    overall: "blocked",
    latestUsableNonMock: [],
    doctorError: error instanceof Error ? error.message : String(error),
  };
}

const serialized = `${JSON.stringify(output, null, 2)}\n`;
if (outPath !== undefined) writeFileSync(outPath, serialized);

if (jsonOnly || outPath === undefined) {
  console.log(serialized);
} else {
  process.stdout.write(compactHuman(output));
  console.log(`wrote ${outPath}`);
}

process.exit(0);
