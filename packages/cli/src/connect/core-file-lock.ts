// The account stores load the lock and the retrying rename from here when they use them: `import("@omega/core")` itself
// would keep every export of core in install.sh's bundle, and the bundle build refuses some of those modules. Named
// re-exports keep only these.
export { renameWithRetry, withFileLock } from "@omega/core";
