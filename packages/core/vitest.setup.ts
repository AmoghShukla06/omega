import { randomBytes } from "node:crypto";
import { afterAll, afterEach } from "vitest";
import {
  describeSignInViolations,
  installSignInGuard,
  takeSignInViolations
} from "../../scripts/lib/no-sign-in-guard.mjs";
import { releaseSandboxTempDirectories } from "./src/sandbox-temp-directory.js";

// Tests are keyless. A developer's own Future AGI keys must not turn on tracing to the real platform
// for every runtime a test builds; tests that exercise Future AGI tracing set test keys themselves.
// Every package that depends on @omega/core runs this file too (`../core/vitest.setup.ts` in its
// vitest.config.ts); core's futureagi-keyless-tests.test.ts checks that each one does.
for (const name of ["AGENTCC_API_KEY", "AGENTCC_BASE_URL", "FI_API_KEY", "FI_SECRET_KEY", "FI_BASE_URL", "FI_TRACES_URL", "FI_PROJECT_NAME", "OMEGA_FI_TRACING", "OMEGA_FI_CAPTURE_CONTENT"]) {
  delete process.env[name];
}

// The run, session and approval file stores encrypt at rest by default (store-encryption.ts). With no
// OMEGA_STORE_KEY they would make a key under the Omega home the test process started with, which the
// home-write guard refuses; so each test file gets its own random operator key, made here at run time and
// inherited by the processes it starts. store-encryption-default.test.ts covers the key file itself.
// Both are credentials by name, so output masking hides any start of their values at the end of a text ("model-x" with
// a key that starts with "x"); each key starts with "+", which no ordinary output ends on, so test output stays as written.
const testKey = (): string => {
  for (;;) {
    const key = randomBytes(32).toString("base64");
    if (key.startsWith("+")) return key;
  }
};
process.env.OMEGA_STORE_KEY ??= testKey();
// The same for the local deploy key (agent-server local-revision-mac.ts), which signs each local deployment revision's secret names:
// without it every test deploy would make local-deploy.key under the Omega home. Tests of the key file itself delete it.
process.env.OMEGA_LOCAL_DEPLOY_KEY ??= testKey();

// Tests never reach a real sign-in: no browser, no macOS Keychain prompt, no real `codex` or `claude`
// CLI. The guard refuses such a spawn and these hooks fail the test that tried, even when product code
// swallowed the refusal (a browser opener is best-effort). It also reaches the Node processes a test
// starts (the built CLI, a script): they load the guard through NODE_OPTIONS and report each refusal
// back to this worker, so the test fails even when it ignores the child's exit status. A child started
// with an explicit environment that drops NODE_OPTIONS is not covered. See scripts/lib/no-sign-in-guard.mjs.
installSignInGuard({ ownReports: true });
const failOnSignIn = (): void => {
  const violations = takeSignInViolations();
  if (violations.length > 0) throw new Error(describeSignInViolations(violations));
};
afterEach(failOnSignIn);
afterAll(failOnSignIn);

// A LocalSandbox's private temp directory goes when its process exits, but the test runner ends its
// workers without an `exit` event. So after each test file, delete every directory the file's sandboxes
// still hold, or every run would leave hundreds of `omega-tmp-*` directories in the OS temp directory.
// The registry is per process, so this also reaches sandboxes built from a package's built `dist`.
afterAll(() => {
  releaseSandboxTempDirectories();
});
