import { z } from 'zod'
import type { Actor } from '../actor'
import { ROLE_LABEL, ROLE_SUMMARY, atLeast } from '../actor'
import { AppError } from '../errors'
import { appUrl, getEnv, spaceLink } from '../env'
import * as files from '../services/files'
import { search } from '../services/search'
import { listActivity } from '../services/activity'
import { getSkill, listSkills } from '../services/skills'
import * as ws from '../services/workspaces'
import * as conns from '../services/connections'
import * as links from '../services/upload-links'
import { isParseable, runExtraction } from '../services/extract'
import { PRESETS } from '../../lib/presets'
import { AGENT_SKILLS, FLOW_SDK_TYPES, GUIDE } from './guide'
import { FLOW_TOOLS } from './flow-tools'
import { DB_TOOLS } from './db-tools'
import { BOT_TOOLS } from './bot-tools'
import { TEMPLATE_TOOLS } from './template-tools'
import { listBots } from '../services/bots'
import { listDatabases } from '../services/databases'
import { flowStatusForPath, listFlows } from '../services/flows'
import { artifactInfo } from '../services/artifacts'

export type ToolResult = {
  content: ({ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string })[]
  isError?: boolean
  structuredContent?: Record<string, unknown>
}

export type ToolDef = {
  name: string
  title: string
  description: string
  schema: z.ZodObject<z.ZodRawShape>
  /** Lowest role that sees the tool at all. */
  minRole?: 'viewer' | 'member' | 'admin'
  readOnly?: boolean
  destructive?: boolean
  run: (actor: Actor, args: any) => Promise<unknown>
}

const path = z.string().describe('Path starting with the space: /team/... (shared) or /me/... (private).')
const message = z.string().max(500).optional().describe('Short commit message describing the change, like a git commit.')
const baseVersion = z
  .number()
  .int()
  .optional()
  .describe('Version you read. If the file changed since, the write is rejected so you can merge instead of overwriting.')

function json(value: unknown): ToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] }
}

export function errorResult(err: unknown): ToolResult {
  if (err instanceof AppError) return { isError: true, content: [{ type: 'text', text: JSON.stringify(err.toJSON(), null, 2) }] }
  if (err instanceof z.ZodError) {
    return {
      isError: true,
      content: [{ type: 'text', text: JSON.stringify({ error: 'invalid', issues: err.issues.map((i) => `${i.path.join('.')}: ${i.message}`) }) }],
    }
  }
  console.error('[mcp] tool failed', err)
  return { isError: true, content: [{ type: 'text', text: JSON.stringify({ error: 'internal', message: String((err as Error)?.message ?? err) }) }] }
}

/** Folder notes as a block of text, for read. */
function notesBlock(notes: files.FolderNote[]) {
  return notes.map((n) => `--- notes on ${n.path} (follow these when working in this folder) ---\n${n.notes}\n`).join('')
}

/** Notes on the folders a new item landed in, so the agent can check it fits. Undefined when there are none. */
async function notesOnCreate(actor: Actor, created: boolean | undefined, p: string) {
  if (!created) return undefined
  const notes = await files.notesAbove(actor, p)
  return notes.length ? notes : undefined
}

/** The page for a doc, file, database or folder in the app, for the agent to pass on to the user. */
function linkTo(actor: Actor, fullPath: string) {
  return spaceLink(fullPath, actor.workspaceId)
}

function fmtDate(ms: number) {
  return new Date(ms).toISOString().replace('T', ' ').slice(0, 16) + ' UTC'
}

type ReadStats = { readCount: number; readerCount: number; readAt: number | null; flowReadCount: number }

/** Read stats for list and recent. Empty for things nobody has read yet. */
function readStats(e: ReadStats) {
  return {
    ...(e.readAt ? { reads: e.readCount, readers: e.readerCount, lastRead: fmtDate(e.readAt) } : {}),
    ...(e.flowReadCount ? { flowReads: e.flowReadCount } : {}),
  }
}

/** "14 reads by 3 people, last 2026-11-23 10:04 UTC; 40 by flows", for read's header. */
function readsLine(e: ReadStats) {
  const people = e.readAt
    ? `${e.readCount} by ${e.readerCount} ${e.readerCount === 1 ? 'person' : 'people'}, last ${fmtDate(e.readAt)}`
    : 'none by people yet'
  return `reads: ${people}${e.flowReadCount ? `; ${e.flowReadCount} by flows` : ''}`
}

export const TOOLS: ToolDef[] = [
  {
    name: 'whoami',
    title: 'Who am I',
    description:
      'Start here. Returns you, your workspace, your role and what it allows, the spaces, available skills and connections. Call it once at the start of a session.',
    schema: z.object({}),
    readOnly: true,
    run: async (actor) => {
      const [skills, connections, workspaces, stats, flowList, noted, databases, botList] = await Promise.all([
        listSkills(actor),
        conns.listConnections(actor, { usableOnly: true }),
        ws.listWorkspaces(actor.userId),
        files.spaceStats(actor),
        listFlows(actor).catch(() => []),
        files.foldersWithNotes(actor),
        listDatabases(actor, { limit: 40 }).catch(() => []),
        listBots(actor).catch(() => []),
      ])
      return {
        user: { id: actor.userId, name: actor.userName, email: actor.email },
        workspace: { id: actor.workspaceId, name: actor.workspaceName, slug: actor.workspaceSlug },
        role: actor.role,
        roleMeans: ROLE_SUMMARY[actor.role],
        spaces: {
          '/team': { about: 'Shared with everyone in the workspace.', ...stats.team },
          '/me': { about: 'Your personal space. Only you can see it.', ...stats.me },
        },
        foldersWithNotes: noted.length ? noted : undefined,
        foldersWithNotesNote: noted.length
          ? 'These folders have notes on how to use them. You get the notes when you list or read in them. Follow them.'
          : undefined,
        skills: skills.map((s) => ({ name: s.name, description: s.description, path: s.path })),
        connections: connections.map((c) => ({
          slug: c.slug,
          name: c.name,
          status: c.status,
          tools: c.toolCount,
          mode: c.effectiveToolMode,
          instructions: c.instructions,
        })),
        connectionsNote: connections.some((c) => c.effectiveToolMode === 'search')
          ? 'Connections in "search" mode are not in your tool list. Find their tools with connection_tools.'
          : undefined,
        flows: flowList.length
          ? flowList.map((f) => ({ name: f.name, description: f.description, path: f.path, status: f.status, waitingApprovals: f.waitingApprovals || undefined }))
          : undefined,
        flowsNote: flowList.some((f) => f.waitingApprovals)
          ? 'Some flow runs are waiting for approval. Show them to the user (flow_runs with status "waiting").'
          : undefined,
        bots: botList.length
          ? botList.map((b) => ({ name: b.name, description: b.description ?? undefined, visibility: b.visibility, schedule: b.schedule ?? 'on demand', paused: b.enabled ? undefined : true, lastRun: b.lastRun?.status ?? undefined }))
          : undefined,
        botsNote: botList.some((b) => b.lastRun?.status === 'failed')
          ? 'A bot\'s last run failed. Tell the user, and look at it with bot_runs.'
          : undefined,
        databases: databases.length ? databases.map((d) => ({ path: d.path, description: d.description ?? undefined, tables: d.tables })) : undefined,
        databasesNote: databases.length
          ? 'Structured data the team keeps current. Query it with db_query instead of guessing or re-fetching; db_schema shows the columns.'
          : undefined,
        otherWorkspaces: workspaces.filter((w) => w.id !== actor.workspaceId).map((w) => ({ slug: w.slug, name: w.name, role: w.role })),
        suggestion:
          stats.team.docs <= 1 && stats.team.files === 0 && actor.role !== 'viewer'
            ? 'The team space is nearly empty, so this is probably a new workspace. Offer to run the user through setup with the brainspace-setup skill (or the brainspace-setup prompt): what Brainspace is, connecting their tools, the company docs, first skills and a first flow.'
            : undefined,
        app: appUrl(),
      }
    },
  },
  {
    name: 'guide',
    title: 'Usage guide',
    description: 'The full guide to working with Brainspace: path rules, versioning, promotion, skills and connections. Read it if anything is unclear.',
    schema: z.object({}),
    readOnly: true,
    run: async () => GUIDE,
  },
  {
    name: 'list',
    title: 'List folder',
    description:
      'List a folder. Use path "/team" or "/me" for a space root. Set depth > 1 to see nested folders in one call. Returns the notes on this folder and the folders above it (what they hold, how to use them): follow them. Folders marked hasNotes have notes of their own. Items people have read (in the app or through an agent) carry reads, readers (different people) and lastRead; one person counts at most once every 10 minutes. flowReads counts reads by automated flows separately.',
    schema: z.object({
      path: path.default('/team'),
      depth: z.number().int().min(1).max(10).optional().describe('How many levels to include. Default 1.'),
    }),
    readOnly: true,
    run: async (actor, a) => {
      const r = await files.list(actor, a.path, { depth: a.depth })
      return {
        folder: r.folder.path,
        link: linkTo(actor, r.folder.path),
        ...(r.notes.length ? { folderNotes: r.notes } : {}),
        truncated: r.truncated,
        entries: r.entries.map((e) => ({
          path: e.path,
          kind: e.kind,
          ...(e.kind === 'database'
            ? { size: e.size, updated: fmtDate(e.updatedAt), ...readStats(e) }
            : e.kind !== 'folder'
              ? { version: e.version, size: e.size, updated: fmtDate(e.updatedAt), ...readStats(e) }
              : {}),
          ...(e.description ? { description: e.description } : {}),
          ...(e.hasNotes ? { hasNotes: true } : {}),
          ...(e.restricted ? { restricted: true } : {}),
          ...(e.artifact ? { artifact: true } : {}),
        })),
      }
    },
  },
  {
    name: 'read',
    title: 'Read file',
    description:
      'Read a doc. You always get the latest version unless you pass version to check out an older one (see history). Returns content and the version number to pass as baseVersion when you write. Notes on the folders it sits in come first: follow them. For PDFs, Word, PowerPoint and Excel files it returns the extracted text (PDF pages are marked <!-- page N -->) plus a temporary download URL; for images, just the URL. offset/limit (1-based lines) page through long docs and long extracted text.',
    schema: z.object({
      path,
      version: z.number().int().optional(),
      offset: z.number().int().min(1).optional(),
      limit: z.number().int().min(1).optional(),
    }),
    readOnly: true,
    run: async (actor, a) => {
      const firstPage = !a.offset || a.offset <= 1
      const [r, above] = await Promise.all([files.read(actor, a.path, a), firstPage ? files.notesAbove(actor, a.path) : []])
      if (r.kind === 'folder') {
        const f = r as { entries: files.NodeInfo[]; notes: files.FolderNote[] }
        return { path: r.path, kind: 'folder', link: linkTo(actor, r.path), ...(f.notes.length ? { folderNotes: f.notes } : {}), entries: f.entries.map((e) => e.path) }
      }
      const notes = notesBlock(above)
      if ('database' in r) {
        return [
          `path: ${r.path}`,
          `link: ${linkTo(actor, r.path)}`,
          'kind: database (SQLite)',
          `updated: ${fmtDate(r.updatedAt)}`,
          readsLine(r),
          r.description ? `description: ${r.description}` : null,
          `${notes}---`,
          r.tables ? `Tables:\n${r.tables}` : 'No tables yet. Create them with db_exec.',
          '',
          'Read rows with db_query, change them with db_exec or db_insert. db_schema has the full column details.',
        ]
          .filter((l) => l !== null)
          .join('\n')
      }
      const head = [
        `path: ${r.path}`,
        `link: ${linkTo(actor, r.path)}`,
        `version: ${r.version}${'currentVersion' in r && r.currentVersion !== r.version ? ` (historical, current is ${r.currentVersion})` : ''}`,
        `updated: ${fmtDate(r.updatedAt)}`,
        readsLine(r),
        r.description ? `description: ${r.description}` : null,
        r.artifact ? 'artifact: the link opens it as a live page' : null,
        'range' in r && r.range ? `lines: ${r.range.offset}-${r.range.offset + r.range.limit - 1} of ${r.range.totalLines}` : null,
      ]
        .filter(Boolean)
        .join('\n')
      if ('downloadUrl' in r) {
        const file = `${head}\nmimeType: ${r.mimeType}\nsize: ${r.size} bytes\ndownloadUrl (valid 1 hour): ${r.downloadUrl}`
        const t = r.text
        if (!t) return `${file}${notes ? `\n${notes}` : ''}`
        if (t.status === 'pending') return `${file}\ntext: being extracted, try again in a minute${notes ? `\n${notes}` : ''}`
        if (t.status === 'failed') return `${file}\ntext: extraction failed (${t.error ?? 'unknown error'}). Retry with extract_text.${notes ? `\n${notes}` : ''}`
        if (!('content' in t)) return `${file}${notes ? `\n${notes}` : ''}`
        const meta = [
          `text: extracted by Context.dev, ${(t.chars ?? 0).toLocaleString()} characters${t.pages ? `, ${t.pages} pages (marked <!-- page N -->)` : ''}`,
          t.range ? `lines: ${t.range.offset}-${t.range.offset + t.range.limit - 1} of ${t.range.totalLines}` : null,
        ]
          .filter(Boolean)
          .join('\n')
        return `${file}\n${meta}\n${notes}---\n${t.content}`
      }
      return `${head}\n${notes}---\n${'content' in r ? r.content : ''}`
    },
  },
  {
    name: 'read_many',
    title: 'Read several files',
    description:
      'Read up to 20 docs in one call. Use it to pull in related context (e.g. voice guide plus brand kit) without many round trips. folderNotes holds the notes on the folders they sit in: follow them.',
    schema: z.object({ paths: z.array(z.string()).min(1).max(20) }),
    readOnly: true,
    run: async (actor, a) => {
      const notes = new Map<string, files.FolderNote>()
      const out = await Promise.all(
        (a.paths as string[]).map(async (p) => {
          try {
            const [r, above] = await Promise.all([files.read(actor, p), files.notesAbove(actor, p)])
            for (const n of above) notes.set(n.path, n)
            const link = linkTo(actor, r.path)
            if ('database' in r) return { path: r.path, link, kind: r.kind, tables: r.tables, next: 'Read rows with db_query.' }
            return 'content' in r
              ? { path: r.path, link, version: r.version, content: r.content }
              : { path: r.path, link, kind: r.kind, ...('downloadUrl' in r ? { downloadUrl: r.downloadUrl } : {}) }
          } catch (err) {
            return { path: p, error: err instanceof AppError ? err.message : String(err) }
          }
        }),
      )
      return notes.size ? { folderNotes: [...notes.values()].sort((x, y) => x.path.localeCompare(y.path)), docs: out } : { docs: out }
    },
  },
  {
    name: 'search',
    title: 'Search',
    description:
      'Search both spaces by meaning and keywords (hybrid). Use it before creating a doc so you update the existing one instead of duplicating it.',
    schema: z.object({
      query: z.string().min(1),
      space: z.enum(['all', 'team', 'me']).optional(),
      mode: z.enum(['hybrid', 'keyword', 'semantic']).optional(),
      pathPrefix: z.string().optional().describe('Only return results under this path, e.g. /team/brand'),
      limit: z.number().int().min(1).max(50).optional(),
    }),
    readOnly: true,
    run: async (actor, a) => (await search(actor, a.query, a)).map((h) => ({ ...h, link: linkTo(actor, h.path) })),
  },
  {
    name: 'write',
    title: 'Write doc',
    description:
      'Create a doc or replace its whole content. Missing folders are created. Paths without an extension become markdown. To change part of an existing doc, prefer edit. When replacing, pass baseVersion from your last read. An .html doc with <meta name="brainspace" content="artifact"> in its head is an artifact: the app runs it as a live page that can read and update databases. Load the brainspace-artifacts skill before writing one. The result has `link`, the doc\'s page in the Brainspace app: put it in your reply so the user can open it.',
    schema: z.object({
      path,
      content: z.string(),
      message,
      baseVersion,
      description: z.string().max(300).optional().describe('One-line summary shown in listings and search.'),
      createOnly: z.boolean().optional().describe('Fail instead of overwriting if the doc already exists.'),
    }),
    minRole: 'member',
    run: async (actor, a) => {
      const r = await files.write(actor, a.path, a.content, a)
      const [flow, folderNotes] = await Promise.all([flowStatusForPath(actor, r.node.path), notesOnCreate(actor, r.created, r.node.path)])
      return {
        path: r.node.path,
        link: linkTo(actor, r.node.path),
        version: r.node.version,
        created: r.created,
        changed: r.changed,
        flow,
        folderNotes,
        ...artifactInfo(r.node.path, a.content),
      }
    },
  },
  {
    name: 'edit',
    title: 'Edit doc',
    description:
      'Change part of a doc with exact find-and-replace edits, applied in order to the latest version. Each oldText must match exactly once unless replaceAll is true. Safer than write for concurrent changes.',
    schema: z.object({
      path,
      edits: z
        .array(z.object({ oldText: z.string(), newText: z.string(), replaceAll: z.boolean().optional() }))
        .min(1),
      message,
      baseVersion,
    }),
    minRole: 'member',
    run: async (actor, a) => {
      const r = await files.edit(actor, a.path, a.edits, a)
      // For an .html doc, look at the page as it now stands: is it an artifact, and will its sandbox block anything.
      const page = r.node.mimeType === 'text/html' ? await files.read(actor, r.node.path, { quiet: true }) : null
      return {
        path: r.node.path,
        link: linkTo(actor, r.node.path),
        version: r.node.version,
        changed: r.changed,
        flow: await flowStatusForPath(actor, r.node.path),
        ...(page && 'content' in page ? artifactInfo(r.node.path, page.content ?? '') : {}),
      }
    },
  },
  {
    name: 'append',
    title: 'Append to doc',
    description: 'Append text to the end of a doc, creating it if needed. Good for logs, meeting notes and running lists.',
    schema: z.object({ path, text: z.string(), message }),
    minRole: 'member',
    run: async (actor, a) => {
      const r = await files.append(actor, a.path, a.text, a)
      return { path: r.node.path, link: linkTo(actor, r.node.path), version: r.node.version, folderNotes: await notesOnCreate(actor, r.created, r.node.path) }
    },
  },
  {
    name: 'upload',
    title: 'Upload file',
    description:
      'Store a file from a public URL (or small base64 data). Re-uploading to the same path creates a new version. For a file on your machine, or one the user has, use upload_link instead: base64 costs tokens and is capped near 3 MB. The result has `link`, the file\'s page in the Brainspace app: put it in your reply so the user can open it or copy it to share.',
    schema: z.object({
      path,
      url: z.string().url().optional().describe('Fetch the file from this URL.'),
      base64: z.string().optional().describe('File bytes as base64, if you have them inline.'),
      mimeType: z.string().optional(),
      description: z.string().max(300).optional().describe('What it is and when to use it, e.g. "Primary logo, use on light backgrounds".'),
      message,
    }),
    minRole: 'member',
    run: async (actor, a) => {
      let data: ArrayBuffer
      let mime = a.mimeType as string | undefined
      if (a.url) {
        const res = await fetch(a.url, { signal: AbortSignal.timeout(30_000) })
        if (!res.ok) throw new AppError('upstream', `Fetching ${a.url} returned HTTP ${res.status}.`)
        data = await res.arrayBuffer()
        mime ??= res.headers.get('content-type')?.split(';')[0] ?? undefined
      } else if (a.base64) {
        const bin = atob(String(a.base64).replace(/^data:[^,]+,/, ''))
        const bytes = new Uint8Array(bin.length)
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
        data = bytes.buffer
      } else {
        throw new AppError('invalid', 'Pass url or base64.')
      }
      const r = await files.upload(actor, a.path, data, { mimeType: mime, description: a.description, message: a.message })
      return {
        path: r.node.path,
        version: r.node.version,
        size: r.node.size,
        mimeType: r.node.mimeType,
        link: linkTo(actor, r.node.path),
        linkNote: links.linkNote(r.node.path),
        folderNotes: await notesOnCreate(actor, r.created, r.node.path),
      }
    },
  },
  {
    name: 'upload_link',
    title: 'Create an upload link',
    description:
      'Get a short-lived link for putting files into the space without sending them through the conversation. Give `url` to the user: it opens a page where they can drop files or folders (no sign-in needed). Or run the `forAgents` curl command yourself to upload a local file of any size up to 95 MB; it prints the file\'s `link` in the Brainspace app, which you should pass on to the user. Target a folder inside a space (end the path with "/"), not the space root, or an exact file path. A folder link only adds files: a name already in use gets -2, -3 and so on. An exact file path gets a new version. HTML arrives as a plain file, never a running artifact. Files land as you, with your role.',
    schema: z.object({
      path: z.string().describe('Folder to upload into, ending with "/" (e.g. /team/brand/assets/), or an exact file path (e.g. /me/contracts/msa.pdf).'),
      expiresInMinutes: z.number().int().min(5).max(10080).optional().describe('Default 60. Max 7 days.'),
      maxFiles: z.number().int().min(1).max(1000).optional().describe('Default 100 for folders, 5 for a single path.'),
      note: z.string().max(500).optional().describe('Shown to the person on the upload page, e.g. "The signed MSA, please".'),
      description: z.string().max(300).optional().describe('Description to set on the file (single-path links only).'),
      message: z.string().max(300).optional().describe('Commit message for the uploaded versions.'),
    }),
    minRole: 'member',
    run: async (actor, a) => links.createUploadLink(actor, a),
  },
  {
    name: 'upload_link_status',
    title: 'Upload link status',
    description: 'See which files have arrived through an upload link, each with a `link` to its page in the Brainspace app to give the user. Without an id, lists your active links.',
    schema: z.object({ id: z.string().optional() }),
    readOnly: true,
    minRole: 'member',
    run: async (actor, a) => (a.id ? links.uploadLinkStatus(actor, a.id) : links.listUploadLinks(actor)),
  },
  {
    name: 'upload_link_revoke',
    title: 'Turn off an upload link',
    description: 'Stop an upload link from accepting more files.',
    schema: z.object({ id: z.string() }),
    minRole: 'member',
    run: async (actor, a) => links.revokeUploadLink(actor, a.id),
  },
  {
    name: 'extract_text',
    title: 'Extract text from a file',
    description:
      'Re-run text extraction for a PDF, Word, PowerPoint or Excel file (Brainspace does this automatically on upload). Use it when read says extraction failed, or with ocr: false to skip OCR. Waits for the result.',
    schema: z.object({ path, ocr: z.boolean().optional().describe('Read scanned PDF pages with OCR. Default true.') }),
    minRole: 'member',
    run: async (actor, a) => {
      const r = await files.resolve(actor, a.path)
      if (!r.node || r.node.kind !== 'file') throw new AppError('invalid', `${a.path} is not an uploaded file.`)
      if (!isParseable(r.node.name)) throw new AppError('invalid', 'Text extraction supports PDF, Word, PowerPoint, Excel, RTF, OpenDocument and EPUB files.')
      const res = await runExtraction({ nodeId: r.node.id, version: r.node.version, ocr: a.ocr })
      if ('skipped' in res) {
        const again = await files.read(actor, a.path, { quiet: true })
        return { path: a.path, status: 'text' in again && again.text ? again.text.status : 'skipped', error: 'text' in again && again.text && 'error' in again.text ? again.text.error : undefined }
      }
      return { path: a.path, status: 'done', chars: res.chars, pages: res.pages, next: 'Read the file to see the text, or search for it.' }
    },
  },
  {
    name: 'describe',
    title: 'Describe file',
    description: 'Set the one-line description of a doc or file. Descriptions show up in listings and search, so agents can pick the right asset without opening it.',
    schema: z.object({ path, description: z.string().max(300) }),
    minRole: 'member',
    run: async (actor, a) => files.describe(actor, a.path, a.description),
  },
  {
    name: 'mkdir',
    title: 'Create folder',
    description: 'Create a folder (and any missing parents).',
    schema: z.object({ path }),
    minRole: 'member',
    run: async (actor, a) => {
      const r = await files.mkdir(actor, a.path)
      return { ...r, folderNotes: await notesOnCreate(actor, r.created, a.path) }
    },
  },
  {
    name: 'folder_notes',
    title: 'Set folder notes',
    description:
      "Set the notes on a folder: what it holds and how agents should use it (what to read first, naming rules, what belongs there and what doesn't). Every agent gets them when it lists the folder, reads anything inside it or creates something there, including in subfolders. Markdown, up to 4000 characters. Replaces the current notes, so list the folder first and keep what's still right. An empty string clears them. Use describe for a one-line summary instead.",
    schema: z.object({ path, notes: z.string().max(4000) }),
    minRole: 'member',
    run: async (actor, a) => files.setFolderNotes(actor, a.path, a.notes),
  },
  {
    name: 'move',
    title: 'Move or rename',
    description:
      'Move or rename a doc, database or folder. End "to" with "/" to move into a folder. Moving from /me to /team shares it with the team (same as promote). Only admins can move things out of /team.',
    schema: z.object({ from: path, to: path }),
    minRole: 'member',
    run: async (actor, a) => {
      const r = await files.move(actor, a.from, a.to)
      return { path: r.node.path, link: linkTo(actor, r.node.path), changed: r.changed, items: 'movedCount' in r ? r.movedCount : 1 }
    },
  },
  {
    name: 'copy',
    title: 'Copy',
    description: 'Copy a doc, file, database or folder. Use it to take a team doc into /me to draft changes privately. Databases copy with all their rows, up to 50 MB.',
    schema: z.object({ from: path, to: path }),
    minRole: 'member',
    run: async (actor, a) => {
      const r = await files.copy(actor, a.from, a.to)
      return r.node ? { ...r, link: linkTo(actor, r.node.path) } : r
    },
  },
  {
    name: 'promote',
    title: 'Promote to team',
    description:
      'Share something from your personal space with the whole team. If nothing exists at the team path, it moves there with its history. If a doc already exists there (say /team/brand/brand-kit.md), yours becomes its next version: everyone gets it by default and the previous version stays in history. Folders merge file by file. A flow that starts on your Slack messages can only be shared with certain people (people), who can then read those messages in its runs. Team flows have no access to personal spaces, so promoting a flow also moves the private files, databases and subflows it uses and updates its paths: the first call fails and lists them, and you pass them back in alsoShare once the user agrees. The private copy goes to your trash unless keepCopy is set. Pass baseVersion (the team version you started from) to be stopped if someone changed the team doc in the meantime.',
    schema: z.object({
      path: z.string().describe('Path in your personal space, e.g. /me/drafts/brand-kit.md'),
      to: z.string().optional().describe('Destination under /team. Defaults to the same relative path.'),
      people: z.array(z.string()).optional().describe('Share it with only these people (emails, names or ids) instead of the whole team. It arrives restricted to them and you. Needs a team path where nothing exists yet.'),
      alsoShare: z
        .array(z.string())
        .optional()
        .describe('For a flow that uses private files, databases or subflows: the /me paths to share along with it. promote fails and lists them when they are missing. Tell the user what becomes shared, and with whom, before passing them.'),
      keepCopy: z.boolean().optional(),
      baseVersion,
      message,
    }),
    minRole: 'member',
    run: async (actor, a) => {
      const r = await files.promote(actor, a.path, a)
      return {
        path: r.node?.path,
        link: r.node ? linkTo(actor, r.node.path) : undefined,
        version: r.node?.version,
        updated: r.updated,
        created: r.created,
        keptPrivateCopy: r.keptPrivateCopy,
        ...(r.alsoShared.length ? { alsoShared: r.alsoShared, note: 'These were private and are now in the team space, visible to the same people as the flow. Its files point at the new paths.' } : {}),
        ...(r.privateBots.length
          ? {
              privateBots: r.privateBots,
              botsNote: `The flow runs these private bots, and a team flow only runs team bots. Share them with bot_update, or the flow fails at that step.${a.people ? ' Give them the same people as the flow: a bot shared with everyone can\'t read Slack as its owner.' : ''}`,
            }
          : {}),
        ...(r.gmailMail ? { gmailNote: 'This flow starts on new email in the mailbox of the person its trigger runs as, and every run keeps the email that started it. The people it is shared with can read those emails in its runs. Tell the user.' } : {}),
        ...(r.slackMessages ? { slackNote: 'This flow starts on the Slack messages of the person its trigger runs as, and every run keeps the message that started it. The people it is shared with can read those messages in its runs. Tell the user.' } : {}),
      }
    },
  },
  {
    name: 'access',
    title: 'Who can see this',
    description:
      'Show who can see a /team folder or file. Most of /team is open to the whole workspace; folders and files can be restricted to certain people, and everything inside a restricted folder is restricted too. list marks restricted items with restricted: true.',
    schema: z.object({ path }),
    readOnly: true,
    run: async (actor, a) => {
      const r = await files.getAccess(actor, a.path)
      return {
        path: r.path,
        restricted: r.restricted,
        ...(r.restricted
          ? { restrictedAt: r.restrictedAt, inherited: r.inherited, people: r.people.map((p) => ({ name: p.name, email: p.email })) }
          : { visibleTo: 'everyone in the workspace' }),
      }
    },
  },
  {
    name: 'access_set',
    title: 'Restrict access',
    description:
      'Restrict a /team folder or file to certain people (by email or name), change who\'s on the list, or pass open: true to share it with the whole workspace again. Members and admins can do this for anything they can see. You are always kept on the list. Restricting a folder covers everything inside it, including files added later, and hides it from everyone else, admins included. Confirm the people with the user before restricting.',
    schema: z.object({
      path,
      people: z.array(z.string()).optional().describe('Emails or names of the members who should have access. You are added automatically.'),
      open: z.boolean().optional().describe('Remove the restriction so everyone in the workspace can see it.'),
    }),
    minRole: 'member',
    run: async (actor, a) => {
      if (a.open && a.people?.length) throw new AppError('invalid', 'Pass either people or open: true, not both.')
      if (!a.open && !a.people) throw new AppError('invalid', 'Pass people to restrict it, or open: true to share it with everyone.')
      const r = await files.setAccess(actor, a.path, a.open ? null : a.people)
      return {
        path: r.path,
        restricted: r.restricted,
        changed: r.changed,
        ...(r.restricted ? { people: r.people.map((p) => p.name || p.email) } : { visibleTo: 'everyone in the workspace' }),
      }
    },
  },
  {
    name: 'delete',
    title: 'Delete (to trash)',
    description:
      'Move a doc, database or folder to the trash. It can be restored with trash_restore. In /team, admins can delete anything and members only what they created (for a folder, everything inside it too). You can always delete your own /me files.',
    schema: z.object({ path }),
    minRole: 'member',
    destructive: true,
    run: async (actor, a) => files.trash(actor, a.path),
  },
  {
    name: 'trash_list',
    title: 'List trash',
    description: 'List deleted items you can see, with ids for trash_restore.',
    schema: z.object({}),
    readOnly: true,
    run: async (actor) => (await files.listTrash(actor)).map((t) => ({ id: t.id, path: t.path, kind: t.kind, deletedAt: fmtDate(t.deletedAt), deletedBy: t.deletedBy })),
  },
  {
    name: 'trash_restore',
    title: 'Restore from trash',
    description: 'Restore a deleted item by id (from trash_list). Pass "to" if something now exists at the original path.',
    schema: z.object({ id: z.string(), to: z.string().optional() }),
    minRole: 'member',
    run: async (actor, a) => files.restoreFromTrash(actor, a.id, a),
  },
  {
    name: 'trash_purge',
    title: 'Permanently delete',
    description: 'Permanently delete a trashed item and all its versions. This cannot be undone. Admins only for team files.',
    schema: z.object({ id: z.string() }),
    minRole: 'member',
    destructive: true,
    run: async (actor, a) => files.purge(actor, a.id),
  },
  {
    name: 'history',
    title: 'Version history',
    description:
      'List the versions of a doc or file: who changed it, when, through which agent, and the commit message. Also lists who has read it (how many times, when last, in the app or through which agent) and which flows read it.',
    schema: z.object({ path, limit: z.number().int().min(1).max(200).optional() }),
    readOnly: true,
    run: async (actor, a) => {
      const r = await files.history(actor, a.path, a)
      return {
        path: r.node.path,
        currentVersion: r.node.version,
        versions: r.versions.map((v) => ({
          version: v.version,
          message: v.message,
          author: v.authorName ?? v.authorEmail,
          via: v.clientName ? `${v.via} (${v.clientName})` : v.via,
          at: fmtDate(v.createdAt),
          size: v.size,
        })),
        reads: r.node.readCount,
        readers: r.readers.people.map((x) => ({
          who: x.name ?? x.email,
          reads: x.count,
          lastRead: fmtDate(x.lastAt),
          via: x.clientName ? `${x.via} (${x.clientName})` : x.via,
        })),
        ...(r.readers.flows.length
          ? {
              flowReads: r.node.flowReadCount,
              flows: r.readers.flows.map((x) => ({ flow: x.clientName, runAs: x.name ?? x.email, reads: x.count, lastRead: fmtDate(x.lastAt) })),
            }
          : {}),
      }
    },
  },
  {
    name: 'diff',
    title: 'Diff versions',
    description: 'Unified diff between two versions of a doc. "to" defaults to the current version.',
    schema: z.object({ path, from: z.number().int().min(1), to: z.number().int().min(1).optional() }),
    readOnly: true,
    run: async (actor, a) => (await files.diff(actor, a.path, a.from, a.to)).patch,
  },
  {
    name: 'restore_version',
    title: 'Restore version',
    description: 'Make an old version current again. This adds a new version, so nothing is lost.',
    schema: z.object({ path, version: z.number().int().min(1), message }),
    minRole: 'member',
    run: async (actor, a) => {
      const r = await files.restoreVersion(actor, a.path, a.version, a)
      return { path: r.node.path, link: linkTo(actor, r.node.path), version: r.node.version, changed: r.changed }
    },
  },
  {
    name: 'recent',
    title: 'Recent and most read',
    description:
      'Docs, files and databases, newest first. sort "edited" (default) orders by last change, "read" by last read, "most_read" by how many reads they have, which is how to find what the team relies on. Reads are by people, in the app or through an agent, one person at most once every 10 minutes; flowReads counts automated flows separately and plays no part in the order.',
    schema: z.object({
      space: z.enum(['all', 'team', 'me']).optional(),
      sort: z.enum(['edited', 'read', 'most_read']).optional(),
      limit: z.number().int().min(1).max(100).optional(),
    }),
    readOnly: true,
    run: async (actor, a) =>
      (await files.recent(actor, a)).map((r) => ({
        path: r.path,
        ...(r.kind === 'database' ? { kind: r.kind } : { version: r.version }),
        updated: fmtDate(r.updatedAt),
        by: r.updatedByName,
        ...readStats(r),
        ...(r.readAt ? { lastReadBy: r.readByName } : {}),
      })),
  },
  {
    name: 'activity',
    title: 'Activity log',
    description: 'What happened in the workspace: edits, moves, promotions, invites, connection calls. Filter by path prefix or action.',
    schema: z.object({
      pathPrefix: z.string().optional(),
      actions: z.array(z.string()).optional().describe('e.g. ["edit","create","promote"]'),
      limit: z.number().int().min(1).max(200).optional(),
    }),
    readOnly: true,
    run: async (actor, a) =>
      (await listActivity(actor, a)).map((r) => ({
        at: fmtDate(r.createdAt),
        who: r.actorName ?? r.actorEmail,
        via: r.clientName ? `${r.via} (${r.clientName})` : r.via,
        action: r.action,
        path: r.fullPath,
        details: r.details,
      })),
  },

  // Skills ---------------------------------------------------------------
  {
    name: 'skills_list',
    title: 'List skills',
    description: 'Skills are team playbooks stored as /team/skills/<name>/SKILL.md (and private ones in /me/skills). Check this list when starting a task; if a skill matches, load it with skill_get and follow it.',
    schema: z.object({}),
    readOnly: true,
    run: async (actor) => listSkills(actor),
  },
  {
    name: 'skill_get',
    title: 'Load skill',
    description: 'Load a skill by name: its SKILL.md instructions plus a list of supporting files you can read.',
    schema: z.object({ name: z.string() }),
    readOnly: true,
    run: async (actor, a) => {
      let s
      try {
        s = await getSkill(actor, a.name)
      } catch (err) {
        // Fall back to the skills that ship with Brainspace (brainspace-flows, brainspace-setup...).
        const key = String(a.name).trim().toLowerCase()
        const builtIn = AGENT_SKILLS[key] ?? AGENT_SKILLS[`brainspace-${key}`]
        if (!builtIn) throw err
        const name = AGENT_SKILLS[key] ? key : `brainspace-${key}`
        const extra = name === 'brainspace-flows' ? `\n\n---\n# references/sdk.d.ts\n\n\`\`\`ts\n${FLOW_SDK_TYPES}\n\`\`\`\n` : ''
        return `skill: ${name} (ships with Brainspace)\n---\n${builtIn}${extra}`
      }
      return `skill: ${s.name}\npath: ${s.path}\nsupporting files: ${s.files.join(', ') || 'none'}\n---\n${s.content}`
    },
  },

  // Workspace & people ---------------------------------------------------
  {
    name: 'workspaces_list',
    title: 'List workspaces',
    description: 'Workspaces you belong to.',
    schema: z.object({}),
    readOnly: true,
    run: async (actor) => (await ws.listWorkspaces(actor.userId)).map((w) => ({ ...w, current: w.id === actor.workspaceId })),
  },
  {
    name: 'workspace_switch',
    title: 'Switch workspace',
    description: 'Make another workspace your default. Takes effect on the next tool call. (API keys are tied to one workspace and ignore this.)',
    schema: z.object({ workspace: z.string().describe('Workspace slug or id') }),
    readOnly: false,
    run: async (actor, a) => {
      const all = await ws.listWorkspaces(actor.userId)
      const w = all.find((x) => x.slug === a.workspace || x.id === a.workspace)
      if (!w) throw new AppError('not_found', `Workspace "${a.workspace}" not found.`, { hint: 'Use workspaces_list.' })
      await ws.setDefaultWorkspace(actor.userId, w.id)
      return { switchedTo: w.name, note: 'Your next tool call runs in this workspace.' }
    },
  },
  {
    name: 'workspace_create',
    title: 'Create workspace',
    description: 'Create a new workspace (with starter folders) and make it your default. You become its admin.',
    schema: z.object({ name: z.string().min(1).max(80) }),
    run: async (actor, a) => ws.createWorkspace({ id: actor.userId, name: actor.userName, email: actor.email }, a.name),
  },
  {
    name: 'workspace_rename',
    title: 'Rename workspace',
    description: 'Rename the current workspace.',
    schema: z.object({ name: z.string().min(1).max(80) }),
    minRole: 'admin',
    run: async (actor, a) => ws.renameWorkspace(actor, a.name),
  },
  {
    name: 'members_list',
    title: 'List members',
    description: 'Everyone in the workspace with their role (admin, member, viewer), plus pending invites.',
    schema: z.object({}),
    readOnly: true,
    run: async (actor) => ({
      roles: Object.fromEntries(Object.entries(ROLE_SUMMARY).map(([k, v]) => [k, `${ROLE_LABEL[k as 'admin']}: ${v}`])),
      members: (await ws.listMembers(actor)).map((m) => ({ name: m.name, email: m.email, role: m.role, you: m.you })),
      pendingInvites: atLeast(actor, 'member') ? await ws.listInvites(actor) : undefined,
      autoJoin: await ws.getAutoJoin(actor),
    }),
  },
  {
    name: 'workspace_auto_join',
    title: 'Auto-join by email domain',
    description:
      "Turn on auto-join so anyone who signs in with a verified email on your company domain (the domain of your own email, e.g. @acme.com) joins this workspace automatically with the given role. Existing users on that domain are added right away. Public domains like gmail.com aren't allowed. Admins only.",
    schema: z.object({
      enabled: z.boolean(),
      role: z.enum(['admin', 'member', 'viewer']).optional().describe('Role for people who join this way. Default member.'),
    }),
    minRole: 'admin',
    run: async (actor, a) => ws.setAutoJoin(actor, a),
  },
  {
    name: 'member_invite',
    title: 'Invite member',
    description:
      'Invite someone by email with a role: admin (full control), member (everything, but deletes only the team files they created) or viewer (read-only). Omit email to get a shareable join link. Returns the invite URL.',
    schema: z.object({
      email: z.string().optional(),
      role: z.enum(['admin', 'member', 'viewer']).default('member'),
      sendEmail: z.boolean().optional().describe('Email the invite. Default true when email is set.'),
    }),
    minRole: 'member',
    run: async (actor, a) => ws.invite(actor, a),
  },
  {
    name: 'invite_revoke',
    title: 'Revoke invite',
    description: 'Revoke a pending invite by id (from members_list).',
    schema: z.object({ id: z.string() }),
    minRole: 'member',
    run: async (actor, a) => ws.revokeInvite(actor, a.id),
  },
  {
    name: 'member_set_role',
    title: 'Change role',
    description: "Change a member's role. Admins only.",
    schema: z.object({ member: z.string().describe('Email or user id'), role: z.enum(['admin', 'member', 'viewer']) }),
    minRole: 'admin',
    run: async (actor, a) => ws.setRole(actor, a.member, a.role),
  },
  {
    name: 'member_remove',
    title: 'Remove member',
    description: 'Remove someone from the workspace and revoke their API keys. Admins only. Their personal space is kept in case they return.',
    schema: z.object({ member: z.string().describe('Email or user id') }),
    minRole: 'admin',
    destructive: true,
    run: async (actor, a) => ws.removeMember(actor, a.member),
  },
  {
    name: 'api_key_create',
    title: 'Create API key',
    description: 'Create an API key for an agent or script. It acts as you, in this workspace, with your role. The key is shown once.',
    schema: z.object({ name: z.string().max(80) }),
    run: async (actor, a) => ws.createApiKey(actor, a.name),
  },
  {
    name: 'api_keys_list',
    title: 'List API keys',
    description: 'Your API keys (admins see everyone\'s).',
    schema: z.object({}),
    readOnly: true,
    run: async (actor) => ws.listApiKeys(actor),
  },
  {
    name: 'api_key_revoke',
    title: 'Revoke API key',
    description: 'Revoke an API key by id.',
    schema: z.object({ id: z.string() }),
    run: async (actor, a) => ws.revokeApiKey(actor, a.id),
  },

  // Connections ----------------------------------------------------------
  {
    name: 'connections_list',
    title: 'List connections',
    description:
      'Third-party tools the team has connected (HubSpot, PostHog, Context.dev...). Their tools are exposed here as <slug>__<tool>, or call them through connection_call.',
    schema: z.object({ includeUnavailable: z.boolean().optional() }),
    readOnly: true,
    run: async (actor, a) =>
      (await conns.listConnections(actor, { usableOnly: !a.includeUnavailable })).map((c) => ({
        slug: c.slug,
        name: c.name,
        type: c.type,
        url: c.url,
        status: c.status,
        statusMessage: c.statusMessage,
        auth: c.authType,
        credentialMode: c.credentialMode,
        tools: c.toolCount,
        mode: c.effectiveToolMode,
        usable: c.usable,
        minRole: c.minRole,
        access: c.accessMode,
        instructions: c.instructions,
        // Gmail: where its push subscription posts (admins only), and the topic Gmail announces new mail on.
        ...('pushUrl' in c ? { pushUrl: c.pushUrl } : {}),
        ...(c.type === 'gmail' ? { pushTopic: c.pushTopic ?? null } : {}),
      })),
  },
  {
    name: 'connection_presets',
    title: 'Connection presets',
    description: 'Known services you can connect with connection_add, and what credentials each needs.',
    schema: z.object({}),
    readOnly: true,
    run: async () =>
      PRESETS.map((p) => ({ id: p.id, name: p.name, url: p.url, auth: p.authType, fields: p.fields?.map((f) => f.key), setup: p.setup, description: p.description })),
  },
  {
    name: 'connection_add',
    title: 'Add connection',
    description:
      'Connect an MCP server or HTTP API for the whole team. Use presetId for known services, or pass url. For bearer/API-key auth pass token. For OAuth services the result includes authorizeUrl: give it to the user to open in a browser. presetId "slack" installs the Brainspace Slack app (authorizeUrl is its Add to Slack link), or pass a bot token (xoxb-...) as token.',
    schema: z.object({
      presetId: z.string().optional(),
      name: z.string().optional(),
      slug: z.string().optional().describe('Short prefix for proxied tool names, e.g. "hubspot".'),
      type: z.enum(['mcp', 'http', 'slack', 'gdrive', 'gmail']).optional(),
      url: z.string().optional(),
      authType: z.enum(['none', 'bearer', 'headers', 'oauth']).optional(),
      token: z.string().optional().describe('API key or token, sent as "Authorization: Bearer <token>".'),
      headers: z.record(z.string(), z.string()).optional().describe('Custom auth headers, e.g. {"X-Api-Key": "..."}'),
      oauthClientId: z.string().optional(),
      oauthClientSecret: z.string().optional(),
      credentialMode: z.enum(['shared', 'per_user']).optional().describe('shared: one login for the team. per_user: each person authorizes their own account.'),
      instructions: z.string().optional().describe('Guidance for agents on when and how to use this connection.'),
    }),
    minRole: 'member',
    run: async (actor, a) => conns.addConnection(actor, a),
  },
  {
    name: 'connection_update',
    title: 'Update connection',
    description:
      'Change a connection: rotate its token, rename it, limit which tools are exposed (toolAllowlist), mark tools read-only for viewers, set agent instructions, (admins) restrict who can use it, or (admins, Gmail) set the Pub/Sub topic that makes Gmail triggers hear about new mail within seconds.',
    schema: z.object({
      connection: z.string().describe('Slug or id'),
      name: z.string().optional(),
      url: z.string().optional(),
      token: z.string().optional(),
      headers: z.record(z.string(), z.string()).optional(),
      exposeTools: z.boolean().optional().describe('false hides its tools from the tool list; they stay reachable through connection_tools.'),
      toolMode: z
        .enum(['auto', 'direct', 'search'])
        .optional()
        .describe('direct: list every tool as <slug>__<tool>. search: agents find tools with connection_tools. auto: search once a connection has more than 30 tools.'),
      toolAllowlist: z.array(z.string()).nullable().optional().describe('Only these tools are available. null = all.'),
      readOnlyTools: z.array(z.string()).nullable().optional().describe('Tools viewers may call.'),
      instructions: z.string().optional(),
      minRole: z.enum(['admin', 'member', 'viewer']).optional(),
      accessMode: z.enum(['all', 'restricted']).optional(),
      allowedUsers: z.array(z.string()).optional().describe('Emails or user ids allowed when accessMode is restricted.'),
      pushTopic: z
        .string()
        .nullable()
        .optional()
        .describe(
          'Gmail connections, admins only: the Pub/Sub topic Gmail announces new mail on, as projects/<project id>/topics/<topic>, in the Google Cloud project that owns the OAuth client. Set up the topic and its push subscription first (the result and connections_list give the pushUrl; see the brainspace-connections skill). Without it, Gmail triggers check every minute. null removes it.',
        ),
    }),
    minRole: 'member',
    run: async (actor, a) => {
      const updated = await conns.updateConnection(actor, a.connection, a)
      return a.pushTopic !== undefined ? { ...updated, push: await conns.gmailPushSetup(actor, a.connection) } : updated
    },
  },
  {
    name: 'connection_authorize',
    title: 'Authorize connection',
    description: 'Get a fresh OAuth sign-in link for a connection that needs auth. Give the link to the user to open.',
    schema: z.object({ connection: z.string() }),
    run: async (actor, a) => {
      const url = await conns.startOAuth(actor, a.connection)
      return url ? { authorizeUrl: url, next: 'Open this link in a browser and approve access.' } : { status: 'already authorized' }
    },
  },
  {
    name: 'slack_account',
    title: 'Your Slack account',
    description:
      'Whether you have connected your own Slack account through the workspace\'s Slack app, with a link to connect it if not. Connecting lets your own flows and bots read Slack and post as you (flow code uses secret("SLACK_USER_TOKEN") with slack.com, and the slack connection\'s read_messages, search_messages and view_file work), and lets a flow start on the Slack messages you can see and on clicks on buttons it posted (flow_trigger_set with kind "slack"). Only you can use your account. Nobody else sees your messages unless you share a flow or bot that reads them with certain people, who can then read its runs. Pass extended: true to get a link that also grants the extended scopes (create and manage channels, invite people, open DMs, react, pin, bookmark, upload files, manage user groups and reminders, all as you); extendedScopes says whether you have them. Pass disconnect: true to remove it and revoke the token. Give the link to the user to open in the browser where they are signed in to Brainspace.',
    schema: z.object({
      disconnect: z.boolean().optional().describe('Remove your Slack account from Brainspace and revoke its token. Ask the user first: their Slack triggers stop.'),
      extended: z
        .boolean()
        .optional()
        .describe('Return a link that grants the extended scopes too, even if the account is already connected. Only when the person asked for more Slack access than reading and posting.'),
    }),
    minRole: 'member',
    run: async (actor, a) => {
      const acct = await import('../services/slack-account')
      if (a.disconnect) return acct.disconnect(actor)
      const status = await acct.accountStatus(actor)
      if (status.connected && !status.needsReconnect && (!a.extended || status.extendedScopes)) return status
      if (!status.slackConnected || !status.serverReady) {
        return { ...status, next: status.slackConnected ? "This server's Slack app isn't set up for personal accounts (docs/slack-app.md)." : 'Add the Slack connection to the workspace first (connection_add with the slack preset).' }
      }
      const { url } = await acct.startConnect(actor, { extended: a.extended })
      return { ...status, connectUrl: url, next: 'Open this link in the browser where you are signed in to Brainspace and approve. It expires in 15 minutes.' }
    },
  },
  {
    name: 'connection_test',
    title: 'Test connection',
    description: 'Reconnect to the upstream server and refresh its tool list.',
    schema: z.object({ connection: z.string() }),
    run: async (actor, a) => conns.testConnection(actor, a.connection),
  },
  {
    name: 'connection_remove',
    title: 'Remove connection',
    description: 'Remove a connection and its stored credentials. Admins only.',
    schema: z.object({ connection: z.string() }),
    minRole: 'admin',
    destructive: true,
    run: async (actor, a) => conns.removeConnection(actor, a.connection),
  },
  {
    name: 'connection_tools',
    title: 'Find connection tools',
    description:
      'Search the tools of every connected service by what you want to do, e.g. "find a company\'s logo" or "list open deals". Without a query, lists one connection\'s tools. Large connections are only reachable this way, so search here when connections_list shows mode "search". Returns tool names and one-line summaries; get schemas with connection_describe.',
    schema: z.object({
      query: z.string().optional().describe('What you want to do, in plain words.'),
      connection: z.string().optional().describe('Limit to one connection (slug).'),
      limit: z.number().int().min(1).max(200).optional(),
    }),
    readOnly: true,
    run: async (actor, a) => conns.searchTools(actor, a),
  },
  {
    name: 'connection_describe',
    title: 'Describe connection tools',
    description: 'Full description and input schema for up to 10 tools on one connection. Call it before connection_call so you pass the right arguments.',
    schema: z.object({ connection: z.string(), tools: z.array(z.string()).min(1).max(10) }),
    readOnly: true,
    run: async (actor, a) => conns.describeTools(actor, a.connection, a.tools),
  },
  {
    name: 'connection_call',
    title: 'Call connection tool',
    description:
      'Call a tool on a connected service. Results over 40,000 characters are cut, and the rest can be read with connection_result.',
    schema: z.object({
      connection: z.string(),
      tool: z.string().describe('Tool name as returned by connection_tools (the upstream name or the <slug>__ name).'),
      arguments: z.union([z.record(z.string(), z.unknown()), z.string()]).optional().describe('Object, or a JSON string of one.'),
    }),
    run: async (actor, a) => conns.callConnectionTool(actor, a.connection, a.tool, a.arguments ?? {}),
  },
  {
    name: 'connection_result',
    title: 'Read a long result',
    description: 'Page through a connection tool result that was too long to return at once. Use the id and nextOffset from the truncation note.',
    schema: z.object({ id: z.string(), offset: z.number().int().min(0).optional(), limit: z.number().int().min(1000).max(40000).optional() }),
    readOnly: true,
    run: async (actor, a) => conns.readStoredResult(actor, a.id, a),
  },
  ...DB_TOOLS,
  ...FLOW_TOOLS,
  ...BOT_TOOLS,
  ...TEMPLATE_TOOLS,
]

export function visibleTools(actor: Actor) {
  return TOOLS.filter((t) => {
    if (t.minRole && !atLeast(actor, t.minRole)) return false
    if (actor.role === 'viewer' && !t.readOnly && !['api_key_create', 'api_key_revoke', 'workspace_switch', 'workspace_create', 'connection_call', 'connection_authorize', 'connection_test'].includes(t.name)) return false
    return true
  })
}

export function toolResult(value: unknown): ToolResult {
  if (value && typeof value === 'object' && 'content' in (value as object) && Array.isArray((value as ToolResult).content)) {
    return value as ToolResult
  }
  if (typeof value === 'string') return { content: [{ type: 'text', text: value }] }
  return json(value)
}

export { getEnv }
