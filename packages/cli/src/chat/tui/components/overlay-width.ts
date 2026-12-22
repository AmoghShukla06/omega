export function boundedOverlayWidth(
  columns: number | undefined,
  maxWidth: number,
): number | undefined {
  return columns !== undefined && Number.isFinite(columns) && columns > 0
    ? Math.min(columns, maxWidth)
    : undefined;
}
