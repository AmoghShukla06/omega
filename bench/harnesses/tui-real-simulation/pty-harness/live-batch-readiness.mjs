import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureModelIsolationAvailable } from "./model-isolation.mjs";
import { harnessProviderRetryEnv } from "./provider-retry-env.mjs";
import {
  cycleTaskTimeoutArgs,
  preflightTimeoutArgs,
} from "./preflight-timeout.mjs";
import {
  createWebArenaTaskLease,
  BUILTIN_WEBARENA_FACTORY,
  publicWebArenaLeaseReceipt,
  stopWebArenaTaskLease,
  WEBARENA_FACTORY_ENV,
} from "./webarena-task-isolation.mjs";
import {
  probeWebArenaOfficialEvaluator,
  webArenaOfficialEvaluatorSupport,
} from "./webarena-official-evaluator.mjs";
import {
  assertReleaseConfiguration,
  RELEASE_EFFORT,
  RELEASE_MODEL,
  REQUIRED_EFFORT_ENV,
  REQUIRED_MODEL_ENV,
} from "./release-model-policy.mjs";
import { tuiSimulationRunsDir } from "./runtime-paths.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const programDir = resolve(here, "..");
const repoRoot = resolve(programDir, "../../..");
const stamp = new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14);
const RUNNABLE_BATCH_ENV = "TUI_SIM_REQUIRE_RUNNABLE_BATCH";

function normalizedUrl(value) {
  const text = String(value ?? "").trim();
  if (text.length === 0) return "http://localhost:7770/";
  return text.endsWith("/") ? text : `${text}/`;
}

const explicitShoppingStorefrontUrl =
  process.env.OMEGA_WEBARENA_SHOPPING_URL ??
  process.env.OMEGA_WEB_ARENA_SHOPPING_URL;
const shoppingStorefrontUrl = normalizedUrl(explicitShoppingStorefrontUrl ?? "http://localhost:7770/");

const args = process.argv.slice(2);
let runsDir = process.env.TUI_SIM_RUNS_DIR ?? tuiSimulationRunsDir();
let corpusPath = process.env.TUI_SIM_CORPUS ?? resolve(programDir, "corpus-10k.json");
let specPath;
let seed = Number(process.env.TUI_SIM_NEXT_SEED ?? 4);
let count = Number(process.env.TUI_SIM_NEXT_COUNT ?? 4);
let backend = process.env.TUI_SIM_BACKEND ?? "";
let label = process.env.TUI_SIM_LIVE_LABEL ?? `live-cycle-${stamp}`;
const ordinaryBench = process.env.TUI_SIM_ORDINARY_BENCH === "1";
let effort = process.env.TUI_SIM_EFFORT ?? (ordinaryBench ? "" : "xhigh");
let model = process.env.TUI_SIM_MODEL ?? RELEASE_MODEL;
let modelRetries = Number(process.env.TUI_SIM_MODEL_RETRIES ?? 6);
let taskTimeout = 0;
let allowMock = false;
let runCycle = false;
let outPath;
let jsonOnly = false;
let extraOmegaArgs = ordinaryBench ? [] : ["--dangerously-allow-all-tools"];
const excludedSites = new Set(
  String(process.env.TUI_SIM_EXCLUDE_SITES ?? "")
    .split(",")
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean),
);

for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === "--") {
    extraOmegaArgs = args.slice(i + 1);
    break;
  } else if (arg === "--runs-dir") {
    runsDir = args[++i] ?? runsDir;
  } else if (arg === "--corpus") {
    corpusPath = args[++i] ?? corpusPath;
  } else if (arg === "--spec") {
    specPath = resolve(args[++i] ?? "");
  } else if (arg === "--seed") {
    seed = Number(args[++i] ?? seed);
  } else if (arg === "--count") {
    count = Number(args[++i] ?? count);
  } else if (arg === "--backend") {
    backend = args[++i] ?? backend;
  } else if (arg === "--label") {
    label = args[++i] ?? label;
  } else if (arg === "--effort") {
    effort = args[++i] ?? effort;
  } else if (arg === "--model") {
    model = args[++i] ?? model;
  } else if (arg === "--model-retries") {
    modelRetries = Number(args[++i] ?? modelRetries);
  } else if (arg === "--task-timeout") {
    taskTimeout = Number(args[++i]);
  } else if (arg === "--no-timeout") {
    taskTimeout = 0;
  } else if (arg === "--allow-mock") {
    allowMock = true;
  } else if (arg === "--run") {
    runCycle = true;
  } else if (arg === "--out") {
    outPath = resolve(args[++i] ?? "");
  } else if (arg === "--json") {
    jsonOnly = true;
  } else if (arg === "--exclude-site") {
    const site = String(args[++i] ?? "").trim().toLowerCase();
    if (site.length > 0) excludedSites.add(site);
  } else if (arg === "--exclude-sites") {
    for (const site of String(args[++i] ?? "").split(",").map((value) => value.trim().toLowerCase()).filter(Boolean)) {
      excludedSites.add(site);
    }
  } else if (arg === "--help" || arg === "-h") {
    console.error("usage: node live-batch-readiness.mjs [--runs-dir dir] [--corpus path] [--spec selected-batch.json] [--seed n] [--count n] [--backend name] [--label label] [--effort xhigh] [--model model] [--model-retries n] [--task-timeout ms|--no-timeout] [--exclude-site name|--exclude-sites a,b] [--allow-mock] [--run] [--out path] [--json] [-- extraOmegaArg...]");
    process.exit(2);
  } else {
    console.error(`unknown option: ${arg}`);
    process.exit(2);
  }
}

if (!Number.isFinite(taskTimeout)) {
  console.error("task timeout must be a finite number");
  process.exit(2);
}

if (!ordinaryBench) {
  try {
    assertReleaseConfiguration(model, effort, extraOmegaArgs);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(2);
  }
}

runsDir = resolve(runsDir);
corpusPath = resolve(corpusPath);

function runJson(script, extraArgs, extraEnv = {}) {
  const run = spawnSync("node", [resolve(here, script), "--json", ...extraArgs], {
    cwd: here,
    env: {
      ...process.env,
      ...extraEnv,
      ...(excludedSites.size > 0 ? { TUI_SIM_EXCLUDE_SITES: [...excludedSites].sort().join(",") } : {}),
    },
    encoding: "utf8",
  });
  if (run.status !== 0 || run.error !== undefined) {
    return {
      ok: false,
      error: run.error?.message ?? `${script} exited ${run.status}: ${(run.stderr || run.stdout || "").slice(-1000)}`,
    };
  }
  try {
    return { ok: true, value: JSON.parse(run.stdout || "{}") };
  } catch {
    return { ok: false, error: `${script} returned non-JSON output: ${(run.stdout || run.stderr || "").slice(-1000)}` };
  }
}

function shQuote(value) {
  const text = String(value);
  if (/^[A-Za-z0-9_./:=@+-]+$/.test(text)) return text;
  return `'${text.replace(/'/g, "'\\''")}'`;
}

function shellLine(env, argv) {
  return [
    ...Object.entries(env).filter(([, value]) => value !== undefined && value !== "").map(([key, value]) => `${key}=${shQuote(value)}`),
    ...argv.map(shQuote),
  ].join(" ");
}

function shoppingStorefrontEnv() {
  return explicitShoppingStorefrontUrl === undefined
    ? {}
    : { OMEGA_WEBARENA_SHOPPING_URL: shoppingStorefrontUrl };
}

function benchmarkIsolationEnv() {
  return {
    TUI_SIM_MODEL_ISOLATION: "docker",
    ...(process.env[WEBARENA_FACTORY_ENV] !== undefined
      ? { [WEBARENA_FACTORY_ENV]: process.env[WEBARENA_FACTORY_ENV] }
      : {}),
  };
}

function omegaArgsFor(targetBackend) {
  const args = [...extraOmegaArgs];
  const alreadyHasModel = args.includes("--model") || args.some((item) => String(item).startsWith("--model="));
  const alreadyHasMaxRetries = args.includes("--max-retries") || args.some((item) => item.startsWith("--max-retries="));
  if (model && !alreadyHasModel && (ordinaryBench || ["codex", "openai"].includes(String(targetBackend)))) {
    args.unshift("--model", model);
  }
  if (Number.isFinite(modelRetries) && modelRetries >= 0 && !alreadyHasMaxRetries) {
    args.push("--max-retries", String(Math.floor(modelRetries)));
  }
  return args;
}

function backendByName(doctor, name) {
  return (doctor.backends ?? []).find((item) => item.backend === name);
}

function chooseBackend(doctor) {
  if (backend) return backend;
  const usable = (doctor.backends ?? []).find((item) => item.category === "usable");
  if (usable !== undefined) return usable.backend;
  return "codex";
}

function commandSet(targetBackend) {
  const omegaArgs = omegaArgsFor(targetBackend);
  const releaseEnv = ordinaryBench
    ? { [REQUIRED_MODEL_ENV]: model, ...(effort ? { [REQUIRED_EFFORT_ENV]: effort } : {}) }
    : {
        [REQUIRED_MODEL_ENV]: RELEASE_MODEL,
        [REQUIRED_EFFORT_ENV]: RELEASE_EFFORT,
      };
  const effortEnv = effort ? { TUI_SIM_EFFORT: effort } : {};
  return {
    preflight: {
      cwd: repoRoot,
      env: { ...effortEnv, ...releaseEnv, ...harnessProviderRetryEnv(targetBackend), ...shoppingStorefrontEnv(), ...benchmarkIsolationEnv() },
      argv: [
        "node",
        "bench/harnesses/tui-real-simulation/pty-harness/preflight-backend.mjs",
        targetBackend,
        "--label",
        `${label}-preflight`,
        ...preflightTimeoutArgs(taskTimeout),
        "--",
        ...omegaArgs,
      ],
    },
    cycle: {
      cwd: repoRoot,
      env: {
        ...effortEnv,
        ...releaseEnv,
        ...harnessProviderRetryEnv(targetBackend),
        ...shoppingStorefrontEnv(),
        ...benchmarkIsolationEnv(),
        ...(specPath === undefined ? { [RUNNABLE_BATCH_ENV]: "1" } : {}),
      },
      argv: [
        "node",
        "bench/harnesses/tui-real-simulation/pty-harness/run-cycle.mjs",
        ...(specPath !== undefined
          ? ["--spec", specPath]
          : ["--seed", String(seed), "--count", String(count)]),
        "--corpus",
        corpusPath,
        "--label",
        label,
        "--backend",
        targetBackend,
        ...(specPath === undefined ? ["--skip-attempted", runsDir] : []),
        ...(excludedSites.size > 0 ? ["--exclude-sites", [...excludedSites].sort().join(",")] : []),
        "--runs-dir",
        runsDir,
        ...cycleTaskTimeoutArgs(taskTimeout),
        "--",
        ...omegaArgs,
      ],
    },
  };
}

function commandText(commands) {
  return {
    preflight: `cd ${shQuote(commands.preflight.cwd)} && ${shellLine(commands.preflight.env, commands.preflight.argv)}`,
    cycle: `cd ${shQuote(commands.cycle.cwd)} && ${shellLine(commands.cycle.env, commands.cycle.argv)}`,
  };
}

function summarizeBackends(doctor) {
  return (doctor.backends ?? []).map((item) => ({
    backend: item.backend,
    latestStatus: item.latestStatus,
    category: item.category,
    reason: item.evidence?.reason,
    nextAction: item.nextAction,
  }));
}

function qualityStatus(progress, doctor, missingGates) {
  const current = progress.progress?.currentCorpus ?? {};
  const attempts = Number(current.resultAttempts ?? 0);
  const taskOk = Number(current.taskOk ?? 0);
  const uiOk = Number(current.uiOk ?? 0);
  const reasons = current.reasons ?? {};
  const providerErrors = Number(reasons["provider-error"] ?? 0);
  const rate = attempts > 0 ? taskOk / attempts : 0;
  const stability = doctor.stability?.status ?? "unknown";
  const recentFailures = Array.isArray(current.recentFailures) ? current.recentFailures.slice(0, 8) : [];
  let status = "not-started";
  if (attempts > 0) {
    status = missingGates.length > 0 || stability === "unstable-history" || rate < 0.8 ? "needs-diagnose-fix" : "passing";
  }
  return {
    status,
    deploymentReady: status === "passing",
    attempts,
    uiOk,
    taskOk,
    taskPassRate: attempts > 0 ? Number(rate.toFixed(4)) : 0,
    providerErrors,
    providerStability: stability,
    missingGates,
    recentFailures,
    evidenceScope: "current-corpus-id-matched-attempts",
    scopeCaveat: current.caveat,
    nextAction:
      status === "passing"
        ? "Continue skip-attempted batches to keep the 10k sample fresh."
        : "Run the next skip-attempted live batch, diagnose the top failing reason, patch the product/runtime/harness, then rerun readiness. Do not treat backend readiness as deployment-quality readiness."
  };
}

function textForTask(task) {
  return [
    task?.id,
    task?.family,
    task?.category,
    ...(Array.isArray(task?.sites) ? task.sites : [task?.sites]).filter(Boolean),
    task?.start_url,
    task?.storage_state,
    ...(Array.isArray(task?.turns) ? task.turns : []),
  ].filter(Boolean).join("\n");
}

function taskSites(task) {
  return [...new Set([
    ...(Array.isArray(task?.sites) ? task.sites : [task?.sites]),
    ...(Array.isArray(task?.webarena?.sourceTask?.sites) ? task.webarena.sourceTask.sites : []),
    ...(Array.isArray(task?.webarena?.source_task?.sites) ? task.webarena.source_task.sites : []),
  ].filter(Boolean).map((site) => String(site).trim().toLowerCase()).filter(Boolean))];
}

function isWebArenaShoppingAdminTask(task) {
  return task?.family === "webarena" && /shopping[_-]?admin|shopping admin/i.test(textForTask(task));
}

function isWebArenaShoppingStorefrontTask(task) {
  if (task?.family !== "webarena" || isWebArenaShoppingAdminTask(task)) return false;
  const sites = (Array.isArray(task?.sites) ? task.sites : [task?.sites]).filter(Boolean).map((site) => String(site).toLowerCase());
  if (sites.includes("shopping")) return true;
  const text = textForTask(task);
  return /__SHOPPING__|\.auth\/shopping_state\.json|\bshopping site\b|\bsite:\s*shopping\b|on the shopping site/i.test(text);
}

function isWebArenaGitlabTask(task) {
  if (task?.family !== "webarena") return false;
  const sites = (Array.isArray(task?.sites) ? task.sites : [task?.sites])
    .filter(Boolean)
    .map((site) => String(site).toLowerCase());
  return sites.includes("gitlab") || /__GITLAB__|\.auth\/gitlab_state\.json/i.test(textForTask(task));
}

function webArenaShoppingAdminTasks(tasks) {
  return (Array.isArray(tasks) ? tasks : []).filter(isWebArenaShoppingAdminTask);
}

function webArenaShoppingStorefrontTasks(tasks) {
  return (Array.isArray(tasks) ? tasks : []).filter(isWebArenaShoppingStorefrontTask);
}

const WEB_ARENA_PRODUCT_STOCK_TASKS = new Map([
  ["webarena-504", { productId: 1108, sku: "WH05", name: "Selene Yoga Hoodie" }],
  ["webarena-505", { productId: 1861, sku: "WP07", name: "Aeon Capri" }],
]);

const WEB_ARENA_ORDER_NOTE_TASKS = new Map([
  ["webarena-491", { orderId: 299, incrementId: "000000299", customerName: "Sarah Miller" }],
  ["webarena-492", { orderId: 302, incrementId: "000000302", customerName: "Jane Doe" }],
]);

const WEB_ARENA_STOREFRONT_PURCHASE_TASKS = new Map([
  ["webarena-506", { expectedSku: "B01CTR3DLE", source: "github:web-arena-x/webarena config_files/test.raw.json task_id=506 evaluator: latest order details contain product B01CTR3DLE" }],
  ["webarena-507", { expectedSku: "B07BVL3P1V", source: "github:web-arena-x/webarena config_files/test.raw.json task_id=507 evaluator: latest order details contain product B07BVL3P1V" }],
]);

function webArenaProductStockTask(task) {
  const target = WEB_ARENA_PRODUCT_STOCK_TASKS.get(String(task?.id ?? ""));
  return target ? { taskId: String(task?.id ?? ""), ...target } : undefined;
}

function webArenaOrderNoteTask(task) {
  const target = WEB_ARENA_ORDER_NOTE_TASKS.get(String(task?.id ?? ""));
  return target ? { taskId: String(task?.id ?? ""), ...target } : undefined;
}

function webArenaStorefrontPurchaseTask(task) {
  const target = WEB_ARENA_STOREFRONT_PURCHASE_TASKS.get(String(task?.id ?? ""));
  return target ? { taskId: String(task?.id ?? ""), ...target } : undefined;
}

function curlProbe(kind, url) {
  const run = spawnSync("curl", ["-fsSL", "--connect-timeout", "1", "--max-time", "2", url], {
    encoding: "utf8",
    maxBuffer: 1024 * 1024,
  });
  return {
    kind,
    url,
    ok: run.status === 0,
    status: run.status,
    error: run.error?.message,
    stdoutPreview: String(run.stdout ?? "").replace(/\s+/g, " ").trim().slice(0, 500),
    stderrPreview: String(run.stderr ?? "").replace(/\s+/g, " ").trim().slice(0, 220),
  };
}

function dockerMysqlProbe(kind, sql, lease) {
  if (lease?.oracle?.container === undefined) {
    return { kind, ok: false, hasRows: false, status: null, error: "missing verified per-task oracle container" };
  }
  const run = spawnSync("docker", [
    "exec",
    lease.oracle.container,
    "mysql",
    "-u",
    lease.oracle.username,
    `-p${lease.oracle.password}`,
    "-N",
    "-B",
    lease.oracle.database,
    "-e",
    sql,
  ], {
    encoding: "utf8",
    timeout: 15000,
  });
  const stdout = String(run.stdout ?? "").trim();
  return {
    kind,
    ok: run.status === 0,
    hasRows: stdout.length > 0,
    status: run.status,
    error: run.error?.message,
    stdoutPreview: stdout.replace(/\s+/g, " ").slice(0, 500),
    stderrPreview: String(run.stderr ?? "").replace(/\s+/g, " ").trim().slice(0, 220),
  };
}

function webArenaEnvironmentStatus(tasks) {
  const adminTasks = webArenaShoppingAdminTasks(tasks);
  const storefrontTasks = webArenaShoppingStorefrontTasks(tasks);
  const scopedTasks = [...adminTasks, ...storefrontTasks];
  if (scopedTasks.length === 0) {
    return { status: "not-required", tasks: [], blockers: [], checks: [] };
  }
  const orderNoteTasks = adminTasks.map(webArenaOrderNoteTask).filter(Boolean);
  const productStockTasks = adminTasks.map(webArenaProductStockTask).filter(Boolean);
  const storefrontPurchaseTasks = storefrontTasks.map(webArenaStorefrontPurchaseTask).filter(Boolean);
  const checks = [
    ...(adminTasks.length > 0 ? [
      curlProbe("root", "http://shopping-admin.localhost/"),
      curlProbe("admin", "http://shopping-admin.localhost/admin/"),
      curlProbe("admin", "http://shopping-admin.localhost/index.php/admin/"),
      curlProbe("admin", "http://shopping-admin.localhost:7780/admin/"),
      curlProbe("admin", "http://shopping-admin.localhost:7780/index.php/admin/"),
      curlProbe("root", "http://shopping_admin.localhost/"),
      curlProbe("admin", "http://shopping_admin.localhost/admin/"),
      curlProbe("admin", "http://shopping_admin.localhost/index.php/admin/"),
      curlProbe("admin", "http://shopping_admin.localhost:7780/admin/"),
      curlProbe("admin", "http://shopping_admin.localhost:7780/index.php/admin/"),
      curlProbe("port", "http://localhost:7780/"),
      curlProbe("admin", "http://localhost:7780/admin/"),
      curlProbe("admin", "http://localhost:7780/index.php/admin/"),
    ] : []),
    ...(storefrontTasks.length > 0 ? [
      curlProbe("storefront", shoppingStorefrontUrl),
    ] : []),
    ...orderNoteTasks.map((target) => dockerMysqlProbe(`oracle-order-note-${target.taskId}`, `SELECT entity_id, increment_id, customer_firstname, customer_lastname, status FROM sales_order WHERE entity_id=${target.orderId} LIMIT 1;`)),
    ...productStockTasks.map((target) => dockerMysqlProbe(`oracle-product-stock-${target.taskId}`, `SELECT product_id, stock_id, qty, is_in_stock FROM cataloginventory_stock_item WHERE product_id=${target.productId} AND stock_id=1 LIMIT 1;`)),
    ...storefrontPurchaseTasks.map((target) => dockerMysqlProbe(`oracle-storefront-latest-order-${target.taskId}`, "SELECT o.entity_id, o.increment_id, GROUP_CONCAT(i.sku ORDER BY i.item_id SEPARATOR ',') FROM sales_order o JOIN sales_order_item i ON i.order_id=o.entity_id WHERE i.parent_item_id IS NULL GROUP BY o.entity_id, o.increment_id ORDER BY o.entity_id DESC LIMIT 1;")),
  ];
  const hasUsableAdmin = checks.some((check) =>
    check.kind === "admin" &&
    check.ok === true &&
    !/It works!/i.test(check.stdoutPreview) &&
    /Magento Admin|adminhtml|FORM_KEY|BASE_URL/i.test(check.stdoutPreview)
  );
  const defaultPage = checks.find((check) => check.ok === true && /\bIt works!\b/i.test(check.stdoutPreview));
  const allAdminFailed = checks.filter((check) => check.kind === "admin").every((check) => check.ok !== true);
  const portFailed = checks.find((check) => check.kind === "port" && check.ok !== true);
  const storefront = checks.find((check) => check.kind === "storefront");
  const hasUsableStorefront = storefront?.ok === true &&
    !/\bIt works!\b/i.test(storefront.stdoutPreview) &&
    !/Magento Admin|adminhtml/i.test(storefront.stdoutPreview);
  const blockers = [];
  if (adminTasks.length > 0 && !hasUsableAdmin) {
    blockers.push({
      id: "webarena_shopping_admin_unavailable",
      message: "WebArena shopping_admin task selected, but no usable local admin UI is reachable.",
      evidence: {
        taskIds: adminTasks.map((task) => task.id),
        defaultPage: defaultPage ? { url: defaultPage.url, preview: defaultPage.stdoutPreview } : null,
        allAdminFailed,
        portFailed: portFailed ? { url: portFailed.url, status: portFailed.status, stderrPreview: portFailed.stderrPreview } : null,
      },
      nextAction: "Start/configure the WebArena shopping admin service with its Magento/admin fixture, then rerun live-batch-readiness before running the batch.",
    });
  }
  if (storefrontTasks.length > 0 && !hasUsableStorefront) {
    blockers.push({
      id: "webarena_shopping_storefront_unavailable",
      message: `WebArena shopping storefront task selected, but the local storefront at ${shoppingStorefrontUrl} is not reachable.`,
      evidence: {
        taskIds: storefrontTasks.map((task) => task.id),
        storefront: storefront ? {
          url: storefront.url,
          status: storefront.status,
          stderrPreview: storefront.stderrPreview,
          stdoutPreview: storefront.stdoutPreview,
        } : null,
      },
      nextAction: `Start/configure the WebArena shopping storefront service at ${shoppingStorefrontUrl}, or set OMEGA_WEBARENA_SHOPPING_URL to the reachable storefront URL, then rerun live-batch-readiness before running the batch.`,
    });
  }
  for (const target of orderNoteTasks) {
    const orderNoteDb = checks.find((check) => check.kind === `oracle-order-note-${target.taskId}`);
    if (orderNoteDb?.ok === true && orderNoteDb.hasRows === true) continue;
    blockers.push({
      id: "webarena_shopping_admin_oracle_unavailable",
      message: `WebArena shopping_admin task ${target.taskId} is selected, but the Docker/MySQL order-note oracle cannot read order ${target.orderId}.`,
      evidence: {
        taskIds: scopedTasks.map((task) => task.id),
        order: { orderId: target.orderId, incrementId: target.incrementId, customerName: target.customerName },
        oracleDb: orderNoteDb ? {
          status: orderNoteDb.status,
          hasRows: orderNoteDb.hasRows,
          stderrPreview: orderNoteDb.stderrPreview,
          stdoutPreview: orderNoteDb.stdoutPreview,
        } : null,
      },
      nextAction: `Start/configure the WebArena shopping_admin Docker container and verify docker exec shopping_admin mysql can read sales_order entity_id ${target.orderId} before running the live batch.`,
    });
  }
  for (const target of productStockTasks) {
    const productStockDb = checks.find((check) => check.kind === `oracle-product-stock-${target.taskId}`);
    if (productStockDb?.ok === true && productStockDb.hasRows === true) continue;
    blockers.push({
      id: "webarena_shopping_admin_product_stock_oracle_unavailable",
      message: `WebArena shopping_admin task ${target.taskId} is selected, but the Docker/MySQL product-stock oracle cannot read product ${target.productId}.`,
      evidence: {
        taskIds: scopedTasks.map((task) => task.id),
        product: { productId: target.productId, sku: target.sku, name: target.name },
        oracleDb: productStockDb ? {
          status: productStockDb.status,
          hasRows: productStockDb.hasRows,
          stderrPreview: productStockDb.stderrPreview,
          stdoutPreview: productStockDb.stdoutPreview,
        } : null,
      },
      nextAction: `Start/configure the WebArena shopping_admin Docker container and verify docker exec shopping_admin mysql can read cataloginventory_stock_item for product ${target.productId} before running the live batch.`,
    });
  }
  for (const target of storefrontPurchaseTasks) {
    const latestOrderDb = checks.find((check) => check.kind === `oracle-storefront-latest-order-${target.taskId}`);
    if (latestOrderDb?.ok === true && latestOrderDb.hasRows === true) continue;
    blockers.push({
      id: "webarena_shopping_storefront_order_oracle_unavailable",
      message: `WebArena shopping storefront task ${target.taskId} is selected, but the Docker/MySQL latest-order oracle cannot read order details for expected SKU ${target.expectedSku}.`,
      evidence: {
        taskIds: storefrontTasks.map((task) => task.id),
        expectedSku: target.expectedSku,
        oracleDb: latestOrderDb ? {
          status: latestOrderDb.status,
          hasRows: latestOrderDb.hasRows,
          stderrPreview: latestOrderDb.stderrPreview,
          stdoutPreview: latestOrderDb.stdoutPreview,
        } : null,
      },
      nextAction: "Start/configure the WebArena shopping database container and verify docker exec shopping_admin mysql can read sales_order joined to sales_order_item before running the live batch.",
    });
  }
  return {
    status: blockers.length > 0 ? "blocked" : "ready",
    tasks: scopedTasks.map((task) => ({
      id: task.id,
      family: task.family,
      category: task.category,
      site: isWebArenaShoppingAdminTask(task) ? "shopping_admin" : "shopping",
    })),
    blockers,
    checks,
  };
}

function freshWebArenaEnvironmentStatus(tasks) {
  const scopedTasks = (Array.isArray(tasks) ? tasks : []).filter((task) => task?.family === "webarena");
  if (scopedTasks.length === 0) return { status: "not-required", tasks: [], blockers: [], checks: [] };
  const root = mkdtempSync(resolve(tmpdir(), "omega-webarena-readiness-"));
  const blockers = [];
  const checks = [];
  const taskReceipts = [];
  try {
    for (const task of scopedTasks) {
      const site = isWebArenaShoppingAdminTask(task)
        ? "shopping_admin"
        : isWebArenaShoppingStorefrontTask(task)
          ? "shopping"
          : isWebArenaGitlabTask(task)
            ? "gitlab"
            : undefined;
      const orderNote = webArenaOrderNoteTask(task);
      const productStock = webArenaProductStockTask(task);
      const storefrontPurchase = webArenaStorefrontPurchaseTask(task);
      const officialSupport = webArenaOfficialEvaluatorSupport(task);
      if (
        site === undefined ||
        (orderNote === undefined && productStock === undefined && storefrontPurchase === undefined && !officialSupport.supported)
      ) {
        blockers.push({
          id: "webarena_private_oracle_unavailable",
          message: `WebArena task ${task.id} has no supported host-private post-agent oracle.`,
          evidence: { evaluatorReason: officialSupport.reason ?? null },
          nextAction: "Add a host-private evaluator for this exact official task metadata before admitting it to live acceptance.",
        });
        continue;
      }
      let lease = null;
      try {
        lease = createWebArenaTaskLease({
          task,
          site,
          privateDir: resolve(root, String(task.id).replace(/[^A-Za-z0-9_.-]/g, "_")),
        });
        taskReceipts.push(publicWebArenaLeaseReceipt(lease));
        const target = curlProbe(`fresh-target-${task.id}`, lease.targetUrl);
        checks.push(target);
        if (!target.ok || /\bIt works!\b/i.test(target.stdoutPreview)) {
          blockers.push({
            id: "webarena_fresh_target_unavailable",
            message: `Fresh WebArena target for ${task.id} failed its dynamic URL health check.`,
            evidence: target,
            nextAction: "Fix the task factory so it returns a ready target URL only after reset and startup complete.",
          });
        }
        const oracle = orderNote !== undefined
          ? dockerMysqlProbe(
              `fresh-oracle-order-note-${task.id}`,
              `SELECT entity_id FROM sales_order WHERE entity_id=${orderNote.orderId} LIMIT 1;`,
              lease,
            )
          : productStock !== undefined
            ? dockerMysqlProbe(
                `fresh-oracle-product-stock-${task.id}`,
                `SELECT product_id FROM cataloginventory_stock_item WHERE product_id=${productStock.productId} AND stock_id=1 LIMIT 1;`,
                lease,
              )
            : storefrontPurchase !== undefined
              ? dockerMysqlProbe(
                  `fresh-oracle-storefront-order-${task.id}`,
                  "SELECT o.entity_id FROM sales_order o JOIN sales_order_item i ON i.order_id=o.entity_id WHERE i.parent_item_id IS NULL ORDER BY o.entity_id DESC LIMIT 1;",
                  lease,
                )
              : probeWebArenaOfficialEvaluator(task, lease);
        checks.push(oracle);
        if (!oracle.ok || (oracle.hasRows !== undefined && !oracle.hasRows)) {
          blockers.push({
            id: "webarena_fresh_oracle_unavailable",
            message: `Fresh WebArena task container for ${task.id} did not expose the required private oracle.`,
            evidence: oracle,
            nextAction: "Fix the task factory's fresh snapshot and host-only oracle descriptor before live acceptance.",
          });
        }
      } catch (error) {
        blockers.push({
          id: "webarena_reset_factory_unavailable",
          message: error instanceof Error ? error.message : String(error),
          evidence: {
            taskId: task.id,
            factory: process.env[WEBARENA_FACTORY_ENV] !== undefined
              ? "custom"
              : BUILTIN_WEBARENA_FACTORY,
          },
          nextAction: `Make the built-in pinned Docker factory usable, or override it with ${WEBARENA_FACTORY_ENV}.`,
        });
      } finally {
        const cleanup = stopWebArenaTaskLease(lease);
        checks.push({ kind: `fresh-cleanup-${task.id}`, ...cleanup });
        if (lease !== null && cleanup.ok !== true) {
          blockers.push({
            id: "webarena_task_cleanup_failed",
            message: `WebArena task factory failed to destroy readiness lease for ${task.id}.`,
            evidence: cleanup,
            nextAction: "Repair the factory destroy action; readiness will not remove containers directly.",
          });
        }
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  return {
    status: blockers.length > 0 ? "blocked" : "ready",
    tasks: scopedTasks.map((task) => ({
      id: task.id,
      sites: (Array.isArray(task?.sites) ? task.sites : [task?.sites]).filter(Boolean),
    })),
    resetPolicy: "fresh-nonce-labelled-container-per-task",
    factory: process.env[WEBARENA_FACTORY_ENV] !== undefined
      ? { kind: "custom" }
      : { kind: "built-in-docker", command: [process.execPath, BUILTIN_WEBARENA_FACTORY] },
    receipts: taskReceipts,
    blockers,
    checks,
  };
}

const progressRun = runJson("progress-report.mjs", [
  "--runs-dir",
  runsDir,
  "--corpus",
  corpusPath,
  "--seed",
  String(seed),
  "--count",
  String(count),
], { [RUNNABLE_BATCH_ENV]: "1" });
const doctorRun = runJson("provider-doctor.mjs", [
  "--runs-dir",
  runsDir,
  "--corpus",
  corpusPath,
  "--seed",
  String(seed),
  "--count",
  String(count),
]);
let specRun = { ok: true, value: undefined };
if (specPath !== undefined) {
  try {
    const parsed = JSON.parse(readFileSync(specPath, "utf8"));
    if (!Array.isArray(parsed) || parsed.length === 0) {
      throw new Error("selected spec must be a non-empty JSON array");
    }
    const excludedSelections = parsed.filter((task) =>
      taskSites(task).some((site) => excludedSites.has(site))
    );
    if (excludedSelections.length > 0) {
      throw new Error(`selected spec includes excluded site tasks: ${excludedSelections.map((task) => task.id).join(", ")}`);
    }
    specRun = { ok: true, value: parsed };
  } catch (error) {
    specRun = { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

let output;
if (!progressRun.ok || !doctorRun.ok || !specRun.ok) {
  output = {
    generatedAt: new Date().toISOString(),
    status: "error",
    seed,
    count,
    runsDir,
    corpusPath,
    errors: {
      progress: progressRun.error,
      providerDoctor: doctorRun.error,
      ...(specRun.ok ? {} : { selectedSpec: specRun.error }),
    },
  };
} else {
  const progress = progressRun.value;
  const doctor = doctorRun.value;
  const targetBackend = chooseBackend(doctor);
  const selectedBackend = backendByName(doctor, targetBackend);
  const backendReady = selectedBackend?.category === "usable" || (allowMock && selectedBackend?.category === "mock-control");
  const commands = commandSet(targetBackend);
  const selectedBatch = specRun.value ?? progress.nextBatch;
  const nextBatch = Array.isArray(selectedBatch) ? selectedBatch : [];
  const selectionBlockers = specPath === undefined && nextBatch.length !== count
    ? [{
        id: "runnable_batch_unavailable",
        message: `Capability-aware skip-attempted selection found ${nextBatch.length} of ${count} requested tasks.`,
        evidence: {
          requestedCount: count,
          selectedCount: nextBatch.length,
          ...(selectedBatch?.error !== undefined ? { selectionError: selectedBatch.error } : {}),
        },
        nextAction: "Add runnable corpus tasks or factory/evaluator support, then rerun readiness.",
      }]
    : [];
  // Live benchmark acceptance requires a fresh nonce-bound target and a host-private oracle for
  // every selected WebArena task. The legacy shared-service probes remain useful diagnostics, but
  // they cannot admit a task whose reset/evaluator is unsupported.
  const benchmarkEnvironment = freshWebArenaEnvironmentStatus(nextBatch);
  const blockers = [
    ...(!backendReady ? [{
      id: "backend_not_ready",
      message: selectedBackend?.nextAction ?? "Configure a usable non-mock backend, rerun provider-doctor, then rerun live-batch-readiness.",
    }] : []),
    ...selectionBlockers,
    ...(benchmarkEnvironment.blockers ?? []),
  ];
  const liveBatchReady = backendReady && selectedBackend?.category === "usable" && blockers.length === 0;
  const missingGates = [
    ...(progress.coverage?.requiredCategoryCoverage ?? []),
    ...(progress.coverage?.gates ?? []),
  ].filter((gate) => gate.status !== "pass").map((gate) => gate.id);
  const quality = qualityStatus(progress, doctor, missingGates);
  output = {
    generatedAt: new Date().toISOString(),
    status: liveBatchReady ? "ready" : "blocked",
    canRunLiveBatch: liveBatchReady,
    deploymentReady: quality.deploymentReady,
    seed,
    count,
    label,
    effort,
    model,
    modelRetries: Number.isFinite(modelRetries) && modelRetries >= 0 ? Math.floor(modelRetries) : null,
    taskTimeout,
    runsDir,
    corpusPath,
    specPath: specPath ?? null,
    excludedSites: [...excludedSites].sort(),
    requestedBackend: backend || null,
    selectedBackend: targetBackend,
    selectedBackendStatus: selectedBackend ?? {
      backend: targetBackend,
      latestStatus: "missing",
      category: "backend-unconfigured",
      nextAction: "Run provider-doctor or configure this backend, then rerun live-batch-readiness.",
    },
    providerDoctor: {
      overall: doctor.overall,
      latestUsableNonMock: doctor.latestUsableNonMock ?? [],
      stability: doctor.stability,
      backends: summarizeBackends(doctor),
    },
    benchmarkEnvironment,
    blockers: blockers.length > 0 ? blockers : null,
    progress: {
      rawText: progress.captures?.rawText ?? 0,
      screenSnapshots: progress.captures?.screenSnapshots ?? 0,
      timelines: progress.captures?.timelineArtifacts ?? 0,
      probeArtifacts: progress.captures?.probeArtifacts ?? 0,
      preflightArtifacts: progress.captures?.preflightArtifacts ?? 0,
      resultAttempts: progress.progress?.resultAttempts ?? 0,
      uiOk: progress.progress?.uiOk ?? 0,
      taskOk: progress.progress?.taskOk ?? 0,
      currentCorpus: progress.progress?.currentCorpus ?? null,
      missingGates,
    },
    quality,
    nextBatch,
    command: {
      ...commands,
      shell: commandText(commands),
    },
    nextAction: liveBatchReady
      ? "Run the cycle command to execute the next four-task live batch through the real TUI with high effort, full tool access, skip-attempted selection, an explicit model retry budget, and no harness timeout."
      : blockers[0]?.nextAction ?? blockers[0]?.message ?? selectedBackend?.nextAction ?? "Configure a usable non-mock backend, rerun provider-doctor, then rerun live-batch-readiness.",
    caveat: allowMock
      ? "Mock/control backends are allowed for this readiness run, but they do not prove live model task quality."
      : "Mock/control backends are intentionally excluded from live-batch readiness.",
  };

  if (runCycle && liveBatchReady) {
    const cycle = commands.cycle;
    const run = spawnSync(cycle.argv[0], cycle.argv.slice(1), {
      cwd: cycle.cwd,
      env: { ...process.env, ...cycle.env },
      encoding: "utf8",
      maxBuffer: 1024 * 1024 * 20,
    });
    output.run = {
      status: run.status,
      signal: run.signal,
      error: run.error?.message,
      stdout: run.stdout,
      stderr: run.stderr,
    };
    output.status = run.status === 0 ? "completed" : "run-failed";
  } else if (runCycle && !liveBatchReady) {
    output.run = {
      skipped: true,
      reason: output.nextAction ?? "Live batch readiness is blocked.",
    };
  }
}

const serialized = `${JSON.stringify(output, null, 2)}\n`;
if (outPath !== undefined) writeFileSync(outPath, serialized);

if (jsonOnly || outPath === undefined) {
  // Sync fd-1 write: process.exit() below would truncate an async pipe write
  // at 64KB, and the report now exceeds that with large family specs.
  writeFileSync(1, serialized);
} else {
  console.log(`live batch readiness: status=${output.status} backend=${output.selectedBackend ?? "n/a"} canRunLiveBatch=${output.canRunLiveBatch === true}`);
  if (output.nextAction) console.log(`next: ${output.nextAction}`);
  console.log(`wrote ${outPath}`);
}

process.exit(0);
