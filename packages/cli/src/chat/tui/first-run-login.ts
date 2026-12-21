/**
 * First run with nothing to talk to: open the login menu by itself.
 *
 * A brand-new `omega chat` with no key, no saved login and no saved route used to open the setup guide
 * ("how do you want to start?") and leave the one thing that unblocks the user — connecting a model —
 * behind its first row or the `L` key. When that is the ONLY useful step, the login menu now opens on its
 * own over the guide (Esc goes back to the guide). It never opens:
 *   - when setup would not auto-open anyway: setup closed once before ("won't auto-open again" —
 *     `setup.dismissedAt`), a stored login, `--backend`, `--no-onboarding`, `--demo`, a remote workspace;
 *   - when the user asked for the guide itself (`--onboarding` / `--getstarted`);
 *   - when a provider is already usable (an API key in the environment, a gateway login), a route is saved
 *     for the project, or a login saved on this machine can be reused — the guide's own choices cover those.
 * It opens after the directory-trust card is answered, never over it (trust is asked first).
 */

/** What {@link shouldAutoOpenLoginMenu} decides from, all read at launch. */
export interface FirstRunLoginMenuInput {
  /** The launch opens setup (`shouldOnboard`): already false for a dismissed setup or a stored login. */
  readonly onboarding: boolean;
  readonly args: readonly string[];
  /** A provider is usable from the environment (`detectProviders(env)` has a configured entry). */
  readonly providerConfigured: boolean;
  /** The project chat config's saved route, if any. */
  readonly savedRoute?: { readonly backend?: string; readonly model?: string };
  /** A login saved on this machine that the login menu offers to reuse. */
  readonly reusableLoginDetected: boolean;
}

/** Whether the launch should open the login menu by itself (see the module comment for every exception). */
export function shouldAutoOpenLoginMenu(input: FirstRunLoginMenuInput): boolean {
  if (!input.onboarding) return false;
  if (input.args.includes("--onboarding") || input.args.includes("--getstarted")) return false;
  if (input.providerConfigured || input.reusableLoginDetected) return false;
  const saved = input.savedRoute;
  if ((saved?.backend ?? "").trim().length > 0 || (saved?.model ?? "").trim().length > 0)
    return false;
  return true;
}

/** The one line shown when the menu opens by itself. */
export const FIRST_RUN_LOGIN_MENU_LINE =
  "no AI model is connected yet — pick a way to connect one below (esc shows the setup guide instead).";
