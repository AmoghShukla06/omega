/**
 * The `fetch` that `globalThis` held when this module first loaded, before an application or a test could replace it.
 *
 * `postAlertHttpJson` resolves a webhook host's DNS before it posts only while `globalThis.fetch` is still this one.
 * The value lives in its own module so that it is captured when `@omega/sdk` loads (through `./leaf-utilities.js`),
 * as it was when the SDK loaded the root barrel, and not later, when the alert modules first load.
 */
export const NATIVE_FETCH = globalThis.fetch;
