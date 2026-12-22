import { vi } from "vitest";

// No in-process cli test asks this machine's pnpm for its version: `omega init`'s probe answers the pinned version everywhere,
// including tests that reach init through main, where no io can carry pnpmVersion. init-pnpm-probe.test.ts unmocks it
// and hands the real probe a fake spawn. This mock is in-process only: a child process that runs the built CLI's human
// init asks the pnpm on its PATH, so WDB-008 puts a stub pnpm that prints the pin first on its child's PATH.
vi.mock("./src/init-wording.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./src/init-wording.js")>()),
  probePnpmVersion: () => "10.12.1"
}));

// Keep in-process unit tests that store synthetic API keys without mocking fetch offline and deterministic.
// Tests that pass `io.fetch` (or set OMEGA_LIVE_KEY_VERIFY=1) exercise the real `verifyVendorApiKey`, and
// built CLI processes (`packages/cli/dist/index.js`) always run the real check.
vi.mock("./src/providers/live-key-check.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("./src/providers/live-key-check.js")>();
  return {
    ...original,
    verifyVendorApiKey: (vendor: Parameters<typeof original.verifyVendorApiKey>[0], key: string, options?: Parameters<typeof original.verifyVendorApiKey>[2]) =>
      options?.fetch !== undefined || options?.env?.OMEGA_OFFLINE === "1" || options?.env?.OMEGA_LIVE_KEY_VERIFY === "1"
        ? original.verifyVendorApiKey(vendor, key, options)
        : Promise.resolve({ status: "verified" as const, httpStatus: 200, url: "https://verified.test" })
  };
});

// an unconfined chat shell (no Linux mount namespace) makes every command ask. Pin a host whose namespace
// holds so the suite does not depend on whether this machine allows user namespaces;
// src/chat/approval-gate-unconfined-shell.test.ts covers the unconfined host against the real helper.
vi.mock("./src/chat/shell-confinement-posture.js", () => ({ chatShellUnconfined: () => false, confinementReportUnconfined: () => false }));

// A chat turn records who started it, falling back to CI actor variables (GITHUB_ACTOR and friends). Clear them so
// in-process chat records are the same on a laptop and in CI; run-initiator.test.ts passes its own env.
for (const name of ["OMEGA_INITIATOR", "GITHUB_TRIGGERING_ACTOR", "GITHUB_ACTOR", "GITLAB_USER_LOGIN", "GITLAB_USER_ID", "CIRCLE_USERNAME",
  "BUILDKITE_BUILD_CREATOR", "BUILDKITE_BUILD_AUTHOR", "BUILD_USER_ID", "BUILD_USER", "CI_ACTOR"]) delete process.env[name];
