// The account stores load the lock from here when they take it: `import("@omega/core")` itself would keep every export of
// core in install.sh's bundle, and the bundle build refuses some of those modules. A named re-export keeps only this one.
export { withFileLock } from "@omega/core";
