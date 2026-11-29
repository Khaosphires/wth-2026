import { useMemo, useRef, useState } from 'react';
import { clockTime } from '../lib/format';

export interface TrendPoint {
  at: number;
  value: number | null;
}

/** Two samples further apart than this are not joined: the gap shows that readings stopped. */
const GAP_MS = 2000;
const W = 300;
const H = 84;
const PAD_TOP = 8;
const PAD_BOTTOM = 6;

interface Props {
  points: readonly TrendPoint[];
  now: number;
  windowMs: number;
  /** CSS colour of the series (the metric's identity colour). */
  color: string;
  unit: string;
  /** Smallest value range the y axis shows, so tiny wobbles are not blown up. */
  minSpan: number;
  /** Words for screen readers, e.g. "Heart rate". */
  label: string;
}

/**
 * A single-series line over the last `windowMs`. One axis, no legend (the card title names it),
 * gaps where there was no reading, a dot on the latest value, and a hover crosshair with a tooltip.
 * The SVG stretches to the card; dots and text are HTML so they never distort.
 */
export function TrendChart({ points, now, windowMs, color, unit, minSpan, label }: Props) {
  const wrap = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState<{ at: number; value: number } | null>(null);

  const start = now - windowMs;
  const visible = useMemo(() => points.filter((p) => p.at >= start), [points, start]);
  const values = visible.filter((p): p is { at: number; value: number } => p.value !== null);

  const domain = useMemo(() => {
    if (values.length === 0) return null;
    let lo = Math.min(...values.map((p) => p.value));
    let hi = Math.max(...values.map((p) => p.value));
    if (hi - lo < minSpan) {
      const mid = (hi + lo) / 2;
      lo = mid - minSpan / 2;
      hi = mid + minSpan / 2;
    }
    return { lo, hi };
  }, [values, minSpan]);

  const x = (at: number) => ((at - start) / windowMs) * W;
  const y = (v: number) => (domain ? PAD_TOP + (1 - (v - domain.lo) / (domain.hi - domain.lo)) * (H - PAD_TOP - PAD_BOTTOM) : H / 2);

  // Split into runs of consecutive readings; a null or a long pause starts a new run.
  const runs: { at: number; value: number }[][] = [];
  let run: { at: number; value: number }[] = [];
  let prevAt: number | null = null;
  for (const p of visible) {
    if (p.value === null || (prevAt !== null && p.at - prevAt > GAP_MS)) {
      if (run.length) runs.push(run);
      run = [];
    }
    if (p.value !== null) run.push({ at: p.at, value: p.value });
    prevAt = p.at;
  }
  if (run.length) runs.push(run);

  const last = values.length ? values[values.length - 1]! : null;
  const lastIsNow = last !== null && visible.length > 0 && visible[visible.length - 1]!.value !== null;

  const onMove = (e: React.PointerEvent) => {
    const el = wrap.current;
    if (!el || values.length === 0) return;
    const r = el.getBoundingClientRect();
    const at = start + ((e.clientX - r.left) / r.width) * windowMs;
    let best = values[0]!;
    for (const p of values) if (Math.abs(p.at - at) < Math.abs(best.at - at)) best = p;
    setHover(Math.abs(best.at - at) < windowMs / 12 ? best : null);
  };

  const summary =
    values.length === 0
      ? `${label}: no readings in the last ${Math.round(windowMs / 60000)} minutes.`
      : `${label} over the last ${Math.round(windowMs / 60000)} minutes: from ${Math.round(Math.min(...values.map((v) => v.value)))} to ${Math.round(Math.max(...values.map((v) => v.value)))} ${unit}${last ? `, latest ${Math.round(last.value)}` : ''}.`;

  return (
    <figure className="trend" style={{ '--series': color } as React.CSSProperties}>
      <div
        className="trend__plot"
        ref={wrap}
        onPointerMove={onMove}
        onPointerLeave={() => setHover(null)}
        role="img"
        aria-label={summary}
      >
        <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" aria-hidden="true">
          <line className="trend__grid" x1={0} x2={W} y1={PAD_TOP} y2={PAD_TOP} />
          <line className="trend__grid" x1={0} x2={W} y1={H / 2} y2={H / 2} />
          <line className="trend__grid" x1={0} x2={W} y1={H - PAD_BOTTOM} y2={H - PAD_BOTTOM} />
          {runs.map((r, i) => {
            const d = r.map((p, j) => `${j ? 'L' : 'M'}${x(p.at).toFixed(1)},${y(p.value).toFixed(1)}`).join(' ');
            const area = r.length > 1 ? `${d} L${x(r[r.length - 1]!.at).toFixed(1)},${H} L${x(r[0]!.at).toFixed(1)},${H} Z` : '';
            return (
              <g key={i}>
                {area && <path className="trend__area" d={area} />}
                <path className="trend__line" d={d} />
              </g>
            );
          })}
        </svg>

        {values.length === 0 && <p className="trend__empty">No readings in the last 2 minutes</p>}

        {last && lastIsNow && (
          <span className="trend__dot" style={{ left: `${(x(last.at) / W) * 100}%`, top: `${(y(last.value) / H) * 100}%` }} />
        )}

        {hover && (
          <>
            <span className="trend__cross" style={{ left: `${(x(hover.at) / W) * 100}%` }} />
            <span className="trend__dot trend__dot--hover" style={{ left: `${(x(hover.at) / W) * 100}%`, top: `${(y(hover.value) / H) * 100}%` }} />
            <span className="trend__tip" style={{ left: `${Math.min(80, Math.max(20, (x(hover.at) / W) * 100))}%` }}>
              <strong>
                {Math.round(hover.value)} {unit}
              </strong>
              <span>{clockTime(hover.at)}</span>
            </span>
          </>
        )}

        {domain && (
          <>
            <span className="trend__y trend__y--top">{Math.round(domain.hi)}</span>
            <span className="trend__y trend__y--bottom">{Math.round(domain.lo)}</span>
          </>
        )}
      </div>
      <figcaption className="trend__x">
        <span>2 min ago</span>
        <span>now</span>
      </figcaption>
    </figure>
  );
}
