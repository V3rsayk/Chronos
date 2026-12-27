import { useMemo, useState } from 'react'
import type { BenchmarkResult, EquityPoint } from './api'
import { formatChange } from './format'
import { formatUtcDate, formatUtcMoment } from './sessionHelpers'

type SeriesKey = 'you' | 'hold'

interface SeriesDef {
  key: SeriesKey
  label: string
  points: { atMin: number; ret: number }[]
}

export interface EquityChartProps {
  startingEquity: number
  taxRate: number
  startTs: number
  cursorMin: number
  equityCurve: EquityPoint[]
  hold: BenchmarkResult | null
}

const VIEW_W = 1000
const HEIGHT = 260
const LABEL_GAP = 20
const TICK_STEPS = [0.005, 0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2]

function toAfterTaxReturns(
  points: readonly EquityPoint[],
  startingEquity: number,
  taxRate: number,
): { atMin: number; ret: number }[] {
  const base = Math.max(1e-6, startingEquity)
  return points.map((pt) => {
    const tax = Math.max(0, pt.equity - base) * taxRate
    const afterTax = pt.equity - tax
    return { atMin: pt.atMin, ret: afterTax / base - 1 }
  })
}

function interpolateAt(points: readonly { atMin: number; ret: number }[], atMin: number): number {
  if (points.length === 0) return 0
  if (atMin <= points[0].atMin) return points[0].ret
  const last = points[points.length - 1]
  if (atMin >= last.atMin) return last.ret
  let lo = 0
  let hi = points.length - 1
  while (lo + 1 < hi) {
    const mid = (lo + hi) >>> 1
    if (points[mid].atMin <= atMin) lo = mid
    else hi = mid
  }
  const a = points[lo]
  const b = points[hi]
  const span = b.atMin - a.atMin
  if (span <= 0) return a.ret
  return a.ret + ((atMin - a.atMin) / span) * (b.ret - a.ret)
}

function spreadLabels(positions: [SeriesKey, number][]): Map<SeriesKey, number> {
  const placed = new Map<SeriesKey, number>()
  let lowest = -Infinity
  for (const [key, y] of [...positions].sort((a, b) => a[1] - b[1])) {
    lowest = Math.max(y, lowest + LABEL_GAP)
    placed.set(key, lowest)
  }
  const overflow = Math.max(0, lowest - (HEIGHT - 8))
  for (const [key, y] of placed) placed.set(key, y - overflow)
  return placed
}

export function EquityChart({
  startingEquity,
  taxRate,
  startTs,
  cursorMin,
  equityCurve,
  hold,
}: EquityChartProps) {
  const [hoverShare, setHoverShare] = useState<number | null>(null)

  const { series, spanMin, yAt, ticks, labels } = useMemo(() => {
    const list: SeriesDef[] = [
      {
        key: 'you',
        label: 'You (after-tax)',
        points: toAfterTaxReturns(equityCurve, startingEquity, taxRate),
      },
    ]
    if (hold) {
      list.push({
        key: 'hold',
        label: `Buy & Hold (${hold.name})`,
        points: toAfterTaxReturns(hold.equityCurve, startingEquity, taxRate),
      })
    }

    const maxPointMin = Math.max(
      cursorMin,
      ...list.flatMap((s) => s.points.map((p) => p.atMin)),
      1,
    )
    const allRets = list.flatMap((s) => s.points.map((p) => p.ret))
    const low = Math.min(0, ...allRets)
    const high = Math.max(0, ...allRets)
    const range = Math.max(0.01, high - low)
    const yAt = (value: number) => HEIGHT - 14 - ((value - low) / range) * (HEIGHT - 28)

    const step = TICK_STEPS.find((size) => range / size <= 5) ?? 5
    const ticks: number[] = []
    for (let k = Math.ceil(low / step); k * step <= high + step * 1e-6; k++) {
      ticks.push(Number((k * step).toFixed(6)))
    }
    if (!ticks.includes(0)) ticks.push(0)
    ticks.sort((a, b) => a - b)

    const labels = spreadLabels(
      list.map((s) => [s.key, yAt(s.points.length > 0 ? s.points[s.points.length - 1].ret : 0)]),
    )

    return { series: list, spanMin: maxPointMin, yAt, ticks, labels }
  }, [startingEquity, taxRate, cursorMin, equityCurve, hold])

  const updateHover = (event: React.PointerEvent) => {
    const box = event.currentTarget.getBoundingClientRect()
    const share = Math.min(1, Math.max(0, (event.clientX - box.left) / Math.max(1, box.width)))
    setHoverShare(share)
  }

  const onKeyDown = (event: React.KeyboardEvent) => {
    const delta = event.key === 'ArrowLeft' ? -0.04 : event.key === 'ArrowRight' ? 0.04 : 0
    if (!delta) return
    event.preventDefault()
    setHoverShare((prev) => Math.min(1, Math.max(0, (prev ?? 1) + delta)))
  }

  const hoverMin = hoverShare !== null ? Math.round(hoverShare * spanMin) : null
  const isIntraday = spanMin < 1440 * 3

  return (
    <div className="equity" style={{ height: HEIGHT }}>
      {ticks.map((tick) => (
        <span key={tick} className="equity-tick" data-zero={tick === 0} style={{ top: yAt(tick) }}>
          {tick === 0 ? '0%' : formatChange(tick).replace('.0%', '%')}
        </span>
      ))}

      <div
        className="equity-plot"
        role="img"
        tabIndex={0}
        aria-label="After-tax return over the session compared with buying and holding."
        onPointerMove={updateHover}
        onPointerDown={updateHover}
        onPointerLeave={() => setHoverShare(null)}
        onKeyDown={onKeyDown}
        onBlur={() => setHoverShare(null)}
      >
        <svg viewBox={`0 0 ${VIEW_W} ${HEIGHT}`} preserveAspectRatio="none" aria-hidden="true">
          {[...series].reverse().map((s) => {
            if (s.points.length === 0) return null
            const d = `M${s.points
              .map((pt) => `${((pt.atMin / spanMin) * VIEW_W).toFixed(1)},${yAt(pt.ret).toFixed(1)}`)
              .join('L')}`
            return <path key={s.key} data-trader={s.key} pathLength={1} d={d} />
          })}
        </svg>

        {hoverShare !== null && hoverMin !== null && (
          <div
            className="equity-hover"
            data-flip={hoverShare > 0.55}
            style={{ left: `${hoverShare * 100}%` }}
          >
            {series.map((s) => (
              <i
                key={s.key}
                data-trader={s.key}
                style={{ top: yAt(interpolateAt(s.points, hoverMin)) }}
              />
            ))}
            <dl>
              <dt>
                {isIntraday
                  ? formatUtcMoment(startTs + hoverMin)
                  : formatUtcDate(startTs + hoverMin)}
              </dt>
              {series.map((s) => (
                <dd key={s.key}>
                  <i data-trader={s.key} />
                  <strong>{formatChange(interpolateAt(s.points, hoverMin))}</strong> {s.label}
                </dd>
              ))}
            </dl>
          </div>
        )}
      </div>

      {series.map((s) => (
        <span key={s.key} className="equity-label" style={{ top: labels.get(s.key) }}>
          {s.label}
        </span>
      ))}
    </div>
  )
}
