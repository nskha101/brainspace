import { aliasedTable, and, asc, desc, eq, getTableColumns, gt, inArray, isNotNull, isNull, like, or, sql } from 'drizzle-orm'
import { createTwoFilesPatch } from 'diff'
import type { Actor } from '../actor'
import { TEAM, canDeleteInSpace, canReadSpace, canTrash, canWriteSpace } from '../actor'
import { hmacSign, newId, sha256Hex } from '../crypto'
import { activity, batch, getDb, node, nodeVersion, raw, uploadLink, user } from '../db'
import { appUrl, background, getEnv } from '../env'
import { AppError, forbidden, invalid, notFound } from '../errors'
import {
  baseName,
  displayPath,
  isTextMime,
  joinPath,
  mimeFor,
  parentOf,
  inSubtree,
  parsePath,
  subtreeBounds,
  textMimeFor,
  type ParsedPath,
} from '../paths'
import { activityRow } from './activity'
import { ftsDelete, ftsReindex, ftsStatements, vectorDelete, vectorIndex } from './search'
import { publishChange } from '../live'
import { getFileText, isParseable, queueExtraction } from './extract'
import { readersOf, recordRead } from './reads'
import { copyDatabaseData, destroyDatabase } from '../databases/store'
import {
  accessInfo,
  accessView,
  assertCanSee,
  assertSeesAll,
  audienceFor,
  canSee,
  canSeeTrashed,
  effectiveAudience,
  forgetAccess,
  type Restriction,
  narrowAudience,
  requireAccessEditor,
  resolveList,
  resolvePeople,
  sameAudience,
  under,
} from './access'
import { isArtifactHtml } from '../../lib/artifact-frame'

export const MAX_DOC_BYTES = 1_000_000
export const MAX_FILE_BYTES = 95 * 1024 * 1024

export type NodeRow = typeof node.$inferSelect

export type NodeInfo = {
  id: string
  path: string
  name: string
  space: 'team' | 'me'
  kind: 'folder' | 'doc' | 'file' | 'database'
  mimeType: string | null
  size: number
  version: number
  description: string | null
  createdAt: number
  updatedAt: number
  updatedBy: string
  /** Reads by people (app or agent), counted once per person per window (services/reads). 0 and null for folders. */
  readCount: number
  readerCount: number
  readAt: number | null
  readBy: string | null
  /** Reads by flows, counted apart from people's. */
  flowReadCount: number
  flowReadAt: number | null
  /** Restricted to certain people (set on this item itself, not inherited). */
  restricted?: boolean
  /** Folders only: the folder has notes for agents. */
  hasNotes?: boolean
  /** An .html doc marked as an artifact: the app runs it as a live page (services/artifacts). */
  artifact?: boolean
  /** You can move it to the trash. A folder can still be refused if it holds other people's work. */
  canDelete: boolean
}

export function nodeInfo(actor: Actor, n: NodeRow): NodeInfo {
  return {
    id: n.id,
    path: displayPath(actor, n.spaceId, n.path),
    name: n.name,
    space: n.spaceId === TEAM ? 'team' : 'me',
    kind: n.kind,
    mimeType: n.mimeType,
    size: n.size,
    version: n.version,
    description: n.description,
    createdAt: n.createdAt.getTime(),
    updatedAt: n.updatedAt.getTime(),
    updatedBy: n.updatedBy,
    readCount: n.readCount,
    readerCount: n.readerCount,
    readAt: n.readAt?.getTime() ?? null,
    readBy: n.readBy,
    flowReadCount: n.flowReadCount,
    flowReadAt: n.flowReadAt?.getTime() ?? null,
    canDelete: canTrash(actor, n),
    ...(n.spaceId === TEAM && n.accessUsers ? { restricted: true } : {}),
    ...(n.kind === 'folder' && n.notes ? { hasNotes: true } : {}),
    ...(n.kind === 'doc' && n.mimeType === 'text/html' && isArtifactHtml(n.content) ? { artifact: true } : {}),
  }
}

export const MAX_FOLDER_NOTES = 4000

/** Notes a folder carries for agents. */
export type FolderNote = { path: string; notes: string }

/**
 * Notes on the folders above `path`, outermost first, plus `path` itself when
 * includeSelf is set and it's a folder. Folders the actor can't see are skipped.
 */
async function folderNotesFor(actor: Actor, spaceId: string, path: string, opts: { includeSelf?: boolean } = {}): Promise<FolderNote[]> {
  const parts = path.split('/').filter(Boolean)
  const upto = opts.includeSelf ? parts.length : parts.length - 1
  const paths: string[] = []
  for (let i = 1; i <= upto; i++) paths.push('/' + parts.slice(0, i).join('/'))
  if (!paths.length) return []
  const rows = await getDb()
    .select({ spaceId: node.spaceId, path: node.path, notes: node.notes })
    .from(node)
    .where(
      and(
        eq(node.workspaceId, actor.workspaceId),
        eq(node.spaceId, spaceId),
        inArray(node.path, paths),
        eq(node.kind, 'folder'),
        isNull(node.deletedAt),
        isNotNull(node.notes),
      ),
    )
  if (!rows.length) return []
  const view = await accessView(actor)
  return rows
    .filter((r) => r.notes && canSee(view, r.spaceId, r.path))
    .sort((a, b) => a.path.length - b.path.length)
    .map((r) => ({ path: displayPath(actor, r.spaceId, r.path), notes: r.notes! }))
}

/** Notes on every folder that holds `fullPath` (not the item itself). */
export async function notesAbove(actor: Actor, fullPath: string) {
  const p = parsePath(actor, fullPath)
  if (!canReadSpace(actor, p.spaceId)) return []
  return folderNotesFor(actor, p.spaceId, p.path)
}

/** Folders with notes that the actor can see, for whoami. */
export async function foldersWithNotes(actor: Actor, limit = 50) {
  const spaces = [TEAM, actor.userId].filter((id) => canReadSpace(actor, id))
  const rows = await getDb()
    .select({ spaceId: node.spaceId, path: node.path })
    .from(node)
    .where(
      and(
        eq(node.workspaceId, actor.workspaceId),
        inArray(node.spaceId, spaces),
        eq(node.kind, 'folder'),
        isNull(node.deletedAt),
        isNotNull(node.notes),
      ),
    )
    .orderBy(asc(node.path))
    .limit(500)
  if (!rows.length) return []
  const view = await accessView(actor)
  return rows
    .filter((r) => canSee(view, r.spaceId, r.path))
    .slice(0, limit)
    .map((r) => displayPath(actor, r.spaceId, r.path))
}

/**
 * Set or clear a folder's notes: what it holds and how agents should use it.
 * Agents get them when they list the folder, read anything in it or create
 * something there.
 */
export async function setFolderNotes(actor: Actor, fullPath: string, notes: string) {
  const r = await resolve(actor, fullPath)
  if (r.isRoot) throw invalid('Notes go on folders inside a space, not on the space root.', 'Make a folder such as /team/brand and put the notes there.')
  if (!r.node) throw notFound(`Folder "${fullPath}"`, 'Create it with mkdir first.')
  const n = r.node
  if (n.kind !== 'folder') throw invalid(`${fullPath} is not a folder.`, 'Notes go on folders. For a doc or file, use describe.')
  assertWritable(actor, n.spaceId)
  const clean = notes.replace(/\r/g, '').trim()
  if (clean.length > MAX_FOLDER_NOTES) {
    throw invalid(`Folder notes are limited to ${MAX_FOLDER_NOTES} characters (got ${clean.length}).`, 'Keep the notes short and link to a doc in the folder for the details.')
  }
  const updated = { ...n, notes: clean || null }
  if (updated.notes === n.notes) return { path: displayPath(actor, n.spaceId, n.path), notes: updated.notes, changed: false }
  const db = getDb()
  await batch([
    db.update(node).set({ notes: updated.notes }).where(eq(node.id, n.id)),
    ...ftsStatements(updated),
    db.insert(activity).values(
      activityRow(actor, 'folder_notes', {
        nodeId: n.id,
        spaceId: n.spaceId,
        path: n.path,
        details: { cleared: !updated.notes, previous: n.notes },
      }),
    ),
  ])
  publishChange(actor, { spaceId: n.spaceId, path: n.path, action: 'folder_notes' })
  return { path: displayPath(actor, n.spaceId, n.path), notes: updated.notes, changed: true }
}


function assertReadable(actor: Actor, p: ParsedPath) {
  if (!canReadSpace(actor, p.spaceId)) throw forbidden("You can't read that space.")
}

function assertWritable(actor: Actor, spaceId: string) {
  if (!canWriteSpace(actor, spaceId)) {
    throw forbidden(
      actor.role === 'viewer'
        ? 'Your role is read-only, so you cannot change files.'
        : "You can't write to that space.",
      actor.role === 'viewer' ? 'Ask a workspace admin to make you a member.' : undefined,
    )
  }
}

async function getLive(actor: Actor, spaceId: string, path: string) {
  const [row] = await getDb()
    .select()
    .from(node)
    .where(
      and(
        eq(node.workspaceId, actor.workspaceId),
        eq(node.spaceId, spaceId),
        eq(node.path, path),
        isNull(node.deletedAt),
      ),
    )
    .limit(1)
  return row
}

export async function getNodeById(actor: Actor, id: string, opts: { includeDeleted?: boolean } = {}) {
  const [row] = await getDb()
    .select()
    .from(node)
    .where(and(eq(node.id, id), eq(node.workspaceId, actor.workspaceId)))
    .limit(1)
  if (!row || (!opts.includeDeleted && row.deletedAt) || !canReadSpace(actor, row.spaceId)) {
    throw notFound('File')
  }
  const view = await accessView(actor)
  if (row.deletedAt ? !canSeeTrashed(view, row) : !canSee(view, row.spaceId, row.path)) throw notFound('File')
  return row
}

export async function resolve(actor: Actor, fullPath: string) {
  const p = parsePath(actor, fullPath)
  assertReadable(actor, p)
  if (p.path === '/') return { p, node: undefined, isRoot: true as const }
  await assertCanSee(actor, p.spaceId, p.path)
  return { p, node: await getLive(actor, p.spaceId, p.path), isRoot: false as const }
}

async function requireNode(actor: Actor, fullPath: string) {
  const r = await resolve(actor, fullPath)
  if (r.isRoot) throw invalid('That is a space root, not a file.')
  if (!r.node) {
    throw notFound(
      `"${fullPath}"`,
      'Use list or search to find the right path. Paths start with /team/ or /me/.',
    )
  }
  return { p: r.p, node: r.node }
}

/** Make sure a folder path exists, creating missing folders. Returns the folder id (null for root). */
async function ensureFolder(
  actor: Actor,
  spaceId: string,
  path: string,
  opts: { accessUsers?: string[] | null; createOnly?: boolean; notes?: string | null } = {},
): Promise<string | null> {
  if (path === '/') return null
  const taken = () =>
    new AppError('conflict', `${displayPath(actor, spaceId, path)} already exists.`, { hint: 'Pick another destination.' })
  const parts = path.split('/').filter(Boolean)
  let parentId: string | null = null
  let cur = ''
  const db = getDb()
  for (const part of parts) {
    cur += `/${part}`
    let existing = await getLive(actor, spaceId, cur)
    if (existing && existing.kind !== 'folder') {
      throw invalid(`"${displayPath(actor, spaceId, cur)}" is a file, so it can't contain other files.`)
    }
    // Copies must create their folders, never adopt one someone else just made.
    if (existing && opts.createOnly && cur === path) throw taken()
    if (!existing) {
      const id = newId('n')
      try {
        await batch([
          db.insert(node).values({
            id,
            workspaceId: actor.workspaceId,
            spaceId,
            parentId,
            name: part,
            path: cur,
            kind: 'folder',
            // A restricted copy is restricted from the moment it exists.
            accessUsers: cur === path && spaceId === TEAM ? (opts.accessUsers ?? null) : null,
            notes: cur === path ? (opts.notes ?? null) : null,
            createdBy: actor.userId,
            updatedBy: actor.userId,
          }),
          ...ftsStatements({
            id,
            workspaceId: actor.workspaceId,
            spaceId,
            name: part,
            path: cur,
            kind: 'folder',
            content: null,
            notes: cur === path ? (opts.notes ?? null) : null,
            chunkCount: 0,
          }),
        ])
        existing = await getLive(actor, spaceId, cur)
      } catch {
        if (opts.createOnly && cur === path) throw taken()
        existing = await getLive(actor, spaceId, cur)
        if (!existing) throw new AppError('conflict', `Could not create folder ${cur}`)
      }
    }
    parentId = existing!.id
  }
  return parentId
}

function indexInBackground(n: NodeRow) {
  if (n.kind === 'folder') return
  background(vectorIndex(n))
}

export async function list(actor: Actor, fullPath: string, opts: { depth?: number; limit?: number } = {}) {
  const r = await resolve(actor, fullPath)
  if (!r.isRoot && !r.node) throw notFound(`Folder "${fullPath}"`, 'Use list on /team or /me to browse from the top.')
  if (r.node && r.node.kind !== 'folder') {
    return { folder: nodeInfo(actor, r.node), entries: [nodeInfo(actor, r.node)], truncated: false, notes: await folderNotesFor(actor, r.p.spaceId, r.p.path) }
  }
  const depth = Math.max(1, Math.min(opts.depth ?? 1, 10))
  const limit = Math.min(opts.limit ?? 500, 2000)
  const base = r.p.path
  const conds = [
    eq(node.workspaceId, actor.workspaceId),
    eq(node.spaceId, r.p.spaceId),
    isNull(node.deletedAt),
  ]
  if (depth === 1) {
    conds.push(r.node ? eq(node.parentId, r.node.id) : isNull(node.parentId))
  } else if (base !== '/') {
    conds.push(inSubtree(node.path, base))
  }
  // A listing shows names, not text. Leaving the content out keeps a 2,000-row listing from reading
  // megabytes of docs; nodeInfo only needs the start of an HTML page, to tell whether it is an artifact.
  const rows = await getDb()
    .select({ ...getTableColumns(node), content: sql<string | null>`case when ${node.mimeType} = 'text/html' then substr(${node.content}, 1, 20000) end` })
    .from(node)
    .where(and(...conds))
    .orderBy(asc(node.path))
    .limit(limit + 1)
  const baseDepth = base === '/' ? 0 : base.split('/').length - 1
  const view = await accessView(actor)
  const filtered = rows.filter((n) => n.path.split('/').length - 1 - baseDepth <= depth && canSee(view, n.spaceId, n.path))
  const entries = filtered.slice(0, limit).map((n) => nodeInfo(actor, n))
  entries.sort((a, b) =>
    depth === 1
      ? Number(b.kind === 'folder') - Number(a.kind === 'folder') || a.name.localeCompare(b.name)
      : a.path.localeCompare(b.path),
  )
  return {
    folder: r.node ? nodeInfo(actor, r.node) : { path: displayPath(actor, r.p.spaceId, '/'), kind: 'folder' as const },
    entries,
    truncated: rows.length > limit,
    /** Notes on this folder and the folders above it, outermost first. */
    notes: r.isRoot ? [] : await folderNotesFor(actor, r.p.spaceId, r.p.path, { includeSelf: true }),
  }
}

/**
 * A download link for one version, made for one person. It always names the
 * version, so it can't follow a newer upload, and serving it checks that person
 * can still see the file.
 */
export async function signedFileUrl(actor: Actor, n: { id: string; version: number }, version?: number, ttlSec = 3600) {
  const exp = Math.floor(Date.now() / 1000) + ttlSec
  const v = version ?? n.version
  const sig = await hmacSign(signedPayload(n.id, v, exp, actor.userId))
  const qs = new URLSearchParams({ v: String(v), exp: String(exp), u: actor.userId, sig })
  return `${appUrl()}/api/files/${n.id}?${qs}`
}

export const signedPayload = (id: string, v: number | string, exp: number | string, userId: string) => `${id}:${v}:${exp}:${userId}`

export async function read(
  actor: Actor,
  fullPath: string,
  opts: { version?: number; offset?: number; limit?: number; /** Don't count it as a read (the app looking, not a person or agent). */ quiet?: boolean } = {},
) {
  const { node: n } = await requireNode(actor, fullPath)
  // The stats returned are from before this read.
  const info = nodeInfo(actor, n)
  if (n.kind === 'folder') {
    const listing = await list(actor, fullPath)
    return { ...info, entries: listing.entries, notes: listing.notes }
  }
  if (n.kind === 'database') {
    // The rows live in the database itself (services/databases); this is the saved summary of its tables.
    if (!opts.quiet) recordRead(actor, n)
    return { ...info, database: true as const, tables: n.content ?? '' }
  }
  let content = n.content
  let version = n.version
  let versionMeta: { message: string | null; createdAt: number } | undefined
  if (opts.version && opts.version !== n.version) {
    const [v] = await getDb()
      .select()
      .from(nodeVersion)
      .where(and(eq(nodeVersion.nodeId, n.id), eq(nodeVersion.version, opts.version)))
      .limit(1)
    if (!v) throw notFound(`Version ${opts.version} of ${info.path}`, `Use history to see which versions are kept. It is at version ${n.version}.`)
    content = v.content
    version = v.version
    versionMeta = { message: v.message, createdAt: v.createdAt.getTime() }
  }
  if (!opts.quiet) recordRead(actor, n)
  if (n.kind === 'file') {
    const base = { ...info, version, currentVersion: n.version, downloadUrl: await signedFileUrl(actor, n, opts.version) }
    const extracted = !opts.version || opts.version === n.version ? await getFileText(n) : null
    if (!extracted) {
      return { ...base, text: n.textStatus ? { status: n.textStatus, error: n.textError } : undefined }
    }
    const lines = extracted.markdown.split('\n')
    const offset = Math.max(0, (opts.offset ?? 1) - 1)
    const lim = opts.limit ?? lines.length
    const paged = opts.offset !== undefined || opts.limit !== undefined
    return {
      ...base,
      text: {
        status: 'done' as const,
        pages: extracted.pages,
        chars: extracted.chars,
        content: paged ? lines.slice(offset, offset + lim).join('\n') : extracted.markdown,
        range: paged ? { offset: offset + 1, limit: lim, totalLines: lines.length } : undefined,
      },
    }
  }
  let text = content ?? ''
  let range: { offset: number; limit: number; totalLines: number } | undefined
  if (opts.offset !== undefined || opts.limit !== undefined) {
    const lines = text.split('\n')
    const offset = Math.max(0, (opts.offset ?? 1) - 1)
    const lim = opts.limit ?? lines.length
    text = lines.slice(offset, offset + lim).join('\n')
    range = { offset: offset + 1, limit: lim, totalLines: lines.length }
  }
  return { ...info, version, currentVersion: n.version, content: text, range, versionMeta }
}

/**
 * Count a read of whatever is at this path. The web app calls it once a page
 * has actually opened, since its loaders also run for link preloads.
 */
export async function markRead(actor: Actor, fullPath: string) {
  const { node: n } = await requireNode(actor, fullPath)
  recordRead(actor, n)
}

/** A file's bytes or a doc's Markdown, for sending somewhere else (a Slack upload). */
export async function readBytes(actor: Actor, fullPath: string) {
  const { node: n } = await requireNode(actor, fullPath)
  if (n.kind === 'folder') throw invalid(`${displayPath(actor, n.spaceId, n.path)} is a folder. Pass a file or doc.`)
  if (n.kind === 'database') {
    throw invalid(`${displayPath(actor, n.spaceId, n.path)} is a database.`, 'Query the rows you need with db_query and send those instead.')
  }
  recordRead(actor, n)
  if (n.kind === 'doc') {
    const data = new TextEncoder().encode(n.content ?? '').buffer as ArrayBuffer
    return { name: n.name, mimeType: n.mimeType ?? 'text/markdown', data }
  }
  const obj = n.r2Key ? await getEnv().FILES.get(n.r2Key) : null
  if (!obj) throw notFound(`The contents of ${displayPath(actor, n.spaceId, n.path)}`)
  return { name: n.name, mimeType: n.mimeType, data: await obj.arrayBuffer() }
}

type WriteOpts = {
  message?: string
  baseVersion?: number
  description?: string
  createOnly?: boolean
  activityAction?: string
  activityDetails?: Record<string, unknown>
  /** Restrict the doc as it's created (copies of restricted docs). */
  accessUsers?: string[] | null
  /** The web editor saving as someone types. One sitting's saves are kept as one version (see sittingVersion). */
  autosave?: boolean
}

/** How long one sitting's autosaves keep folding into the same history entry. */
const AUTOSAVE_SITTING_MS = 10 * 60_000

/**
 * The editor saves every pause in typing. Kept whole, that would bury a doc's
 * history under hundreds of near-identical versions. So when the current
 * version is this person's own autosave from the last ten minutes, the next
 * autosave takes its place in the history. The version number still goes up,
 * so anyone holding the old number is told the doc changed. History can
 * therefore skip numbers.
 */
async function sittingVersion(actor: Actor, n: NodeRow) {
  const [v] = await getDb()
    .select({ id: nodeVersion.id, createdAt: nodeVersion.createdAt })
    .from(nodeVersion)
    .where(
      and(
        eq(nodeVersion.nodeId, n.id),
        eq(nodeVersion.version, n.version),
        eq(nodeVersion.authorId, actor.userId),
        eq(nodeVersion.via, 'web'),
        isNull(nodeVersion.message),
      ),
    )
    .limit(1)
  return v && Date.now() - v.createdAt.getTime() < AUTOSAVE_SITTING_MS ? v : null
}

function versionConflict(actor: Actor, n: NodeRow, baseVersion: number) {
  return new AppError(
    'conflict',
    `${displayPath(actor, n.spaceId, n.path)} is at version ${n.version}, not ${baseVersion}. Someone else changed it.`,
    {
      hint: 'Read the file again, merge your change into the latest content, and retry with the new baseVersion. Or use edit, which applies targeted replacements to the latest version.',
      data: { currentVersion: n.version },
    },
  )
}

export async function write(actor: Actor, fullPath: string, content: string, opts: WriteOpts = {}) {
  const p = parsePath(actor, fullPath)
  if (p.path === '/') throw invalid('Give a file path, not a space root.')
  assertWritable(actor, p.spaceId)
  await assertCanSee(actor, p.spaceId, p.path)
  const bytes = new TextEncoder().encode(content).length
  if (bytes > MAX_DOC_BYTES) {
    throw new AppError('too_large', `Docs are capped at 1 MB (this one is ${(bytes / 1e6).toFixed(1)} MB).`, {
      hint: 'Split it into several docs, or upload it as a file.',
    })
  }
  const db = getDb()
  const existing = await getLive(actor, p.spaceId, p.path)
  const message = opts.message?.slice(0, 500) || null

  if (existing) {
    if (opts.createOnly) {
      throw new AppError('conflict', `${displayPath(actor, p.spaceId, p.path)} already exists.`, {
        hint: 'Read it and use edit or write with baseVersion to change it, or pick another path.',
        data: { currentVersion: existing.version },
      })
    }
    if (existing.kind === 'folder') throw invalid(`${fullPath} is a folder.`)
    if (existing.kind === 'database') {
      throw invalid(`${fullPath} is a database.`, 'Change its data with db_exec or db_insert.')
    }
    if (existing.kind === 'file') {
      throw invalid(`${fullPath} is a binary file.`, 'Use upload to replace binary files.')
    }
    if (opts.baseVersion !== undefined && opts.baseVersion !== existing.version) {
      throw versionConflict(actor, existing, opts.baseVersion)
    }
    const descChanged = opts.description !== undefined && opts.description !== existing.description
    if (existing.content === content && !descChanged) {
      return { node: nodeInfo(actor, existing), changed: false, created: false }
    }
    const version = existing.version + 1
    const description = opts.description !== undefined ? opts.description || null : existing.description
    const sitting = opts.autosave && actor.via === 'web' && !message ? await sittingVersion(actor, existing) : null
    const updated: NodeRow = {
      ...existing,
      content,
      size: bytes,
      version,
      description,
      updatedBy: actor.userId,
      updatedAt: new Date(),
    }
    try {
      await batch([
        db
          .update(node)
          .set({ content, size: bytes, version, description, updatedBy: actor.userId, updatedAt: updated.updatedAt })
          .where(and(eq(node.id, existing.id), eq(node.version, existing.version))),
        ...(sitting ? [db.delete(nodeVersion).where(eq(nodeVersion.id, sitting.id))] : []),
        db.insert(nodeVersion).values({
          id: newId('v'),
          nodeId: existing.id,
          workspaceId: actor.workspaceId,
          version,
          content,
          size: bytes,
          hash: await sha256Hex(content),
          message,
          authorId: actor.userId,
          via: actor.via,
          clientName: actor.clientName ?? null,
          // Keeps the sitting's start, so it ends ten minutes in however long the typing goes on.
          ...(sitting ? { createdAt: sitting.createdAt } : {}),
        }),
        ...ftsStatements(updated),
        // One sitting is one line in the activity log, written by its first save.
        ...(sitting
          ? []
          : [
              db.insert(activity).values(
                activityRow(actor, opts.activityAction ?? 'edit', {
                  nodeId: existing.id,
                  spaceId: p.spaceId,
                  path: p.path,
                  details: { version, message, ...opts.activityDetails },
                }),
              ),
            ]),
      ])
    } catch (err) {
      const fresh = await getLive(actor, p.spaceId, p.path)
      if (fresh && fresh.version !== existing.version) throw versionConflict(actor, fresh, existing.version)
      throw err
    }
    indexInBackground(updated)
    publishChange(actor, { spaceId: p.spaceId, path: p.path, action: opts.activityAction ?? 'edit' })
    return { node: nodeInfo(actor, updated), changed: true, created: false }
  }

  if (opts.baseVersion) {
    throw notFound(`"${fullPath}"`, 'It may have been moved or deleted. Omit baseVersion to create it.')
  }
  const parentId = await ensureFolder(actor, p.spaceId, parentOf(p.path))
  const id = newId('n')
  const name = baseName(p.path)
  const row: NodeRow = {
    id,
    workspaceId: actor.workspaceId,
    spaceId: p.spaceId,
    parentId,
    name,
    path: p.path,
    kind: 'doc',
    mimeType: textMimeFor(name) ?? 'text/plain',
    size: bytes,
    content,
    r2Key: null,
    version: 1,
    description: opts.description || null,
    notes: null,
    chunkCount: 0,
    textStatus: null,
    textError: null,
    textChars: null,
    accessUsers: p.spaceId === TEAM ? (opts.accessUsers ?? null) : null,
    trashAccess: null,
    createdBy: actor.userId,
    updatedBy: actor.userId,
    createdAt: new Date(),
    updatedAt: new Date(),
    readCount: 0,
    readerCount: 0,
    readAt: null,
    readBy: null,
    flowReadCount: 0,
    flowReadAt: null,
    deletedAt: null,
    deletedBy: null,
  }
  try {
    await batch([
      db.insert(node).values(row),
      db.insert(nodeVersion).values({
        id: newId('v'),
        nodeId: id,
        workspaceId: actor.workspaceId,
        version: 1,
        content,
        size: bytes,
        hash: await sha256Hex(content),
        message: message ?? 'Created',
        authorId: actor.userId,
        via: actor.via,
        clientName: actor.clientName ?? null,
      }),
      ...ftsStatements(row),
      db.insert(activity).values(
        activityRow(actor, opts.activityAction ?? 'create', {
          nodeId: id,
          spaceId: p.spaceId,
          path: p.path,
          details: { version: 1, message, ...opts.activityDetails },
        }),
      ),
    ])
  } catch (err) {
    if (await getLive(actor, p.spaceId, p.path)) {
      throw new AppError('conflict', `${fullPath} was just created by someone else.`, {
        hint: 'Read it, then edit it.',
      })
    }
    throw err
  }
  indexInBackground(row)
  publishChange(actor, { spaceId: p.spaceId, path: p.path, action: opts.activityAction ?? 'create' })
  return { node: nodeInfo(actor, row), changed: true, created: true }
}

export type Edit = { oldText: string; newText: string; replaceAll?: boolean }

export function applyEdits(content: string, edits: Edit[]) {
  let out = content
  edits.forEach((e, i) => {
    if (!e.oldText) throw invalid(`Edit ${i + 1} has an empty oldText.`)
    const count = out.split(e.oldText).length - 1
    if (count === 0) {
      throw invalid(
        `Edit ${i + 1}: oldText was not found in the current version.`,
        'Read the file again and copy oldText exactly, including whitespace and line breaks.',
      )
    }
    if (count > 1 && !e.replaceAll) {
      throw invalid(
        `Edit ${i + 1}: oldText appears ${count} times.`,
        'Include more surrounding text so it matches once, or set replaceAll: true.',
      )
    }
    out = e.replaceAll ? out.split(e.oldText).join(e.newText) : out.replace(e.oldText, () => e.newText)
  })
  return out
}

export async function edit(
  actor: Actor,
  fullPath: string,
  edits: Edit[],
  opts: { message?: string; baseVersion?: number } = {},
) {
  const { node: n } = await requireNode(actor, fullPath)
  assertWritable(actor, n.spaceId)
  if (n.kind !== 'doc') throw invalid(`${fullPath} is not a text doc.`)
  if (opts.baseVersion !== undefined && opts.baseVersion !== n.version) throw versionConflict(actor, n, opts.baseVersion)
  const next = applyEdits(n.content ?? '', edits)
  return write(actor, fullPath, next, { message: opts.message, baseVersion: n.version })
}

export async function append(actor: Actor, fullPath: string, text: string, opts: { message?: string } = {}) {
  const r = await resolve(actor, fullPath)
  if (!r.node) return write(actor, fullPath, text, { message: opts.message })
  if (r.node.kind !== 'doc') throw invalid(`${fullPath} is not a text doc.`)
  const cur = r.node.content ?? ''
  const sep = !cur || cur.endsWith('\n') ? '' : '\n'
  return write(actor, fullPath, cur + sep + text, { message: opts.message, baseVersion: r.node.version })
}

export async function mkdir(actor: Actor, fullPath: string, opts: { accessUsers?: string[] | null; createOnly?: boolean; notes?: string | null } = {}) {
  const p = parsePath(actor, fullPath)
  assertWritable(actor, p.spaceId)
  await assertCanSee(actor, p.spaceId, p.path)
  const existed = await getLive(actor, p.spaceId, p.path)
  if (existed && existed.kind !== 'folder') throw invalid(`${fullPath} is a file.`)
  await ensureFolder(actor, p.spaceId, p.path, opts)
  const n = await getLive(actor, p.spaceId, p.path)
  if (!existed && n) {
    await getDb().insert(activity).values(activityRow(actor, 'mkdir', { nodeId: n.id, spaceId: p.spaceId, path: p.path }))
    publishChange(actor, { spaceId: p.spaceId, path: p.path, action: 'mkdir' })
  }
  return { node: n ? nodeInfo(actor, n) : null, created: !existed }
}

export async function upload(
  actor: Actor,
  fullPath: string,
  data: ArrayBuffer,
  opts: {
    mimeType?: string
    message?: string
    description?: string
    baseVersion?: number
    accessUsers?: string[] | null
    createOnly?: boolean
    /** Keep it as a stored file even when it's text, so it isn't an editable doc (or a running artifact). */
    asFile?: boolean
  } = {},
) {
  const p = parsePath(actor, fullPath)
  if (p.path === '/') throw invalid('Give a file path, not a space root.')
  assertWritable(actor, p.spaceId)
  await assertCanSee(actor, p.spaceId, p.path)
  const name = baseName(p.path)
  const mime = opts.mimeType || mimeFor(name)
  if (!opts.asFile && isTextMime(mime) && data.byteLength <= MAX_DOC_BYTES && textMimeFor(name)) {
    return write(actor, fullPath, new TextDecoder().decode(data), opts)
  }
  if (data.byteLength > MAX_FILE_BYTES) throw new AppError('too_large', 'Files are capped at 95 MB.')
  const db = getDb()
  const env = getEnv()
  const existing = await getLive(actor, p.spaceId, p.path)
  if (existing && existing.kind !== 'file') {
    throw invalid(`${fullPath} already exists as a ${existing.kind}.`, 'Upload to a different path.')
  }
  if (existing && opts.createOnly) throw new AppError('conflict', `${fullPath} already exists.`)
  if (existing && opts.baseVersion !== undefined && opts.baseVersion !== existing.version) {
    throw versionConflict(actor, existing, opts.baseVersion)
  }
  const id = existing?.id ?? newId('n')
  const version = (existing?.version ?? 0) + 1
  const r2Key = `ws/${actor.workspaceId}/n/${id}/v${version}`
  const hash = await sha256Hex(data)
  await env.FILES.put(r2Key, data, { httpMetadata: { contentType: mime } })
  const message = opts.message?.slice(0, 500) || (existing ? null : 'Uploaded')
  const now = new Date()
  const description = opts.description !== undefined ? opts.description || null : (existing?.description ?? null)
  // PDFs, Word files and similar get their text extracted after the upload (see services/extract).
  const textStatus = isParseable(name) ? ('pending' as const) : null
  let row: NodeRow
  if (existing) {
    row = { ...existing, mimeType: mime, size: data.byteLength, r2Key, version, description, updatedBy: actor.userId, updatedAt: now, textStatus, textError: null, textChars: null }
  } else {
    const parentId = await ensureFolder(actor, p.spaceId, parentOf(p.path))
    row = {
      id,
      workspaceId: actor.workspaceId,
      spaceId: p.spaceId,
      parentId,
      name,
      path: p.path,
      kind: 'file',
      mimeType: mime,
      size: data.byteLength,
      content: null,
      r2Key,
      version,
      description,
      notes: null,
      chunkCount: 0,
      textStatus,
      textError: null,
      textChars: null,
      accessUsers: p.spaceId === TEAM ? (opts.accessUsers ?? null) : null,
      trashAccess: null,
      createdBy: actor.userId,
      updatedBy: actor.userId,
      createdAt: now,
      updatedAt: now,
      readCount: 0,
      readerCount: 0,
      readAt: null,
      readBy: null,
      flowReadCount: 0,
      flowReadAt: null,
      deletedAt: null,
      deletedBy: null,
    }
  }
  await batch([
    existing
      ? db
          .update(node)
          .set({ mimeType: mime, size: data.byteLength, r2Key, version, description, updatedBy: actor.userId, updatedAt: now, textStatus, textError: null, textChars: null })
          .where(and(eq(node.id, id), eq(node.version, existing.version)))
      : db.insert(node).values(row),
    db.insert(nodeVersion).values({
      id: newId('v'),
      nodeId: id,
      workspaceId: actor.workspaceId,
      version,
      r2Key,
      size: data.byteLength,
      hash,
      message,
      authorId: actor.userId,
      via: actor.via,
      clientName: actor.clientName ?? null,
    }),
    ...ftsStatements(row),
    db.insert(activity).values(
      activityRow(actor, existing ? 'upload_version' : 'upload', {
        nodeId: id,
        spaceId: p.spaceId,
        path: p.path,
        details: { version, size: data.byteLength, mimeType: mime },
      }),
    ),
  ])
  indexInBackground(row)
  if (textStatus) background(queueExtraction({ nodeId: id, version }))
  publishChange(actor, { spaceId: p.spaceId, path: p.path, action: existing ? 'upload_version' : 'upload' })
  return { node: nodeInfo(actor, row), changed: true, created: !existing }
}

export const DATABASE_MIME = 'application/vnd.sqlite3'
const DATABASE_EXT = /\.(db|sqlite|sqlite3)$/i

/** Database entries end in .db, so people and agents can tell them from docs in a listing. */
export function databasePath(fullPath: string) {
  const p = fullPath.trim().replace(/\/+$/, '')
  return DATABASE_EXT.test(p) ? p : `${p}.db`
}

/**
 * Add a database entry to a space. This only makes the node: the rows live in
 * the entry's storage object, which the databases service fills.
 */
export async function createDatabaseNode(
  actor: Actor,
  fullPath: string,
  opts: { id?: string; description?: string; accessUsers?: string[] | null; activityAction?: string; activityDetails?: Record<string, unknown> } = {},
) {
  const p = parsePath(actor, databasePath(fullPath))
  if (p.path === '/') throw invalid('Give the database a path, like /team/customers/customers.db.')
  assertWritable(actor, p.spaceId)
  await assertCanSee(actor, p.spaceId, p.path)
  const shown = displayPath(actor, p.spaceId, p.path)
  const existing = await getLive(actor, p.spaceId, p.path)
  if (existing) {
    throw new AppError('conflict', `${shown} already exists.`, {
      hint: existing.kind === 'database' ? 'Use it as it is (db_schema shows its tables), or pick another path.' : 'Pick another path.',
      data: { kind: existing.kind },
    })
  }
  const parentId = await ensureFolder(actor, p.spaceId, parentOf(p.path))
  const now = new Date()
  const row: NodeRow = {
    id: opts.id ?? newId('n'),
    workspaceId: actor.workspaceId,
    spaceId: p.spaceId,
    parentId,
    name: baseName(p.path),
    path: p.path,
    kind: 'database',
    mimeType: DATABASE_MIME,
    size: 0,
    content: '',
    r2Key: null,
    version: 1,
    description: opts.description?.slice(0, 300) || null,
    notes: null,
    chunkCount: 0,
    textStatus: null,
    textError: null,
    textChars: null,
    accessUsers: p.spaceId === TEAM ? (opts.accessUsers ?? null) : null,
    trashAccess: null,
    createdBy: actor.userId,
    updatedBy: actor.userId,
    createdAt: now,
    updatedAt: now,
    readCount: 0,
    readerCount: 0,
    readAt: null,
    readBy: null,
    flowReadCount: 0,
    flowReadAt: null,
    deletedAt: null,
    deletedBy: null,
  }
  const db = getDb()
  try {
    await batch([
      db.insert(node).values(row),
      ...ftsStatements(row),
      db.insert(activity).values(
        activityRow(actor, opts.activityAction ?? 'db_create', { nodeId: row.id, spaceId: p.spaceId, path: p.path, details: opts.activityDetails }),
      ),
    ])
  } catch (err) {
    if (await getLive(actor, p.spaceId, p.path)) throw new AppError('conflict', `${shown} was just created by someone else.`)
    throw err
  }
  indexInBackground(row)
  publishChange(actor, { spaceId: p.spaceId, path: p.path, action: opts.activityAction ?? 'db_create' })
  return row
}

/** Table names and columns without the row counts, which change on every write. */
const schemaShape = (summary: string | null) => (summary ?? '').replace(/ \(\d[\d,]* rows?\)/g, '')

/**
 * After a database changes: save the new summary of its tables and its size on
 * the entry, refresh search, and log the write. Writes by the same person
 * through the same agent or flow within ten minutes share one activity row, so
 * a flow that updates row by row doesn't flood the log.
 */
export async function recordDatabaseWrite(
  actor: Actor,
  n: NodeRow,
  change: {
    summary: string
    size: number
    statements: number
    changes: number
    preview?: string
    /** No activity row (the caller logged its own, or nothing a person did changed the data). */
    quiet?: boolean
    /** Only bring the saved summary back in line; leave who last changed it and when alone. */
    refreshOnly?: boolean
  },
) {
  const db = getDb()
  const now = new Date()
  const stamp = change.refreshOnly ? {} : { updatedAt: now, updatedBy: actor.userId }
  const updated: NodeRow = { ...n, content: change.summary, size: change.size, ...stamp }
  const stmts: Parameters<typeof batch>[0] = [db.update(node).set({ content: change.summary, size: change.size, ...stamp }).where(eq(node.id, n.id))]
  if (change.summary !== n.content) stmts.push(...ftsStatements(updated))
  if (!change.quiet && !change.refreshOnly) {
    const [last] = await db
      .select({ id: activity.id, details: activity.details, createdAt: activity.createdAt, actorId: activity.actorId, via: activity.via, clientName: activity.clientName })
      .from(activity)
      // Bounded by time so the lookup only walks the last ten minutes of the workspace's activity.
      .where(
        and(
          eq(activity.workspaceId, actor.workspaceId),
          gt(activity.createdAt, new Date(now.getTime() - 10 * 60_000)),
          eq(activity.nodeId, n.id),
          eq(activity.action, 'db_write'),
        ),
      )
      .orderBy(desc(activity.createdAt))
      .limit(1)
    const same = last && last.actorId === actor.userId && last.via === actor.via && (last.clientName ?? null) === (actor.clientName ?? null)
    if (same) {
      const d = (last.details ?? {}) as { statements?: number; changes?: number }
      stmts.push(
        db
          .update(activity)
          .set({
            details: { statements: (d.statements ?? 0) + change.statements, changes: (d.changes ?? 0) + change.changes, last: change.preview ?? null },
            createdAt: now,
          })
          .where(eq(activity.id, last.id)),
      )
    } else {
      stmts.push(
        db.insert(activity).values(
          activityRow(actor, 'db_write', {
            nodeId: n.id,
            spaceId: n.spaceId,
            path: n.path,
            details: { statements: change.statements, changes: change.changes, last: change.preview ?? null },
          }),
        ),
      )
    }
  }
  await batch(stmts)
  // Embeddings only cover the table and column names, so re-embed when those change, not on every row.
  if (schemaShape(change.summary) !== schemaShape(n.content)) indexInBackground(updated)
  publishChange(actor, { spaceId: n.spaceId, path: n.path, action: 'db_write' })
  return updated
}

/** A fresh database at `target` holding everything in `src`. Removes the half-made copy if the rows don't all make it. */
async function copyDatabase(actor: Actor, src: NodeRow, target: string, opts: { accessUsers?: string[] | null }) {
  const from = displayPath(actor, src.spaceId, src.path)
  const row = await createDatabaseNode(actor, target, {
    description: src.description ?? undefined,
    accessUsers: opts.accessUsers,
    activityAction: 'copy',
    activityDetails: { from },
  })
  try {
    const schema = await copyDatabaseData(src.id, row.id)
    const updated = await recordDatabaseWrite(actor, row, { summary: src.content ?? '', size: schema.sizeBytes, statements: 0, changes: 0, quiet: true })
    return nodeInfo(actor, updated)
  } catch (err) {
    await destroyDatabase(row.id).catch(() => {})
    await ftsDelete([row.id])
    await getDb().delete(node).where(eq(node.id, row.id))
    publishChange(actor, { spaceId: row.spaceId, path: row.path, action: 'delete' })
    throw err
  }
}

export async function describe(actor: Actor, fullPath: string, description: string) {
  const { node: n } = await requireNode(actor, fullPath)
  assertWritable(actor, n.spaceId)
  const db = getDb()
  const updated = { ...n, description: description || null }
  const fileText = n.kind === 'file' ? ((await getFileText(n))?.markdown ?? null) : null
  await batch([
    db.update(node).set({ description: updated.description }).where(eq(node.id, n.id)),
    ...ftsStatements(updated, fileText),
    db.insert(activity).values(activityRow(actor, 'describe', { nodeId: n.id, spaceId: n.spaceId, path: n.path })),
  ])
  indexInBackground(updated)
  publishChange(actor, { spaceId: n.spaceId, path: n.path, action: 'describe' })
  return nodeInfo(actor, updated)
}

async function subtree(actor: Actor, n: NodeRow, opts: { deletedAt?: Date } = {}) {
  if (n.kind !== 'folder') return [n]
  const rows = await getDb()
    .select()
    .from(node)
    .where(
      and(
        eq(node.workspaceId, actor.workspaceId),
        eq(node.spaceId, n.spaceId),
        inSubtree(node.path, n.path),
        opts.deletedAt ? eq(node.deletedAt, opts.deletedAt) : isNull(node.deletedAt),
      ),
    )
  return [n, ...rows]
}

export async function move(
  actor: Actor,
  from: string,
  to: string,
  opts: {
    action?: 'move' | 'promote' | 'rename'
    /** Moving from a personal space into /team: restrict it to these people (ids) as it arrives. */
    access?: string[]
  } = {},
) {
  const { node: src } = await requireNode(actor, from)
  assertWritable(actor, src.spaceId)
  const dest = parsePath(actor, to)
  assertWritable(actor, dest.spaceId)
  if (opts.access && (src.spaceId === TEAM || dest.spaceId !== TEAM)) throw invalid('Only something moving into the team space can be restricted on the way.')
  // You stay on any list you set, the same as with access_set.
  const access = opts.access ? [actor.userId, ...opts.access.filter((id) => id !== actor.userId)] : null
  const accessNames = access ? await resolvePeople(actor, []).then(({ members }) => access.map((id) => members.get(id)?.name ?? id)) : null
  if (src.spaceId === TEAM && dest.spaceId !== TEAM && !canDeleteInSpace(actor, TEAM)) {
    throw forbidden(
      'Moving a file out of the team space removes it for everyone, which only admins can do.',
      'Use copy to put a copy in your personal space instead.',
    )
  }
  let destPath = dest.path
  // Check the destination before looking anything up there, so nothing about a hidden folder leaks.
  await assertCanSee(actor, dest.spaceId, destPath)
  const target = await getLive(actor, dest.spaceId, destPath)
  if (to.endsWith('/') || dest.path === '/' || target?.kind === 'folder') {
    destPath = joinPath(dest.path, src.name)
  } else if (target) {
    throw new AppError('conflict', `${to} already exists.`, {
      hint: 'Pick another destination, or move it into a folder by ending the path with "/".',
    })
  }
  if (src.spaceId === dest.spaceId && src.path === destPath) return { node: nodeInfo(actor, src), changed: false }
  if (!opts.action && src.kind === 'folder' && src.spaceId !== TEAM && dest.spaceId === TEAM) {
    // Loaded here because that service imports this file.
    const flowShare = await import('./flow-share')
    if (flowShare.needsWork(await flowShare.planFlowShare(actor, src, destPath))) {
      throw invalid(`${from} is a flow that uses private paths, which a team flow can't reach.`, 'Use promote. It shares what the flow uses along with it and updates the paths.')
    }
  }
  await assertCanSee(actor, dest.spaceId, destPath)
  if (await getLive(actor, dest.spaceId, destPath)) {
    throw new AppError('conflict', `${displayPath(actor, dest.spaceId, destPath)} already exists.`)
  }
  if (src.kind === 'folder' && src.spaceId === dest.spaceId && destPath.startsWith(src.path + '/')) {
    throw invalid("You can't move a folder into itself.")
  }
  const nodes = await subtree(actor, src)
  if (nodes.length > 2000) throw invalid('That folder has too many items to move at once (max 2000).')
  const crossSpace = src.spaceId !== dest.spaceId
  // Moving between spaces drops restrictions, so it has to cover only what you can see.
  // Within /team, restrictions travel with the folders they're on.
  if (crossSpace) await assertSeesAll(actor, nodes, 'move it out of /team', displayPath(actor, src.spaceId, src.path))
  const srcAudience = crossSpace ? await audienceFor(actor.workspaceId, src.spaceId, src.path) : null
  // Leaving this path behind: stamp activity and earlier-trashed items that relied on it.
  const protect = src.spaceId === TEAM ? await protectStatements(actor, src.path, nodes) : null
  const parentId = await ensureFolder(actor, dest.spaceId, parentOf(destPath))
  const db = getDb()
  const newName = baseName(destPath)
  const now = new Date()
  const action = opts.action ?? (crossSpace && dest.spaceId === TEAM ? 'promote' : 'move')
  await batch([
    ...(protect?.stmts ?? []),
    db
      .update(node)
      .set({ spaceId: dest.spaceId, path: destPath, name: newName, parentId, updatedAt: now, updatedBy: actor.userId, ...(access ? { accessUsers: access } : {}) })
      .where(eq(node.id, src.id)),
    ...(src.kind === 'folder'
      ? [
          raw(
            // length(?) counts characters the way substr does (JS .length counts UTF-16 units).
            `UPDATE node SET path = ? || substr(path, length(?) + 1), drive_id = ?
             WHERE workspace_id = ? AND drive_id = ? AND path >= ? AND path < ? AND deleted_at IS NULL`,
            destPath,
            src.path,
            dest.spaceId,
            actor.workspaceId,
            src.spaceId,
            ...subtreeBounds(src.path),
          ),
        ]
      : []),
    // Restrictions only mean something in the team space.
    ...(dest.spaceId !== TEAM
      ? [
          raw(
            `UPDATE node SET access_users = NULL
             WHERE workspace_id = ? AND drive_id = ? AND (id = ? OR (path >= ? AND path < ?)) AND deleted_at IS NULL AND access_users IS NOT NULL`,
            actor.workspaceId,
            dest.spaceId,
            src.id,
            ...subtreeBounds(destPath),
          ),
        ]
      : []),
    db.insert(activity).values(
      activityRow(actor, action, {
        nodeId: src.id,
        spaceId: dest.spaceId,
        path: destPath,
        details: { from: displayPath(actor, src.spaceId, src.path), to: displayPath(actor, dest.spaceId, destPath), ...(accessNames ? { people: accessNames } : {}) },
      }),
    ),
  ])
  const moved = nodes.map((n) => ({
    ...n,
    spaceId: dest.spaceId,
    path: n.id === src.id ? destPath : destPath + n.path.slice(src.path.length),
    name: n.id === src.id ? newName : n.name,
  }))
  await ftsReindex(moved)
  if (crossSpace) background(Promise.all(moved.filter((n) => n.kind !== 'folder').slice(0, 200).map((n) => vectorIndex(n))))
  const [fresh] = await db.select().from(node).where(eq(node.id, src.id))
  forgetAccess(actor)
  publishChange(actor, { spaceId: dest.spaceId, path: destPath, action })
  if (crossSpace) publishChange(actor, { spaceId: src.spaceId, path: src.path, action, audience: srcAudience })
  return { node: nodeInfo(actor, fresh!), changed: true, movedCount: nodes.length }
}

export async function copy(actor: Actor, from: string, to: string) {
  const { node: src } = await requireNode(actor, from)
  const dest = parsePath(actor, to)
  assertWritable(actor, dest.spaceId)
  let destPath = dest.path
  await assertCanSee(actor, dest.spaceId, destPath)
  const target = await getLive(actor, dest.spaceId, destPath)
  if (to.endsWith('/') || dest.path === '/' || target?.kind === 'folder') destPath = joinPath(dest.path, src.name)
  else if (target) throw new AppError('conflict', `${to} already exists.`)
  await assertCanSee(actor, dest.spaceId, destPath)
  if (await getLive(actor, dest.spaceId, destPath)) {
    throw new AppError('conflict', `${displayPath(actor, dest.spaceId, destPath)} already exists.`)
  }
  // Copy only what you can see: restricted folders inside stay behind.
  const view = await accessView(actor)
  const nodes = (await subtree(actor, src)).filter((n) => canSee(view, n.spaceId, n.path))
  if (nodes.length > 500) throw invalid('That folder is too big to copy at once (max 500 items).')
  const srcLabel = displayPath(actor, src.spaceId, src.path)
  const env = getEnv()
  // Copies inside /team stay as restricted as the originals: the top item takes on
  // everything restricting it (its own list and any folders above it), the items
  // inside keep their own lists. Each copy is restricted as it's created.
  const accessFor = (n: NodeRow) =>
    dest.spaceId !== TEAM || src.spaceId !== TEAM
      ? null
      : n.id === src.id
        ? effectiveAudience(view, src.path)
        : n.accessUsers
  for (const n of nodes) {
    const rel = n.id === src.id ? '' : n.path.slice(src.path.length)
    const target = displayPath(actor, dest.spaceId, destPath + rel)
    const accessUsers = accessFor(n)
    // Every item is created fresh. If someone else made something at that path
    // meanwhile, stop rather than pour restricted content into it.
    if (n.kind === 'folder') await mkdir(actor, target, { accessUsers, createOnly: true, notes: n.notes })
    else if (n.kind === 'doc') {
      await write(actor, target, n.content ?? '', {
        accessUsers,
        message: `Copied from ${srcLabel}`,
        description: n.description ?? undefined,
        createOnly: true,
        activityAction: 'copy',
        activityDetails: { from: displayPath(actor, n.spaceId, n.path) },
      })
    } else if (n.kind === 'database') {
      await copyDatabase(actor, n, target, { accessUsers })
    } else if (n.r2Key) {
      const obj = await env.FILES.get(n.r2Key)
      if (obj) {
        await upload(actor, target, await obj.arrayBuffer(), {
          accessUsers,
          createOnly: true,
          mimeType: n.mimeType ?? undefined,
          message: `Copied from ${srcLabel}`,
          description: n.description ?? undefined,
        })
      }
    }
  }
  forgetAccess(actor)
  const created = await getLive(actor, dest.spaceId, destPath)
  return { node: created ? nodeInfo(actor, created) : null, copiedCount: nodes.length }
}

export type PromoteResult = {
  node: NodeInfo | null
  promoted: true
  keptPrivateCopy: boolean
  /** Paths that became a new version of an existing team doc, with the version they replaced. */
  updated: { path: string; previousVersion: number; version: number }[]
  /** Paths that didn't exist in the team space before. */
  created: string[]
  /** Private things a flow uses, which moved to the team space with it. */
  alsoShared: { from: string; to: string; kind: string }[]
  /** Private bots a shared flow runs. They stay private, so the team flow can't run them yet. */
  privateBots: string[]
  /** The flow starts on its owner's Slack messages, which the people it is now shared with can read in its runs. */
  slackMessages: boolean
  /** The flow starts on new email in its owner's mailbox, which the people it is now shared with can read in its runs. */
  gmailMail: boolean
}

/**
 * Share private work with the team. Promoting onto a doc that already exists in
 * /team does not fail or duplicate: it becomes the next version of that doc, like
 * a commit, so everyone's agents get the new one by default and the old one stays
 * in history.
 */
export async function promote(
  actor: Actor,
  from: string,
  opts: {
    to?: string
    keepCopy?: boolean
    baseVersion?: number
    message?: string
    /** Share it with only these people (ids, emails or names) instead of the whole workspace. */
    people?: string[]
    /** The private paths a flow uses that the caller agreed to share along with it. */
    alsoShare?: string[]
  } = {},
): Promise<PromoteResult> {
  const { node: src } = await requireNode(actor, from)
  if (src.spaceId === TEAM) throw invalid(`${from} is already in the team space.`, opts.people ? 'Use access_set to change who can see it.' : undefined)
  assertWritable(actor, TEAM)
  const access = opts.people ? (await resolvePeople(actor, opts.people)).ids : undefined
  if (access && opts.keepCopy) throw invalid("A copy can't be restricted while it's promoted.", 'Promote without keepCopy, or promote the copy and then use access_set.')
  const dest = parsePath(actor, opts.to ?? `/team${src.path}`)
  if (dest.spaceId !== TEAM) {
    throw invalid('Promote moves things into the team space, so "to" must start with /team/.')
  }
  let destPath = dest.path
  await assertCanSee(actor, TEAM, destPath)
  let target = destPath === '/' ? undefined : await getLive(actor, TEAM, destPath)
  if (destPath === '/' || (target?.kind === 'folder' && src.kind !== 'folder') || (opts.to ?? '').endsWith('/')) {
    destPath = joinPath(destPath, src.name)
    await assertCanSee(actor, TEAM, destPath)
    target = await getLive(actor, TEAM, destPath)
  }
  const result: PromoteResult = { node: null, promoted: true, keptPrivateCopy: !!opts.keepCopy, updated: [], created: [], alsoShared: [], privateBots: [], slackMessages: false, gmailMail: false }
  const srcLabel = displayPath(actor, src.spaceId, src.path)

  // A team flow can't reach personal spaces, so what a private flow uses there is shared along with it.
  // Loaded here because that service imports this file.
  const flowShare = src.kind === 'folder' ? await import('./flow-share') : null
  const plan = flowShare ? await flowShare.planFlowShare(actor, src, destPath) : null
  if (flowShare && plan?.slackMessages && !access && !opts.keepCopy) throw invalid(flowShare.SLACK_MESSAGES_OPEN.message, flowShare.SLACK_MESSAGES_OPEN.hint)
  if (flowShare && plan?.gmailMail && !access && !opts.keepCopy) throw invalid(flowShare.GMAIL_MAIL_OPEN.message, flowShare.GMAIL_MAIL_OPEN.hint)
  if (flowShare && flowShare.needsWork(plan)) {
    if (plan.blocked.length) throw invalid(plan.blocked.join(' '))
    if (opts.keepCopy) {
      throw invalid(`${srcLabel} uses private paths, which a team flow can't reach, so a private copy can't be kept.`, 'Promote without keepCopy.')
    }
    const agreed = new Set((opts.alsoShare ?? []).map((p) => p.trim().replace(/\/+$/, '')))
    if (plan.items.some((i) => !agreed.has(i.from))) {
      const others = access ? await resolvePeople(actor, []).then(({ members }) => access.filter((id) => id !== actor.userId).map((id) => members.get(id)?.name ?? id)) : null
      const audience = !others ? 'everyone in the workspace' : others.length ? `only you and ${others.join(', ')}` : 'only you'
      throw new AppError(
        'invalid',
        `${srcLabel} uses private things that a team flow can't reach: ${plan.items.map(flowShare.describeItem).join(', ')}. Sharing the flow moves them to the team space too, where ${audience} can see them.`,
        {
          hint: `Tell the user what will become shared and with whom. If they agree, call promote again with alsoShare: ${JSON.stringify(plan.items.map((i) => i.from))}. To keep something private, change the flow so it doesn't use it.`,
          data: { alsoShare: plan.items },
        },
      )
    }
  }
  result.privateBots = plan?.bots ?? []
  result.slackMessages = !!plan?.slackMessages && !opts.keepCopy
  result.gmailMail = !!plan?.gmailMail && !opts.keepCopy
  // Runs once the flow's own move is known to be possible, so a refused promote shares nothing.
  const shareNeeds = async () => {
    if (!flowShare || !flowShare.needsWork(plan)) return
    await flowShare.repointFlows(actor, plan)
    for (const i of plan.items) await move(actor, i.from, i.to, { action: 'promote', access })
    result.alsoShared = plan.items.map(({ from, to, kind }) => ({ from, to, kind }))
  }

  // Nothing there yet: move (keeps the private history) or copy.
  if (!target) {
    const to = displayPath(actor, TEAM, destPath)
    if (opts.keepCopy) {
      const r = await copy(actor, from, to)
      result.node = r.node
    } else {
      await shareNeeds()
      const r = await move(actor, from, to, { action: 'promote', access })
      result.node = r.node
    }
    result.created.push(to)
    return result
  }
  // Merging into what's already there would leave its access as it is.
  if (access) {
    throw new AppError('conflict', `${displayPath(actor, TEAM, destPath)} already exists, so this can't arrive there restricted to certain people.`, {
      hint: 'Pick a team path that is free.',
    })
  }

  if (target.kind === 'folder' && src.kind !== 'folder') throw invalid(`${displayPath(actor, TEAM, destPath)} is a folder.`)
  if (target.kind !== 'folder' && src.kind === 'folder') {
    throw new AppError('conflict', `${displayPath(actor, TEAM, destPath)} is a file, but ${srcLabel} is a folder.`, {
      hint: 'Promote to a different path.',
    })
  }
  if (target.kind !== 'folder' && target.kind !== src.kind) {
    throw new AppError('conflict', `${displayPath(actor, TEAM, destPath)} is a ${target.kind} and ${srcLabel} is a ${src.kind}.`, {
      hint: 'Promote to a different path.',
    })
  }

  await shareNeeds()
  const message = opts.message ?? `Promoted from ${srcLabel}`
  const env = getEnv()

  async function promoteOne(n: NodeRow, teamPath: string, baseVersion?: number) {
    await assertCanSee(actor, TEAM, teamPath)
    const existing = await getLive(actor, TEAM, teamPath)
    const full = displayPath(actor, TEAM, teamPath)
    if (existing && existing.kind !== n.kind) {
      throw new AppError('conflict', `${full} is a ${existing.kind}, so ${displayPath(actor, n.spaceId, n.path)} can't replace it.`)
    }
    if (n.kind === 'doc') {
      const r = await write(actor, full, n.content ?? '', {
        message,
        baseVersion: existing ? (baseVersion ?? existing.version) : undefined,
        description: n.description ?? undefined,
        activityAction: 'promote',
        activityDetails: { from: displayPath(actor, n.spaceId, n.path) },
      })
      if (existing && r.changed) result.updated.push({ path: full, previousVersion: existing.version, version: r.node.version })
      else if (!existing) result.created.push(full)
      return r.node
    }
    if (n.kind === 'database') {
      // Rows can't be merged the way a doc gets a new version, so a database only promotes into an empty spot.
      if (existing) {
        throw new AppError('conflict', `${full} already exists, and databases can't be merged by promoting.`, {
          hint: 'Promote to a different path, or copy the rows across with db_query and db_insert.',
        })
      }
      const made = await copyDatabase(actor, n, full, {})
      result.created.push(full)
      return made
    }
    const obj = n.r2Key ? await env.FILES.get(n.r2Key) : null
    if (!obj) throw notFound(`Stored file for ${displayPath(actor, n.spaceId, n.path)}`)
    const r = await upload(actor, full, await obj.arrayBuffer(), {
      mimeType: n.mimeType ?? undefined,
      message,
      description: n.description ?? undefined,
      baseVersion: existing ? (baseVersion ?? existing.version) : undefined,
    })
    if (existing) result.updated.push({ path: full, previousVersion: existing.version, version: r.node.version })
    else result.created.push(full)
    return r.node
  }

  if (src.kind === 'folder') {
    // Merge the folder: each file becomes a new version (or a new file) in the team folder.
    const all = await subtree(actor, src)
    const nodes = all.filter((n) => n.kind !== 'folder')
    if (nodes.length > 500) throw invalid('That folder is too big to promote at once (max 500 files).')
    for (const n of nodes) await promoteOne(n, destPath + n.path.slice(src.path.length))
    // Folder notes come along where the team folder has none yet. Existing team notes win.
    for (const f of all.filter((n) => n.kind === 'folder' && n.notes)) {
      const teamPath = destPath + f.path.slice(src.path.length)
      const t = await getLive(actor, TEAM, teamPath)
      if (t?.kind === 'folder' && !t.notes) await setFolderNotes(actor, displayPath(actor, TEAM, teamPath), f.notes!)
    }
    const fresh = await getLive(actor, TEAM, destPath)
    result.node = fresh ? nodeInfo(actor, fresh) : null
  } else {
    result.node = await promoteOne(src, destPath, opts.baseVersion)
  }
  if (!opts.keepCopy) await trash(actor, from)
  return result
}

function groupByAudience(ids: string[], audienceOf: (id: string) => string[] | null) {
  const groups = new Map<string, string[]>()
  for (const id of ids) {
    const aud = audienceOf(id)
    if (!aud) continue
    const key = JSON.stringify(aud)
    groups.set(key, [...(groups.get(key) ?? []), id])
  }
  return groups
}

/**
 * Before a team folder or file leaves its place (trash, move, rename), stamp what
 * relied on its path for protection: activity about it and items already in the
 * trash under it. Path rules can't cover those once the path changes. Returns
 * statements to run in the same batch as the change.
 */
async function protectStatements(actor: Actor, root: string, nodes: NodeRow[]) {
  const view = await accessView(actor)
  const audienceOf = (path: string) => effectiveAudience(view, path)
  const nodeStamps = new Map(nodes.map((x) => [x.id, audienceOf(x.path)]))
  const touches = view.all.some((r) => under(r.path, root) || under(root, r.path))
  if (!touches) return { stmts: [], audienceOf, nodeStamps }
  const db = getDb()
  const stmts = []

  // Items trashed earlier from inside this folder.
  const trashed = await db
    .select({ id: node.id, path: node.path, trashAccess: node.trashAccess })
    .from(node)
    .where(
      and(
        eq(node.workspaceId, actor.workspaceId),
        eq(node.spaceId, TEAM),
        isNotNull(node.deletedAt),
        or(eq(node.path, root), inSubtree(node.path, root)),
      ),
    )
  for (const t of trashed) {
    const next = narrowAudience(t.trashAccess, audienceOf(t.path))
    if (!sameAudience(next, t.trashAccess)) stmts.push(db.update(node).set({ trashAccess: next }).where(eq(node.id, t.id)))
  }

  // Activity about these items, or at paths under this folder.
  const pick = { id: activity.id, nodeId: activity.nodeId, path: activity.path, audience: activity.audience }
  const rows = new Map<string, { id: string; nodeId: string | null; path: string | null; audience: string[] | null }>()
  const base = eq(activity.workspaceId, actor.workspaceId)
  for (const r of await db
    .select(pick)
    .from(activity)
    .where(and(base, eq(activity.spaceId, TEAM), or(eq(activity.path, root), inSubtree(activity.path, root))))) {
    rows.set(r.id, r)
  }
  const ids = [...nodeStamps.keys()]
  for (let i = 0; i < ids.length; i += 90) {
    for (const r of await db.select(pick).from(activity).where(and(base, inArray(activity.nodeId, ids.slice(i, i + 90))))) {
      rows.set(r.id, r)
    }
  }
  const stampOf = (r: { nodeId: string | null; path: string | null }) =>
    r.nodeId && nodeStamps.has(r.nodeId) ? nodeStamps.get(r.nodeId)! : r.path && under(r.path, root) ? audienceOf(r.path) : null
  const changes = new Map<string, string[]>()
  for (const r of rows.values()) {
    const next = narrowAudience(r.audience, stampOf(r))
    if (next && !sameAudience(next, r.audience)) changes.set(r.id, next)
  }
  for (const [key, group] of groupByAudience([...changes.keys()], (id) => changes.get(id)!)) {
    for (let i = 0; i < group.length; i += 90) {
      stmts.push(db.update(activity).set({ audience: JSON.parse(key) }).where(inArray(activity.id, group.slice(i, i + 90))))
    }
  }
  return { stmts, audienceOf, nodeStamps }
}

export async function trash(actor: Actor, fullPath: string) {
  const { node: n } = await requireNode(actor, fullPath)
  const askAdmin = 'Ask an admin to delete it, or move it into an /team/archive folder instead.'
  if (!canTrash(actor, n)) {
    if (n.spaceId !== TEAM || actor.role === 'viewer') throw forbidden('Your role is read-only, so you cannot delete files.')
    throw forbidden('In the team space you can delete only what you created. Someone else created this.', askAdmin)
  }
  const nodes = await subtree(actor, n)
  await assertSeesAll(actor, nodes, 'delete it', displayPath(actor, n.spaceId, n.path))
  // A member's own folder can hold other people's work, which is not theirs to delete.
  if (!canDeleteInSpace(actor, n.spaceId) && nodes.some((x) => x.createdBy !== actor.userId)) {
    throw forbidden('This folder holds things other people created, so only an admin can delete it whole.', askAdmin)
  }
  // Stamp who could see each item, so it stays protected in the trash whatever
  // happens to the restricted folder above it later.
  const team = n.spaceId === TEAM
  const protect = team ? await protectStatements(actor, n.path, nodes) : null
  const audienceOf = (path: string) => protect?.audienceOf(path) ?? null
  const stamps = protect?.nodeStamps ?? new Map<string, string[] | null>()
  const now = new Date()
  const db = getDb()
  const ids = nodes.map((x) => x.id)
  const stmts = []
  for (let i = 0; i < ids.length; i += 90) {
    stmts.push(db.update(node).set({ deletedAt: now, deletedBy: actor.userId }).where(inArray(node.id, ids.slice(i, i + 90))))
  }
  for (const [key, group] of groupByAudience(ids, (id) => stamps.get(id) ?? null)) {
    for (let i = 0; i < group.length; i += 90) {
      stmts.push(db.update(node).set({ trashAccess: JSON.parse(key) }).where(inArray(node.id, group.slice(i, i + 90))))
    }
  }
  await batch([
    ...stmts,
    ...(protect?.stmts ?? []),
    db.insert(activity).values(
      activityRow(actor, 'delete', {
        nodeId: n.id,
        spaceId: n.spaceId,
        path: n.path,
        details: { items: nodes.length },
        audience: audienceOf(n.path),
      }),
    ),
  ])
  await ftsDelete(ids)
  background(vectorDelete(nodes))
  forgetAccess(actor)
  publishChange(actor, { spaceId: n.spaceId, path: n.path, action: 'delete', audience: audienceOf(n.path) })
  return { deleted: displayPath(actor, n.spaceId, n.path), items: nodes.length, trashId: n.id }
}

export async function listTrash(actor: Actor) {
  const spaces = [TEAM, actor.userId]
  const rows = await getDb()
    .select({ n: node, deletedByName: user.name })
    .from(node)
    .leftJoin(user, eq(user.id, node.deletedBy))
    .where(and(eq(node.workspaceId, actor.workspaceId), inArray(node.spaceId, spaces), isNotNull(node.deletedAt)))
    .orderBy(desc(node.deletedAt))
    .limit(1000)
  const byId = new Map(rows.map((r) => [r.n.id, r.n]))
  const view = await accessView(actor)
  return rows
    .filter((r) => canSeeTrashed(view, r.n))
    .filter((r) => {
      const parent = r.n.parentId ? byId.get(r.n.parentId) : undefined
      return !parent || parent.deletedAt?.getTime() !== r.n.deletedAt?.getTime()
    })
    .slice(0, 200)
    .map((r) => ({
      ...nodeInfo(actor, r.n),
      // Already in the trash.
      canDelete: false,
      deletedAt: r.n.deletedAt!.getTime(),
      deletedBy: r.deletedByName ?? r.n.deletedBy,
      canRestore: canWriteSpace(actor, r.n.spaceId),
      canPurge: canDeleteInSpace(actor, r.n.spaceId),
    }))
}

export async function restoreFromTrash(actor: Actor, id: string, opts: { to?: string } = {}) {
  const n = await getNodeById(actor, id, { includeDeleted: true })
  if (!n.deletedAt) throw invalid('That item is not in the trash.')
  assertWritable(actor, n.spaceId)
  let spaceId = n.spaceId
  let path = n.path
  if (opts.to) {
    const p = parsePath(actor, opts.to)
    if (p.spaceId !== n.spaceId) throw invalid('Restore into the same space, then move it.')
    path = p.path
  }
  await assertCanSee(actor, spaceId, path)
  if (await getLive(actor, spaceId, path)) {
    throw new AppError('conflict', `Something already exists at ${displayPath(actor, spaceId, path)}.`, {
      hint: 'Pass "to" with a different path to restore it there.',
    })
  }
  const nodes = await subtree(actor, n, { deletedAt: n.deletedAt })
  await assertSeesAll(actor, nodes, 'restore it', displayPath(actor, n.spaceId, n.path))
  const parentId = await ensureFolder(actor, spaceId, parentOf(path))
  const db = getDb()
  const ids = nodes.map((x) => x.id)
  const stmts = []
  for (let i = 0; i < ids.length; i += 90) {
    stmts.push(
      db.update(node).set({ deletedAt: null, deletedBy: null, trashAccess: null }).where(inArray(node.id, ids.slice(i, i + 90))),
    )
  }
  // Each item comes back at least as restricted as when it was deleted. Walk from
  // the top down, counting restrictions put back along the way, and wherever the
  // live folders above wouldn't keep the stamped audience, restrict the item itself.
  // An admin can open things up later.
  const view = await accessView(actor)
  const restored = (x: NodeRow) => (x.id === n.id ? path : path + x.path.slice(n.path.length))
  const added: Restriction[] = []
  const restrict = new Map<string, string[]>()
  if (spaceId === TEAM) {
    for (const x of [...nodes].sort((a, b) => a.path.length - b.path.length)) {
      const at = restored(x)
      const own = x.accessUsers ?? null
      const there = effectiveAudience({ all: [...view.all, ...added], members: view.members }, at)
      // Compare people, not raw lists: a list whose people all left stands for the admins.
      const needed = narrowAudience(own ? resolveList(view, own) : null, x.trashAccess ?? null)
      const keeps = !needed || (!!there && there.every((id) => needed.includes(id)))
      const next = keeps ? own : needed
      if (next && !sameAudience(next, own)) restrict.set(x.id, next)
      if (next) added.push({ nodeId: x.id, path: at, userIds: next, people: [] })
    }
  }
  await batch([
    ...stmts,
    db
      .update(node)
      .set({ parentId, path, name: baseName(path) })
      .where(eq(node.id, n.id)),
    ...[...restrict].map(([id, users]) => db.update(node).set({ accessUsers: users }).where(eq(node.id, id))),
    ...(path !== n.path && n.kind === 'folder'
      ? [
          ...ids
            .filter((x) => x !== n.id)
            .map((x) => raw('UPDATE node SET path = ? || substr(path, length(?) + 1) WHERE id = ?', path, n.path, x)),
        ]
      : []),
    db.insert(activity).values(activityRow(actor, 'restore', { nodeId: n.id, spaceId, path })),
  ])
  const all: NodeRow[] = []
  for (let i = 0; i < ids.length; i += 90) {
    all.push(...(await db.select().from(node).where(inArray(node.id, ids.slice(i, i + 90)))))
  }
  await ftsReindex(all)
  background(Promise.all(all.filter((x) => x.kind !== 'folder').slice(0, 200).map((x) => vectorIndex(x))))
  forgetAccess(actor)
  publishChange(actor, { spaceId, path, action: 'restore' })
  return { restored: displayPath(actor, spaceId, path), items: nodes.length }
}

export async function purge(actor: Actor, id: string) {
  const n = await getNodeById(actor, id, { includeDeleted: true })
  if (!n.deletedAt) throw invalid('Only items in the trash can be permanently deleted. Delete it first.')
  if (!canDeleteInSpace(actor, n.spaceId)) throw forbidden('Only admins can permanently delete team files.')
  const nodes = await subtree(actor, n, { deletedAt: n.deletedAt })
  await assertSeesAll(actor, nodes, 'permanently delete it', displayPath(actor, n.spaceId, n.path))
  const ids = nodes.map((x) => x.id)
  const db = getDb()
  const keys = new Set<string>()
  for (let i = 0; i < ids.length; i += 90) {
    const vs = await db
      .select({ r2Key: nodeVersion.r2Key })
      .from(nodeVersion)
      .where(and(inArray(nodeVersion.nodeId, ids.slice(i, i + 90)), isNotNull(nodeVersion.r2Key)))
    vs.forEach((v) => v.r2Key && keys.add(v.r2Key))
  }
  nodes.forEach((x) => x.r2Key && keys.add(x.r2Key))
  const env = getEnv()
  const keyList = [...keys]
  for (let i = 0; i < keyList.length; i += 1000) await env.FILES.delete(keyList.slice(i, i + 1000))
  // A database's rows live in its own storage object; wipe that too.
  for (const x of nodes) if (x.kind === 'database') await destroyDatabase(x.id)
  for (let i = 0; i < ids.length; i += 90) await db.delete(node).where(inArray(node.id, ids.slice(i, i + 90)))
  const audience = n.spaceId === TEAM ? (n.trashAccess ?? null) : null
  await db.insert(activity).values(
    activityRow(actor, 'purge', { spaceId: n.spaceId, path: n.path, details: { items: nodes.length }, audience }),
  )
  // The live rules may no longer cover this path, so use the stamp from when it was deleted.
  publishChange(actor, { spaceId: n.spaceId, path: n.path, action: 'purge', ...(audience ? { audience } : {}) })
  return { purged: displayPath(actor, n.spaceId, n.path), items: nodes.length }
}

export async function history(actor: Actor, fullPath: string, opts: { limit?: number } = {}) {
  const { node: n } = await requireNode(actor, fullPath)
  const rows = await getDb()
    .select({
      version: nodeVersion.version,
      message: nodeVersion.message,
      size: nodeVersion.size,
      via: nodeVersion.via,
      clientName: nodeVersion.clientName,
      createdAt: nodeVersion.createdAt,
      authorId: nodeVersion.authorId,
      authorName: user.name,
      authorEmail: user.email,
      authorImage: user.image,
    })
    .from(nodeVersion)
    .leftJoin(user, eq(user.id, nodeVersion.authorId))
    .where(eq(nodeVersion.nodeId, n.id))
    .orderBy(desc(nodeVersion.version))
    .limit(Math.min(opts.limit ?? 50, 500))
  return {
    node: nodeInfo(actor, n),
    versions: rows.map((r) => ({ ...r, createdAt: r.createdAt.getTime(), current: r.version === n.version })),
    readers: await readersOf(n.id),
  }
}

async function versionContent(n: NodeRow, version: number) {
  if (version === n.version) return { content: n.content ?? '', r2Key: n.r2Key }
  const [v] = await getDb()
    .select()
    .from(nodeVersion)
    .where(and(eq(nodeVersion.nodeId, n.id), eq(nodeVersion.version, version)))
    .limit(1)
  if (!v) throw notFound(`Version ${version}`, `This file is at version ${n.version}. Use history to see which versions are kept, since a run of autosaves is kept as one.`)
  return { content: v.content ?? '', r2Key: v.r2Key }
}

export async function diff(actor: Actor, fullPath: string, from: number, to?: number) {
  const { node: n } = await requireNode(actor, fullPath)
  if (n.kind !== 'doc') throw invalid('Diffs only work on text docs.')
  const toV = to ?? n.version
  const [a, b] = await Promise.all([versionContent(n, from), versionContent(n, toV)])
  const label = displayPath(actor, n.spaceId, n.path)
  return {
    path: label,
    from,
    to: toV,
    patch: createTwoFilesPatch(`${label}@v${from}`, `${label}@v${toV}`, a.content, b.content, '', '', { context: 3 }),
  }
}

export async function restoreVersion(actor: Actor, fullPath: string, version: number, opts: { message?: string } = {}) {
  const { node: n } = await requireNode(actor, fullPath)
  assertWritable(actor, n.spaceId)
  if (n.kind === 'database') throw invalid('Databases have no versions to restore.', 'Change the data with db_exec.')
  if (version === n.version) return { node: nodeInfo(actor, n), changed: false }
  const v = await versionContent(n, version)
  if (n.kind === 'doc') {
    return write(actor, fullPath, v.content, {
      message: opts.message ?? `Restored version ${version}`,
      baseVersion: n.version,
      activityAction: 'restore_version',
      activityDetails: { restoredFrom: version },
    })
  }
  if (!v.r2Key) throw invalid('That version has no stored file.')
  const obj = await getEnv().FILES.get(v.r2Key)
  if (!obj) throw notFound('Stored file for that version')
  return upload(actor, fullPath, await obj.arrayBuffer(), {
    mimeType: n.mimeType ?? undefined,
    message: opts.message ?? `Restored version ${version}`,
    baseVersion: n.version,
  })
}

/**
 * Docs, files and databases ordered by when they were last edited (default),
 * last read, or by how many reads they have.
 */
export async function recent(
  actor: Actor,
  opts: { limit?: number; space?: 'team' | 'me' | 'all'; sort?: 'edited' | 'read' | 'most_read' } = {},
) {
  const spaces = opts.space === 'team' ? [TEAM] : opts.space === 'me' ? [actor.userId] : [TEAM, actor.userId]
  const sort = opts.sort ?? 'edited'
  const editor = aliasedTable(user, 'editor')
  const reader = aliasedTable(user, 'reader')
  const conds = [
    eq(node.workspaceId, actor.workspaceId),
    inArray(node.spaceId, spaces),
    isNull(node.deletedAt),
    or(eq(node.kind, 'doc'), eq(node.kind, 'file'), eq(node.kind, 'database')),
  ]
  if (sort !== 'edited') conds.push(sql`${node.readAt} is not null`)
  const rows = await getDb()
    .select({ n: node, updatedByName: editor.name, readByName: reader.name })
    .from(node)
    .leftJoin(editor, eq(editor.id, node.updatedBy))
    .leftJoin(reader, eq(reader.id, node.readBy))
    .where(and(...conds))
    .orderBy(
      ...(sort === 'read' ? [desc(node.readAt)] : sort === 'most_read' ? [desc(node.readCount), desc(node.readAt)] : [desc(node.updatedAt)]),
    )
    .limit(Math.min(opts.limit ?? 20, 100) * 3)
  const view = await accessView(actor)
  return rows
    .filter((r) => canSee(view, r.n.spaceId, r.n.path))
    .slice(0, Math.min(opts.limit ?? 20, 100))
    .map((r) => ({ ...nodeInfo(actor, r.n), updatedByName: r.updatedByName, readByName: r.readByName }))
}

export async function findByName(actor: Actor, spaceId: string, pattern: string) {
  return getDb()
    .select()
    .from(node)
    .where(
      and(
        eq(node.workspaceId, actor.workspaceId),
        eq(node.spaceId, spaceId),
        isNull(node.deletedAt),
        like(node.path, pattern),
      ),
    )
    .orderBy(asc(node.path))
    .limit(500)
}

export async function spaceStats(actor: Actor) {
  const rows = await getDb()
    .select({ spaceId: node.spaceId, kind: node.kind, count: sql<number>`count(*)`, bytes: sql<number>`sum(size)` })
    .from(node)
    .where(and(eq(node.workspaceId, actor.workspaceId), inArray(node.spaceId, [TEAM, actor.userId]), isNull(node.deletedAt)))
    .groupBy(node.spaceId, node.kind)
  const empty = () => ({ docs: 0, files: 0, databases: 0, folders: 0, bytes: 0 })
  const out = { team: empty(), me: empty() }
  for (const r of rows) {
    const d = r.spaceId === TEAM ? out.team : out.me
    if (r.kind === 'doc') d.docs = r.count
    else if (r.kind === 'file') d.files = r.count
    else if (r.kind === 'database') d.databases = r.count
    else d.folders = r.count
    d.bytes += r.bytes ?? 0
  }
  return out
}

/** Who can see a team file or folder, and whether that comes from a folder above it. */
export async function getAccess(actor: Actor, fullPath: string) {
  const r = await resolve(actor, fullPath)
  if (r.p.spaceId !== TEAM) {
    throw invalid('Only team space items have access settings. Your /me space is already private to you.')
  }
  if (!r.isRoot && !r.node) throw notFound(`"${fullPath}"`, 'Use list or search to find the right path.')
  return (await accessInfo(actor, TEAM, r.p.path))!
}

/**
 * Restrict a team folder or file to certain people, change who's on the list,
 * or open it back up to everyone (people: null). Any member or admin who can
 * see it can do this, and you stay on any list you set, so you can't lock
 * yourself out.
 */
export async function setAccess(actor: Actor, fullPath: string, people: string[] | null) {
  requireAccessEditor(actor)
  const { node: n } = await requireNode(actor, fullPath)
  if (n.spaceId !== TEAM) {
    throw invalid('Only team space items can be restricted. Your /me space is already private to you.')
  }
  const before = n.accessUsers
  let next: string[] | null = null
  if (people) {
    const { ids } = await resolvePeople(actor, people)
    next = [actor.userId, ...ids.filter((id) => id !== actor.userId)]
  }
  const same = JSON.stringify(before ?? null) === JSON.stringify(next) ||
    (!!before && !!next && before.length === next.length && before.every((id) => next!.includes(id)))
  if (!same) {
    const action = !next ? 'unrestrict' : before ? 'access_change' : 'restrict'
    // Whoever could see it before the change hears about it, as well as whoever can see it now.
    const hadAccess = await audienceFor(actor.workspaceId, TEAM, n.path)
    const { members } = await resolvePeople(actor, [])
    const nameOf = (id: string) => members.get(id)?.name ?? id
    await batch([
      getDb().update(node).set({ accessUsers: next }).where(eq(node.id, n.id)),
      // Upload links into it were made for a different audience. Turn them off.
      ...(next
        ? [
            getDb()
              .update(uploadLink)
              .set({ revokedAt: new Date() })
              .where(
                and(
                  eq(uploadLink.workspaceId, actor.workspaceId),
                  eq(uploadLink.spaceId, TEAM),
                  isNull(uploadLink.revokedAt),
                  or(eq(uploadLink.path, n.path), inSubtree(uploadLink.path, n.path)),
                ),
              ),
          ]
        : []),
      getDb().insert(activity).values(
        activityRow(actor, action, {
          nodeId: n.id,
          spaceId: n.spaceId,
          path: n.path,
          details: next ? { people: next.map(nameOf) } : {},
        }),
      ),
    ])
    forgetAccess(actor)
    publishChange(actor, { spaceId: n.spaceId, path: n.path, action, alsoTo: hadAccess ?? 'everyone' })
  }
  return { ...(await accessInfo(actor, TEAM, n.path))!, changed: !same }
}
