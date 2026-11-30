// Context.dev OAuth apps (https://docs.context.dev/oauth-apps): a person signs in
// with their Context.dev account and Brainspace's calls spend that account's
// credits. The access token works wherever an API key does.

import { AppError } from '../errors'

const AUTHORIZE_URL = 'https://www.context.dev/oauth2/authorize'
const TOKEN_URL = 'https://www.context.dev/oauth2/token'
const REVOKE_URL = 'https://www.context.dev/oauth2/revoke'

/** `profile` tells us whose account it is. `data:execute` covers search, scraping, crawling, enrichment and parsing. */
export const CONTEXT_DEV_SCOPE = 'profile data:execute'

export type ContextDevClient = { clientId: string; clientSecret?: string }

export type ContextDevTokens = {
  accessToken: string
  refreshToken?: string
  /** Epoch ms. */
  expiresAt: number
  scope?: string
  /** The Context.dev workspace that pays for the calls. */
  organizationId?: string
  email?: string
}

type Fetch = typeof fetch
type Obj = Record<string, any>

export async function pkceChallenge(verifier: string) {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)))
  return btoa(String.fromCharCode(...hash)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

export async function contextDevAuthorizeUrl(
  client: ContextDevClient,
  opts: { redirectUri: string; state: string; codeVerifier: string; scope?: string; logoUri?: string },
) {
  const u = new URL(AUTHORIZE_URL)
  u.searchParams.set('response_type', 'code')
  u.searchParams.set('client_id', client.clientId)
  u.searchParams.set('redirect_uri', opts.redirectUri)
  u.searchParams.set('scope', opts.scope || CONTEXT_DEV_SCOPE)
  u.searchParams.set('state', opts.state)
  u.searchParams.set('code_challenge', await pkceChallenge(opts.codeVerifier))
  u.searchParams.set('code_challenge_method', 'S256')
  // Context.dev only shows a logo served over https from the redirect URL's own origin.
  if (opts.logoUri && opts.logoUri.startsWith('https://') && new URL(opts.logoUri).origin === new URL(opts.redirectUri).origin) {
    u.searchParams.set('logo_uri', opts.logoUri)
  }
  return u.toString()
}

async function tokenRequest(client: ContextDevClient, params: Record<string, string>, f: Fetch) {
  const res = await f(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: client.clientId,
      ...(client.clientSecret ? { client_secret: client.clientSecret } : {}),
      ...params,
    }).toString(),
    signal: AbortSignal.timeout(30_000),
  })
  const j = (await res.json().catch(() => null)) as Obj | null
  return { ok: res.ok && !!j?.access_token, status: res.status, j: j ?? {} }
}

function toTokens(j: Obj): ContextDevTokens {
  return {
    accessToken: j.access_token,
    refreshToken: j.refresh_token,
    expiresAt: Date.now() + (Number(j.expires_in) || 3600) * 1000,
    scope: j.scope,
    organizationId: j.organization_id,
    email: j.user?.email,
  }
}

export async function exchangeContextDevCode(
  client: ContextDevClient,
  opts: { code: string; codeVerifier: string; redirectUri: string },
  f: Fetch = fetch,
) {
  const r = await tokenRequest(client, { grant_type: 'authorization_code', code: opts.code, code_verifier: opts.codeVerifier, redirect_uri: opts.redirectUri }, f)
  if (!r.ok) {
    const why = r.j.error_description || r.j.error || `HTTP ${r.status}`
    const hint =
      r.j.error === 'invalid_client'
        ? "Check the Context.dev OAuth app's client ID and secret."
        : 'Start signing in to Context.dev again.'
    throw new AppError('upstream', `Context.dev didn't finish the sign-in: ${why}.`, { hint })
  }
  return toTokens(r.j)
}

/**
 * Get a fresh access token. Context.dev replaces the refresh token every time, so
 * the caller has to save the one that comes back. Throws "unauthorized" when the
 * person disconnected Brainspace or the sign-in sat unused for 30 days.
 */
export async function refreshContextDevToken(client: ContextDevClient, refreshToken: string, reconnectHint: string, f: Fetch = fetch) {
  const r = await tokenRequest(client, { grant_type: 'refresh_token', refresh_token: refreshToken }, f)
  if (!r.ok) {
    if (r.j.error === 'invalid_grant' || r.j.error === 'invalid_client') {
      throw new AppError('unauthorized', `Context.dev won't renew the sign-in (${r.j.error}). It was disconnected or it expired.`, { hint: reconnectHint })
    }
    throw new AppError('upstream', `Context.dev couldn't renew the sign-in: ${r.j.error_description || r.j.error || `HTTP ${r.status}`}.`)
  }
  return { ...toTokens(r.j), refreshToken: (r.j.refresh_token as string | undefined) ?? refreshToken }
}

/** End the connection on Context.dev's side too. Revoking the refresh token ends every token issued with it. */
export async function revokeContextDevToken(token: string, f: Fetch = fetch) {
  await f(REVOKE_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token }).toString(),
    signal: AbortSignal.timeout(15_000),
  })
}
