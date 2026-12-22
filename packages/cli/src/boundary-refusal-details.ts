/**
 * The local paths a Studio boundary refusal names, as lines for the terminal. The refusal carries them in its
 * `details` (a refused file and the admitted directories), never in its message: the message is what crash
 * telemetry reads, and telemetry carries no local paths. Anything else returns "".
 */
export function boundaryRefusalDetailLines(error: unknown): string {
  if (error === null || typeof error !== "object") return "";
  const details: unknown = Object.getOwnPropertyDescriptor(error, "details")?.value;
  if (details === null || typeof details !== "object") return "";
  const field = (name: string): string | undefined => {
    const value: unknown = Object.getOwnPropertyDescriptor(details, name)?.value;
    return typeof value === "string" && value.length > 0 ? value : undefined;
  };
  const refusedFile = field("refusedFile");
  if (refusedFile === undefined) return "";
  const lines: string[] = [`  Refused file: ${refusedFile}`];
  const projectRoot = field("projectRoot");
  lines.push(
    projectRoot === undefined
      ? "  Admitted project root: none yet (the project had not loaded)"
      : `  Admitted project root: ${projectRoot}`,
  );
  const runtimeDir = field("installedRuntimeDir");
  if (runtimeDir !== undefined) lines.push(`  Installed Omega runtime directory: ${runtimeDir}`);
  return `${lines.join("\n")}\n`;
}
