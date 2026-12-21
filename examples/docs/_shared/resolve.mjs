/**
 * Resolve-only loader for running docs snippets and user code with `@future-agi/omega*` or
 * `@omega/*` imports inside a built checkout WITHOUT installing the offline network guard.
 *
 *     node --import tsx --import ./examples/docs/_shared/resolve.mjs <file>
 */
import * as nodeModule from "node:module";
import { resolveSync } from "./workspace-resolve.mjs";

if (typeof nodeModule.registerHooks === "function")
  nodeModule.registerHooks({ resolve: resolveSync });
else nodeModule.register("./workspace-resolve.mjs", import.meta.url);
