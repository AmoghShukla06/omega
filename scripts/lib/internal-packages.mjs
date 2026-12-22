// Workspace packages that are internal: built, tested and bundled in this repository, but never
// published and never documented on a public page.
//
// Every workspace package is `"private": true`, so that flag hides nothing. What keeps a package
// internal is that it is absent from release/distribution.json (`ship`), release/version-policy.json
// and release/export-stability.json, that no shipped library imports it (staging refuses a published
// file that imports an unshipped `@omega/*` name), and that the docs generators, which otherwise cover
// every `packages/<dir>`, skip it. This list is what they skip; scripts/release/internal-packages.test.mjs
// checks the rest.
//
// @omega/managed-client holds the typed HTTP client for a hosted Omega server (billing, account,
// managed runtime admin, and rollout RPCs), which used to be part of @omega/sdk. Its one caller is
// the managed terminal UI, and the CLI bundle inlines it. The platform's public client is the
// Future AGI SDK (@future-agi/sdk on npm, futureagi on PyPI), not part of Omega.

export const INTERNAL_PACKAGES = Object.freeze([
  Object.freeze({ dir: "managed-client", name: "@omega/managed-client" })
]);

/** `packages/<dir>` names of the internal packages. */
export const INTERNAL_PACKAGE_DIRS = Object.freeze(INTERNAL_PACKAGES.map((entry) => entry.dir));

/** Workspace names of the internal packages. */
export const INTERNAL_PACKAGE_NAMES = Object.freeze(INTERNAL_PACKAGES.map((entry) => entry.name));

/** Is `dir` (a folder name directly under `packages/`) an internal package? */
export function isInternalPackageDir(dir) {
  return INTERNAL_PACKAGE_DIRS.includes(dir);
}

/** Does a repository-relative path live inside an internal package? */
export function isInInternalPackage(relativePath) {
  const normalized = String(relativePath).replaceAll("\\", "/").replace(/^\.\//, "");
  return INTERNAL_PACKAGE_DIRS.some((dir) => normalized === `packages/${dir}` || normalized.startsWith(`packages/${dir}/`));
}
