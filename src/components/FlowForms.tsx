import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { useNavigate, useRouter } from '@tanstack/react-router'
import { toast } from 'sonner'
import { FilePen, Mail, MessageSquare, Plug, Plus, Trash2, Webhook, Check, Clock, Loader2, X, Pause, CircleDashed } from 'lucide-react'
import { common, createLowlight } from 'lowlight'
import { connectionsFn, flowCreateFn, flowRunFn, flowTriggerSetFn } from '../lib/api'
import { Badge, Button, CopyField, Field, Input, Modal, Select, Textarea } from './ui'
import { cn, errMessage } from '../lib/utils'

export type InputSpec = { type: string; description?: string; required?: boolean; default?: unknown; enum?: string[] }
export type Destination = import('../server/db').FlowDestination
type Json = import('../server/db').Json

// ------------------------------------------------------------ status

export function RunStatus({ status, test }: { status: string; test?: boolean }) {
  const map: Record<string, { tone: 'neutral' | 'ok' | 'danger' | 'brand'; icon: ReactNode; label: string }> = {
    queued: { tone: 'neutral', icon: <CircleDashed className="size-3" />, label: 'Queued' },
    running: { tone: 'brand', icon: <Loader2 className="size-3 animate-spin" />, label: 'Running' },
    waiting: { tone: 'neutral', icon: <Clock className="size-3" />, label: 'Needs approval' },
    succeeded: { tone: 'ok', icon: <Check className="size-3" />, label: 'Succeeded' },
    failed: { tone: 'danger', icon: <X className="size-3" />, label: 'Failed' },
    cancelled: { tone: 'neutral', icon: <Pause className="size-3" />, label: 'Cancelled' },
  }
  const s = map[status] ?? map.queued!
  return (
    <span className="inline-flex items-center gap-1">
      <Badge tone={s.tone} className={status === 'waiting' ? 'bg-[#fbeccb] text-[#8a5a00]' : undefined}>
        {s.icon}
        {s.label}
      </Badge>
      {test && <Badge>Test</Badge>}
    </span>
  )
}

export function duration(from: number, to?: number | null) {
  const ms = (to ?? Date.now()) - from
  if (ms < 1000) return `${ms}ms`
  const s = Math.round(ms / 1000)
  if (s < 90) return `${s}s`
  const m = Math.round(s / 60)
  if (m < 90) return `${m}m`
  return `${(m / 60).toFixed(1)}h`
}

export function when(ms: number) {
  const diff = ms - Date.now()
  const abs = Math.abs(diff)
  const fmt = new Date(ms).toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
  if (abs < 60_000) return diff > 0 ? 'in under a minute' : 'just now'
  if (diff > 0 && abs < 86_400_000) {
    const h = Math.floor(abs / 3_600_000)
    const m = Math.round((abs % 3_600_000) / 60_000)
    return `in ${h ? `${h}h ` : ''}${m}m`
  }
  return fmt
}

// ------------------------------------------------------------ inputs

export function InputsForm({
  specs,
  values,
  onChange,
}: {
  specs: Record<string, InputSpec>
  values: Record<string, unknown>
  onChange: (v: Record<string, unknown>) => void
}) {
  const keys = Object.keys(specs)
  if (!keys.length) return <p className="text-[13px] text-ink-3">This flow takes no inputs.</p>
  const set = (k: string, v: unknown) => onChange({ ...values, [k]: v })
  return (
    <div className="space-y-3.5">
      {keys.map((k) => {
        const s = specs[k]!
        const v = values[k]
        const label = `${k}${s.required ? '' : ' (optional)'}`
        const hint = [s.description, s.default !== undefined ? `Default: ${Array.isArray(s.default) ? s.default.join(', ') : String(s.default)}` : null].filter(Boolean).join('. ')
        if (s.enum?.length) {
          return (
            <Field key={k} label={label} hint={hint}>
              <Select className="w-full" value={String(v ?? '')} onChange={(e) => set(k, e.target.value)}>
                <option value="">Choose…</option>
                {s.enum.map((o) => (
                  <option key={o}>{o}</option>
                ))}
              </Select>
            </Field>
          )
        }
        if (s.type === 'boolean') {
          return (
            <label key={k} className="flex items-center gap-2 text-[13.5px]">
              <input type="checkbox" checked={v === true || v === 'true'} onChange={(e) => set(k, e.target.checked)} />
              <span className="font-medium text-ink-2">{k}</span>
              {s.description && <span className="text-ink-3">{s.description}</span>}
            </label>
          )
        }
        if (s.type === 'markdown' || s.type === 'json' || s.type.endsWith('[]')) {
          const text = Array.isArray(v) ? v.join('\n') : typeof v === 'object' && v ? JSON.stringify(v, null, 2) : String(v ?? '')
          return (
            <Field key={k} label={label} hint={s.type.endsWith('[]') ? `One per line. ${hint}` : hint}>
              <Textarea
                rows={s.type === 'markdown' ? 6 : 3}
                className={s.type === 'json' ? 'font-mono text-[12.5px]' : undefined}
                value={text}
                onChange={(e) => set(k, s.type.endsWith('[]') ? e.target.value.split('\n').map((x) => x.trim()).filter(Boolean) : e.target.value)}
              />
            </Field>
          )
        }
        return (
          <Field key={k} label={label} hint={hint}>
            <Input type={s.type === 'number' ? 'number' : 'text'} value={String(v ?? '')} onChange={(e) => set(k, e.target.value)} />
          </Field>
        )
      })}
    </div>
  )
}

// ------------------------------------------------------------ destinations

type ConnOption = { slug: string; name: string }

export function destinationLabel(d: Destination) {
  switch (d.to) {
    case 'space':
      return d.path
    case 'connection':
      return `${d.connection} · ${d.tool}`
    case 'email':
      return `Email ${d.members.join(', ')}`
    case 'webhook':
      try {
        return `POST ${new URL(d.url).host}`
      } catch {
        return 'Webhook'
      }
  }
}

export function DestinationsEditor({
  value,
  onChange,
  outputs,
  flowName,
}: {
  value: Destination[]
  onChange: (v: Destination[]) => void
  outputs: string[]
  flowName: string
}) {
  const [conns, setConns] = useState<ConnOption[] | null>(null)
  useEffect(() => {
    if (conns || !value.some((d) => d.to === 'connection')) return
    connectionsFn()
      .then((r) => setConns(r.connections.filter((c) => c.usable).map((c) => ({ slug: c.slug, name: c.name }))))
      .catch(() => setConns([]))
  }, [value, conns])
  const update = (i: number, d: Destination) => onChange(value.map((x, j) => (j === i ? d : x)))
  const add = (d: Destination) => onChange([...value, d])
  const outputSelect = (d: { output?: string }, i: number, cur: Destination) =>
    outputs.length > 1 && (
      <Select className="w-full" value={d.output ?? outputs[0]} onChange={(e) => update(i, { ...cur, output: e.target.value } as Destination)}>
        {outputs.map((o) => (
          <option key={o} value={o}>
            Output: {o}
          </option>
        ))}
      </Select>
    )

  return (
    <div className="space-y-2.5">
      {value.length === 0 && <p className="text-[13px] text-ink-3">Results stay on the run page. Add a destination to save or send them.</p>}
      {value.map((d, i) => (
        <div key={i} className="rounded-lg border border-line bg-paper/50 p-3">
          <div className="mb-2 flex items-center gap-2 text-[13px] font-medium text-ink-2">
            {d.to === 'space' ? <FilePen className="size-3.5" /> : d.to === 'connection' ? <Plug className="size-3.5" /> : d.to === 'email' ? <Mail className="size-3.5" /> : <Webhook className="size-3.5" />}
            {d.to === 'space' ? 'Save to a space' : d.to === 'connection' ? 'Send with a connection' : d.to === 'email' ? 'Email' : 'Webhook'}
            <button type="button" className="ml-auto rounded p-1 text-ink-3 hover:bg-wash hover:text-danger" onClick={() => onChange(value.filter((_, j) => j !== i))} aria-label="Remove">
              <Trash2 className="size-3.5" />
            </button>
          </div>
          {d.to === 'space' && (
            <div className="space-y-2">
              <Input value={d.path} placeholder={`/team/reports/${flowName}/{date}.md`} onChange={(e) => update(i, { ...d, path: e.target.value })} className="font-mono text-[12.5px]" />
              <div className="flex gap-2">
                <Select className="w-full" value={d.mode ?? 'new'} onChange={(e) => update(i, { ...d, mode: e.target.value as 'new' })}>
                  <option value="new">A new doc each run</option>
                  <option value="version">A new version of the same doc</option>
                  <option value="append">Add to the end of the doc</option>
                </Select>
                {outputSelect(d, i, d)}
              </div>
              <p className="text-[12px] text-ink-3">
                Use <code>{'{date}'}</code>, <code>{'{time}'}</code> or <code>{'{inputs.name}'}</code> in the path.
              </p>
            </div>
          )}
          {d.to === 'connection' && (
            <div className="space-y-2">
              <div className="flex gap-2">
                <Select className="w-full" value={d.connection} onChange={(e) => update(i, { ...d, connection: e.target.value })}>
                  <option value="">Connection…</option>
                  {(conns ?? []).map((c) => (
                    <option key={c.slug} value={c.slug}>
                      {c.name}
                    </option>
                  ))}
                </Select>
                <Input value={d.tool} placeholder="Tool name" onChange={(e) => update(i, { ...d, tool: e.target.value })} className="font-mono text-[12.5px]" />
              </div>
              <JsonArgs value={d.args} onChange={(args) => update(i, { ...d, args })} />
              <p className="text-[12px] text-ink-3">
                Arguments can use <code>{'{outputs.report}'}</code>, <code>{'{links.run}'}</code>, <code>{'{links.doc}'}</code> and <code>{'{date}'}</code>.
              </p>
            </div>
          )}
          {d.to === 'email' && (
            <div className="space-y-2">
              <Input
                value={d.members.join(', ')}
                placeholder="me, team, or member emails"
                onChange={(e) => update(i, { ...d, members: e.target.value.split(',').map((x) => x.trim()).filter(Boolean) })}
              />
              <div className="flex gap-2">
                <Input value={d.subject ?? ''} placeholder={`${flowName} ({date})`} onChange={(e) => update(i, { ...d, subject: e.target.value || undefined })} />
                {outputSelect(d, i, d)}
              </div>
            </div>
          )}
          {d.to === 'webhook' && (
            <div className="space-y-2">
              <Input value={d.url} placeholder="https://hooks.example.com/…" onChange={(e) => update(i, { ...d, url: e.target.value })} className="font-mono text-[12.5px]" />
              <JsonArgs value={(d.headers ?? {}) as Record<string, Json>} onChange={(h) => update(i, { ...d, headers: Object.keys(h).length ? (h as Record<string, string>) : undefined })} placeholder={'{ "Authorization": "Bearer {secrets.HOOK_TOKEN}" }'} />
              <p className="text-[12px] text-ink-3">Optional headers. Use {'{secrets.NAME}'} for a saved secret bound to this host.</p>
            </div>
          )}
        </div>
      ))}
      <div className="flex flex-wrap gap-1.5">
        <Button type="button" size="sm" onClick={() => add({ to: 'space', path: `/team/reports/${flowName}/{date}.md`, mode: 'new' })}>
          <Plus className="size-3.5" /> Space
        </Button>
        <Button type="button" size="sm" onClick={() => add({ to: 'connection', connection: '', tool: '', args: {} })}>
          <Plus className="size-3.5" /> Connection
        </Button>
        <Button type="button" size="sm" onClick={() => add({ to: 'email', members: ['me'] })}>
          <Plus className="size-3.5" /> Email
        </Button>
        <Button type="button" size="sm" onClick={() => add({ to: 'webhook', url: '' })}>
          <Plus className="size-3.5" /> Webhook
        </Button>
      </div>
    </div>
  )
}

function JsonArgs({ value, onChange, placeholder }: { value: Record<string, Json>; onChange: (v: Record<string, Json>) => void; placeholder?: string }) {
  const [text, setText] = useState(() => JSON.stringify(value ?? {}, null, 2))
  const [bad, setBad] = useState(false)
  return (
    <Textarea
      rows={4}
      value={text}
      className={cn('font-mono text-[12px]', bad && 'border-danger')}
      placeholder={placeholder ?? '{ "channel": "#growth", "text": "{outputs.report}" }'}
      onChange={(e) => {
        setText(e.target.value)
        try {
          onChange(JSON.parse(e.target.value || '{}'))
          setBad(false)
        } catch {
          setBad(true)
        }
      }}
    />
  )
}

function cleanDestinations(list: Destination[]) {
  return list.filter((d) => (d.to === 'space' ? d.path.trim() : d.to === 'connection' ? d.connection && d.tool : d.to === 'email' ? d.members.length : d.url.trim()))
}

// ------------------------------------------------------------ run dialog

export function RunDialog({
  open,
  onClose,
  flow,
}: {
  open: boolean
  onClose: () => void
  flow: { id: string; name: string; title?: string; inputs: Record<string, InputSpec>; outputs: string[]; secrets?: { name: string; team: boolean; mine: boolean; restrictedTo?: string }[] }
}) {
  const navigate = useNavigate()
  const [values, setValues] = useState<Record<string, unknown>>({})
  const missing = (flow.secrets ?? []).filter((s) => !s.team && !s.mine).map((s) => s.name)
  const restrictedTo = new Map((flow.secrets ?? []).filter((s) => s.restrictedTo).map((s) => [s.name, s.restrictedTo!]))
  const [secrets, setSecrets] = useState<Record<string, string>>({})
  const [deliver, setDeliver] = useState<Destination[]>([])
  const [busy, setBusy] = useState<'run' | 'test' | null>(null)
  useEffect(() => {
    if (open) {
      setValues({})
      setDeliver([])
      setSecrets({})
    }
  }, [open])
  const start = async (test: boolean) => {
    setBusy(test ? 'test' : 'run')
    try {
      const given = Object.fromEntries(Object.entries(secrets).filter(([, v]) => v))
      const r = await flowRunFn({ data: { id: flow.id, inputs: values, deliver: cleanDestinations(deliver), test, secrets: Object.keys(given).length ? given : undefined } })
      onClose()
      navigate({ to: '/app/flows/runs/$runId', params: { runId: r.runId } })
    } catch (e) {
      toast.error(errMessage(e))
    } finally {
      setBusy(null)
    }
  }
  return (
    <Modal
      open={open}
      onClose={onClose}
      title={`Run ${flow.title ?? flow.name}`}
      width={560}
      footer={
        <>
          <Button onClick={() => start(true)} loading={busy === 'test'} disabled={!!busy} title="Real reads and AI, but nothing is written or sent">
            Test run
          </Button>
          <Button variant="primary" onClick={() => start(false)} loading={busy === 'run'} disabled={!!busy}>
            Run now
          </Button>
        </>
      }
    >
      <div className="space-y-5">
        <InputsForm specs={flow.inputs} values={values} onChange={setValues} />
        {missing.length > 0 && (
          <div className="rounded-lg border border-[#e8c87a] bg-[#fdf6e7] p-3.5">
            <div className="text-[13px] font-medium text-[#8a5a00]">
              {restrictedTo.size
                ? `This flow needs ${missing.length > 1 ? 'secrets' : 'a secret'} you can't use`
                : `This flow needs ${missing.length > 1 ? "secrets that aren't" : "a secret that isn't"} saved`}
            </div>
            <p className="mt-0.5 mb-2.5 text-[12.5px] text-ink-2">
              Paste {missing.length > 1 ? 'them' : 'it'} for this run only, or save {missing.length > 1 ? 'them' : 'it'} on the Secrets page so schedules can use {missing.length > 1 ? 'them' : 'it'}.
            </p>
            <div className="space-y-2">
              {missing.map((n) => (
                <Input key={n} type="password" autoComplete="off" placeholder={restrictedTo.has(n) ? `${n} (the team one is only for ${restrictedTo.get(n)})` : n} value={secrets[n] ?? ''} onChange={(e) => setSecrets({ ...secrets, [n]: e.target.value })} className="bg-sheet font-mono text-[13px]" />
              ))}
            </div>
          </div>
        )}
        <div>
          <div className="mb-2 text-[13px] font-medium text-ink-2">Send results to</div>
          <DestinationsEditor value={deliver} onChange={setDeliver} outputs={flow.outputs} flowName={flow.name} />
        </div>
        <p className="text-[12px] text-ink-3">A test run does the real reads and AI calls, but records writes and deliveries instead of making them.</p>
      </div>
    </Modal>
  )
}

// ------------------------------------------------------------ trigger dialog

export const PRESETS = [
  { id: 'weekdays', label: 'Every weekday', cron: (h: number, m: number) => `${m} ${h} * * 1-5` },
  { id: 'daily', label: 'Every day', cron: (h: number, m: number) => `${m} ${h} * * *` },
  { id: 'monday', label: 'Every Monday', cron: (h: number, m: number) => `${m} ${h} * * 1` },
  { id: 'friday', label: 'Every Friday', cron: (h: number, m: number) => `${m} ${h} * * 5` },
  { id: 'monthly', label: 'On the 1st of each month', cron: (h: number, m: number) => `${m} ${h} 1 * *` },
  { id: 'hourly', label: 'Every hour', cron: (_h: number, m: number) => `${m} * * * *` },
  { id: 'custom', label: 'Custom (cron)', cron: () => '' },
] as const

export function presetFor(cron: string | null | undefined) {
  if (!cron) return { preset: 'weekdays', time: '09:00' }
  const parts = cron.trim().split(/\s+/)
  const [m, h] = parts
  const time = /^\d+$/.test(h ?? '') && /^\d+$/.test(m ?? '') ? `${h!.padStart(2, '0')}:${m!.padStart(2, '0')}` : '09:00'
  for (const p of PRESETS) {
    if (p.id === 'custom') continue
    const [hh, mm] = time.split(':').map(Number)
    if (p.cron(hh!, mm!) === cron.trim()) return { preset: p.id, time }
  }
  return { preset: 'custom', time }
}

export const TIMEZONES = (() => {
  try {
    return (Intl as unknown as { supportedValuesOf(k: string): string[] }).supportedValuesOf('timeZone')
  } catch {
    return ['UTC', 'America/New_York', 'America/Toronto', 'America/Los_Angeles', 'Europe/London', 'Europe/Berlin', 'Asia/Singapore', 'Australia/Sydney']
  }
})()

export type TriggerData = {
  id: string
  kind: 'manual' | 'schedule' | 'webhook' | 'slack' | 'gmail'
  name: string
  cron: string | null
  timezone: string | null
  inputs: Record<string, unknown>
  deliver: Destination[]
  enabled: boolean
  verify?: WebhookCheck | null
  slack?: { messages?: boolean; actions?: string[] } | null
  gmail?: { label: string; promotions: boolean; connection?: string | null; mailbox?: string | null; hears?: string; error?: string | null } | null
  oneAtATime?: boolean
  mine?: boolean
  runAs?: { id: string; name: string }
}

/** How a webhook checks who is calling it. `secret` is the name of a saved secret. */
export type WebhookCheck = { scheme: 'slack' | 'github' | 'stripe' | 'standard' | 'hmac' | 'header'; secret: string; header?: string }

const CHECKS: { id: WebhookCheck['scheme']; label: string; secret: string; header?: string; help: string }[] = [
  { id: 'slack', label: 'Slack', secret: 'SLACK_SIGNING_SECRET', help: "The Slack app's signing secret, under Basic Information." },
  { id: 'github', label: 'GitHub', secret: 'GITHUB_WEBHOOK_SECRET', help: 'The secret you typed when adding the webhook in GitHub.' },
  { id: 'stripe', label: 'Stripe', secret: 'STRIPE_WEBHOOK_SECRET', help: "The endpoint's signing secret, which starts with whsec_." },
  { id: 'standard', label: 'Standard Webhooks (ChatFeatured, Svix, Clerk, Resend)', secret: 'WEBHOOK_SIGNING_SECRET', help: "The endpoint's signing secret, which starts with whsec_. For a sender that sends webhook-id, webhook-timestamp and webhook-signature headers." },
  { id: 'hmac', label: 'Another signature (HMAC-SHA256)', secret: 'WEBHOOK_SIGNING_SECRET', header: 'x-signature', help: 'For a sender that signs the body with a shared secret and puts the result in a header.' },
  { id: 'header', label: 'A secret in a header', secret: 'WEBHOOK_TOKEN', header: 'authorization', help: 'For a sender that only sends a fixed token. Weaker than a signature, since the token travels with every request.' },
]

export function webhookCheckLabel(v: WebhookCheck) {
  const what = { slack: "Slack's signature", github: "GitHub's signature", stripe: "Stripe's signature", standard: 'the Standard Webhooks signature', hmac: `the signature in ${v.header}`, header: `the ${v.header} header` }[v.scheme]
  return `checks ${what} with ${v.secret}`
}

export function TriggerDialog({
  open,
  onClose,
  flow,
  trigger,
  initialKind = 'schedule',
}: {
  open: boolean
  onClose: () => void
  flow: { id: string; name: string; title?: string; inputs: Record<string, InputSpec>; outputs: string[] }
  trigger?: TriggerData | null
  initialKind?: TriggerData['kind']
}) {
  const router = useRouter()
  const [kind, setKind] = useState<TriggerData['kind']>(initialKind)
  const [name, setName] = useState('')
  const [preset, setPreset] = useState('weekdays')
  const [time, setTime] = useState('09:00')
  const [cron, setCron] = useState('')
  const [tz, setTz] = useState('UTC')
  const [values, setValues] = useState<Record<string, unknown>>({})
  const [deliver, setDeliver] = useState<Destination[]>([])
  const [check, setCheck] = useState<WebhookCheck | null>(null)
  const [oneAtATime, setOneAtATime] = useState(false)
  const [slackMessages, setSlackMessages] = useState(true)
  const [slackActions, setSlackActions] = useState('')
  const [gmailLabel, setGmailLabel] = useState('INBOX')
  const [gmailPromotions, setGmailPromotions] = useState(false)
  const [takeOver, setTakeOver] = useState(false)
  const theirs = !!trigger && trigger.mine === false
  const [busy, setBusy] = useState(false)
  const [hookUrl, setHookUrl] = useState<string | null>(null)

  useEffect(() => {
    if (!open) return
    const p = presetFor(trigger?.cron)
    setKind(trigger?.kind ?? initialKind)
    setName(trigger?.name ?? '')
    setPreset(p.preset)
    setTime(p.time)
    setCron(trigger?.cron ?? '0 9 * * 1-5')
    setTz(trigger?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? 'UTC')
    setValues(trigger?.inputs ?? {})
    setDeliver(trigger?.deliver ?? [])
    setCheck(trigger?.verify ?? null)
    setOneAtATime(!!trigger?.oneAtATime)
    setSlackMessages(trigger?.slack ? !!trigger.slack.messages : true)
    setSlackActions((trigger?.slack?.actions ?? []).join(', '))
    setGmailLabel(trigger?.gmail?.label ?? 'INBOX')
    setGmailPromotions(!!trigger?.gmail?.promotions)
    setTakeOver(false)
    setHookUrl(null)
  }, [open, trigger, initialKind])

  const effectiveCron = useMemo(() => {
    if (preset === 'custom') return cron
    const [h, m] = time.split(':').map(Number)
    return PRESETS.find((p) => p.id === preset)!.cron(h ?? 9, m ?? 0)
  }, [preset, time, cron])

  const save = async () => {
    setBusy(true)
    try {
      const r = await flowTriggerSetFn({
        data: {
          flow: flow.id,
          id: trigger?.id,
          kind,
          name: name.trim() || undefined,
          cron: kind === 'schedule' ? effectiveCron : undefined,
          timezone: kind === 'schedule' ? tz : undefined,
          inputs: values,
          deliver: cleanDestinations(deliver),
          verify: kind === 'webhook' ? check : undefined,
          oneAtATime: kind === 'webhook' ? oneAtATime : undefined,
          slack: kind === 'slack' ? { messages: slackMessages, actions: slackActions.split(',').map((a) => a.trim()).filter(Boolean) } : undefined,
          gmail: kind === 'gmail' ? { label: gmailLabel.trim() || 'INBOX', promotions: gmailPromotions } : undefined,
          runAsMe: theirs && takeOver ? true : undefined,
        },
      })
      await router.invalidate()
      if (r.webhookNote && r.webhookUrl) {
        setHookUrl(r.webhookUrl)
      } else {
        toast.success(kind === 'schedule' ? `Scheduled: ${r.schedule}` : 'Saved')
        onClose()
      }
    } catch (e) {
      toast.error(errMessage(e))
    } finally {
      setBusy(false)
    }
  }

  if (hookUrl) {
    return (
      <Modal open={open} onClose={onClose} title="Webhook ready" footer={<Button variant="primary" onClick={onClose}>Done</Button>}>
        <p className="mb-3 text-[13.5px] text-ink-2">POST JSON to this URL to start a run. The body becomes the inputs. This is the only time the URL is shown.</p>
        <CopyField value={hookUrl} />
        <pre className="mt-3 overflow-x-auto rounded-md bg-paper p-3 font-mono text-[12px] text-ink-2">{`curl -X POST ${hookUrl} \\\n  -H 'Content-Type: application/json' \\\n  -d '${JSON.stringify(Object.fromEntries(Object.keys(flow.inputs).map((k) => [k, '…'])))}'`}</pre>
      </Modal>
    )
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={trigger ? 'Edit trigger' : `Automate ${flow.title ?? flow.name}`}
      width={580}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" onClick={save} loading={busy}>
            {trigger ? 'Save' : kind === 'schedule' ? 'Schedule it' : kind === 'webhook' ? 'Create webhook' : 'Save'}
          </Button>
        </>
      }
    >
      <div className="space-y-5">
        {!trigger && (
          <div className="grid grid-cols-5 gap-1 rounded-lg bg-wash p-1 text-[13px]">
            {(
              [
                ['schedule', 'On a schedule'],
                ['webhook', 'From a webhook'],
                ['slack', 'From my Slack'],
                ['gmail', 'From my Gmail'],
                ['manual', 'Saved preset'],
              ] as const
            ).map(([k, l]) => (
              <button
                key={k}
                type="button"
                onClick={() => setKind(k)}
                className={cn('rounded-md py-1.5 font-medium', kind === k ? 'bg-sheet text-ink shadow-sm' : 'text-ink-2 hover:text-ink')}
              >
                {l}
              </button>
            ))}
          </div>
        )}
        <Field label="Name (optional)">
          <Input value={name} onChange={(e) => setName(e.target.value)} placeholder={kind === 'schedule' ? 'Weekly digest for the growth team' : kind === 'webhook' ? 'From our meeting recorder' : kind === 'slack' ? 'Messages in customer channels' : kind === 'gmail' ? 'Draft replies to new email' : 'Acme account'} />
        </Field>
        {kind === 'schedule' && (
          <div className="space-y-2">
            <div className="flex gap-2">
              <Select className="flex-1" value={preset} onChange={(e) => setPreset(e.target.value)}>
                {PRESETS.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.label}
                  </option>
                ))}
              </Select>
              {preset === 'custom' ? (
                <Input className="w-40 font-mono text-[12.5px]" value={cron} onChange={(e) => setCron(e.target.value)} placeholder="0 9 * * 1-5" />
              ) : preset === 'hourly' ? (
                <Select className="w-28" value={time.split(':')[1]} onChange={(e) => setTime(`00:${e.target.value}`)}>
                  {['00', '15', '30', '45'].map((m) => (
                    <option key={m} value={m}>
                      at :{m}
                    </option>
                  ))}
                </Select>
              ) : (
                <Input type="time" className="w-32" value={time} onChange={(e) => setTime(e.target.value)} />
              )}
            </div>
            <Select className="w-full" value={tz} onChange={(e) => setTz(e.target.value)}>
              {TIMEZONES.map((z) => (
                <option key={z}>{z}</option>
              ))}
            </Select>
            <p className="font-mono text-[11.5px] text-ink-3">cron: {effectiveCron || '…'}</p>
          </div>
        )}
        {kind === 'slack' && (
          <div className="space-y-3">
            <div className="flex items-start gap-2 rounded-md bg-paper px-3 py-2.5 text-[13px] text-ink-2">
              <MessageSquare className="mt-0.5 size-4 shrink-0 text-ink-3" />
              <p>
                Runs on your own Slack account, connected under{' '}
                <a className="underline" href="/app/connections" target="_blank" rel="noreferrer">
                  Connections
                </a>
                . The flow gets each Slack event or click as its <span className="font-mono text-[12.5px]">body</span> input and decides what is worth acting on.
              </p>
            </div>
            <label className="flex items-center gap-2 text-[13.5px]">
              <input type="checkbox" checked={slackMessages} onChange={(e) => setSlackMessages(e.target.checked)} />
              Every new message I can see (channels I'm in, group chats and DMs)
            </label>
            <Field label="Button clicks (optional)" hint="The action_id of each button to listen for, separated by commas. Only clicks on messages your own flows and bots had the Brainspace app post count.">
              <Input className="font-mono text-[12.5px]" value={slackActions} onChange={(e) => setSlackActions(e.target.value)} placeholder="send_draft" />
            </Field>
          </div>
        )}
        {kind === 'gmail' && (
          <div className="space-y-3">
            <div className="flex items-start gap-2 rounded-md bg-paper px-3 py-2.5 text-[13px] text-ink-2">
              <Mail className="mt-0.5 size-4 shrink-0 text-ink-3" />
              <p>
                Runs on your own Gmail, signed in under{' '}
                <a className="underline" href="/app/connections" target="_blank" rel="noreferrer">
                  Connections
                </a>
                . Each new email starts one run and arrives as the flow's <span className="font-mono text-[12.5px]">email</span> input. Mail you send, drafts and spam never start one.
              </p>
            </div>
            <Field label="Label" hint="INBOX for all new mail, or the name of one of your Gmail labels. With a label, adding it to an older email starts a run too.">
              <Input className="font-mono text-[12.5px]" value={gmailLabel} onChange={(e) => setGmailLabel(e.target.value)} placeholder="INBOX" />
            </Field>
            <label className="flex items-center gap-2 text-[13.5px]">
              <input type="checkbox" checked={gmailPromotions} onChange={(e) => setGmailPromotions(e.target.checked)} />
              Also emails in Promotions and Social
            </label>
          </div>
        )}
        {kind === 'webhook' && (
          <div>
            <div className="mb-2 text-[13px] font-medium text-ink-2">Check who is calling</div>
            <Select
              className="w-full"
              value={check?.scheme ?? ''}
              onChange={(e) => {
                const c = CHECKS.find((x) => x.id === e.target.value)
                setCheck(c ? { scheme: c.id, secret: c.secret, header: c.header } : null)
              }}
            >
              <option value="">Don't check: anyone with the URL can start a run</option>
              {CHECKS.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.label}
                </option>
              ))}
            </Select>
            {check && (
              <div className="mt-2 space-y-2">
                <div className="flex gap-2">
                  <Input
                    className="flex-1 font-mono text-[12.5px]"
                    value={check.secret}
                    onChange={(e) => setCheck({ ...check, secret: e.target.value.toUpperCase().replace(/[^A-Z0-9_]/g, '_') })}
                    placeholder="Name of the saved secret"
                  />
                  {check.header !== undefined && (
                    <Input className="w-44 font-mono text-[12.5px]" value={check.header} onChange={(e) => setCheck({ ...check, header: e.target.value.trim().toLowerCase() })} placeholder="Header" />
                  )}
                </div>
                <p className="text-[12px] text-ink-3">
                  {CHECKS.find((c) => c.id === check.scheme)!.help} Save it under that name in{' '}
                  <a className="underline" href="/app/secrets" target="_blank" rel="noreferrer">
                    Secrets
                  </a>{' '}
                  with no hosts. A request that doesn't pass starts nothing.
                </p>
              </div>
            )}
            <label className="mt-3 flex items-start gap-2 text-[13.5px]">
              <input type="checkbox" className="mt-1" checked={oneAtATime} onChange={(e) => setOneAtATime(e.target.checked)} />
              <span>
                One run at a time
                <span className="block text-[12px] text-ink-3">
                  Requests that come while a run is going wait, and start one more run when it ends. For senders that fire in bursts.
                </span>
              </span>
            </label>
          </div>
        )}
        <div>
          <div className="mb-2 text-[13px] font-medium text-ink-2">Inputs</div>
          <InputsForm specs={kind === 'gmail' ? Object.fromEntries(Object.entries(flow.inputs).filter(([k]) => k !== 'email')) : flow.inputs} values={values} onChange={setValues} />
          {kind === 'webhook' && <p className="mt-2 text-[12px] text-ink-3">These are defaults. The webhook's JSON body overrides them.</p>}
        </div>
        <div>
          <div className="mb-2 text-[13px] font-medium text-ink-2">Send results to</div>
          <DestinationsEditor value={deliver} onChange={setDeliver} outputs={flow.outputs} flowName={flow.name} />
        </div>
        {theirs && !takeOver ? (
          <p className="text-[12px] text-ink-3">
            It keeps running as {trigger!.runAs?.name ?? 'the person who set it up'}, with their access. Your change shows in the activity log under your name.
          </p>
        ) : (
          <p className="text-[12px] text-ink-3">
            It runs as you, with your access. If a teammate changes a team flow, the next run uses their version and you get an email.
          </p>
        )}
        {theirs && (
          <label className="flex items-center gap-2 text-[12.5px] text-ink-2">
            <input type="checkbox" checked={takeOver} onChange={(e) => setTakeOver(e.target.checked)} />
            Run it as me from now on
          </label>
        )}
      </div>
    </Modal>
  )
}

// ------------------------------------------------------------ new flow

export function NewFlowDialog({
  open,
  onClose,
  templates,
}: {
  open: boolean
  onClose: () => void
  templates: { id: string; title: string; description: string; needs: string[] }[]
}) {
  const navigate = useNavigate()
  const [template, setTemplate] = useState('blank')
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    if (open) {
      setTemplate('blank')
      setName('')
    }
  }, [open])
  const create = async () => {
    setBusy(true)
    try {
      const r = await flowCreateFn({ data: { name: name || (template === 'blank' ? 'my-flow' : template), template } })
      onClose()
      navigate({ to: '/app/flows/$flowId', params: { flowId: r.id } })
    } catch (e) {
      toast.error(errMessage(e))
    } finally {
      setBusy(false)
    }
  }
  const all = [{ id: 'blank', title: 'Blank flow', description: 'Start from a minimal example.', needs: [] as string[] }, ...templates]
  return (
    <Modal
      open={open}
      onClose={onClose}
      title="New flow"
      width={640}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" onClick={create} loading={busy}>
            Create in personal space
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <p className="text-[13.5px] text-ink-2">
          The easiest way is to ask your agent: <span className="italic">"Make a Brainspace flow that…"</span>. Or start from a template here and let your agent adapt it.
        </p>
        <div className="grid grid-cols-2 gap-2">
          {all.map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => {
                setTemplate(t.id)
                if (!name || all.some((x) => x.id === name)) setName(t.id === 'blank' ? '' : t.id)
              }}
              className={cn(
                'rounded-lg border p-3 text-left transition-colors',
                template === t.id ? 'border-ink bg-paper ring-1 ring-ink' : 'border-line hover:border-line-2 hover:bg-paper',
              )}
            >
              <div className="text-[13.5px] font-medium">{t.title}</div>
              <div className="mt-0.5 line-clamp-2 text-[12.5px] text-ink-3">{t.description}</div>
              {t.needs.length > 0 && (
                <div className="mt-1.5 flex flex-wrap gap-1">
                  {t.needs.map((n) => (
                    <Badge key={n}>{n}</Badge>
                  ))}
                </div>
              )}
            </button>
          ))}
        </div>
        <Field label="Name" hint="Lowercase with dashes. It starts in /me/flows. Share it from its page when it is ready.">
          <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="weekly-metrics" />
        </Field>
      </div>
    </Modal>
  )
}

// ------------------------------------------------------------ code view

const lowlight = createLowlight(common)

type Hast = { type: string; value?: string; tagName?: string; properties?: { className?: string[] }; children?: Hast[] }

function renderHast(n: Hast, key: number): ReactNode {
  if (n.type === 'text') return n.value
  const kids = (n.children ?? []).map((c, i) => renderHast(c, i))
  if (n.type === 'element') return <span key={key} className={(n.properties?.className ?? []).join(' ')}>{kids}</span>
  return kids
}

export function CodeView({ code, language = 'typescript' }: { code: string; language?: string }) {
  const tree = useMemo(() => {
    try {
      return lowlight.highlight(language, code) as unknown as Hast
    } catch {
      return { type: 'root', children: [{ type: 'text', value: code }] } as Hast
    }
  }, [code, language])
  const lines = code.split('\n').length
  return (
    <div className="doc-code flex overflow-x-auto rounded-lg border border-line bg-[#fbfafc] font-mono text-[12.5px] leading-[1.6]">
      <div className="shrink-0 border-r border-line px-3 py-3 text-right text-ink-3 select-none">
        {Array.from({ length: lines }, (_, i) => (
          <div key={i}>{i + 1}</div>
        ))}
      </div>
      <pre className="hljs min-w-0 flex-1 px-4 py-3">
        <code>{renderHast(tree, 0)}</code>
      </pre>
    </div>
  )
}
