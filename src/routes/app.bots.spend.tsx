import { Link, createFileRoute } from '@tanstack/react-router'
import { botSpendFn } from '../lib/api'
import { Cost, DailyChart, RangeSwitch, Stat, dayLabel, perRun, spendDays } from '../components/spend'
import { ItemIcon, PageHeader } from '../components/ui'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../components/table'
import { compact, tabTitle, usd } from '../lib/utils'

export const Route = createFileRoute('/app/bots/spend')({
  validateSearch: spendDays,
  loaderDeps: ({ search }) => ({ days: search.days }),
  loader: ({ deps }) => botSpendFn({ data: { days: deps.days ?? 30 } }),
  head: () => tabTitle('Bot spend'),
  component: SpendPage,
})

/** The share of input that came from the provider's prompt cache. */
const cachedShare = (s: { inputTokens: number; cachedTokens: number }) => (s.inputTokens > 0 ? `${Math.round((s.cachedTokens / s.inputTokens) * 100)}%` : '')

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
        actions={<RangeSwitch to="/app/bots/spend" days={s.days} />}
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
            <DailyChart days={s.byDay} parts={[{ label: 'Bots', color: 'bg-agent', of: (d) => d.cost }]} />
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
                      <TableCell className="text-right text-[13px] font-medium tabular-nums"><Cost of={b} /></TableCell>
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
                        <TableCell className="text-right text-[13px] font-medium tabular-nums"><Cost of={m} /></TableCell>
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
