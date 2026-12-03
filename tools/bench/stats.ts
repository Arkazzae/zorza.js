export const round = (v: number, d = 3): number => (Number.isFinite(v) ? Math.round(v * 10 ** d) / 10 ** d : v);
function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return NaN;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))];
}
export const mean = (v: readonly number[]): number => (v.length ? v.reduce((a, b) => a + b, 0) / v.length : NaN);
export const median = (v: readonly number[]): number => percentile(v.filter(Number.isFinite), 50);
export function dist(v: readonly number[]): { mean: number; p50: number; p95: number; p99: number; max: number } {
  return { mean: round(mean(v), 4), p50: round(percentile(v, 50), 4), p95: round(percentile(v, 95), 4), p99: round(percentile(v, 99), 4), max: round(Math.max(...v), 4) };
}
