import { useEffect } from 'react'
import { useRouter } from '@tanstack/react-router'

export type LiveChange = {
  type: 'change'
  scope: 'files' | 'members' | 'connections' | 'workspace' | 'flows' | 'bots'
  spaceId: string | null
  path: string | null
  action: string
  actorId: string
  actorName: string
  via: 'web' | 'mcp' | 'flow' | 'bot'
  client: string | null
  at: number
}

/** Fired on window when the doc open in the editor changed while it has unsaved edits. */
export const DOC_CHANGED_EVENT = 'brainspace:doc-changed'

/** Fired on window for every change, with the path as the app shows it. Open artifacts listen so they can reload their data. */
export const LIVE_CHANGE_EVENT = 'brainspace:change'
export type LiveChangeDetail = LiveChange & { fullPath: string | null }

let dirtyDocPath: string | null = null

/** The doc editor calls this so live refreshes never wipe unsaved edits. */
export function setDirtyDoc(path: string | null) {
  dirtyDocPath = path
}

/** True while the doc editor holds unsaved edits. */
export function hasDirtyDoc() {
  return dirtyDocPath !== null
}

function fullPath(c: LiveChange) {
  if (!c.path) return null
  // Private-space events only ever reach their owner, so anything not "team" is /me.
  return `${c.spaceId === 'team' ? '/team' : '/me'}${c.path === '/' ? '' : c.path}`
}

/**
 * Keeps a WebSocket open to the workspace's live channel and refreshes what's
 * on screen whenever anyone (a person or an agent) changes something.
 */
export function useLiveUpdates(workspaceId: string) {
  const router = useRouter()
  useEffect(() => {
    let ws: WebSocket | null = null
    let stopped = false
    let attempt = 0
    let retryTimer: ReturnType<typeof setTimeout> | undefined
    let pingTimer: ReturnType<typeof setInterval> | undefined
    let flushTimer: ReturnType<typeof setTimeout> | undefined
    let protectDoc = false
    // The sidebar trees (the /app layout's loader) list every file in both spaces. A bot's steps and
    // a flow's progress arrive many times a minute and change no file, so they don't reload the trees.
    let treeChanged = false

    const flush = () => {
      const skipDoc = protectDoc
      const skipTree = !treeChanged
      protectDoc = false
      treeChanged = false
      void router.invalidate({ filter: (m) => !(skipDoc && m.routeId === '/app/space/$') && !(skipTree && m.routeId === '/app') })
    }
    const schedule = () => {
      clearTimeout(flushTimer)
      // Agents often make several changes in a row; refresh once for the burst.
      flushTimer = setTimeout(flush, 150)
    }

    const onChange = (c: LiveChange) => {
      const p = fullPath(c)
      window.dispatchEvent(new CustomEvent<LiveChangeDetail>(LIVE_CHANGE_EVENT, { detail: { ...c, fullPath: p } }))
      if (dirtyDocPath && p && (p === dirtyDocPath || dirtyDocPath.startsWith(p + '/'))) {
        protectDoc = true
        window.dispatchEvent(new CustomEvent<LiveChange>(DOC_CHANGED_EVENT, { detail: c }))
      }
      if (c.scope !== 'bots' && c.scope !== 'flows') treeChanged = true
      schedule()
    }

    const connect = () => {
      if (stopped) return
      const proto = location.protocol === 'https:' ? 'wss' : 'ws'
      ws = new WebSocket(`${proto}://${location.host}/api/live`)
      ws.onopen = () => {
        // After a gap we may have missed events, so refresh once.
        if (attempt > 0) {
          treeChanged = true
          schedule()
        }
        attempt = 0
        clearInterval(pingTimer)
        pingTimer = setInterval(() => ws?.readyState === WebSocket.OPEN && ws.send('ping'), 30_000)
      }
      ws.onmessage = (e) => {
        if (typeof e.data !== 'string' || e.data === 'pong') return
        try {
          const msg = JSON.parse(e.data) as LiveChange | { type: string }
          if (msg.type === 'change') onChange(msg as LiveChange)
        } catch {
          // ignore malformed frames
        }
      }
      ws.onclose = (e) => {
        clearInterval(pingTimer)
        if (stopped) return
        if (e.code === 4001) {
          // Removed from this workspace.
          window.location.href = '/app'
          return
        }
        retryTimer = setTimeout(connect, Math.min(30_000, 1000 * 2 ** attempt++))
      }
    }

    connect()
    const onVisible = () => {
      if (document.visibilityState === 'visible' && (!ws || ws.readyState === WebSocket.CLOSED)) {
        clearTimeout(retryTimer)
        connect()
      }
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      stopped = true
      clearTimeout(retryTimer)
      clearTimeout(flushTimer)
      clearInterval(pingTimer)
      document.removeEventListener('visibilitychange', onVisible)
      ws?.close()
    }
  }, [workspaceId, router])
}
