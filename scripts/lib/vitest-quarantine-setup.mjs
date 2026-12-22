// Vitest setup hook for test-level entries in test/quarantine.json.
// Normal mode skips listed tests; OMEGA_TEST_QUARANTINED=only runs only listed tests in that file.
import { resolve } from "node:path";
import { beforeEach } from "vitest";
import {
  QUARANTINE_ENV,
  QUARANTINE_EXCLUDE_ENV,
  QUARANTINE_PATH,
  REPO_ROOT,
  isEntryActive,
  packageKey,
  readQuarantine,
} from "./test-quarantine.mjs";

let cachedByAbsPath;

function byAbsPath() {
  if (cachedByAbsPath) return cachedByAbsPath;
  const map = new Map();
  let entries = [];
  try {
    entries = readQuarantine(QUARANTINE_PATH);
  } catch {
    entries = [];
  }
  const excluded = new Set(
    (process.env[QUARANTINE_EXCLUDE_ENV] ?? "")
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean),
  );
  for (const entry of entries) {
    if (!Array.isArray(entry.tests) || entry.tests.length === 0) continue;
    if (excluded.has(entry.file)) continue;
    if (!isEntryActive(entry, process.platform, process.env)) continue;
    const abs = resolve(REPO_ROOT, entry.package, entry.file);
    map.set(abs, new Set(entry.tests));
  }
  cachedByAbsPath = map;
  return map;
}

function taskFullName(task) {
  const parts = [];
  let current = task;
  while (current && current.type !== "file") {
    if (current.name) parts.unshift(current.name);
    current = current.suite;
  }
  return parts.join(" ");
}

beforeEach((context) => {
  const filePath = context.task?.file?.filepath;
  if (!filePath) return;
  const tests = byAbsPath().get(resolve(filePath));
  if (!tests) return;
  const fullName = taskFullName(context.task);
  const only = process.env[QUARANTINE_ENV] === "only";
  if (only ? !tests.has(fullName) : tests.has(fullName)) {
    context.skip();
  }
});

export { byAbsPath, packageKey, taskFullName };
