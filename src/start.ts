import { createStart } from '@tanstack/react-start'

/** Waits before the second and third try, in ms. */
const RETRY_DELAYS = [250, 700]

/**
 * A read that failed because the server was briefly unavailable (503, which is
 * what a database blip answers with) is sent again before anything on screen
 * hears about it. So a live refresh that lands on a blip leaves the page as it
 * was. Only GETs: they change nothing, so a second one is safe.
 */
const fetchWithRetry: typeof fetch = async (input, init) => {
  const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()
  for (let i = 0; ; i++) {
    const res = await fetch(input, init)
    if (res.status !== 503 || method !== 'GET' || i >= RETRY_DELAYS.length || init?.signal?.aborted) return res
    await new Promise((resolve) => setTimeout(resolve, RETRY_DELAYS[i]))
  }
}

export const startInstance = createStart(() => ({
  serverFns: { fetch: fetchWithRetry },
}))
