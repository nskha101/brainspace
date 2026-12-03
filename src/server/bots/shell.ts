import type { Actor } from '../actor'
import { getEnv, spaceLink } from '../env'
import { AppError, invalid } from '../errors'
import type { ToolSpec } from '../services/ai'
import * as files from '../services/files'

/**
 * The shell: what a bot has unless its owner turns `shell` off. Three tools over the
 * run's sandbox (src/server/bots/sandbox.ts): run a command, copy a file from the
 * brain into the sandbox, and copy one back out.
 *
 * The sandbox can't reach the brain. A file only crosses in a copy tool, after the
 * same path check every other tool of the bot goes through, so the shell never
 * widens what the bot may read or change.
 */

/** Where commands run in the sandbox, and what relative paths are joined onto. */
export const WORKSPACE = '/workspace'
/** The most one file copied in or out can hold. Bytes cross between objects in one piece. */
export const MAX_COPY_BYTES = 20 * 1024 * 1024
const DEFAULT_TIMEOUT_S = 60
const MAX_TIMEOUT_S = 300

export const SHELL_TOOLS: ToolSpec[] = [
  {
    name: 'shell',
    description:
      'Run a command in your Linux sandbox and get its output and exit code. It runs through bash in /workspace, as root, with the open internet: Debian with Python 3 (pandas, requests, openpyxl, beautifulsoup4, lxml, matplotlib, pypdf), Node.js, git, curl, jq, ripgrep, sqlite3, zip and pdftotext, and you can install more with pip, npm or apt-get. Files and installs last until this run ends, then the sandbox is thrown away. Use it for what your other tools can\'t do: crunching a CSV, converting a file, running a script, cloning a repo, calling a command-line tool. Long output comes back with the middle left out, so send big results to a file and look at the part you need. Nothing in the sandbox holds a credential, and it can\'t see the brain: bring files in with shell_put and take results out with shell_save.',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'What to run, as you would type it in bash. Pipes, redirects and && work.' },
        timeoutSeconds: { type: 'integer', minimum: 1, maximum: MAX_TIMEOUT_S, description: `Stop the command after this long. Default ${DEFAULT_TIMEOUT_S}, at most ${MAX_TIMEOUT_S}. Raise it for installs and downloads.` },
        cwd: { type: 'string', description: `Folder to run in. Default ${WORKSPACE}.` },
      },
      required: ['command'],
      additionalProperties: false,
    },
  },
  {
    name: 'shell_put',
    description: `Copy a doc or file from the brain into your sandbox, so commands can work on it. A doc arrives as its text, a file as its bytes. At most ${MAX_COPY_BYTES / 1024 / 1024} MB each. For a database, query the rows you need with db_query and write them to a file yourself.`,
    parameters: {
      type: 'object',
      properties: {
        from: { type: 'string', description: 'Path in the brain, like /team/reports/q3.csv.' },
        to: { type: 'string', description: `Where to put it in the sandbox. Relative paths are under ${WORKSPACE}. Default: its own name, in ${WORKSPACE}.` },
      },
      required: ['from'],
      additionalProperties: false,
    },
  },
  {
    name: 'shell_save',
    description: `Copy a file from your sandbox into the brain, where it is kept, versioned and can be linked. Text becomes a doc, anything else a file. At most ${MAX_COPY_BYTES / 1024 / 1024} MB, one file per call: zip a folder first. Everything left in the sandbox is gone when the run ends, so save what a later run or a person will need. The result has \`link\`, the saved file's page in the app.`,
    parameters: {
      type: 'object',
      properties: {
        from: { type: 'string', description: `File in the sandbox. Relative paths are under ${WORKSPACE}.` },
        to: { type: 'string', description: 'Path in the brain, like /team/reports/q3-summary.md. End it with / to keep the file\'s own name in that folder.' },
        message: { type: 'string', description: 'A short note on what this version is.' },
      },
      required: ['from', 'to'],
      additionalProperties: false,
    },
  },
]

export const SHELL_TOOL_NAMES = SHELL_TOOLS.map((t) => t.name)

const OFFLINE_SHELL =
  'Run a command in your Linux sandbox and get its output and exit code. It runs through bash in /workspace, as root, with no network at all: Debian with Python 3 (pandas, requests, openpyxl, beautifulsoup4, lxml, matplotlib, pypdf), Node.js, git, jq, ripgrep, sqlite3, zip and pdftotext. Nothing can be downloaded or installed, so pip install, npm install, apt-get, curl and git clone all fail: work with what is there and the files you bring in. Files last until this run ends, then the sandbox is thrown away. Use it for what your other tools can\'t do: crunching a CSV, converting a file, running a script. Long output comes back with the middle left out, so send big results to a file and look at the part you need. Nothing in the sandbox holds a credential, and it can\'t see the brain: bring files in with shell_put and take results out with shell_save.'

/** The shell tools as a bot sees them. A sandbox without the internet says so, so the bot doesn't try to fetch or install. */
export const shellTools = (internet: boolean): ToolSpec[] => (internet ? SHELL_TOOLS : SHELL_TOOLS.map((t) => (t.name === 'shell' ? { ...t, description: OFFLINE_SHELL } : t)))

const sandboxFor = (runId: string) => getEnv().SANDBOX.getByName(runId)

/** Throw the run's sandbox away. Safe to call for a run that never used it. */
export async function stopSandbox(runId: string) {
  await sandboxFor(runId).stop()
}

const str = (v: unknown) => (typeof v === 'string' ? v : '')
const baseName = (p: string) => p.replace(/\/+$/, '').split('/').pop() ?? ''

/**
 * Run one shell tool. `check` is the bot's own path check: it returns the path as
 * the brain writes it, or throws when the bot may not read or change it.
 */
export async function callShellTool(actor: Actor, runId: string | undefined, name: string, args: Record<string, unknown>, check: (path: unknown, write: boolean) => string, internet = true): Promise<unknown> {
  if (!runId) throw new AppError('invalid', 'The sandbox only exists inside a run.')
  const box = sandboxFor(runId)

  if (name === 'shell') {
    const command = str(args.command).trim()
    if (!command) throw invalid('Pass the command to run.')
    const asked = Number(args.timeoutSeconds)
    const timeoutSeconds = Number.isFinite(asked) && asked > 0 ? Math.min(Math.floor(asked), MAX_TIMEOUT_S) : DEFAULT_TIMEOUT_S
    const r = await box.run(command, { timeoutSeconds, cwd: str(args.cwd) || undefined, internet })
    const status = r.timedOut
      ? `Stopped after ${timeoutSeconds} seconds, before it finished. Pass a longer timeoutSeconds (up to ${MAX_TIMEOUT_S}), or split the work.`
      : `exit code ${r.exitCode ?? 'unknown'}`
    return [status, r.stdout ? `stdout:\n${r.stdout.trimEnd()}` : '', r.stderr ? `stderr:\n${r.stderr.trimEnd()}` : '', !r.stdout && !r.stderr && !r.timedOut ? '(no output)' : ''].filter(Boolean).join('\n\n')
  }

  if (name === 'shell_put') {
    const from = check(args.from, false)
    const file = await files.readBytes(actor, from)
    if (file.data.byteLength > MAX_COPY_BYTES) {
      throw new AppError('too_large', `${from} is ${file.data.byteLength.toLocaleString()} bytes. The most that can be copied into the sandbox in one file is ${MAX_COPY_BYTES / 1024 / 1024} MB.`)
    }
    let to = str(args.to).trim() || file.name
    if (to.endsWith('/')) to += file.name
    const r = await box.put(to, file.data, internet)
    if (!r.ok) throw invalid(`Could not write ${to} in the sandbox: ${r.error}`)
    return { copied: from, to: r.path, bytes: file.data.byteLength }
  }

  if (name === 'shell_save') {
    const from = str(args.from).trim()
    if (!from) throw invalid('Pass the file in the sandbox to save.')
    let dest = str(args.to).trim()
    if (dest.endsWith('/')) dest += baseName(from)
    const to = check(dest, true)
    const r = await box.get(from, internet)
    if (!r.ok) throw invalid(`Could not read ${from} in the sandbox: ${r.error}`, 'Check the path with the shell tool (ls -la).')
    const saved = await files.upload(actor, to, r.data, { message: str(args.message) || `Saved from the sandbox (${baseName(from)})` })
    return { saved: saved.node.path, kind: saved.node.kind, version: saved.node.version, bytes: r.data.byteLength, link: spaceLink(saved.node.path, actor.workspaceId) }
  }

  throw new AppError('not_found', `There is no "${name}" tool.`)
}
