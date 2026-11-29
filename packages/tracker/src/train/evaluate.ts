/**
 * ADE / FDE of layer 1 (filter) versus the run-time output with layer 2 (learned, falling back to the
 * filter outside its training range), on windows the model never saw.
 * ADE = mean displacement over the 4 horizons; FDE = displacement at 2.0 s. Millimetres.
 */
import { inTrainingRange, mlpForward, type MlpWeights } from '../predict/mlp.js';
import { filterPath, learnedPath, usesHabitFeatures } from '../predict/predictor.js';
import type { Point } from '../types.js';
import type { SegmentLabel, Window } from './dataset.js';

export interface ErrorRow {
  segment: 'all' | SegmentLabel;
  windows: number;
  learned_used: number;
  filter_ade_mm: number;
  filter_fde_mm: number;
  learned_ade_mm: number;
  learned_fde_mm: number;
}

function disp(a: readonly Point[], b: readonly Point[]): { ade: number; fde: number } {
  let s = 0;
  for (let k = 0; k < 4; k++) s += Math.hypot(a[k]![0] - b[k]![0], a[k]![1] - b[k]![1]);
  return { ade: s / 4, fde: Math.hypot(a[3]![0] - b[3]![0], a[3]![1] - b[3]![1]) };
}

/** The run-time prediction for a window (same rule as predictPath for a moving person). */
export function runtimePath(w: Window, weights: MlpWeights | null, slack: number): { path: Point[]; learned: boolean } {
  if (!weights) return { path: filterPath(w.state), learned: false };
  const x = usesHabitFeatures(weights) ? w.withHabit : w.base;
  if (!inTrainingRange(weights, x, slack)) return { path: filterPath(w.state), learned: false };
  return { path: learnedPath(w.state, mlpForward(weights, x)), learned: true };
}

/** Errors against simulator truth (`against: "truth"`) or the tracker's own later positions. */
export function evaluate(windows: readonly Window[], weights: MlpWeights | null, slack: number, against: 'truth' | 'target'): ErrorRow[] {
  const groups: ('all' | SegmentLabel)[] = ['all', 'straight', 'turning', 'stopping'];
  const acc = new Map(groups.map((g) => [g, { n: 0, used: 0, fa: 0, ff: 0, la: 0, lf: 0 }]));
  for (const w of windows) {
    const ref = against === 'truth' ? w.truth : w.target;
    if (!ref) continue;
    const f = disp(filterPath(w.state), ref);
    const r = runtimePath(w, weights, slack);
    const l = disp(r.path, ref);
    for (const g of ['all', w.label] as const) {
      if (!g) continue;
      const a = acc.get(g)!;
      a.n++;
      a.used += r.learned ? 1 : 0;
      a.fa += f.ade;
      a.ff += f.fde;
      a.la += l.ade;
      a.lf += l.fde;
    }
  }
  return groups
    .map((g) => {
      const a = acc.get(g)!;
      const d = Math.max(1, a.n);
      return {
        segment: g, windows: a.n, learned_used: a.used,
        filter_ade_mm: Math.round(a.fa / d), filter_fde_mm: Math.round(a.ff / d),
        learned_ade_mm: Math.round(a.la / d), learned_fde_mm: Math.round(a.lf / d),
      };
    })
    .filter((r) => r.windows > 0 || r.segment === 'all');
}

export function formatTable(rows: readonly ErrorRow[]): string {
  const head = '| Segment | Windows | Learned used | Filter ADE | Learned ADE | Filter FDE (2 s) | Learned FDE (2 s) |';
  const sep = '|---|---:|---:|---:|---:|---:|---:|';
  const lines = rows.map((r) => {
    const pct = r.windows ? Math.round((100 * r.learned_used) / r.windows) : 0;
    return `| ${r.segment} | ${r.windows} | ${pct} % | ${r.filter_ade_mm} | ${r.learned_ade_mm} | ${r.filter_fde_mm} | ${r.learned_fde_mm} |`;
  });
  return [head, sep, ...lines].join('\n');
}
