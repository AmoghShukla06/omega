/**
 * Load React and Ink with their production builds.
 *
 * react, react-reconciler and scheduler pick their development or production build from NODE_ENV
 * once, when they are first loaded. The development reconciler writes a `performance.measure` entry
 * for every component render, and Node keeps every entry until something calls `clearMeasures()`,
 * so a long chat session grows by about 180 KB a turn. When NODE_ENV is unset or empty, this sets it
 * to "production" only while `load` runs and then puts the environment back, so the commands and
 * child processes the TUI starts later never inherit a value the user did not set. Test runners
 * keep the build they chose.
 */
export async function loadWithProductionReact<T>(
  load: () => Promise<T>,
  env: NodeJS.ProcessEnv = process.env,
): Promise<T> {
  const hadNodeEnv = Object.hasOwn(env, "NODE_ENV");
  const previousNodeEnv = hadNodeEnv ? env["NODE_ENV"] : undefined;
  const defaultToProduction =
    !Object.hasOwn(env, "VITEST") && !Object.hasOwn(env, "NODE_TEST_CONTEXT") && !previousNodeEnv;
  if (!defaultToProduction) {
    return await load();
  }
  env["NODE_ENV"] = "production";
  try {
    return await load();
  } finally {
    if (hadNodeEnv && previousNodeEnv !== undefined) {
      env["NODE_ENV"] = previousNodeEnv;
    } else {
      delete env["NODE_ENV"];
    }
  }
}
