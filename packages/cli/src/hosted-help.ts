/**
 * THE COMMANDS THAT NEED A FUTURE AGI ACCOUNT OR A HOSTED SERVICE.
 *
 * The open-source release does not include the Future AGI AI Gateway, a hosted Omega runtime server, the deploy
 * control plane or the harness-OS daemon. `omega help --all` lists the commands that need one only under
 * {@link HOSTED_HELP_TITLE} (help-public.ts), and each hosted family's own `--help` begins with
 * {@link hostedHelpBanner}: from runMainUnmasked in cli-main.ts, and from cli-fast-dispatch.ts for the
 * families answered there. This module imports nothing, so the fast path can load it.
 */

const GATEWAY = "a Future AGI account: it reads the Future AGI AI Gateway (sign in with omega login futureagi)";

/** Each hosted family, and the account or hosted service it needs. */
export const HOSTED_FAMILIES: Readonly<Record<string, string>> = {
  whoami: GATEWAY,
  credits: GATEWAY,
  subscribe: "a Future AGI account: it shows Future AGI plans and your Gateway credit (sign in with omega login futureagi)",
  account: "an account on a hosted Omega deployment (--server), part of the hosted Future AGI product",
  os: "a Future AGI account and a hosted harness-OS daemon (--url or OMEGA_OS_URL)",
  personal: "the hosted Future AGI product, which starts and supervises the personal process",
  realtime: "a Future AGI account and a hosted Omega runtime server (--server) that serves the /realtime/sessions API",
  "runtime-session": "a Future AGI account and a hosted Omega runtime server (--server) that serves the runtime sessions API"
};

/** The heading of the `omega help --all` section that holds every hosted-only command. */
export const HOSTED_HELP_TITLE = "Future AGI platform (needs an account)";

/**
 * The first lines of a hosted family's `--help` (each under the help line limit, since the fast path does not fold);
 * undefined for a family the open-source release serves.
 */
export function hostedHelpBanner(family: string): string | undefined {
  if (!Object.hasOwn(HOSTED_FAMILIES, family)) return undefined;
  return `(hosted) omega ${family} needs ${HOSTED_FAMILIES[family]}.\nThis open-source release does not include that service.`;
}

/**
 * A deploy usage line that only works against a hosted control plane: it names --control-plane with no local
 * (--local-docker) or served-URL (--url <served url>) form, or it manages the saved control-plane targets.
 */
export function hostedDeployLine(usage: string): boolean {
  if (/^\s*omega deploy target\b/u.test(usage)) return true;
  return /--control-plane\b/u.test(usage) && !/--local-docker\b|--url <served url>/u.test(usage);
}
