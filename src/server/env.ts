import { env as cfEnv, waitUntil as cfWaitUntil } from 'cloudflare:workers'

export type AppEnv = Env & {
  BETTER_AUTH_SECRET: string
  ENCRYPTION_KEY: string
  GOOGLE_CLIENT_ID?: string
  GOOGLE_CLIENT_SECRET?: string
  RESEND_API_KEY?: string
  CONTEXT_DEV_API_KEY?: string
  /** Brainspace's Context.dev OAuth app, for "Sign in with Context.dev" on the Context.dev connection. */
  CONTEXT_DEV_OAUTH_CLIENT_ID?: string
  CONTEXT_DEV_OAUTH_CLIENT_SECRET?: string
  /** Comma-separated email domains allowed to sign in. Unset lets anyone in. */
  ALLOWED_EMAIL_DOMAINS?: string
  /**
   * Comma-separated email domains that sign up without asking. Anyone else waits for an
   * approver (SIGNUP_APPROVERS, comma-separated emails of Brainspace accounts) to say yes
   * from Slack. Unset means nobody needs approval.
   */
  SIGNUP_OPEN_DOMAINS?: string
  SIGNUP_APPROVERS?: string
  /** Bot token and channel (or user ID, for a DM) for new sign-up and blocked sign-in alerts. */
  SLACK_BOT_TOKEN?: string
  SLACK_ALERT_CHANNEL?: string
  /** The Brainspace Slack app, for "Add to Slack" on Slack connections (docs/slack-app.md). */
  SLACK_CLIENT_ID?: string
  SLACK_CLIENT_SECRET?: string
  /** The Slack app's signing secret, which checks the events it posts to /api/slack/events (bots answering in Slack). */
  SLACK_SIGNING_SECRET?: string
}

export function getEnv(): AppEnv {
  return cfEnv as AppEnv
}

export function appUrl(): string {
  return getEnv().APP_URL.replace(/\/$/, '')
}

/**
 * An absolute link into the app for emails and other messages. The app shows
 * one workspace at a time, so `workspaceId` makes /app switch to it first;
 * without it, a link about another workspace opens on "not found".
 */
export function appLink(path: string, workspaceId?: string): string {
  const url = `${appUrl()}${encodeURI(path)}`
  return workspaceId ? `${url}${url.includes('?') ? '&' : '?'}ws=${encodeURIComponent(workspaceId)}` : url
}

/**
 * The app page for a file or folder, from its full path ("/team/brand/logo.svg").
 * Names can hold "#" and "?", which encodeURI leaves alone, so each segment is encoded.
 */
export function spaceLink(fullPath: string, workspaceId: string): string {
  const encoded = fullPath.split('/').map(encodeURIComponent).join('/')
  return `${appUrl()}/app/space${encoded}?ws=${encodeURIComponent(workspaceId)}`
}

/** Run work after the response is sent. Falls back to fire-and-forget. */
export function background(p: Promise<unknown>) {
  const guarded = p.catch((err) => console.error('[background]', err))
  try {
    cfWaitUntil(guarded)
  } catch {
    void guarded
  }
}
