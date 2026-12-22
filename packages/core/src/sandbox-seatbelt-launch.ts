/**
 * @module sandbox-seatbelt-launch
 *
 * The seatbelt rules that keep a command's work inside its profile. `(allow default)` leaves two ways to
 * start work in a process the profile does not hold: LaunchServices opens an app or a document in a new
 * process (`open`, `NSWorkspace`), and Apple Events drive an app that is already running (`osascript`).
 * Both are denied as operations, and the daemons that carry them are not reachable at all. Every profile
 * a sandboxed command runs under puts these right after `(allow default)`; no later rule allows them.
 */
export const SEATBELT_LAUNCH_DENY_RULES: readonly string[] = Object.freeze([
  "(deny lsopen appleevent-send)",
  '(deny mach-lookup (global-name "com.apple.coreservices.launchservicesd") (global-name "com.apple.coreservices.appleevents"))',
]);
