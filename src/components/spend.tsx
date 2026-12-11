import { Link } from '@tanstack/react-router'
import { useState } from 'react'
import { cn, compact, usd } from '../lib/utils'

export const SPEND_RANGES = [7, 30, 90] as const

/** The `days` in a spend page's address: one of the ranges, left out when it's the usual 30. */
export const spendDays = (s: Record<string, unknown>): { days?: number } => ({ days: SPEND_RANGES.find((d) => d === Number(s.days) && d !== 30) })

export const dayLabel = (date: string, long = false) =>
  new Date(`${date}T00:00:00Z`).toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', ...(long ? { weekday: 'short' } : {}) })

/** What a priced run cost on average. Runs with no cost are left out of the count. */
export const perRun = (s: { cost: number; runs: number; unpricedRuns: number }) => (s.runs - s.unpricedRuns > 0 ? usd(s.cost / (s.runs - s.unpricedRuns)) : '')

/** A cost for a table cell: a dash when tokens were used and none of them could be priced. */
export function Cost({ of }: { of: { cost: number; runs: number; unpricedRuns: number; tokens: number } }) {
  return of.runs === of.unpricedRuns && of.tokens > 0 ? <span className="font-normal text-ink-3">–</span> : <>{usd(of.cost)}</>
}

/** The top of the axis: the smallest round number at or above the largest day. */
function axisTop(max: number) {
  if (max <= 0) return 1
  const unit = 10 ** Math.floor(Math.log10(max))
  return ([1, 2, 2.5, 5, 10].find((m) => m * unit >= max) ?? 10) * unit
}

/** An axis tick. Unlike a cost, it's a round number, so it drops the places it doesn't use. */
const tick = (n: number) => (n === 0 ? '$0' : '$' + (n >= 1 ? n.toLocaleString('en-US', { maximumFractionDigits: 2 }) : String(Number(n.toPrecision(2)))))

export function Stat({ label, value, note }: { label: string; value: string; note?: string }) {
  return (
    <div className="rounded-lg border border-line px-4 py-3.5">
      <div className="text-[12.5px] text-ink-3">{label}</div>
      <div className="mt-0.5 text-[22px] font-semibold tracking-tight tabular-nums">{value}</div>
      {note && <div className="mt-0.5 text-[12px] text-ink-3">{note}</div>}
    </div>
  )
}

/** The 7, 30 or 90 day switch in a spend page's header. */
export function RangeSwitch({ to, days }: { to: '/app/spend' | '/app/bots/spend'; days: number }) {
  return (
    <div className="flex rounded-md border border-line-2 p-0.5 text-[13px]">
      {SPEND_RANGES.map((d) => (
        <Link key={d} to={to} search={d === 30 ? {} : { days: d }} className={cn('rounded px-2.5 py-1', days === d ? 'bg-ink text-white' : 'text-ink-2 hover:bg-wash')}>
          {d} days
        </Link>
      ))}
    </div>
  )
}

export type ChartDay = { date: string; cost: number; runs: number; tokens: number }
/** One part of each day's bar, bottom first. `color` is a background class. */
export type ChartPart<D> = { label: string; color: string; of: (d: D) => number }

/** Spend by day as bars. With more than one part, each bar is stacked and a legend names the parts. */
export function DailyChart<D extends ChartDay>({ days, parts }: { days: D[]; parts: ChartPart<D>[] }) {
  const [at, setAt] = useState<number | null>(null)
  const top = axisTop(Math.max(...days.map((d) => d.cost)))
  const ticks = [top, top / 2, 0]
  // Enough date labels to read the axis by, never so many that they touch.
  const every = Math.ceil(days.length / 7)
  const hovered = at === null ? null : days[at]
  const stacked = parts.length > 1
  return (
    <div>
      {stacked && (
        <div className="mb-3 flex gap-4 pl-14 text-[12px] text-ink-2">
          {parts.map((p) => (
            <span key={p.label} className="flex items-center gap-1.5">
              <span className={cn('size-2.5 rounded-sm', p.color)} />
              {p.label}
            </span>
          ))}
        </div>
      )}
      <div className="flex gap-2">
        <div className="flex h-44 w-12 shrink-0 flex-col justify-between text-right text-[11px] text-ink-3 tabular-nums">
          {ticks.map((t) => (
            <span key={t} className="-translate-y-1/2 last:translate-y-1/2">
              {tick(t)}
            </span>
          ))}
        </div>
        <div className="min-w-0 flex-1">
          <div className="relative h-44" onMouseLeave={() => setAt(null)}>
            {ticks.map((t, i) => (
              <div key={t} className={cn('absolute inset-x-0 border-t', i === ticks.length - 1 ? 'border-line-2' : 'border-line')} style={{ top: `${(i / (ticks.length - 1)) * 100}%` }} />
            ))}
            <div className="absolute inset-0 flex">
              {days.map((d, i) => {
                const shown = parts.map((p) => ({ ...p, cost: p.of(d) })).filter((p) => p.cost > 0)
                return (
                  // The whole column is the target, so a thin or empty day can still be pointed at.
                  <div
                    key={d.date}
                    tabIndex={0}
                    role="img"
                    aria-label={`${dayLabel(d.date, true)}: ${usd(d.cost)}${stacked ? ` (${parts.map((p) => `${p.label} ${usd(p.of(d))}`).join(', ')})` : ''}, ${d.runs} ${d.runs === 1 ? 'run' : 'runs'}`}
                    onMouseEnter={() => setAt(i)}
                    onFocus={() => setAt(i)}
                    onBlur={() => setAt(null)}
                    className={cn('flex min-w-0 flex-1 items-end justify-center px-px outline-none', at === i && 'bg-wash/70')}
                  >
                    {/* Bottom part first in `parts`, so the column is laid out upside down. A gap of sheet keeps touching parts apart. */}
                    <div className="flex h-full w-full max-w-6 flex-col-reverse gap-px">
                      {shown.map((p, n) => (
                        <div key={p.label} className={cn('shrink-0', p.color, n === shown.length - 1 && 'rounded-t')} style={{ height: `max(2px, ${(p.cost / top) * 100}%)` }} />
                      ))}
                    </div>
                  </div>
                )
              })}
            </div>
            {hovered && at !== null && (
              <div
                className="pointer-events-none absolute top-0 z-10 w-max rounded-md border border-line bg-sheet px-2.5 py-1.5 text-[12px] shadow-[0_8px_24px_-8px_rgba(26,24,32,0.25)]"
                style={at < days.length / 2 ? { left: `${((at + 1) / days.length) * 100}%` } : { right: `${((days.length - at) / days.length) * 100}%` }}
              >
                <div className="text-ink-3">{dayLabel(hovered.date, true)}</div>
                <div className="font-semibold tabular-nums">{usd(hovered.cost)}</div>
                {stacked &&
                  parts.map((p) => (
                    <div key={p.label} className="flex items-center gap-1.5 text-ink-2 tabular-nums">
                      <span className={cn('size-2 rounded-sm', p.color)} />
                      {p.label} {usd(p.of(hovered))}
                    </div>
                  ))}
                <div className="text-ink-2 tabular-nums">
                  {hovered.runs} {hovered.runs === 1 ? 'run' : 'runs'} · {compact(hovered.tokens)} tokens
                </div>
              </div>
            )}
          </div>
          <div className="mt-1.5 flex h-4 text-[11px] text-ink-3">
            {days.map((d, i) => (
              <span key={d.date} className="relative min-w-0 flex-1">
                {(days.length - 1 - i) % every === 0 && <span className="absolute left-1/2 -translate-x-1/2 whitespace-nowrap">{dayLabel(d.date)}</span>}
              </span>
            ))}
          </div>
        </div>
      </div>
    </div>
  )
}
