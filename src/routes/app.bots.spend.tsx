import { Link, createFileRoute } from '@tanstack/react-router'
import { useState } from 'react'
import { botSpendFn } from '../lib/api'
import { ItemIcon, PageHeader } from '../components/ui'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../components/table'
import { cn, compact, tabTitle, usd } from '../lib/utils'

const RANGES = [7, 30, 90] as const
type Search = { days?: number }

export const Route = createFileRoute('/app/bots/spend')({
  validateSearch: (s: Record<string, unknown>): Search => ({ days: RANGES.find((d) => d === Number(s.days) && d !== 30) }),
  loaderDeps: ({ search }) => ({ days: search.days }),
  loader: ({ deps }) => botSpendFn({ data: { days: deps.days ?? 30 } }),
  head: () => tabTitle('Bot spend'),
  component: SpendPage,
})

type Spend = ReturnType<typeof Route.useLoaderData>
type Day = Spend['byDay'][number]

/** The share of input that came from the provider's prompt cache. */
const cachedShare = (s: { inputTokens: number; cachedTokens: number }) => (s.inputTokens > 0 ? `${Math.round((s.cachedTokens / s.inputTokens) * 100)}%` : '')
const perRun = (s: { cost: number; runs: number; unpricedRuns: number }) => (s.runs - s.unpricedRuns > 0 ? usd(s.cost / (s.runs - s.unpricedRuns)) : '')
const dayLabel = (date: string, long = false) =>
  new Date(`${date}T00:00:00Z`).toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', ...(long ? { weekday: 'short' } : {}) })

/** The top of the axis: the smallest round number at or above the largest day. */
function axisTop(max: number) {
  if (max <= 0) return 1
  const unit = 10 ** Math.floor(Math.log10(max))
  return ([1, 2, 2.5, 5, 10].find((m) => m * unit >= max) ?? 10) * unit
}

/** An axis tick. Unlike a cost, it's a round number, so it drops the places it doesn't use. */
const tick = (n: number) => (n === 0 ? '$0' : '$' + (n >= 1 ? n.toLocaleString('en-US', { maximumFractionDigits: 2 }) : String(Number(n.toPrecision(2)))))

function Stat({ label, value, note }: { label: string; value: string; note?: string }) {
  return (
    <div className="rounded-lg border border-line px-4 py-3.5">
      <div className="text-[12.5px] text-ink-3">{label}</div>
      <div className="mt-0.5 text-[22px] font-semibold tracking-tight tabular-nums">{value}</div>
      {note && <div className="mt-0.5 text-[12px] text-ink-3">{note}</div>}
    </div>
  )
}

function DailyChart({ days }: { days: Day[] }) {
  const [at, setAt] = useState<number | null>(null)
  const top = axisTop(Math.max(...days.map((d) => d.cost)))
  const ticks = [top, top / 2, 0]
  // Enough date labels to read the axis by, never so many that they touch.
  const every = Math.ceil(days.length / 7)
  const hovered = at === null ? null : days[at]
  return (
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
            {days.map((d, i) => (
              // The whole column is the target, so a thin or empty day can still be pointed at.
              <div
                key={d.date}
                tabIndex={0}
                role="img"
                aria-label={`${dayLabel(d.date, true)}: ${usd(d.cost)}, ${d.runs} ${d.runs === 1 ? 'run' : 'runs'}`}
                onMouseEnter={() => setAt(i)}
                onFocus={() => setAt(i)}
                onBlur={() => setAt(null)}
                className={cn('flex min-w-0 flex-1 items-end justify-center px-px outline-none', at === i && 'bg-wash/70')}
              >
                {d.cost > 0 && <div className="w-full max-w-6 rounded-t bg-agent" style={{ height: `max(2px, ${(d.cost / top) * 100}%)` }} />}
              </div>
            ))}
          </div>
          {hovered && at !== null && (
            <div
              className="pointer-events-none absolute top-0 z-10 w-max rounded-md border border-line bg-sheet px-2.5 py-1.5 text-[12px] shadow-[0_8px_24px_-8px_rgba(26,24,32,0.25)]"
              style={at < days.length / 2 ? { left: `${((at + 1) / days.length) * 100}%` } : { right: `${((days.length - at) / days.length) * 100}%` }}
            >
              <div className="text-ink-3">{dayLabel(hovered.date, true)}</div>
              <div className="font-semibold tabular-nums">{usd(hovered.cost)}</div>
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
  )
}

function SpendPage() {
  const s = Route.useLoaderData()
  const priced = s.runs - s.unpricedRuns
  return (
    <div className="mx-auto max-w-4xl px-6 py-10 lg:px-10">
      <div className="mb-1 text-[13px] text-ink-3">
        <Link to="/app/bots" className="hover:text-ink">
          Bots
        </Link>{' '}
        / Spend
      </div>
      <PageHeader
        title="Bot spend"
        description="What the bots you can see spent on their models. Costs are worked out from each run's tokens at Vercel AI Gateway's list price for the model, so they estimate the bill. Your Vercel account has the bill itself."
        actions={
          <div className="flex rounded-md border border-line-2 p-0.5 text-[13px]">
            {RANGES.map((d) => (
              <Link
                key={d}
                to="/app/bots/spend"
                search={d === 30 ? {} : { days: d }}
                className={cn('rounded px-2.5 py-1', s.days === d ? 'bg-ink text-white' : 'text-ink-2 hover:bg-wash')}
              >
                {d} days
              </Link>
            ))}
          </div>
        }
      />

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat label={`Spent, last ${s.days} days`} value={usd(s.cost)} />
        <Stat label="Runs" value={s.runs.toLocaleString()} note={s.unpricedRuns ? `${s.unpricedRuns.toLocaleString()} without a cost` : undefined} />
        <Stat label="Average per run" value={priced > 0 ? usd(s.cost / priced) : '–'} />
        <Stat label="Tokens" value={compact(s.tokens)} note={s.inputTokens > 0 ? `${cachedShare(s)} of input read from cache` : undefined} />
      </div>

      {s.unpricedRuns > 0 && (
        <p className="mt-3 text-[12.5px] text-ink-3">
          {s.unpricedRuns === s.runs ? 'None of these runs has a cost' : `${s.unpricedRuns.toLocaleString()} of these runs have no cost`}: they ran before costs were recorded, or on a model the gateway lists no price for. They count in runs
          and tokens, and add nothing to spend.
        </p>
      )}

      {s.runs === 0 ? (
        <p className="mt-8 rounded-lg border border-dashed border-line-2 px-4 py-3 text-[13px] text-ink-3">No bot has run in the last {s.days} days.</p>
      ) : (
        <>
          <section className="mt-8">
            <h2 className="text-sm font-semibold">Spend by day</h2>
            <p className="mb-4 text-[13px] text-ink-3">Each run counts on the day it started, in UTC.</p>
            <DailyChart days={s.byDay} />
            <details className="mt-3 text-[13px]">
              <summary className="cursor-pointer text-ink-3 hover:text-ink">Show the days as a table</summary>
              <div className="mt-2 overflow-hidden rounded-lg border border-line">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Day</TableHead>
                      <TableHead className="text-right">Runs</TableHead>
                      <TableHead className="text-right">Tokens</TableHead>
                      <TableHead className="text-right">Cost</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {[...s.byDay].reverse().map((d) => (
                      <TableRow key={d.date}>
                        <TableCell className="text-[13px]">{dayLabel(d.date, true)}</TableCell>
                        <TableCell className="text-right text-[13px] tabular-nums">{d.runs}</TableCell>
                        <TableCell className="text-right text-[13px] tabular-nums">{compact(d.tokens)}</TableCell>
                        <TableCell className="text-right text-[13px] tabular-nums">{usd(d.cost)}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            </details>
          </section>

          <section className="mt-8">
            <h2 className="mb-3 text-sm font-semibold">By bot</h2>
            <div className="overflow-hidden rounded-lg border border-line">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Bot</TableHead>
                    <TableHead className="text-right">Runs</TableHead>
                    <TableHead className="text-right">Tokens</TableHead>
                    <TableHead className="text-right">From cache</TableHead>
                    <TableHead className="text-right">Per run</TableHead>
                    <TableHead className="text-right">Cost</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {s.bots.map((b) => (
                    <TableRow key={b.id}>
                      <TableCell>
                        <Link to="/app/bots/$botId" params={{ botId: b.id }} className="flex items-center gap-2.5 font-medium hover:underline">
                          <ItemIcon icon={b.icon} kind="bot" size={24} />
                          <span className="truncate">{b.name}</span>
                        </Link>
                      </TableCell>
                      <TableCell className="text-right text-[13px] tabular-nums">{b.runs.toLocaleString()}</TableCell>
                      <TableCell className="text-right text-[13px] tabular-nums">{compact(b.tokens)}</TableCell>
                      <TableCell className="text-right text-[13px] text-ink-3 tabular-nums">{cachedShare(b)}</TableCell>
                      <TableCell className="text-right text-[13px] tabular-nums">{perRun(b)}</TableCell>
                      <TableCell className="text-right text-[13px] font-medium tabular-nums">{b.runs === b.unpricedRuns && b.tokens > 0 ? <span className="font-normal text-ink-3">–</span> : usd(b.cost)}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          </section>

          {s.models.length > 0 && (
            <section className="mt-8">
              <h2 className="mb-3 text-sm font-semibold">By model</h2>
              <div className="overflow-hidden rounded-lg border border-line">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Model</TableHead>
                      <TableHead className="text-right">Runs</TableHead>
                      <TableHead className="text-right">Input</TableHead>
                      <TableHead className="text-right">Output</TableHead>
                      <TableHead className="text-right">Cost</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {s.models.map((m) => (
                      <TableRow key={m.model}>
                        <TableCell>
                          <code className="text-[12.5px]">{m.model}</code>
                        </TableCell>
                        <TableCell className="text-right text-[13px] tabular-nums">{m.runs.toLocaleString()}</TableCell>
                        <TableCell className="text-right text-[13px] tabular-nums">{m.inputTokens ? compact(m.inputTokens) : ''}</TableCell>
                        <TableCell className="text-right text-[13px] tabular-nums">{m.outputTokens ? compact(m.outputTokens) : ''}</TableCell>
                        <TableCell className="text-right text-[13px] font-medium tabular-nums">{m.runs === m.unpricedRuns && m.tokens > 0 ? <span className="font-normal text-ink-3">–</span> : usd(m.cost)}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            </section>
          )}
        </>
      )}
    </div>
  )
}
