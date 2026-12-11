import { Link, createFileRoute, useRouter } from '@tanstack/react-router'
import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { AlertTriangle, AtSign, BookOpen, Bot, CalendarClock, MessagesSquare, ChevronRight, Copy, Database, Eye, FileText, KeyRound, Lock, MoreHorizontal, Pause, Pencil, Play, Plug, ShieldCheck, Sparkles, SquareTerminal, Trash2, Users, Webhook, Workflow, Wrench } from 'lucide-react'
import { botDeleteFn, botFn, botRunFn, botUpdateFn } from '../lib/api'
import { Badge, Button, CopyField, Field, Input, ItemIcon, Menu, MenuItem, Modal, Textarea } from '../components/ui'
import { RunStatus, duration, when } from '../components/FlowForms'
import { BotDialog, BotShareDialog, botWho } from '../components/BotForms'
import { ShareButton, namesList } from '../components/Share'
import { SaveTemplateDialog } from '../components/TemplateForms'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../components/table'
import { ConnLogo } from '../components/AddConnection'
import { botRunStart, cn, compact, errMessage, spaceHref, tabTitle, timeAgo, usd } from '../lib/utils'

export const Route = createFileRoute('/app/bots/$botId')({
  loader: ({ params }) => botFn({ data: { id: params.botId } }),
  head: ({ loaderData }) => tabTitle(loaderData?.name),
  component: BotPage,
})

function PathList({ paths }: { paths: string[] }) {
  if (!paths.length) return <span className="text-ink-3">nothing</span>
  return (
    <>
      {paths.map((p, i) => (
        <span key={p}>
          {i > 0 && ', '}
          <Link to={spaceHref(p) as never} className="font-mono text-[12px] text-ink hover:underline">
            {p}
          </Link>
        </span>
      ))}
    </>
  )
}

type BotData = Awaited<ReturnType<typeof botFn>>

/** The bot's own tools, in the groups people think in. Anything new and ungrouped lands in "Other". */
const TOOL_GROUPS: { label: string; icon: typeof FileText; tools: string[] }[] = [
  { label: 'Read docs', icon: FileText, tools: ['list', 'read', 'read_many', 'search', 'recent', 'history', 'diff'] },
  { label: 'Change docs', icon: Pencil, tools: ['write', 'edit', 'append', 'mkdir', 'describe', 'folder_notes', 'move', 'copy'] },
  { label: 'Databases', icon: Database, tools: ['db_list', 'db_schema', 'db_query', 'db_create', 'db_exec', 'db_insert'] },
  { label: 'Connections', icon: Plug, tools: ['connections_list', 'connection_tools', 'connection_describe', 'connection_call', 'connection_result'] },
  { label: 'Flows', icon: Workflow, tools: ['flows_list', 'flow_get', 'flow_run', 'flow_run_get'] },
  { label: 'Build flows', icon: Workflow, tools: ['flow_templates', 'flow_create', 'flow_test', 'flow_triggers_list', 'flow_trigger_set'] },
  { label: 'Build and change bots', icon: Bot, tools: ['bots_list', 'bot_get', 'bot_create', 'bot_update', 'bot_run', 'bot_run_get'] },
  { label: 'Skills', icon: BookOpen, tools: ['skills_list', 'skill_get'] },
  { label: 'Memory and subagents', icon: Bot, tools: ['remember', 'run_subagents'] },
]

function toolGroups(all: string[]) {
  const grouped = new Set(TOOL_GROUPS.flatMap((g) => g.tools))
  const other = all.filter((t) => !grouped.has(t))
  return [
    ...TOOL_GROUPS.map((g) => ({ ...g, tools: g.tools.filter((t) => all.includes(t)) })),
    ...(other.length ? [{ label: 'Other', icon: Wrench, tools: other }] : []),
  ].filter((g) => g.tools.length)
}

/** Whose login a connection call goes out with. */
function LoginBadge({ own, team, owner }: { own: boolean; team: boolean; owner: string }) {
  if (!own) {
    return (
      <Badge>
        <Users className="size-3" /> Team login
      </Badge>
    )
  }
  return (
    <Badge className={team ? 'bg-[#fdf6e7] text-[#8a5a00]' : undefined} tone={team ? 'neutral' : 'agent'}>
      <KeyRound className="size-3" /> {owner} login
    </Badge>
  )
}

/** Every tool and connection the bot can use, and which connections use its owner's own account. */
function ToolsSection({ b }: { b: BotData }) {
  const team = b.visibility === 'team'
  // The workspace's own bot uses the connections of whoever asks, so this shows the viewer's.
  const general = b.kind === 'workspace'
  // Who can read its runs, for a team bot.
  const readers = b.sharedWith ? 'the people it is shared with' : 'everyone in the workspace'
  const who = general ? 'the person asking' : b.mine ? 'you' : b.owner
  const whose = general ? "the asker's" : b.mine ? 'your' : `${b.owner}'s`
  const ownerPossessive = general ? "Asker's" : b.mine ? 'Your' : `${b.owner}'s`
  const has = (t: string) => !b.tools || b.tools.includes(t)
  const canCall = has('connection_call')
  const conns = b.reach?.connections ?? []
  const own = conns.filter((c) => c.ownLogin)
  const ownNames = own.length === 1 ? own[0].name : `${own.slice(0, -1).map((c) => c.name).join(', ')} and ${own[own.length - 1]?.name}`

  return (
    <section className="rounded-xl border border-line p-5">
      <h2 className="text-[13px] font-semibold">What it can use</h2>
      <p className="mt-0.5 text-[12.5px] text-ink-3">
        {b.tools ? `${b.tools.length} of ${b.allTools.length} Brainspace tools` : 'All Brainspace tools'}
        {' · '}
        {conns.length === 1 ? '1 connection' : `${conns.length} connections`}
        {own.length > 0 && ` · ${own.length} with ${whose} own login`}
      </p>

      <h3 className="mt-4 text-[12px] font-medium tracking-wide text-ink-3 uppercase">Connections</h3>
      {!b.reach ? (
        <p className="mt-2 text-[13px] text-ink-3">
          {general ? "You're read-only here, so you can't ask it and there are no connections to show." : `${b.owner} can't run this bot any more, so it can't use any connections.`}
        </p>
      ) : conns.length === 0 ? (
        <p className="mt-2 text-[13px] text-ink-3">
          None.{b.canEdit && ' Add the ones it needs under Edit.'}
        </p>
      ) : (
        <>
          {general && <p className="mt-1 text-[12.5px] text-ink-3">The ones it was given that you can use. These are what it has when you ask.</p>}
          <ul className={cn('mt-2 divide-y divide-line rounded-lg border border-line', !canCall && 'opacity-60')}>
            {conns.map((c) => (
              <li key={c.slug} className="flex items-start gap-3 px-3 py-2.5">
                <ConnLogo presetId={c.presetId} url={c.url} iconUrl={c.iconUrl} size={20} />
                <div className="flex min-w-0 flex-1 flex-col gap-1.5 sm:flex-row sm:items-start sm:gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                      <span className="text-[13.5px] font-medium">{c.name}</span>
                      <span className="font-mono text-[11.5px] text-ink-3">{c.slug}</span>
                    </div>
                    <div className="text-[12.5px] text-ink-3">
                      {c.toolCount === 1 ? '1 tool' : `${c.toolCount} tools`}
                      {c.ownLogin && ` · signs in as ${who}${team ? `, and ${readers} can read its runs` : ''}`}
                      {c.type === 'slack' && team && !b.sharedWith && ` · can post, but can't read messages as ${general ? 'the person asking' : 'its owner'}`}
                      {c.type === 'slack' && team && b.sharedWith && ` · reads messages as ${who} in runs ${b.mine ? 'you start' : `${b.owner} starts`}, and ${readers} can read those runs`}
                    </div>
                  </div>
                  <div className="flex shrink-0 flex-wrap gap-1 sm:justify-end">
                    {c.status !== 'active' && <Badge tone="danger">{c.ownLogin ? 'Not signed in' : 'needs sign-in'}</Badge>}
                    <LoginBadge own={c.ownLogin} team={team} owner={ownerPossessive} />
                  </div>
                </div>
              </li>
            ))}
          </ul>
        </>
      )}
      {b.reach && b.reach.unavailable.length > 0 && (
        <p className="mt-2 text-[12.5px] text-danger">
          {b.mine || general ? "You can't" : `${b.owner} can't`} use {b.reach.unavailable.join(', ')}{general ? '' : ' any more'}, so calls to {b.reach.unavailable.length === 1 ? 'it' : 'them'} fail.
        </p>
      )}
      {conns.length > 0 && !canCall && <p className="mt-2 text-[12.5px] text-ink-3">It doesn't have the connection_call tool, so it can't call these.</p>}
      {team && own.length > 0 && canCall && (
        <div className="mt-3 flex gap-2 rounded-lg border border-[#e8c87a] bg-[#fdf6e7] p-3 text-[12.5px] text-ink-2">
          <KeyRound className="mt-0.5 size-3.5 shrink-0 text-[#8a5a00]" />
          <p>
            {ownNames} {own.length === 1 ? 'uses' : 'use'} {whose} own account. Anything the bot reads there ends up in runs {readers} can read.
            {b.canEdit && (general ? ' To keep that out of its runs, take these connections off it.' : ' To keep it private, make the bot private or take these connections off it.')}
          </p>
        </div>
      )}

      <h3 className="mt-5 text-[12px] font-medium tracking-wide text-ink-3 uppercase">Shell</h3>
      {b.shell ? (
        <div className="mt-2 flex items-start gap-2 text-[13px]">
          <SquareTerminal className="mt-0.5 size-3.5 shrink-0 text-ink-2" />
          <p className="text-ink-2">
            Each run gets a Linux sandbox to run commands and code in, {b.shellInternet ? 'with the open internet' : 'cut off from the internet'} and with none of {whose} logins. It starts empty every time.{' '}
            {b.workDir ? (
              <>
                What the bot keeps between runs is in{' '}
                <Link to={spaceHref(b.workDir) as never} className="font-mono text-[12.5px] text-ink underline decoration-line-2 underline-offset-2 hover:decoration-ink">
                  {b.workDir}
                </Link>
                .
              </>
            ) : (
              'Its working folder is made on its next run.'
            )}
          </p>
        </div>
      ) : (
        <p className="mt-2 text-[13px] text-ink-3">Off. It can't run commands or code.{b.canEdit && ' Turn it back on under Edit, in model and access.'}</p>
      )}

      {!general && (b.canMessage.length > 0 || b.messagedBy.length > 0 || b.canEdit) && (
        <>
          <h3 className="mt-5 text-[12px] font-medium tracking-wide text-ink-3 uppercase">Other bots</h3>
          <div className="mt-2 flex items-start gap-2 text-[13px]">
            <MessagesSquare className={cn('mt-0.5 size-3.5 shrink-0', b.canMessage.length || b.messagedBy.length ? 'text-ink-2' : 'text-ink-3')} />
            <div className="space-y-1 text-ink-2">
              {b.canMessage.length > 0 ? (
                <p>
                  Can message <BotLinks bots={b.canMessage} />. A message wakes that bot, which acts on it under its own instructions.
                </p>
              ) : (
                <p className="text-ink-3">It can't message any other bot.{b.canEdit && ' Pick some under Edit.'}</p>
              )}
              {b.messagedBy.length > 0 && (
                <p>
                  Gets messages from <BotLinks bots={b.messagedBy} />.
                </p>
              )}
            </div>
          </div>
        </>
      )}

      <h3 className="mt-5 text-[12px] font-medium tracking-wide text-ink-3 uppercase">Brainspace tools</h3>
      <div className="mt-2 grid gap-x-6 gap-y-3 sm:grid-cols-2">
        {toolGroups(b.allTools).map((g) => {
          const on = g.tools.filter(has)
          const Icon = g.icon
          return (
            <div key={g.label}>
              <div className="flex items-center gap-1.5 text-[13px]">
                <Icon className={cn('size-3.5', on.length ? 'text-ink-2' : 'text-ink-3')} />
                <span className={cn('font-medium', !on.length && 'text-ink-3')}>{g.label}</span>
                <span className="text-[12px] text-ink-3">{on.length === g.tools.length ? 'all' : on.length ? `${on.length} of ${g.tools.length}` : 'none'}</span>
              </div>
              <div className="mt-1 flex flex-wrap gap-1">
                {g.tools.map((t) => (
                  <code
                    key={t}
                    title={has(t) ? undefined : 'Not given to this bot'}
                    className={cn('rounded px-1.5 py-0.5 text-[11.5px]', has(t) ? 'bg-wash text-ink-2' : 'text-ink-3 line-through decoration-ink-3/60')}
                  >
                    {t}
                  </code>
                ))}
              </div>
            </div>
          )
        })}
      </div>
    </section>
  )
}

/** Bots by name, each linking to its page: "Triage, Billing and Digest". */
function BotLinks({ bots }: { bots: { id: string; name: string; icon: string | null; enabled: boolean }[] }) {
  return (
    <>
      {bots.map((o, i) => (
        <span key={o.id}>
          {i > 0 && (i === bots.length - 1 ? ' and ' : ', ')}
          <Link to="/app/bots/$botId" params={{ botId: o.id }} className="font-medium text-ink underline decoration-line-2 underline-offset-2 hover:decoration-ink">
            {o.icon ? `${o.icon} ` : ''}
            {o.name}
          </Link>
          {!o.enabled && <span className="text-ink-3"> (paused)</span>}
        </span>
      ))}
    </>
  )
}

/** "you and Farris", or "Maya, you and Farris" when someone else owns the bot. */
function sharedNames(b: BotData) {
  const people = [{ userId: b.ownerId, name: b.owner }, ...(b.sharedWith ?? [])]
  return namesList(people, b.viewerId)
}

const watchedChannel = (w: NonNullable<BotData['slackWatch']>) => (w.name ? `#${w.name}` : w.channel)

/** The Slack channel the bot watches: a message there wakes it, whoever posted it. */
function WatchCard({ b }: { b: BotData }) {
  const router = useRouter()
  const w = b.slackWatch
  const [open, setOpen] = useState(false)
  const [channel, setChannel] = useState('')
  const [phrases, setPhrases] = useState('')
  const [busy, setBusy] = useState(false)

  const save = async (slackWatch: { channel: string; contains: string[] } | null) => {
    setBusy(true)
    try {
      await botUpdateFn({ data: { id: b.id, input: { slackWatch } } })
      toast.success(slackWatch ? 'Watching the channel' : 'Stopped watching')
      setOpen(false)
      await router.invalidate()
    } catch (e) {
      toast.error(errMessage(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="rounded-lg border border-line p-4">
      <h2 className="flex items-center gap-1.5 text-[13px] font-semibold">
        <Eye className="size-4 text-ink-3" /> Slack channel watch
      </h2>
      {w ? (
        <>
          <p className="mt-1.5 text-[13px] text-ink-2">
            On. A new message in <span className="font-medium text-ink">{watchedChannel(w)}</span>
            {w.contains.length ? (
              <>
                {' '}
                that has {w.contains.map((p, i) => (
                  <span key={p}>
                    {i > 0 && ' and '}
                    <code className="rounded bg-paper px-1 py-0.5 text-[12px] text-ink">{p}</code>
                  </span>
                ))}
              </>
            ) : null}{' '}
            wakes the bot, whoever posted it, another app included.
          </p>
          <p className="mt-2 text-[12.5px] text-ink-3">
            Replies in threads, edits and what the Brainspace app posts don't wake it. Messages that land during a run wait for the next one.
            {w.private && b.visibility === 'team' ? ` The channel is private, so runs it starts can only be opened by ${b.mine ? 'you' : b.owner}.` : ''}
          </p>
        </>
      ) : (
        <p className="mt-1.5 text-[13px] text-ink-2">Off. Turn it on to wake the bot when a message is posted in a Slack channel, like an alert from another app.</p>
      )}
      {b.canEdit && (
        <div className="mt-3 flex flex-wrap gap-2">
          <Button
            size="sm"
            onClick={() => {
              setChannel(w ? watchedChannel(w) : '')
              setPhrases(w ? w.contains.join('\n') : '')
              setOpen(true)
            }}
          >
            {w ? 'Change' : 'Watch a channel'}
          </Button>
          {w && (
            <Button size="sm" loading={busy && !open} onClick={() => confirm(`Stop watching ${watchedChannel(w)}?`) && save(null)}>
              Stop watching
            </Button>
          )}
        </div>
      )}
      <Modal
        open={open}
        onClose={() => setOpen(false)}
        title={`Wake ${b.name} on Slack messages`}
        footer={
          <>
            <Button onClick={() => setOpen(false)}>Cancel</Button>
            <Button variant="primary" loading={busy} disabled={!channel.trim()} onClick={() => save({ channel: channel.trim(), contains: phrases.split('\n').map((p) => p.trim()).filter(Boolean) })}>
              {w ? 'Save' : 'Watch'}
            </Button>
          </>
        }
      >
        <Field label="Channel" hint="Its name or ID. The Brainspace app has to be in it: it joins a public channel by itself, and a private one needs /invite @Brainspace first. You have to be in a private channel yourself.">
          <Input value={channel} onChange={(e) => setChannel(e.target.value)} placeholder="#alerts" />
        </Field>
        <Field label="Only messages that contain" hint="One phrase per line, up to five. A message has to have all of them, ignoring case. Leave empty to wake on every message.">
          <Textarea value={phrases} onChange={(e) => setPhrases(e.target.value)} rows={3} placeholder={'Charge Failed'} />
        </Field>
      </Modal>
    </div>
  )
}

/** Whether people can ask the bot things in Slack, and its @handle there. */
function SlackCard({ b }: { b: BotData }) {
  const router = useRouter()
  const s = b.slackInfo
  const [open, setOpen] = useState(false)
  const [handle, setHandle] = useState('')
  const [busy, setBusy] = useState(false)
  const general = b.kind === 'workspace'
  const who = general
    ? 'Anyone in this Brainspace workspace can ask it, and it answers with their own access to the team space.'
    : b.visibility !== 'team'
      ? 'Only you can ask it, since it is private.'
      : `${b.sharedWith ? 'The people it is shared with' : 'Anyone in this Brainspace workspace'} can ask it, and it answers with ${b.mine ? 'your' : `${b.owner}'s`} access.`

  const save = async (input: { slack: boolean; slackHandle?: string }) => {
    setBusy(true)
    try {
      const r = await botUpdateFn({ data: { id: b.id, input } })
      if (r.slackNote) toast(r.slackNote, { duration: 10_000 })
      else toast.success(input.slack ? 'On in Slack' : 'Taken out of Slack')
      setOpen(false)
      await router.invalidate()
    } catch (e) {
      toast.error(errMessage(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="rounded-lg border border-line p-4">
      <h2 className="flex items-center gap-1.5 text-[13px] font-semibold">
        <AtSign className="size-4 text-ink-3" /> Slack
      </h2>
      {s.enabled ? (
        <>
          <p className="mt-1.5 text-[13px] text-ink-2">
            {s.handle ? (
              <>
                On. Mention <code className="rounded bg-paper px-1 py-0.5 text-[12px] text-ink">@{s.handle}</code> in a channel and it answers in the thread.
              </>
            ) : (
              <>
                On. Write <code className="rounded bg-paper px-1 py-0.5 text-[12px] text-ink">{s.mention}</code> and your question in a channel, and it answers in the thread.
              </>
            )}{' '}
            The person who asked can reply in the thread without mentioning it again.
          </p>
          <p className="mt-2 text-[12.5px] text-ink-3">
            {who} It only sees channels the Brainspace app is in. Add the app to one with /invite @Brainspace.
          </p>
          <p className="mt-2 text-[12.5px] text-ink-3">
            {s.dms ? (
              general ? (
                <>You can also message it directly. Open {s.app} under Apps in Slack and ask, with no mention.</>
              ) : (
                <>
                  You can also message it directly. Open {s.app} under Apps in Slack and start your message with <span className="font-medium text-ink-2">{s.handle ? `@${s.handle}` : b.name}</span>. For the next hour, what you write there keeps going to it.
                </>
              )
            ) : (
              <>
                To message it directly, the Slack app needs a new permission.{' '}
                <Link to="/app/connections" className="font-medium text-ink underline">
                  Use Reinstall in Slack on the connection
                </Link>
                .
              </>
            )}
          </p>
          {!s.images && (
            <p className="mt-2 text-[12.5px] text-ink-3">
              It can't look at screenshots and other images people attach until the Slack app has a new permission.{' '}
              <Link to="/app/connections" className="font-medium text-ink underline">
                Use Reinstall in Slack on the connection
              </Link>
              .
            </p>
          )}
          {!s.eventsReady && <p className="mt-2 text-[12.5px] text-danger">This Brainspace server isn't receiving Slack messages yet, so it won't answer. It needs the Slack app's signing secret (docs/slack-app.md).</p>}
          {b.canEdit && (
            <div className="mt-3 flex flex-wrap gap-2">
              <Button
                size="sm"
                onClick={() => {
                  setHandle(s.handle ?? s.suggestedHandle)
                  setOpen(true)
                }}
              >
                {s.handle ? 'Change handle' : 'Add a handle'}
              </Button>
              <Button size="sm" loading={busy && !open} onClick={() => confirm(`Take ${b.name} out of Slack? ${general ? `It stops answering ${s.mention}.` : 'Mentions of it stop working.'}`) && save({ slack: false })}>
                Turn off
              </Button>
            </div>
          )}
        </>
      ) : (
        <>
          <p className="mt-1.5 text-[13px] text-ink-2">
            {general
              ? `Off. Turn it on so people can ask it things in ${s.team ?? 'Slack'} by mentioning ${s.mention}, and get the answer in the thread.`
              : `Off. Turn it on to give the bot an @handle in ${s.team ?? 'Slack'}, so people can ask it things there and get the answer in the thread.`}
          </p>
          {!s.connected ? (
            <p className="mt-2 text-[12.5px] text-ink-3">
              <Link to="/app/connections" className="font-medium text-ink underline">
                Add Slack under Connections
              </Link>{' '}
              first.
            </p>
          ) : s.needsReinstall ? (
            <p className="mt-2 text-[12.5px] text-ink-3">
              The Slack app needs new permissions for this.{' '}
              <Link to="/app/connections" className="font-medium text-ink underline">
                Use Reinstall in Slack on the connection
              </Link>
              , then come back.
            </p>
          ) : (
            b.canEdit && (
              <div className="mt-3">
                <Button
                  size="sm"
                  loading={busy && !open}
                  onClick={() => {
                    // The workspace's own bot is asked as the app, so it needs no handle to start.
                    if (general) return save({ slack: true })
                    setHandle(s.suggestedHandle)
                    setOpen(true)
                  }}
                >
                  Turn on
                </Button>
              </div>
            )
          )}
        </>
      )}
      <Modal
        open={open}
        onClose={() => setOpen(false)}
        title={s.enabled ? `${b.name}'s Slack handle` : `Ask ${b.name} things in Slack`}
        footer={
          <>
            <Button onClick={() => setOpen(false)}>Cancel</Button>
            <Button variant="primary" loading={busy} onClick={() => save({ slack: true, slackHandle: handle.trim() || undefined })}>
              {s.enabled ? 'Save' : 'Turn on'}
            </Button>
          </>
        }
      >
        <Field label="Handle" hint="What people type to mention it. It becomes a user group in Slack, so it has to differ from every person, channel and group there.">
          <div className="flex items-center gap-1.5">
            <span className="text-ink-3">@</span>
            <Input value={handle} onChange={(e) => setHandle(e.target.value.replace(/^@/, ''))} placeholder={s.suggestedHandle} maxLength={21} />
          </div>
        </Field>
        <p className="mt-3 text-[13px] text-ink-2">{who}</p>
      </Modal>
    </div>
  )
}

function BotPage() {
  const b = Route.useLoaderData()
  const router = useRouter()
  const navigate = Route.useNavigate()
  const [edit, setEdit] = useState(false)
  const [shareOpen, setShareOpen] = useState(false)
  const [templateOpen, setTemplateOpen] = useState(false)
  const [runOpen, setRunOpen] = useState(false)
  const [prompt, setPrompt] = useState('')
  const [busy, setBusy] = useState(false)
  const [hookUrl, setHookUrl] = useState<string | null>(null)
  const active = b.runs.some((r) => r.status === 'queued' || r.status === 'running')
  const general = b.kind === 'workspace'

  // Live events refresh this page; a slow poll covers anything missed.
  useEffect(() => {
    if (!active) return
    const t = setInterval(() => router.invalidate(), 10_000)
    return () => clearInterval(t)
  }, [active, router])

  const act = async (fn: () => Promise<unknown>, ok?: string) => {
    try {
      await fn()
      if (ok) toast.success(ok)
      await router.invalidate()
    } catch (e) {
      toast.error(errMessage(e))
    }
  }

  const newWebhook = async () => {
    if (b.webhook && !confirm('Make a new webhook URL? The current one stops working.')) return
    try {
      const r = await botUpdateFn({ data: { id: b.id, input: { webhook: true } } })
      if (r.webhookUrl) setHookUrl(r.webhookUrl)
      await router.invalidate()
    } catch (e) {
      toast.error(errMessage(e))
    }
  }

  const start = async () => {
    setBusy(true)
    try {
      const r = await botRunFn({ data: { id: b.id, prompt: prompt.trim() || undefined } })
      setRunOpen(false)
      setPrompt('')
      navigate({ to: '/app/bots/runs/$runId', params: { runId: r.runId } })
    } catch (e) {
      toast.error(errMessage(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="mx-auto max-w-6xl px-6 py-8 lg:px-10">
      <div className="mb-1 text-[13px] text-ink-3">
        <Link to="/app/bots" className="hover:text-ink">
          Bots
        </Link>{' '}
        / {general ? 'Workspace' : b.visibility === 'team' ? 'Team' : 'Private'}
      </div>
      <div className="flex flex-wrap items-start gap-3">
        <ItemIcon icon={b.icon} kind="bot" size={44} className="mt-0.5 rounded-xl" />
        <div className="min-w-0 flex-1">
          <h1 className="flex items-center gap-2 text-2xl font-semibold tracking-tight">
            {b.name}
            {general && <Badge tone="agent">Workspace bot</Badge>}
            {!b.enabled && <Badge>Paused</Badge>}
          </h1>
          <p className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-[14px] text-ink-2">
            <span className="inline-flex items-center gap-1.5">
              <CalendarClock className="size-4 text-ink-3" />
              {general ? 'Runs when someone asks' : (b.schedule ?? (b.webhook || b.slackWatch || b.slackInfo.enabled || b.messagedBy.length ? 'No schedule' : b.flows.length ? `Runs in ${b.flows.map((f) => f.name).join(', ')}` : 'Runs when asked'))}
            </span>
            {b.webhook && (
              <span className="inline-flex items-center gap-1.5 text-ink-3">
                <Webhook className="size-3.5" /> Wakes on its webhook
              </span>
            )}
            {b.slackWatch && (
              <span className="inline-flex items-center gap-1.5 text-ink-3">
                <Eye className="size-3.5" /> Watches {watchedChannel(b.slackWatch)} in Slack
              </span>
            )}
            {b.messagedBy.length > 0 && (
              <span className="inline-flex items-center gap-1.5 text-ink-3">
                <MessagesSquare className="size-3.5" /> Wakes on messages from {b.messagedBy.length === 1 ? b.messagedBy[0]!.name : `${b.messagedBy.length} bots`}
              </span>
            )}
            {b.slackInfo.enabled && (
              <span className="inline-flex items-center gap-1.5 text-ink-3">
                <AtSign className="size-3.5" />
                {b.slackInfo.handle ? (
                  <>
                    <span className="font-medium text-ink-2">@{b.slackInfo.handle}</span> in {b.slackInfo.team ?? 'Slack'}
                  </>
                ) : (
                  <>Answers {b.slackInfo.mention} in Slack</>
                )}
              </span>
            )}
            {b.nextRunAt && <span className="text-ink-3">Next {when(b.nextRunAt)}</span>}
            <span className="inline-flex items-center gap-1.5 text-ink-3">
              {b.visibility === 'team' && !b.sharedWith ? <Users className="size-3.5" /> : <Lock className="size-3.5" />}
              {b.visibility !== 'team' ? 'Only you' : b.sharedWith ? `Shared with ${sharedNames(b)}` : 'Shared with the team'}
            </span>
            <span className="text-ink-3">{general ? 'Acts as whoever asks' : `Made by ${b.mine ? 'you' : b.owner}`}</span>
          </p>
          {b.description && <p className="mt-2 max-w-2xl text-[14px] text-ink-2">{b.description}</p>}
        </div>
        <div className="flex items-center gap-2">
          {b.canEdit && !general && <ShareButton size="md" who={botWho(b)} onClick={() => setShareOpen(true)} />}
          {(b.canManage || b.canRun) && (
            <Menu
              trigger={
                <Button aria-label="More">
                  <MoreHorizontal className="size-4" />
                </Button>
              }
            >
              {b.canEdit && (
                <MenuItem icon={<Pencil />} onClick={() => setEdit(true)}>
                  Edit
                </MenuItem>
              )}
              {b.canRun && !general && (
                <MenuItem icon={<Copy />} onClick={() => setTemplateOpen(true)}>
                  Save as template
                </MenuItem>
              )}
              {!b.canManage ? null : b.enabled ? (
                <MenuItem icon={<Pause />} onClick={() => act(() => botUpdateFn({ data: { id: b.id, input: { enabled: false } } }), 'Paused')}>
                  Pause
                </MenuItem>
              ) : (
                b.canEdit && (
                  <MenuItem icon={<Play />} onClick={() => act(() => botUpdateFn({ data: { id: b.id, input: { enabled: true } } }), 'Resumed')}>
                    Resume
                  </MenuItem>
                )
              )}
              {b.canManage && !general && (
              <MenuItem
                danger
                icon={<Trash2 />}
                onClick={async () => {
                  if (!confirm(`Delete ${b.name}? Its schedule, memory and run history go with it. What it wrote stays.`)) return
                  try {
                    await botDeleteFn({ data: { id: b.id } })
                    navigate({ to: '/app/bots' })
                  } catch (e) {
                    toast.error(errMessage(e))
                  }
                }}
              >
                Delete
              </MenuItem>
              )}
            </Menu>
          )}
          {b.canRun && (
            <Button variant="primary" disabled={b.busy || (general && !b.enabled)} onClick={() => (b.mine || general ? setRunOpen(true) : start())} loading={busy && !runOpen}>
              <Play className="size-4" /> {b.busy ? (general ? 'Busy' : 'Running') : general ? 'Ask it' : 'Run now'}
            </Button>
          )}
        </div>
      </div>

      {b.pausedReason && (
        <div className="mt-5 flex gap-2.5 rounded-lg border border-danger/30 bg-danger-wash/60 p-4 text-[13.5px]">
          <AlertTriangle className="mt-0.5 size-4 shrink-0 text-danger" />
          <div>
            <div className="font-medium text-danger">This bot paused itself</div>
            <p className="mt-1 text-ink-2">{b.pausedReason}</p>
          </div>
        </div>
      )}
      {!b.aiConfigured && (
        <div className="mt-5 flex gap-2.5 rounded-lg border border-[#e8c87a] bg-[#fdf6e7] p-3.5 text-[13.5px]">
          <Sparkles className="mt-0.5 size-4 shrink-0 text-[#8a5a00]" />
          <div>
            Runs will fail until the workspace has an AI Gateway key.{' '}
            <Link to="/app/settings" className="font-medium underline">
              An admin can add one in Settings
            </Link>
            .
          </div>
        </div>
      )}

      <div className="mt-6 grid gap-6 lg:grid-cols-[minmax(0,1fr)_320px]">
        <div className="space-y-5">
          <section className="rounded-xl border border-line p-5">
            <h2 className="text-[13px] font-semibold">Instructions</h2>
            <p className="mt-2 text-[14px] leading-relaxed whitespace-pre-wrap text-ink-2">{b.instructions}</p>
          </section>
          <ToolsSection b={b} />
          {b.memory !== undefined && (
            <section className="rounded-xl border border-line p-5">
              <h2 className="text-[13px] font-semibold">Memory</h2>
              <p className="mt-0.5 text-[12.5px] text-ink-3">
                {general ? 'Notes it keeps and reads at the start of every run, whoever asks. Everyone on the team sees them.' : 'Notes the bot keeps for its next run. Only you see them.'}
              </p>
              <p className="mt-2 text-[13.5px] leading-relaxed whitespace-pre-wrap text-ink-2">{b.memory || <span className="text-ink-3">Nothing yet.</span>}</p>
            </section>
          )}
        </div>

        <aside className="space-y-5">
          <div className="rounded-lg border border-line p-4">
            <h2 className="flex items-center gap-1.5 text-[13px] font-semibold">
              <ShieldCheck className="size-4 text-agent" /> What it can touch
            </h2>
            <ul className="mt-2 space-y-1.5 text-[13px] text-ink-2">
              <li>
                Reads <PathList paths={[...new Set([...b.paths.read, ...b.paths.write])]} />
              </li>
              <li>
                Changes <PathList paths={b.paths.write} />
              </li>
            </ul>
            <p className="mt-3 text-[12px] text-ink-3">
              {general
                ? "Each run acts as the person who asked and can't do more than they can. What it makes belongs to them."
                : `Runs act as ${b.mine ? 'you' : b.owner} and can't do more than ${b.mine ? 'you' : 'they'} can.`}{' '}
              Bots can't delete files, change access or manage the workspace.
            </p>
          </div>
          {!general && <div className="rounded-lg border border-line p-4">
            <h2 className="flex items-center gap-1.5 text-[13px] font-semibold">
              <Webhook className="size-4 text-ink-3" /> Webhook
            </h2>
            <p className="mt-1.5 text-[13px] text-ink-2">
              {b.webhook
                ? 'On. A POST to its URL wakes the bot, and what was sent reaches the run as data. Events that arrive during a run wait for the next one.'
                : 'Off. Turn it on to let another system wake the bot: a site monitor, a form, a CRM.'}
            </p>
            {b.canEdit && (
              <div className="mt-3 flex flex-wrap gap-2">
                <Button size="sm" onClick={newWebhook}>
                  {b.webhook ? 'New URL' : 'Create webhook URL'}
                </Button>
                {b.webhook && (
                  <Button size="sm" onClick={() => confirm('Remove the webhook? Its URL stops working.') && act(() => botUpdateFn({ data: { id: b.id, input: { webhook: false } } }), 'Webhook removed')}>
                    Remove
                  </Button>
                )}
              </div>
            )}
          </div>}
          <SlackCard b={b} />
          {!general && <WatchCard b={b} />}
          {b.flows.length > 0 && (
            <div className="rounded-lg border border-line p-4">
              <h2 className="flex items-center gap-1.5 text-[13px] font-semibold">
                <Workflow className="size-4 text-ink-3" /> Flows that run it
              </h2>
              <ul className="mt-2 space-y-2">
                {b.flows.map((f) => (
                  <li key={f.id} className="text-[13px]">
                    <Link to="/app/flows/$flowId" params={{ flowId: f.id }} className="font-medium hover:underline">
                      {f.name}
                    </Link>
                    <span className="text-ink-3"> · {f.space === 'team' ? 'team' : 'private'}</span>
                    {f.description && <p className="mt-0.5 line-clamp-2 text-[12.5px] text-ink-2">{f.description}</p>}
                  </li>
                ))}
              </ul>
            </div>
          )}
          <div className="rounded-lg border border-line p-4 text-[13px]">
            <div className="flex justify-between gap-3 text-ink-3">
              <span>Model</span>
              <code className="truncate text-[12px] text-ink-2">{b.effectiveModel}</code>
            </div>
            <div className="mt-1 flex justify-between text-ink-3">
              <span>Runs as</span>
              <span className="text-ink-2">{general ? 'Whoever asks' : b.owner}</span>
            </div>
          </div>
        </aside>
      </div>

      <section className="mt-8">
        <div className="mb-3 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
          <h2 className="text-sm font-semibold">Runs</h2>
          {b.spend.runs > 0 && (
            <p className="text-[12.5px] text-ink-3">
              Last {b.spend.days} days: {b.spend.runs.toLocaleString()} {b.spend.runs === 1 ? 'run' : 'runs'}
              {b.spend.runs > b.spend.unpricedRuns && (
                <>
                  , <span className="text-ink-2">{usd(b.spend.cost)}</span> at AI Gateway list prices, {usd(b.spend.cost / (b.spend.runs - b.spend.unpricedRuns))} a run
                </>
              )}
              {' · '}
              <Link to="/app/bots/spend" className="underline hover:text-ink">
                All bots
              </Link>
            </p>
          )}
        </div>
        {b.runs.length === 0 ? (
          <p className="rounded-lg border border-dashed border-line-2 px-4 py-3 text-[13px] text-ink-3">
            {general ? 'Nobody has asked it anything yet. Ask it here, or mention it in Slack.' : `It hasn't run yet.${b.nextRunAt ? ` The first scheduled run is ${when(b.nextRunAt)}.` : ''} Run it now to see what it does.`}
          </p>
        ) : (
          <div className="overflow-hidden rounded-lg border border-line">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Status</TableHead>
                  <TableHead>What it did</TableHead>
                  <TableHead>Started</TableHead>
                  <TableHead>Took</TableHead>
                  <TableHead className="text-right">Cost</TableHead>
                  <TableHead />
                </TableRow>
              </TableHeader>
              <TableBody>
                {b.runs.map((r) => (
                  <TableRow key={r.id} className={cn(r.canOpen && 'cursor-pointer')} onClick={r.canOpen ? () => navigate({ to: '/app/bots/runs/$runId', params: { runId: r.id } }) : undefined}>
                    <TableCell>
                      <RunStatus status={r.status} />
                    </TableCell>
                    <TableCell className="max-w-md">
                      {r.canOpen ? (
                        <span className="line-clamp-2 text-[13px] text-ink-2">
                          {r.private && <Lock className="mr-1.5 inline size-3 -translate-y-px text-ink-3" aria-label="Only you can open this" />}
                          {r.error ?? r.summary ?? (r.status === 'running' ? 'Working…' : '')}
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1.5 text-[13px] text-ink-3">
                          <Lock className="size-3" /> Asked in a private Slack channel. Only {r.startedBy ?? 'the person who asked'} can open it.
                        </span>
                      )}
                    </TableCell>
                    <TableCell className="text-[12.5px] whitespace-nowrap text-ink-3">
                      {timeAgo(r.createdAt)} · {botRunStart(r)}
                    </TableCell>
                    <TableCell className="text-[12.5px] whitespace-nowrap text-ink-3">{r.startedAt ? duration(r.startedAt, r.finishedAt) : ''}</TableCell>
                    <TableCell className="text-right text-[12.5px] whitespace-nowrap tabular-nums" title={r.tokens > 0 ? `${r.tokens.toLocaleString()} tokens` : undefined}>
                      {r.cost !== null ? <span className="text-ink-2">{usd(r.cost)}</span> : r.tokens > 0 ? <span className="text-ink-3">{compact(r.tokens)} tokens</span> : ''}
                    </TableCell>
                    <TableCell>{r.canOpen && <ChevronRight className="size-3.5 text-ink-3" />}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </section>

      <Modal open={!!hookUrl} onClose={() => setHookUrl(null)} title="Webhook ready" footer={<Button variant="primary" onClick={() => setHookUrl(null)}>Done</Button>}>
        <p className="mb-3 text-[13.5px] text-ink-2">
          POST to this URL to wake {b.name}. The body, JSON or text, reaches the run as data. This is the only time the URL is shown, and anyone who has it can start runs.
        </p>
        {hookUrl && <CopyField value={hookUrl} />}
        <pre className="mt-3 overflow-x-auto rounded-md bg-paper p-3 font-mono text-[12px] text-ink-2">{`curl -X POST ${hookUrl} \\\n  -H 'Content-Type: application/json' \\\n  -d '{"changed": "https://example.com/pricing"}'`}</pre>
      </Modal>
      <BotDialog open={edit} onClose={() => setEdit(false)} bot={b} defaultModel={b.effectiveModel} />
      {b.canEdit && <BotShareDialog bot={b} open={shareOpen} onClose={() => setShareOpen(false)} />}
      <SaveTemplateDialog open={templateOpen} onClose={() => setTemplateOpen(false)} bot={b} />
      <Modal
        open={runOpen}
        onClose={() => setRunOpen(false)}
        title={general ? `Ask ${b.name}` : `Run ${b.name}`}
        footer={
          <>
            <Button onClick={() => setRunOpen(false)}>Cancel</Button>
            <Button variant="primary" onClick={start} loading={busy} disabled={general && !prompt.trim()}>
              <Play className="size-4" /> {general ? 'Ask' : 'Run now'}
            </Button>
          </>
        }
      >
        <p className="mb-3 text-[13.5px] text-ink-2">
          {general
            ? 'It acts as you, in the team space, and what it makes is yours. Everyone on the team can read the run. You can also ask it to change its own name or instructions.'
            : 'It follows its instructions. Add a request if this run should do something different.'}
        </p>
        <Textarea
          rows={general ? 4 : 3}
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          placeholder={general ? 'Make a flow that posts yesterday’s new signups to #growth every weekday at 9.' : 'Only look at last week.'}
        />
      </Modal>
    </div>
  )
}
