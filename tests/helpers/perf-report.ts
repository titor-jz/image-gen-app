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

// Strict SLO budgets apply to normal runs (npm test / npm run perf). Under v8
// coverage instrumentation the same code path runs several times slower, so
// coverage runs verify a scaled ceiling while still recording the real p95.
export function perfLatencyBudget(strictMs: number): number {
  return process.env.PERF_INSTRUMENTED === "1" ? strictMs * 5 : strictMs;
}
