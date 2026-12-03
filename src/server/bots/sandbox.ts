import { Files } from '@cloudflare/sandbox'
import { DurableObject } from 'cloudflare:workers'
import { MAX_COPY_BYTES, WORKSPACE } from './shell'

/**
 * A bot run's Linux sandbox: one Durable Object and one container per run, named
 * by the run's id. The container starts on the first command, is shared by the run
 * and its subagents, and is destroyed when the run ends, so nothing one run leaves
 * behind reaches another. What a run wants to keep, it copies into the brain.
 *
 * The container has nothing of Brainspace in it: no credentials, no bindings, no
 * mounted storage. It has the open internet unless the bot's owner turned that off
 * (`shellInternet`), and then nothing in it can reach any network. Files cross only through put and
 * get, which the bot's own path checks guard (src/server/bots/shell.ts).
 */

/** If a run ends without stopping its sandbox, the container stops itself after this long idle. */
const INACTIVITY_MS = 10 * 60_000
/** How much of each output stream is kept: the start and the end, where errors tend to be. */
const HEAD_BYTES = 6_000
const TAIL_BYTES = 12_000
/** After the command's own time limit, how long to wait for its output to close before giving up on it. */
const GRACE_MS = 8_000

export type ShellResult = { exitCode: number | null; stdout: string; stderr: string; timedOut: boolean; ms: number }
export type ShellFile = { ok: true; data: ArrayBuffer } | { ok: false; error: string }

/** Processes started with exec() get none of the image's variables except PATH. */
const ENV = {
  HOME: '/root',
  LANG: 'C.UTF-8',
  DEBIAN_FRONTEND: 'noninteractive',
  PIP_BREAK_SYSTEM_PACKAGES: '1',
  PIP_DISABLE_PIP_VERSION_CHECK: '1',
  PIP_ROOT_USER_ACTION: 'ignore',
}

/** Without the internet, the tools that would fetch give up on the first try instead of retrying. */
const OFFLINE_ENV = { ...ENV, PIP_RETRIES: '0', PIP_DEFAULT_TIMEOUT: '5', npm_config_offline: 'true', npm_config_fetch_retries: '0' }

/**
 * Run once in a container that has no internet. The network only drops what is sent, so a
 * command that tries it would hang until its time limit. This makes it fail at once: names
 * resolve against a port nobody listens on, and with no default route a connection to an
 * address is refused by the kernel. Each step is tried on its own, since either may not be allowed.
 */
const OFFLINE_SETUP = "echo 'nameserver 127.0.0.1' > /etc/resolv.conf 2>/dev/null; ip route del default 2>/dev/null; ip -6 route del default 2>/dev/null; true"

const message = (err: unknown) => String((err as Error)?.message ?? err)

/** Read a stream to its end, keeping only the first and last part of what came through. */
async function collect(stream: ReadableStream<Uint8Array> | null | undefined, stop: Promise<void>) {
  if (!stream) return ''
  const reader = stream.getReader()
  const head: Uint8Array[] = []
  let tail: Uint8Array[] = []
  let headSize = 0
  let tailSize = 0
  let total = 0
  void stop.then(() => reader.cancel().catch(() => {}))
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      let rest = value
      if (headSize < HEAD_BYTES) {
        const take = rest.subarray(0, HEAD_BYTES - headSize)
        head.push(take)
        headSize += take.byteLength
        rest = rest.subarray(take.byteLength)
      }
      if (!rest.byteLength) continue
      tail.push(rest)
      tailSize += rest.byteLength
      // Drop whole chunks from the front once what follows them is enough on its own.
      while (tail.length > 1 && tailSize - tail[0]!.byteLength >= TAIL_BYTES) tailSize -= tail.shift()!.byteLength
    }
  } catch {
    // Cancelled, or the container went away. What was read so far is the output.
  }
  const join = (parts: Uint8Array[]) => {
    const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0))
    let at = 0
    for (const p of parts) {
      out.set(p, at)
      at += p.byteLength
    }
    return out
  }
  const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes)
  let end = join(tail)
  if (end.byteLength > TAIL_BYTES) end = end.subarray(end.byteLength - TAIL_BYTES)
  const cut = total - headSize - end.byteLength
  return cut > 0 ? `${text(join(head))}\n[... ${cut.toLocaleString()} bytes left out ...]\n${text(end)}` : text(join(head)) + text(end)
}

export class BotSandbox extends DurableObject<Env> {
  private files?: Files
  private stopped = false
  /** The offline setup, while it runs. Commands wait for it. */
  private setup?: Promise<void>

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    const container = ctx.container
    // This object restarted (a deploy, say) while its container kept running: the timeout has to be set again.
    if (container?.running) void ctx.blockConcurrencyWhile(() => container.setInactivityTimeout(INACTIVITY_MS).catch(() => {}))
  }

  private async box(internet: boolean) {
    const container = this.ctx.container
    if (!container) throw new Error('This workspace has no sandbox to run commands in.')
    if (this.stopped) throw new Error('This run has ended, and its sandbox with it.')
    if (!container.running) {
      // Whoever starts the container decides its network for the run. It holds no credentials either way.
      container.start({ image: container.images.shell, enableInternet: internet, instance: 'standard-1' })
      // Set before anything is awaited, so a second caller arriving meanwhile waits for it too.
      if (!internet) {
        this.setup = (async () => {
          const p = await container.exec(['timeout', '10', 'bash', '-c', OFFLINE_SETUP], { env: ENV })
          await p.exitCode
        })().catch(() => {})
      }
      await container.setInactivityTimeout(INACTIVITY_MS)
    }
    await this.setup
    this.files ??= new Files(container)
    return { container, files: this.files }
  }

  /** Run one command through bash, in /workspace unless cwd says otherwise. Never throws for a command that failed. */
  async run(command: string, opts: { timeoutSeconds: number; cwd?: string; internet: boolean }): Promise<ShellResult> {
    const started = Date.now()
    const { container } = await this.box(opts.internet)
    const seconds = Math.max(1, Math.floor(opts.timeoutSeconds))
    // timeout puts the command in its own process group and signals the whole group, so what bash started stops too.
    const process = await container.exec(['timeout', '--signal=TERM', '--kill-after=5', String(seconds), 'bash', '-lc', command], { cwd: opts.cwd || WORKSPACE, env: opts.internet ? ENV : OFFLINE_ENV })
    let gaveUp = false
    let timer: ReturnType<typeof setTimeout> | undefined
    // Something the command left running can hold its output open after it exits. Stop waiting on it then.
    const stop = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        gaveUp = true
        try {
          process.kill(9)
        } catch {}
        resolve()
      }, seconds * 1000 + GRACE_MS)
    })
    try {
      const [stdout, stderr] = await Promise.all([collect(process.stdout, stop), collect(process.stderr, stop)])
      const exitCode = gaveUp ? null : await Promise.race([process.exitCode.catch(() => null), stop.then(() => null)])
      // 124 is timeout's own exit code for a command it had to stop, 137 for one it had to kill.
      return { exitCode, stdout, stderr, timedOut: gaveUp || exitCode === 124 || exitCode === 137, ms: Date.now() - started }
    } finally {
      clearTimeout(timer)
    }
  }

  /** Write a file, making the folders above it. */
  async put(path: string, data: ArrayBuffer, internet: boolean): Promise<{ ok: true; path: string } | { ok: false; error: string }> {
    try {
      const { files } = await this.box(internet)
      const full = path.startsWith('/') ? path : `${WORKSPACE}/${path}`
      const dir = full.slice(0, full.lastIndexOf('/')) || '/'
      await files.mkdir(dir, { recursive: true })
      await files.writeFile(full, data)
      return { ok: true, path: full }
    } catch (err) {
      return { ok: false, error: message(err) }
    }
  }

  /** Read one file's bytes. */
  async get(path: string, internet: boolean): Promise<ShellFile> {
    try {
      const { files } = await this.box(internet)
      const stat = await files.stat(path, { cwd: WORKSPACE })
      if (stat.type === 'directory') return { ok: false, error: `${path} is a folder. Copy files one at a time, or zip the folder first and copy the zip.` }
      if (stat.type !== 'file') return { ok: false, error: `${path} is not a regular file.` }
      if (stat.size > BigInt(MAX_COPY_BYTES)) return { ok: false, error: `${path} is ${Number(stat.size).toLocaleString()} bytes. The most that can be copied out in one file is ${MAX_COPY_BYTES / 1024 / 1024} MB.` }
      const res = await files.readFile(path, { cwd: WORKSPACE })
      return { ok: true, data: await res.arrayBuffer() }
    } catch (err) {
      return { ok: false, error: message(err) }
    }
  }

  /** The run ended: throw the container and everything in it away. */
  async stop() {
    this.stopped = true
    const container = this.ctx.container
    if (container?.running) await container.destroy('The run ended.').catch(() => {})
    await this.ctx.storage.deleteAll().catch(() => {})
  }
}
