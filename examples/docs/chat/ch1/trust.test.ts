// chat/approvals-and-safety "Directory trust", "Spend" and "Privacy": a reduced directory keeps
// AGENTS.md out of the prompt and a later flag from a script is refused; the hard spend flags are refused;
// full access is an explicit launch flag; nothing is sent home; the sandbox cannot be switched off
// from inside a session.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./trust.ts";

test("trust, spend, full access and privacy, as the page prints them", async (t) => {
  t.mock.method(console, "log", () => {});
  const { lines, storeMode } = await main();
  assert.equal(storeMode, "600");
  assert.deepEqual(lines, [
    "$ omega chat --backend echo --json --trust-directory reduced    # then /instructions",
    "  AGENTS.md withheld: not trusted",
    "$ omega chat --backend echo --json --trust-directory trusted    # same directory, later, from a script",
    "  omega chat: --trust-directory trusted: not recorded. <project> is recorded reduced, and changing that to trusted needs you at a terminal (stdin and stdout); run omega chat there and type /trust",
    "  AGENTS.md withheld: not trusted",
    "$ omega chat --backend echo --json --trust-directory trusted    # another directory",
    "  AGENTS.md in the prompt",
    "$ omega chat --backend echo --json --spend-max-usd 5",
    "  exit 1: omega chat does not honor --spend-max-usd.",
    "$ omega chat --backend echo --json --dangerously-allow-all-tools    # then /mode",
    "  full-access: FULL ACCESS — everything auto-approved (use with care)",
    "$ omega chat --backend echo --json    # then /privacy and /sandbox off",
    "  telemetry=false  phoneHome=false  uploaded=false",
    "  network checks: updateCheck (opt out: OMEGA_NO_UPDATE_CHECK=1 or OMEGA_LOCAL_ONLY=1); modelCatalogRefresh (opt out: OMEGA_OFFLINE=1, OMEGA_MODELS_DEV_REFRESH=0 or OMEGA_LOCAL_ONLY=1); trajectDbAutodetect (opt out: OMEGA_TRAJECTDB_AUTODETECT=0, OMEGA_OFFLINE=1 or OMEGA_LOCAL_ONLY=1)",
    "  /sandbox off: applied=false, A running governed chat cannot weaken or disable its sandbox from inside chat."
  ]);
});
