import { Link, createFileRoute } from '@tanstack/react-router'
import type { ReactNode } from 'react'
import { aiSpendFn } from '../lib/api'
import { Cost, DailyChart, RangeSwitch, Stat, dayLabel, perRun, spendDays } from '../components/spend'
import { ItemIcon, PageHeader } from '../components/ui'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../components/table'
import { compact, tabTitle, usd } from '../lib/utils'

export const Route = createFileRoute('/app/spend')({
  validateSearch: spendDays,
  loaderDeps: ({ search }) => ({ days: search.days }),
  loader: ({ deps }) => aiSpendFn({ data: { days: deps.days ?? 30 } }),
  head: () => tabTitle('AI spend'),
  component: SpendPage,
})

type Spend = Awaited<ReturnType<typeof aiSpendFn>>

/** Flows are amber here and bots the teal they have everywhere: a pair that stays apart for people who can't tell red from green. */
const FLOW_COLOR = 'bg-[#d9912b]'

const share = (part: number, whole: number) => (whole > 0 ? `${Math.round((part / whole) * 100)}% of spend` : undefined)
const runsNote = (s: { runs: number }) => `${s.runs.toLocaleString()} ${s.runs === 1 ? 'run' : 'runs'}`

/** A bot or flow the admin can't open. One in somebody's own space is named by its owner only. */
const hiddenName = (kind: 'bot' | 'flow', r: { owner: string | null; deleted: boolean }) => (r.owner ? `${r.owner}'s private ${kind}` : r.deleted ? `A deleted ${kind}` : `A ${kind} you can't open`)

function Section({ title, note, children }: { title: string; note?: ReactNode; children: ReactNode }) {
  return (
    <section className="mt-8">
      <h2 className="text-sm font-semibold">{title}</h2>
      {note && <p className="text-[13px] text-ink-3">{note}</p>}
      <div className="mt-3 overflow-hidden rounded-lg border border-line">{children}</div>
    </section>
  )
}

function Items({ kind, rows }: { kind: 'bot' | 'flow'; rows: Spend['bots'] }) {
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>{kind === 'bot' ? 'Bot' : 'Flow'}</TableHead>
          <TableHead className="text-right">Runs</TableHead>
          <TableHead className="text-right">Tokens</TableHead>
          <TableHead className="text-right">Per run</TableHead>
          <TableHead className="text-right">Cost</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.map((r, i) => (
          <TableRow key={r.id ?? `private-${i}`}>
            <TableCell>
              {r.id ? (
                <Link to={kind === 'bot' ? '/app/bots/$botId' : '/app/flows/$flowId'} params={kind === 'bot' ? { botId: r.id } : { flowId: r.id }} className="flex items-center gap-2.5 font-medium hover:underline">
                  <ItemIcon icon={r.icon} kind={kind} size={24} />
                  <span className="truncate">{r.name}</span>
                </Link>
              ) : (
                <span className="flex items-center gap-2.5 text-ink-2">
                  <ItemIcon kind={kind} size={24} />
                  <span className="truncate">{hiddenName(kind, r)}</span>
                </span>
              )}
            </TableCell>
            <TableCell className="text-right text-[13px] tabular-nums">{r.runs.toLocaleString()}</TableCell>
            <TableCell className="text-right text-[13px] tabular-nums">{compact(r.tokens)}</TableCell>
            <TableCell className="text-right text-[13px] tabular-nums">{perRun(r)}</TableCell>
            <TableCell className="text-right text-[13px] font-medium tabular-nums">
              <Cost of={r} />
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  )
}

function SpendPage() {
  const s = Route.useLoaderData()
  return (
    <div className="mx-auto max-w-4xl px-6 py-10 lg:px-10">
      <div className="mb-1 text-[13px] text-ink-3">
        <Link to="/app/settings" className="hover:text-ink">
          Settings
        </Link>{' '}
        / AI spend
      </div>
      <PageHeader
        title="AI spend"
        description={`Everything this workspace's bots and flows spent on models${s.ownKey ? ', all of it through your Vercel AI Gateway key' : ''}. Costs are worked out from the tokens each call used at the gateway's list price for the model, so they estimate the bill.${s.ownKey ? ' Your Vercel account has the bill itself.' : ''}`}
        actions={<RangeSwitch to="/app/spend" days={s.days} />}
      />

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat label={`Spent, last ${s.days} days`} value={usd(s.cost)} />
        <Stat label="Bots" value={usd(s.sources.bots.cost)} note={[share(s.sources.bots.cost, s.cost), runsNote(s.sources.bots)].filter(Boolean).join(' · ')} />
        <Stat label="Flows" value={usd(s.sources.flows.cost)} note={[share(s.sources.flows.cost, s.cost), runsNote(s.sources.flows)].filter(Boolean).join(' · ')} />
        <Stat label="Tokens" value={compact(s.tokens)} note={s.inputTokens > 0 ? `${compact(s.inputTokens)} in · ${compact(s.outputTokens)} out` : undefined} />
      </div>

      {s.unpricedRuns > 0 && (
        <p className="mt-3 text-[12.5px] text-ink-3">
          {s.unpricedRuns === s.runs ? 'None of these runs has a cost' : `${s.unpricedRuns.toLocaleString()} of these runs have no cost`}: they ran before costs were recorded, or on a model the gateway lists no price for. They count in runs
          and tokens, and add nothing to spend.
        </p>
      )}

      {s.runs === 0 ? (
        <p className="mt-8 rounded-lg border border-dashed border-line-2 px-4 py-3 text-[13px] text-ink-3">No bot or flow has called a model in the last {s.days} days.</p>
      ) : (
        <>
          <section className="mt-8">
            <h2 className="text-sm font-semibold">Spend by day</h2>
            <p className="mb-4 text-[13px] text-ink-3">Each run counts on the day it started, in UTC.</p>
            <DailyChart
              days={s.byDay}
              parts={[
                { label: 'Bots', color: 'bg-agent', of: (d) => d.bots },
                { label: 'Flows', color: FLOW_COLOR, of: (d) => d.flows },
              ]}
            />
            <details className="mt-3 text-[13px]">
              <summary className="cursor-pointer text-ink-3 hover:text-ink">Show the days as a table</summary>
              <div className="mt-2 overflow-hidden rounded-lg border border-line">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Day</TableHead>
                      <TableHead className="text-right">Runs</TableHead>
                      <TableHead className="text-right">Bots</TableHead>
                      <TableHead className="text-right">Flows</TableHead>
                      <TableHead className="text-right">Cost</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {[...s.byDay].reverse().map((d) => (
                      <TableRow key={d.date}>
                        <TableCell className="text-[13px]">{dayLabel(d.date, true)}</TableCell>
                        <TableCell className="text-right text-[13px] tabular-nums">{d.runs}</TableCell>
                        <TableCell className="text-right text-[13px] tabular-nums">{usd(d.bots)}</TableCell>
                        <TableCell className="text-right text-[13px] tabular-nums">{usd(d.flows)}</TableCell>
                        <TableCell className="text-right text-[13px] font-medium tabular-nums">{usd(d.cost)}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            </details>
          </section>

          <Section title="By person" note="A run counts for whoever started it. One that a schedule, a webhook or a message started counts for the person it ran as.">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Person</TableHead>
                  <TableHead className="text-right">Runs</TableHead>
                  <TableHead className="text-right">Tokens</TableHead>
                  <TableHead className="text-right">Bots</TableHead>
                  <TableHead className="text-right">Flows</TableHead>
                  <TableHead className="text-right">Cost</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {s.people.map((p) => (
                  <TableRow key={p.id ?? 'nobody'}>
                    <TableCell className={p.name ? 'font-medium' : 'text-ink-2'}>{p.name ?? 'Someone no longer here'}</TableCell>
                    <TableCell className="text-right text-[13px] tabular-nums">{p.runs.toLocaleString()}</TableCell>
                    <TableCell className="text-right text-[13px] tabular-nums">{compact(p.tokens)}</TableCell>
                    <TableCell className="text-right text-[13px] tabular-nums">{p.bots > 0 ? usd(p.bots) : ''}</TableCell>
                    <TableCell className="text-right text-[13px] tabular-nums">{p.flows > 0 ? usd(p.flows) : ''}</TableCell>
                    <TableCell className="text-right text-[13px] font-medium tabular-nums">
                      <Cost of={p} />
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </Section>

          {s.bots.length > 0 && (
            <Section
              title="By bot"
              note={
                <>
                  A bot that a flow started counts here.{' '}
                  <Link to="/app/bots/spend" search={s.days === 30 ? {} : { days: s.days }} className="underline hover:text-ink">
                    Bot spend
                  </Link>{' '}
                  splits this by model.
                </>
              }
            >
              <Items kind="bot" rows={s.bots} />
            </Section>
          )}

          {s.flows.length > 0 && (
            <Section title="By flow" note="What each flow's own AI steps cost, counting only the runs that called a model.">
              <Items kind="flow" rows={s.flows} />
            </Section>
          )}
        </>
      )}
    </div>
  )
}
