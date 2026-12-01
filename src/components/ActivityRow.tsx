import { Link } from '@tanstack/react-router'
import { Workflow } from 'lucide-react'
import { Avatar, ViaMark } from './ui'
import { ACTION_LABEL, spaceHref, timeAgo } from '../lib/utils'

export type ActivityItem = {
  id: string
  action: string
  via: 'web' | 'mcp' | 'flow' | 'bot'
  clientName: string | null
  fullPath: string | null
  details: Record<string, unknown> | null
  createdAt: number
  actorName: string | null
  actorEmail: string | null
  actorImage: string | null
}

function detailText(a: ActivityItem) {
  const d = a.details ?? {}
  switch (a.action) {
    case 'connection_call':
      return `${String(d.connection)}.${String(d.tool)}${d.ok === false ? ' (failed)' : ''}`
    case 'connection_add':
    case 'connection_remove':
      return String(d.name ?? d.slug ?? '')
    case 'invite':
      return `${d.email ?? 'a join link'} as ${d.role}`
    case 'role_change':
      return `${d.member}: ${d.from} → ${d.to}`
    case 'member_remove':
      return String(d.member ?? '')
    case 'secret_add':
    case 'secret_update':
    case 'secret_remove':
      return `${String(d.name ?? '')}${d.scope === 'me' ? ' (personal)' : ''}`
    case 'flow_run':
      return d.trigger ? `(${String(d.trigger)})` : ''
    case 'flow_approval':
    case 'flow_approve':
    case 'flow_reject':
      return `: ${String(d.title ?? '')}`
    case 'flow_trigger_add':
    case 'flow_trigger_update':
    case 'flow_trigger_remove': {
      const notes = [...(Array.isArray(d.changed) ? d.changed.map(String) : []), ...(d.runAs ? [`runs as ${String(d.runAs)}`] : [])]
      return `: ${String(d.trigger ?? '')}${notes.length ? ` (${notes.join(', ')})` : ''}`
    }
    case 'bot_create':
    case 'bot_update':
    case 'bot_pause':
    case 'bot_resume':
    case 'bot_delete':
      return String(d.bot ?? '')
    case 'bot_run':
    case 'bot_run_failed':
      return `${String(d.bot ?? '')}${d.trigger === 'schedule' ? ' (on schedule)' : ''}${Array.isArray(d.connections) && d.connections.length ? `, which used ${d.connections.join(', ')}` : ''}`
    case 'template_create':
      return Array.isArray(d.bots) && d.bots.length ? `from ${d.bots.join(', ')}` : ''
    case 'db_write':
      return typeof d.changes === 'number' && d.changes > 0 ? `(${d.changes.toLocaleString()} ${d.changes === 1 ? 'row' : 'rows'} changed)` : ''
    case 'api_key_create':
    case 'api_key_revoke':
      return String(d.name ?? '')
    default:
      return ''
  }
}

export function ActivityRow({ a, compact }: { a: ActivityItem; compact?: boolean }) {
  const msg = a.details && typeof a.details.message === 'string' ? a.details.message : null
  const extra = detailText(a)
  // What a flow did on its own is the flow's doing. The person it runs as moves to the line below.
  const flow = a.via === 'flow' && a.clientName ? a.clientName : null
  const person = a.actorName ?? a.actorEmail
  const size = compact ? 20 : 24
  // "returning-signups ran", with the name as the link, instead of "ran the flow" and its own path again.
  const ownRun = !!flow && a.action === 'flow_run'
  const label = ownRun ? 'ran' : (ACTION_LABEL[a.action] ?? a.action.replace(/_/g, ' '))
  return (
    <li className="flex gap-2.5">
      {flow ? (
        <span className="inline-grid shrink-0 place-items-center rounded-full bg-brand-wash text-brand-ink" style={{ width: size, height: size }} aria-hidden>
          <Workflow style={{ width: size * 0.55, height: size * 0.55 }} />
        </span>
      ) : (
        <Avatar name={a.actorName} image={a.actorImage} size={size} />
      )}
      <div className="min-w-0 flex-1 text-[13.5px] leading-snug">
        <div>
          {ownRun && a.fullPath ? (
            <Link to={spaceHref(a.fullPath) as never} className="font-medium hover:underline">
              {flow}
            </Link>
          ) : (
            <span className="font-medium">{flow ?? person ?? 'Someone'}</span>
          )}{' '}
          <span className="text-ink-2">{label}</span>{' '}
          {ownRun ? null : a.fullPath && a.action !== 'purge' ? (
            <Link to={spaceHref(a.fullPath) as never} className="font-mono text-[12.5px] text-ink hover:underline">
              {a.fullPath}
            </Link>
          ) : a.fullPath ? (
            <span className="font-mono text-[12.5px]">{a.fullPath}</span>
          ) : null}
          {extra && <span className="text-ink-2"> {extra}</span>}
        </div>
        {msg && !compact && <div className="mt-0.5 text-ink-2">“{msg}”</div>}
        <div className="mt-1 flex items-center gap-2 text-[12px] text-ink-3">
          {timeAgo(a.createdAt)}
          {flow ? (
            person && (
              <span className="inline-flex min-w-0 items-center gap-1">
                <Avatar name={a.actorName} image={a.actorImage} size={14} />
                <span className="truncate">{person}</span>
              </span>
            )
          ) : (
            <ViaMark via={a.via} client={a.clientName} />
          )}
        </div>
      </div>
    </li>
  )
}
