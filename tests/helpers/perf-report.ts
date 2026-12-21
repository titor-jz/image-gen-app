// Perf SLO measurements are emitted as a machine-readable console marker so
// tools/perf/measure-new.mjs can collect real numbers from the tests that
// enforce the P-01..P-12 thresholds (see Spec §7.2).
export function reportPerf(
  id: string,
  fields: Record<string, number | string | boolean | number[]>,
): void {
  console.info("PERF-METRIC " + JSON.stringify({ id, ...fields }));
}

export function percentile95(samples: number[]): number {
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)];
}
