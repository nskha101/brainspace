/**
 * D1 drops whatever is in flight when the database restarts or its connection
 * blips, and for a moment every query fails at once. A read is safe to send
 * again, so reads are retried here, below Drizzle, Better Auth and raw SQL
 * alike. Writes are never retried: one may have landed before the error came back.
 *
 * Every failure is logged with D1's own message. Drizzle wraps it in a
 * "Failed query" error that hides it, so this is the only place it shows up.
 */

/** Waits before the second and third try, in ms. Jitter is added on top. */
const DELAYS = [120, 400]

/** Errors that are the query's own fault, or a limit. Sending it again gives the same answer. */
const QUERY_FAULT = /SQLITE_|D1_TYPE_ERROR|D1_COLUMN_NOTFOUND|no such (table|column)|syntax error|too many SQL variables|Wrong number of parameter|limit/i

const WRITES = /\b(insert|update|delete|replace)\b/i

export function isRead(sql: string) {
  const s = sql.trimStart().toLowerCase()
  return s.startsWith('select') || (s.startsWith('with') && !WRITES.test(s))
}

/** An error's message with those of its causes, since D1 puts the detail in the cause. */
export function errorChain(err: unknown): string {
  const parts: string[] = []
  for (let e = err, depth = 0; e != null && depth < 5; depth++) {
    if (!(e instanceof Error)) {
      parts.push(String(e))
      break
    }
    if (!parts.includes(e.message)) parts.push(e.message)
    e = e.cause
  }
  return parts.join(' <- ')
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

async function attempt<T>(sql: string, read: boolean, run: () => Promise<T>): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await run()
    } catch (err) {
      const message = errorChain(err)
      const again = read && i < DELAYS.length && !QUERY_FAULT.test(message)
      console.warn(`[d1] ${again ? 'retrying' : 'failed'}: ${message}`, { try: i + 1, sql: sql.replace(/\s+/g, ' ').slice(0, 160) })
      if (!again) throw err
      await sleep(DELAYS[i]! + Math.random() * 80)
    }
  }
}

/** D1 refusing work for the rest of a ten-second window, or because its queue is full. */
const OVERLOADED = /D1 DB is overloaded/i
/** Waits that outlast an overloaded window, and shorter ones for any other blip. Jitter is added on top. */
const OVERLOAD_DELAYS = [1_000, 3_000, 7_000]
const BLIP_DELAYS = [250, 500, 1_000]

/**
 * Run a piece of database work that is safe to do twice, trying again when D1 fails for a moment.
 *
 * The retries above give up within a second, which suits a page someone is waiting on. Work in
 * the background, like a bot run, can wait: an overloaded D1 refuses everything until its window
 * passes, so these retries are spaced to see the other side of it. A write goes through here
 * only if repeating it does no harm, since the first try may have landed before the error came back.
 */
export async function patiently<T>(what: string, run: (attempt: number) => Promise<T>): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await run(i)
    } catch (err) {
      const message = errorChain(err)
      const delays = OVERLOADED.test(message) ? OVERLOAD_DELAYS : BLIP_DELAYS
      if (i >= delays.length || QUERY_FAULT.test(message)) throw err
      console.warn(`[d1] ${what}: waiting to try again`, { try: i + 1 })
      await sleep(delays[i]! + Math.random() * 250)
    }
  }
}

type Wrapped = { stmt: D1PreparedStatement; sql: string }
// batch() only takes D1's own statements, so it needs the real one back.
const originals = new WeakMap<object, Wrapped>()

function wrapStatement(stmt: D1PreparedStatement, sql: string): D1PreparedStatement {
  const read = isRead(sql)
  const wrapped = {
    bind: (...values: unknown[]) => wrapStatement(stmt.bind(...values), sql),
    first: (...args: [string?]) => attempt(sql, read, () => (stmt.first as (...a: [string?]) => Promise<unknown>)(...args)),
    run: () => attempt(sql, read, () => stmt.run()),
    all: () => attempt(sql, read, () => stmt.all()),
    raw: (...args: [{ columnNames?: boolean }?]) => attempt(sql, read, () => (stmt.raw as (...a: unknown[]) => Promise<unknown>)(...args)),
  }
  originals.set(wrapped, { stmt, sql })
  return wrapped as unknown as D1PreparedStatement
}

const wrappedDbs = new WeakMap<D1Database, D1Database>()

/** The same D1 binding, with reads retried and failures logged. */
export function retryingD1(d1: D1Database): D1Database {
  let out = wrappedDbs.get(d1)
  if (out) return out
  out = new Proxy(d1, {
    get(target, prop) {
      if (prop === 'prepare') return (sql: string) => wrapStatement(target.prepare(sql), sql)
      if (prop === 'batch') {
        return (statements: D1PreparedStatement[]) => {
          const items = statements.map((s) => originals.get(s) ?? { stmt: s, sql: '' })
          const read = items.every((i) => i.sql && isRead(i.sql))
          return attempt(`batch of ${items.length}: ${items[0]?.sql ?? ''}`, read, () => target.batch(items.map((i) => i.stmt)))
        }
      }
      const value = Reflect.get(target, prop, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  wrappedDbs.set(d1, out)
  return out
}
