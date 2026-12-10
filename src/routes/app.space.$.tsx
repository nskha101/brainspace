import { Link, createFileRoute, useNavigate, useRouter } from '@tanstack/react-router'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import {
  AppWindow,
  ArrowUpFromLine,
  Code2,
  Copy,
  Database,
  Loader2,
  Download,
  FilePlus,
  FileText,
  FolderInput,
  FolderPlus,
  History,
  MoreHorizontal,
  NotebookPen,
  PenLine,
  Trash2,
  Upload,
  X,
} from 'lucide-react'
import {
  copyFn,
  dbCreateFn,
  describeFn,
  diffFn,
  folderNotesFn,
  extractTextFn,
  historyFn,
  markReadFn,
  mkdirFn,
  moveFn,
  promoteFn,
  resolvePathFn,
  restoreVersionFn,
  trashFn,
  writeFn,
} from '../lib/api'
import { hasDirtyDoc, setDirtyDoc } from '../lib/live'
import { FileTable, type BulkAction, type FileEntry, type RowAction } from '../components/FileTable'
import { MAX_UPLOAD_FILES, collectFromDrop, collectFromInput, uploadItems, type UploadItem } from '../lib/upload'
import { MarkdownEditor, PlainEditor, joinFrontmatter, splitFrontmatter } from '../components/Editor'
import { ConfirmDialog, PathDialog, TextDialog } from '../components/FileDialogs'
import { ShareButton, ShareDialog, whoSees } from '../components/Share'
import { RouteError, isStaleBuildError } from '../components/RouteError'
import { DatabaseView, type DbSearch } from '../components/DatabaseView'
import { ArtifactView } from '../components/ArtifactView'
import { htmlTitle, isArtifactHtml } from '../lib/artifact-frame'
import { HtmlPreview, MAX_HTML_PREVIEW_BYTES } from '../components/HtmlPreview'
import { AccessLine, NodeStats, PathCrumbs } from '../components/PathHeader'
import { Avatar, Badge, Button, Empty, Menu, MenuItem, Modal, Textarea, ViaMark } from '../components/ui'
import { bytes, cn, errMessage, spaceHref, tabTitle, timeAgo } from '../lib/utils'

/** `v` picks a doc version. The rest is what a database page is showing (see DatabaseView). */
type Search = { v?: number } & DbSearch

const text = (x: unknown) => (typeof x === 'string' && x ? x : typeof x === 'number' ? String(x) : undefined)

export const Route = createFileRoute('/app/space/$')({
  validateSearch: (s: Record<string, unknown>): Search => ({
    ...(s.v ? { v: Number(s.v) } : {}),
    ...(text(s.t) ? { t: text(s.t) } : {}),
    ...(text(s.q) ? { q: text(s.q) } : {}),
    ...(text(s.s) ? { s: text(s.s) } : {}),
    ...(s.d === true || s.d === 'true' ? { d: true } : {}),
    ...(Number(s.p) > 1 ? { p: Math.floor(Number(s.p)) } : {}),
    ...(s.tab === 'columns' || s.tab === 'sql' ? { tab: s.tab } : {}),
  }),
  // `tab` only changes what's shown, so it's left out: switching tabs doesn't refetch.
  loaderDeps: ({ search }) => ({ v: search.v, t: search.t, q: search.q, s: search.s, d: search.d, p: search.p }),
  // Never refetch the open doc out from under unsaved edits (live updates, focus, etc).
  shouldReload: () => !hasDirtyDoc(),
  loader: async ({ params, deps }) => {
    const path = '/' + (params._splat ?? '').replace(/^\/+/, '')
    return resolvePathFn({
      data: { path: path === '/' ? '/team' : path, version: deps.v, db: { table: deps.t, search: deps.q, sort: deps.s, desc: deps.d, page: deps.p } },
    })
  },
  head: ({ params, loaderData }) => tabTitle(tabName('/' + (params._splat ?? ''), loaderData)),
  component: SpacePage,
  errorComponent: (props) =>
    isStaleBuildError(props.error) ? (
      <RouteError {...props} />
    ) : (
      <div className="p-10">
        <Empty title="Couldn't open this">{(props.error as Error).message}</Empty>
      </div>
    ),
})

type Loaded = Awaited<ReturnType<typeof resolvePathFn>>

/** What the browser tab calls a path: an artifact's own title, else the name the page shows, else the space. */
function tabName(path: string, data?: Loaded) {
  if (data?.type === 'file' && 'content' in data.file && data.file.mimeType === 'text/html' && isArtifactHtml(data.file.content)) {
    const title = htmlTitle(data.file.content)
    if (title) return title
  }
  const parts = path.split('/').filter(Boolean)
  if (parts.length > 1) return parts[parts.length - 1]
  return parts[0] === 'me' ? 'Personal space' : 'Team space'
}
type FolderData = Extract<Loaded, { type: 'folder' }>
type FileData = Extract<Loaded, { type: 'file' }>
type Entry = FolderData['entries'][number]

function useRefresh() {
  const router = useRouter()
  return () => router.invalidate()
}

async function attempt<T>(fn: () => Promise<T>, ok?: string) {
  try {
    const r = await fn()
    if (ok) toast.success(ok)
    return r
  } catch (e) {
    toast.error(errMessage(e))
    throw e
  }
}

function SpacePage() {
  const data = Route.useLoaderData()
  if (data.type === 'folder') return <FolderView data={data} />
  if (data.type === 'database') return <DatabasePage key={data.db.node.id} data={data} />
  if (data.type === 'missing') return <MissingView path={data.path} canWrite={data.role !== 'viewer'} />
  // Keyed by the file alone: a doc saves itself as you type, and a new version must not rebuild the editor.
  return <FileView key={data.file.id} data={data} />
}

/** Count one read when a doc, file or database page opens (not when its link is preloaded). */
function useMarkRead(id: string, path: string) {
  useEffect(() => {
    markReadFn({ data: { path } }).catch(() => {})
  }, [id])
}

function DatabasePage({ data }: { data: Extract<Loaded, { type: 'database' }> }) {
  const search = Route.useSearch()
  const navigate = useNavigate()
  useMarkRead(data.db.node.id, data.db.node.path)
  return (
    <DatabaseView
      data={data}
      search={search}
      setSearch={(patch, replace) => navigate({ to: '.', search: ((prev: Search) => ({ ...prev, ...patch })) as never, replace })}
    />
  )
}

function MissingView({ path, canWrite }: { path: string; canWrite: boolean }) {
  const refresh = useRefresh()
  return (
    <div className="mx-auto max-w-4xl px-6 py-10 lg:px-10">
      <PathCrumbs path={path} />
      <div className="mt-8">
        <Empty
          title="Nothing here yet"
          action={
            canWrite && (
              <Button
                variant="primary"
                onClick={() => attempt(() => writeFn({ data: { path, content: `# ${path.split('/').pop()?.replace(/\.md$/, '')}\n\n`, message: 'Created' } })).then(refresh)}
              >
                Create this doc
              </Button>
            )
          }
        >
          It may have been moved or deleted. Check Trash or search for it.
        </Empty>
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Folder

function FolderView({ data }: { data: FolderData }) {
  const refresh = useRefresh()
  const navigate = useNavigate()
  const folderPath = data.folder.path
  const canWrite = data.role !== 'viewer'
  const isTeam = folderPath.startsWith('/team')
  const canShare = data.role !== 'viewer'
  const [dialog, setDialog] = useState<null | { kind: 'doc' | 'folder' | 'database' | 'rename' | 'move' | 'copy' | 'delete' | 'describe' | 'share'; entry?: Entry }>(null)
  const [folderAccess, setFolderAccess] = useState(false)
  const [notesOpen, setNotesOpen] = useState(false)
  const isRoot = folderPath === '/team' || folderPath === '/me'
  // Notes on this folder itself; the list also carries notes from the folders above it.
  const ownNotes = data.notes.find((n) => n.path === folderPath)?.notes ?? ''
  const inherited = data.notes.filter((n) => n.path !== folderPath)
  const [dragging, setDragging] = useState(false)
  const [upload, setUpload] = useState<{ done: number; total: number } | null>(null)
  const [bulk, setBulk] = useState<{ kind: BulkAction; entries: FileEntry[] } | null>(null)
  const entriesById = useMemo(() => new Map(data.entries.map((x) => [x.id, x])), [data.entries])
  const onRowAction = useCallback(
    (kind: RowAction, entry: FileEntry) => setDialog({ kind, entry: entriesById.get(entry.id) }),
    [entriesById],
  )

  async function runBulk(label: string, fn: (e: FileEntry) => Promise<unknown>) {
    const list = bulk?.entries ?? []
    const failed: string[] = []
    for (const e of list) {
      try {
        await fn(e)
      } catch (err) {
        failed.push(`${e.name}: ${errMessage(err)}`)
      }
    }
    const ok = list.length - failed.length
    if (ok) toast.success(`${label} ${ok} item${ok === 1 ? '' : 's'}`)
    if (failed.length) toast.error(failed.slice(0, 3).join(' · ') + (failed.length > 3 ? '…' : ''))
    setBulk(null)
    refresh()
  }
  const asFolder = (p: string) => (p.endsWith('/') ? p : `${p}/`)
  const fileInput = useRef<HTMLInputElement>(null)
  const folderInput = useRef<HTMLInputElement>(null)

  async function runUpload(items: UploadItem[], emptyDirs: string[] = []) {
    if (!items.length && !emptyDirs.length) return
    if (items.length > MAX_UPLOAD_FILES) {
      toast.error(`That's ${items.length} files. Upload at most ${MAX_UPLOAD_FILES} at a time.`)
      return
    }
    setUpload({ done: 0, total: items.length })
    for (const dir of emptyDirs) await mkdirFn({ data: { path: `${folderPath}/${dir}` } }).catch(() => {})
    const { failed } = await uploadItems(folderPath, items, (done) => setUpload({ done, total: items.length }))
    setUpload(null)
    const ok = items.length - failed.length
    const folders = new Set(items.filter((i) => i.relPath.includes('/')).map((i) => i.relPath.split('/')[0]))
    if (ok) {
      toast.success(
        folders.size === 1 && items.every((i) => i.relPath.includes('/'))
          ? `Uploaded ${[...folders][0]} (${ok} file${ok === 1 ? '' : 's'})`
          : `Uploaded ${ok} file${ok === 1 ? '' : 's'}`,
      )
    }
    if (failed.length) {
      toast.error(`${failed.length} failed: ${failed.slice(0, 3).map((f) => `${f.path} (${f.message})`).join(', ')}${failed.length > 3 ? '…' : ''}`)
    }
    refresh()
  }

  const e = dialog?.entry
  return (
    <div
      className="mx-auto max-w-5xl px-6 py-8 lg:px-10"
      onDragOver={(ev) => {
        if (!canWrite) return
        ev.preventDefault()
        setDragging(true)
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={async (ev) => {
        ev.preventDefault()
        setDragging(false)
        if (!canWrite) return
        const { items, emptyDirs } = await collectFromDrop(ev.dataTransfer)
        runUpload(items, emptyDirs)
      }}
    >
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <PathCrumbs path={folderPath} />
          <p className="mt-1.5 text-sm text-ink-2">
            {folderPath === '/team'
              ? 'Shared with everyone in the workspace.'
              : folderPath === '/me'
                ? 'Your personal space. Only you and your agents can see it.'
                : `${data.entries.length} item${data.entries.length === 1 ? '' : 's'}`}
          </p>
          <AccessLine access={data.access} path={folderPath} userId={data.userId} onManage={canShare ? () => setFolderAccess(true) : undefined} />
        </div>
        {canWrite && (
          <div className="flex flex-wrap justify-end gap-2">
            {!isRoot && <ShareButton who={whoSees(folderPath, data.access)} variant="ghost" onClick={() => setFolderAccess(true)} />}
            {!isRoot && !ownNotes && (
              <Button size="sm" variant="ghost" onClick={() => setNotesOpen(true)} title="Tell agents what this folder holds and how to use it">
                <NotebookPen className="size-3.5" /> Notes for agents
              </Button>
            )}
            <Button size="sm" onClick={() => setDialog({ kind: 'folder' })}>
              <FolderPlus className="size-3.5" /> Folder
            </Button>
            <Button size="sm" onClick={() => setDialog({ kind: 'database' })} title="A table of records that flows and agents keep up to date">
              <Database className="size-3.5" /> Database
            </Button>
            <Menu
              trigger={
                <Button size="sm" loading={!!upload}>
                  <Upload className="size-3.5" /> {upload ? `Uploading ${upload.done} of ${upload.total}` : 'Upload'}
                </Button>
              }
            >
              <MenuItem icon={<FilePlus />} onClick={() => fileInput.current?.click()}>
                Files
              </MenuItem>
              <MenuItem icon={<FolderInput />} onClick={() => folderInput.current?.click()}>
                Folder
              </MenuItem>
            </Menu>
            <Button size="sm" variant="primary" onClick={() => setDialog({ kind: 'doc' })}>
              <FilePlus className="size-3.5" /> New doc
            </Button>
            <input
              ref={fileInput}
              type="file"
              multiple
              hidden
              onChange={(ev) => {
                if (ev.target.files) runUpload(collectFromInput(ev.target.files))
                ev.target.value = ''
              }}
            />
            <input
              ref={folderInput}
              type="file"
              hidden
              {...({ webkitdirectory: '', directory: '' } as Record<string, string>)}
              onChange={(ev) => {
                if (ev.target.files) runUpload(collectFromInput(ev.target.files))
                ev.target.value = ''
              }}
            />
          </div>
        )}
      </div>

      {(ownNotes || inherited.length > 0) && (
        <section className="mt-6 rounded-lg border border-line bg-wash px-4 py-3">
          <div className="flex items-center justify-between gap-3">
            <h2 className="flex items-center gap-1.5 text-[12.5px] font-medium text-ink-2">
              <NotebookPen className="size-3.5" /> Notes for agents
            </h2>
            {canWrite && ownNotes && (
              <Button size="sm" variant="ghost" onClick={() => setNotesOpen(true)}>
                <PenLine className="size-3.5" /> Edit
              </Button>
            )}
          </div>
          {ownNotes && <p className="mt-1.5 whitespace-pre-wrap text-sm text-ink">{ownNotes}</p>}
          {inherited.map((n) => (
            <div key={n.path} className="mt-2 border-t border-line pt-2 text-[13px] text-ink-2">
              <p className="text-ink-3">
                From{' '}
                <Link to={spaceHref(n.path) as never} className="font-mono hover:text-ink hover:underline">
                  {n.path}
                </Link>
              </p>
              <p className="mt-1 line-clamp-4 whitespace-pre-wrap">{n.notes}</p>
            </div>
          ))}
          {!ownNotes && canWrite && !isRoot && (
            <p className="mt-2 text-[12.5px] text-ink-3">Agents working here also follow the notes above. Add notes for this folder to be more specific.</p>
          )}
        </section>
      )}

      <div className={cn('mt-6 rounded-lg transition-shadow', dragging && 'ring-2 ring-brand ring-offset-4 ring-offset-sheet')}>
        <FileTable
          entries={data.entries}
          canWrite={canWrite}
          canShare={canShare}
          onAction={onRowAction}
          onBulk={(kind, entries) => setBulk({ kind, entries })}
          empty={
            <div className="rounded-lg border border-line px-6 py-14 text-center">
              <p className="font-medium">This folder is empty</p>
              <p className="mt-1 text-sm text-ink-2">
                {canWrite ? 'Create a doc, or drop files or whole folders here. Or ask your agent to fill it in.' : 'Nothing has been added yet.'}
              </p>
            </div>
          }
        />
      </div>
      {dragging && <p className="mt-2 text-center text-sm text-brand-ink">Drop files or folders to upload into {folderPath}</p>}

      {canShare && !isRoot && (
        <ShareDialog
          path={folderPath}
          name={folderPath.split('/').pop() ?? folderPath}
          folder
          open={folderAccess}
          onClose={() => setFolderAccess(false)}
          onSaved={async (r) => {
            await refresh()
            if (r.moved) navigate({ to: spaceHref(r.path) as never })
          }}
        />
      )}

      {!isRoot && (
        <TextDialog
          open={notesOpen}
          onClose={() => setNotesOpen(false)}
          title={`Notes for agents on ${folderPath.split('/').pop()}`}
          initial={ownNotes}
          rows={10}
          placeholder={'What this folder holds and how to use it. For example:\n\nOne doc per customer, named after the company. Read overview.md first. Meeting notes go in notes/, newest at the top. Never put contracts here.'}
          hint="Agents get these notes when they list this folder, read anything in it or add something to it, including in subfolders. Up to 4,000 characters. Clear the text to remove them."
          confirm="Save notes"
          onSubmit={async (notes) => {
            await attempt(() => folderNotesFn({ data: { path: folderPath, notes } }), notes ? 'Notes saved' : 'Notes removed')
            refresh()
          }}
        />
      )}

      <PathDialog
        open={dialog?.kind === 'doc'}
        onClose={() => setDialog(null)}
        title="New doc"
        label="Name"
        initial="untitled.md"
        confirm="Create doc"
        hint={`Created in ${folderPath}. Paths without an extension become markdown.`}
        onSubmit={async (name) => {
          const path = `${folderPath}/${name}`
          const title = name.replace(/\.[a-z0-9]+$/i, '').replace(/[-_]/g, ' ')
          await attempt(() => writeFn({ data: { path, content: /\.(md|markdown)$/i.test(name) || !name.includes('.') ? `# ${title[0]?.toUpperCase()}${title.slice(1)}\n\n` : '', message: 'Created', createOnly: true } }))
          await refresh()
          navigate({ to: spaceHref(path) as never })
        }}
      />
      <PathDialog
        open={dialog?.kind === 'folder'}
        onClose={() => setDialog(null)}
        title="New folder"
        label="Name"
        initial=""
        confirm="Create folder"
        onSubmit={async (name) => {
          await attempt(() => mkdirFn({ data: { path: `${folderPath}/${name}` } }))
          refresh()
        }}
      />
      <PathDialog
        open={dialog?.kind === 'database'}
        onClose={() => setDialog(null)}
        title="New database"
        label="Name"
        initial=""
        confirm="Create database"
        hint={
          <>
            Created in {folderPath}, ending in .db. Use a database for records that get added to and updated, like customers or what a flow has already handled. Use a doc for writing.
          </>
        }
        onSubmit={async (name) => {
          const r = await attempt(() => dbCreateFn({ data: { path: `${folderPath}/${name}` } }))
          await refresh()
          navigate({ to: spaceHref(r.path) as never })
        }}
      />
      {bulk && (
        <>
          <PathDialog
            open={bulk.kind === 'move'}
            onClose={() => setBulk(null)}
            title={`Move ${bulk.entries.length} items`}
            label="Destination folder"
            initial={`${folderPath}/`}
            confirm="Move"
            hint="Start with /team/ or /me/. Missing folders are created."
            onSubmit={(to) => runBulk('Moved', (x) => moveFn({ data: { from: x.path, to: asFolder(to) } }))}
          />
          <PathDialog
            open={bulk.kind === 'copy'}
            onClose={() => setBulk(null)}
            title={`Copy ${bulk.entries.length} items`}
            label="Copy into folder"
            initial={isTeam ? '/me/' : `${folderPath}/`}
            confirm="Copy"
            onSubmit={(to) => runBulk('Copied', (x) => copyFn({ data: { from: x.path, to: asFolder(to) } }))}
          />
          <PathDialog
            open={bulk.kind === 'promote'}
            onClose={() => setBulk(null)}
            title={`Promote ${bulk.entries.length} items to the team space`}
            label="Team folder"
            initial={asFolder(folderPath.replace(/^\/me/, '/team'))}
            confirm="Promote"
            hint="Everyone in the workspace will see them. Docs that already exist there get a new version."
            onSubmit={(to) => runBulk('Promoted', (x) => promoteFn({ data: { path: x.path, to: asFolder(to) + x.name } }))}
          />
          <ConfirmDialog
            open={bulk.kind === 'delete'}
            onClose={() => setBulk(null)}
            title={`Delete ${bulk.entries.length} items?`}
            confirm="Move to trash"
            danger
            onConfirm={() => runBulk('Deleted', (x) => trashFn({ data: { path: x.path } }))}
          >
            They go to the trash with their version history. You can restore them from Trash.
          </ConfirmDialog>
        </>
      )}
      {e && (
        <>
          <PathDialog
            open={dialog?.kind === 'rename'}
            onClose={() => setDialog(null)}
            title={`Rename ${e.name}`}
            label="New name"
            initial={e.name}
            confirm="Rename"
            onSubmit={async (name) => {
              await attempt(() => moveFn({ data: { from: e.path, to: `${folderPath}/${name}` } }), 'Renamed')
              refresh()
            }}
          />
          <PathDialog
            open={dialog?.kind === 'move'}
            onClose={() => setDialog(null)}
            title={`Move ${e.name}`}
            label="Destination path"
            initial={e.path}
            confirm="Move"
            hint="Start with /team/ or /me/. End with / to move into a folder."
            onSubmit={async (to) => {
              await attempt(() => moveFn({ data: { from: e.path, to } }), 'Moved')
              refresh()
            }}
          />
          <PathDialog
            open={dialog?.kind === 'copy'}
            onClose={() => setDialog(null)}
            title={`Copy ${e.name}`}
            label="Copy to"
            initial={e.path.startsWith('/team') ? e.path.replace(/^\/team/, '/me') : e.path.replace(/(\.[a-z0-9]+)?$/i, ' copy$1')}
            confirm="Copy"
            onSubmit={async (to) => {
              await attempt(() => copyFn({ data: { from: e.path, to } }), 'Copied')
              refresh()
            }}
          />
          <TextDialog
            open={dialog?.kind === 'describe'}
            onClose={() => setDialog(null)}
            title={`Describe ${e.name}`}
            initial={e.description ?? ''}
            placeholder="What it is and when to use it. Agents read this."
            confirm="Save"
            onSubmit={async (d) => {
              await attempt(() => describeFn({ data: { path: e.path, description: d } }))
              refresh()
            }}
          />
          <ConfirmDialog
            open={dialog?.kind === 'delete'}
            onClose={() => setDialog(null)}
            title={`Delete ${e.name}?`}
            confirm="Move to trash"
            danger
            onConfirm={async () => {
              await attempt(() => trashFn({ data: { path: e.path } }), 'Moved to trash')
              refresh()
            }}
          >
            {e.kind === 'folder' ? 'The folder and everything in it go to the trash.' : e.kind === 'database' ? 'The database and its rows go to the trash.' : 'It goes to the trash.'} You can restore it from Trash.
          </ConfirmDialog>
          {canShare && (
            <ShareDialog path={e.path} name={e.name} folder={e.kind === 'folder'} open={dialog?.kind === 'share'} onClose={() => setDialog(null)} onSaved={refresh} />
          )}
        </>
      )}
    </div>
  )
}

// ---------------------------------------------------------------------------
// File

function FileView({ data }: { data: FileData }) {
  const f = data.file
  useMarkRead(f.id, f.path)
  const refresh = useRefresh()
  const navigate = useNavigate()
  const search = Route.useSearch()
  const historical = 'currentVersion' in f && f.currentVersion !== f.version
  const canWrite = data.role !== 'viewer' && !historical
  const isTeam = f.path.startsWith('/team')
  const canDelete = f.canDelete
  // The history panel, opened at its versions or scrolled to who has read the doc.
  const [showHistory, setShowHistory] = useState<false | 'versions' | 'readers'>(false)
  const [dialog, setDialog] = useState<null | 'rename' | 'move' | 'copy' | 'delete' | 'describe' | 'share'>(null)
  const parent = f.path.slice(0, f.path.lastIndexOf('/'))
  const canShare = data.role !== 'viewer'
  // An .html doc carrying the artifact tag opens as a running page, with its code one click
  // away. Checked on the content shown, so an old version from before the tag opens as code.
  const artifact = f.kind === 'doc' && 'content' in f && f.mimeType === 'text/html' && isArtifactHtml((f as DocFile).content)
  // Any other .html doc is shown as the page it describes, without running it. Its code is one click away too.
  const htmlDoc = !artifact && f.kind === 'doc' && 'content' in f && f.mimeType === 'text/html'
  const [showCode, setShowCode] = useState(false)
  const { me } = Route.useRouteContext() as { me: { user: { name: string } } }
  const width = artifact ? 'max-w-[1400px]' : 'max-w-4xl'
  // A running artifact gets the whole pane beside the sidebar: one slim bar, then the page edge to edge.
  const pageMode = artifact && !showCode
  // Where ArtifactView puts its own buttons (reload, code, full screen), so they share the bar.
  const [toolbar, setToolbar] = useState<HTMLDivElement | null>(null)

  return (
    <div className={cn('flex', pageMode ? 'h-full' : 'min-h-full')}>
      <div className={cn('min-w-0 flex-1', pageMode && 'flex min-h-0 flex-col')}>
        <div className={pageMode ? 'border-b border-line px-4 py-2 lg:px-5' : cn('mx-auto px-6 pt-8 lg:px-10', width)}>
          <div className={cn('flex flex-wrap justify-between', pageMode ? 'items-center gap-3' : 'items-start gap-4')}>
            <div className="min-w-0">
              <PathCrumbs path={f.path} size={pageMode ? 'sm' : 'lg'} />
              {f.description && !pageMode && <p className="mt-1.5 text-sm text-ink-2">{f.description}</p>}
              {!pageMode && !historical && (
                <p className="mt-1.5 flex flex-wrap items-center gap-x-1.5 text-[13px] text-ink-3">
                  <NodeStats node={f} people={data.people} onReads={() => setShowHistory('readers')} />
                </p>
              )}
              <AccessLine access={data.access} path={f.path} userId={data.userId} onManage={canShare ? () => setDialog('share') : undefined} />
            </div>
            <div className="flex items-center gap-1.5">
              {artifact && <div ref={setToolbar} className={cn('flex items-center gap-1.5', showCode && 'hidden')} />}
              {artifact && showCode && (
                <Button size="sm" variant="ghost" onClick={() => setShowCode(false)}>
                  <AppWindow className="size-3.5" /> Page
                </Button>
              )}
              {htmlDoc && (
                <Button size="sm" variant="ghost" onClick={() => setShowCode((c) => !c)}>
                  {showCode ? <AppWindow className="size-3.5" /> : <Code2 className="size-3.5" />}
                  {showCode ? 'Preview' : 'Code'}
                </Button>
              )}
              {canShare && <ShareButton who={whoSees(f.path, data.access)} onClick={() => setDialog('share')} />}
              <Button size="sm" variant={showHistory ? 'primary' : 'secondary'} onClick={() => setShowHistory((s) => (s ? false : 'versions'))}>
                <History className="size-3.5" /> v{f.version}
              </Button>
              <Menu
                trigger={
                  <Button size="sm" variant="ghost" aria-label="More actions">
                    <MoreHorizontal className="size-4" />
                  </Button>
                }
              >
                <MenuItem icon={<Download />} onClick={() => window.open(`/api/files/${f.id}?download${historical ? `&v=${f.version}` : ''}`)}>
                  Download
                </MenuItem>
                {data.role !== 'viewer' && (
                  <>
                    <MenuItem icon={<PenLine />} onClick={() => setDialog('rename')}>
                      Rename
                    </MenuItem>
                    <MenuItem icon={<FolderInput />} onClick={() => setDialog('move')}>
                      Move
                    </MenuItem>
                    <MenuItem icon={<Copy />} onClick={() => setDialog('copy')}>
                      Copy
                    </MenuItem>
                    <MenuItem icon={<FileText />} onClick={() => setDialog('describe')}>
                      Describe
                    </MenuItem>
                    <div className="my-1 h-px bg-line" />
                    <MenuItem icon={<Trash2 />} danger disabled={!canDelete} onClick={() => setDialog('delete')}>
                      {canDelete ? 'Delete' : 'Delete (not yours)'}
                    </MenuItem>
                  </>
                )}
              </Menu>
            </div>
          </div>
          {historical && (
            <div className={cn('flex flex-wrap items-center justify-between gap-3 rounded-lg border border-line bg-paper px-4 py-2.5 text-sm', pageMode ? 'mt-2' : 'mt-5')}>
              <span>
                You're viewing version {f.version}. The current version is {(f as { currentVersion: number }).currentVersion}.
              </span>
              <span className="flex gap-2">
                <Button size="sm" onClick={() => navigate({ to: '.', search: {} as never })}>
                  Back to current
                </Button>
                {data.role !== 'viewer' && (
                  <Button
                    size="sm"
                    variant="primary"
                    onClick={async () => {
                      await attempt(() => restoreVersionFn({ data: { path: f.path, version: f.version } }), `Restored version ${f.version}`)
                      await navigate({ to: '.', search: {} as never })
                      refresh()
                    }}
                  >
                    Restore this version
                  </Button>
                )}
              </span>
            </div>
          )}
        </div>
        <div className={pageMode ? 'flex min-h-0 flex-1 flex-col' : cn('mx-auto px-6 lg:px-10', width)}>
          {artifact ? (
            <>
              <ArtifactView
                path={f.path}
                name={f.name}
                version={f.version}
                html={(f as DocFile).content ?? ''}
                userName={me.user.name}
                showingCode={showCode}
                onToggleCode={() => setShowCode(true)}
                toolbar={toolbar}
              />
              {/* Kept mounted so unsaved edits survive a look at the page. */}
              <div className={cn(!showCode && 'hidden')}>
                <DocBody key={search.v ?? 'current'} file={f as DocFile} canWrite={canWrite} onSaved={refresh} />
              </div>
            </>
          ) : htmlDoc ? (
            <>
              {!showCode && (
                <div className="mt-8 pb-16">
                  <HtmlPreview name={f.name} html={(f as DocFile).content ?? ''} className="rounded-lg border border-line" />
                </div>
              )}
              {/* Kept mounted so unsaved edits survive a look at the page. */}
              <div className={cn(!showCode && 'hidden')}>
                <DocBody key={search.v ?? 'current'} file={f as DocFile} canWrite={canWrite} onSaved={refresh} />
              </div>
            </>
          ) : f.kind === 'doc' && 'content' in f ? (
            <DocBody key={search.v ?? 'current'} file={f as DocFile} canWrite={canWrite} onSaved={refresh} />
          ) : (
            <BinaryBody file={f} canWrite={canWrite} onSaved={refresh} />
          )}
        </div>
      </div>
      {showHistory && <HistoryPanel path={f.path} viewing={f.version} focus={showHistory} onClose={() => setShowHistory(false)} />}

      <PathDialog
        open={dialog === 'rename'}
        onClose={() => setDialog(null)}
        title={`Rename ${f.name}`}
        label="New name"
        initial={f.name}
        confirm="Rename"
        onSubmit={async (name) => {
          const r = await attempt(() => moveFn({ data: { from: f.path, to: `${parent}/${name}` } }), 'Renamed')
          await refresh()
          navigate({ to: spaceHref(r.node.path) as never })
        }}
      />
      <PathDialog
        open={dialog === 'move'}
        onClose={() => setDialog(null)}
        title={`Move ${f.name}`}
        label="Destination path"
        initial={f.path}
        confirm="Move"
        hint="Start with /team/ or /me/. End with / to move into a folder."
        onSubmit={async (to) => {
          const r = await attempt(() => moveFn({ data: { from: f.path, to } }), 'Moved')
          await refresh()
          navigate({ to: spaceHref(r.node.path) as never })
        }}
      />
      <PathDialog
        open={dialog === 'copy'}
        onClose={() => setDialog(null)}
        title={`Copy ${f.name}`}
        label="Copy to"
        initial={isTeam ? f.path.replace(/^\/team/, '/me') : f.path.replace(/(\.[a-z0-9]+)?$/i, ' copy$1')}
        confirm="Copy"
        hint={isTeam ? 'Copying a team doc into /me gives you a private draft.' : undefined}
        onSubmit={async (to) => {
          const r = await attempt(() => copyFn({ data: { from: f.path, to } }), 'Copied')
          await refresh()
          if (r.node) navigate({ to: spaceHref(r.node.path) as never })
        }}
      />
      <TextDialog
        open={dialog === 'describe'}
        onClose={() => setDialog(null)}
        title={`Describe ${f.name}`}
        initial={f.description ?? ''}
        placeholder="What it is and when to use it. Agents read this."
        confirm="Save"
        onSubmit={async (d) => {
          await attempt(() => describeFn({ data: { path: f.path, description: d } }))
          refresh()
        }}
      />
      <ConfirmDialog
        open={dialog === 'delete'}
        onClose={() => setDialog(null)}
        title={`Delete ${f.name}?`}
        confirm="Move to trash"
        danger
        onConfirm={async () => {
          await attempt(() => trashFn({ data: { path: f.path } }), 'Moved to trash')
          await navigate({ to: spaceHref(parent) as never })
          refresh()
        }}
      >
        It goes to the trash with its version history. You can restore it from Trash.
      </ConfirmDialog>
      {canShare && (
        <ShareDialog
          path={f.path}
          name={f.name}
          open={dialog === 'share'}
          onClose={() => setDialog(null)}
          onSaved={async (r) => {
            await refresh()
            if (r.moved) navigate({ to: spaceHref(r.path) as never })
          }}
        />
      )}
    </div>
  )
}

type DocFile = FileData['file'] & { content: string; version: number }

/** How long after the last keystroke a doc saves itself, and how long before a failed save is tried again. */
const AUTOSAVE_MS = 1500
const AUTOSAVE_RETRY_MS = 5000

function DocBody({ file, canWrite, onSaved }: { file: DocFile; canWrite: boolean; onSaved: () => void }) {
  const isMarkdown = (file.mimeType ?? 'text/markdown') === 'text/markdown'
  const split = (content: string) => (isMarkdown ? splitFrontmatter(content) : { frontmatter: null, body: content })
  const [start, setStart] = useState(() => split(file.content ?? ''))
  // Bumped to rebuild the editor around content that came from the server.
  const [epoch, setEpoch] = useState(0)
  const [frontmatter, setFrontmatter] = useState(start.frontmatter)
  const [body, setBody] = useState(start.body)
  const [dirty, setDirty] = useState(false)
  const [saving, setSaving] = useState(false)
  const [failed, setFailed] = useState<string | null>(null)
  const [savedOnce, setSavedOnce] = useState(false)
  const [conflict, setConflict] = useState(false)
  const [conflictOpen, setConflictOpen] = useState(false)

  // The save runs from timers and after this component is gone, so it reads refs, not state.
  const base = useRef({ version: file.version, content: file.content ?? '' })
  const latest = useRef(file.content ?? '')
  const flags = useRef({ saving: false, conflict: false, gone: false })
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const path = file.path
  const onSavedRef = useRef(onSaved)
  onSavedRef.current = onSaved

  const save = useCallback(async () => {
    clearTimeout(timer.current)
    const f = flags.current
    if (!canWrite || f.saving || f.conflict || latest.current === base.current.content) return
    const content = latest.current
    f.saving = true
    setSaving(true)
    try {
      const r = await writeFn({ data: { path, content, baseVersion: base.current.version, autosave: true } })
      base.current = { version: r.node.version, content }
      setFailed(null)
      setSavedOnce(true)
    } catch (e) {
      const msg = errMessage(e)
      if (/version/i.test(msg) && /not \d/.test(msg)) {
        f.conflict = true
        setConflict(true)
        setConflictOpen(true)
      } else setFailed(msg)
      // Nothing on screen can say so once the page has moved on.
      if (f.gone) toast.error(`Your last changes to ${path} weren't saved. ${msg}`)
    } finally {
      f.saving = false
      setSaving(false)
    }
    const still = latest.current !== base.current.content
    setDirty(still)
    // Bring the header (version, last edited) up to date once everything is in.
    if (!still && !f.gone) onSavedRef.current()
    // Typed during the save, or the save failed: go again.
    if (still && !f.conflict && !f.gone) timer.current = setTimeout(save, latest.current === content ? AUTOSAVE_RETRY_MS : AUTOSAVE_MS)
  }, [canWrite, path])

  function edited(next: { frontmatter: string | null; body: string }) {
    latest.current = isMarkdown ? joinFrontmatter(next.frontmatter, next.body) : next.body
    setDirty(latest.current !== base.current.content)
    clearTimeout(timer.current)
    timer.current = setTimeout(save, AUTOSAVE_MS)
  }

  // Live updates refresh pages on every change. While this doc has edits on
  // their way to the server it's left alone, so a refresh can't wipe them.
  const busy = dirty || saving
  useEffect(() => {
    setDirtyDoc(busy ? path : null)
    return () => setDirtyDoc(null)
  }, [busy, path])

  useEffect(() => {
    if (!busy) return
    const warn = (e: BeforeUnloadEvent) => e.preventDefault()
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [busy])

  // Leaving the page or the tab saves at once instead of waiting out the timer.
  useEffect(() => {
    const f = flags.current
    f.gone = false
    const onHide = () => document.visibilityState === 'hidden' && void save()
    document.addEventListener('visibilitychange', onHide)
    return () => {
      document.removeEventListener('visibilitychange', onHide)
      f.gone = true
      void save()
    }
  }, [save])

  // A version from someone else (often an agent) replaces what's shown, unless
  // there are edits here. Then the next save is refused and says so.
  useEffect(() => {
    if (busy || conflict || file.version <= base.current.version) return
    const content = file.content ?? ''
    const same = content === latest.current
    base.current = { version: file.version, content }
    if (same) return
    latest.current = content
    const next = split(content)
    setStart(next)
    setFrontmatter(next.frontmatter)
    setBody(next.body)
    setEpoch((n) => n + 1)
    // `split` only depends on the doc's type.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [file.version, file.content, busy, conflict])

  const loadLatest = () => {
    clearTimeout(timer.current)
    flags.current.conflict = false
    // Drop the edits here, so the effect above takes the server's version.
    latest.current = base.current.content
    base.current = { ...base.current, version: 0 }
    setConflict(false)
    setConflictOpen(false)
    setFailed(null)
    setDirty(false)
    onSaved()
  }

  return (
    <div>
      {frontmatter !== null && (
        <div className="mt-6 rounded-lg border border-line bg-paper/60">
          <div className="border-b border-line px-3 py-1.5 text-[12px] text-ink-3">Frontmatter</div>
          <Textarea
            value={frontmatter}
            readOnly={!canWrite}
            spellCheck={false}
            rows={Math.min(8, frontmatter.split('\n').length)}
            onChange={(e) => {
              setFrontmatter(e.target.value)
              edited({ frontmatter: e.target.value, body })
            }}
            className="rounded-none border-0 bg-transparent font-mono text-[12.5px] focus:ring-0"
          />
        </div>
      )}
      {isMarkdown ? (
        <MarkdownEditor
          key={epoch}
          markdown={start.body}
          editable={canWrite}
          onChange={(md) => {
            setBody(md)
            edited({ frontmatter, body: md })
          }}
          onSave={save}
        />
      ) : (
        <PlainEditor
          value={body}
          editable={canWrite}
          onChange={(v) => {
            setBody(v)
            edited({ frontmatter, body: v })
          }}
          onSave={save}
        />
      )}
      {canWrite && (busy || failed || savedOnce) && (
        <div
          role="status"
          className={cn(
            'sticky bottom-4 z-20 mx-auto mb-4 flex w-fit items-center gap-3 rounded-full border bg-sheet px-3.5 py-1.5 text-[12.5px] shadow-[0_10px_30px_-12px_rgba(26,24,32,0.35)]',
            failed || conflict ? 'border-danger/30 text-danger' : 'border-line text-ink-2',
          )}
        >
          {conflict ? (
            <>
              <span>Not saved. Someone else changed this doc.</span>
              <button className="font-medium underline underline-offset-2" onClick={() => setConflictOpen(true)}>
                What now
              </button>
            </>
          ) : failed ? (
            <>
              <span>Not saved. {failed} Your changes are still here.</span>
              <button className="font-medium underline underline-offset-2" onClick={() => void save()}>
                Try now
              </button>
            </>
          ) : busy ? (
            'Saving…'
          ) : (
            'Saved'
          )}
        </div>
      )}
      <Modal
        open={conflictOpen}
        onClose={() => setConflictOpen(false)}
        title="Someone else changed this doc"
        footer={
          <>
            <Button
              onClick={async () => {
                await navigator.clipboard.writeText(latest.current)
                toast.success('Your version is on the clipboard')
              }}
            >
              Copy my version
            </Button>
            <Button variant="primary" onClick={loadLatest}>
              Load latest
            </Button>
          </>
        }
      >
        <p className="text-sm text-ink-2">
          A newer version was saved while you were editing, possibly by an agent, so your last changes weren't saved. Copy
          your version, load the latest, then paste in what you need.
        </p>
      </Modal>
    </div>
  )
}

type ExtractedText = {
  status: 'pending' | 'done' | 'failed'
  error?: string | null
  content?: string
  pages?: number | null
  chars?: number
  range?: { offset: number; limit: number; totalLines: number }
}

function ExtractedTextSection({ path, text, canWrite, onChanged }: { path: string; text: ExtractedText; canWrite: boolean; onChanged: () => void }) {
  const [busy, setBusy] = useState(false)
  async function retry() {
    setBusy(true)
    try {
      await extractTextFn({ data: { path } })
      onChanged()
    } catch (e) {
      toast.error(errMessage(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <section className="mt-10">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-sm font-semibold">Text</h2>
        {text.status === 'done' && text.content && (
          <Button
            size="sm"
            variant="ghost"
            onClick={async () => {
              await navigator.clipboard.writeText(text.content!)
              toast.success('Text copied')
            }}
          >
            <Copy className="size-3.5" /> Copy text
          </Button>
        )}
      </div>
      {text.status === 'pending' && (
        <p className="mt-2 flex items-center gap-2 text-sm text-ink-2">
          <Loader2 className="size-3.5 animate-spin" /> Extracting the text with Context.dev. Agents can read and search it once
          it's done.
        </p>
      )}
      {text.status === 'failed' && (
        <div className="mt-2 flex flex-wrap items-center gap-3 rounded-lg bg-danger-wash px-4 py-3 text-sm text-danger">
          <span className="min-w-0 flex-1">{text.error ?? 'Text extraction failed.'}</span>
          {canWrite && (
            <Button size="sm" onClick={retry} loading={busy}>
              Try again
            </Button>
          )}
        </div>
      )}
      {text.status === 'done' && (
        <>
          <p className="mt-1 text-[13px] text-ink-3">
            Extracted by Context.dev{text.pages ? `, ${text.pages} page${text.pages === 1 ? '' : 's'}` : ''}
            {text.chars ? `, ${text.chars.toLocaleString()} characters` : ''}. Agents read and search this text.
          </p>
          <pre className="mt-3 max-h-[60vh] overflow-auto rounded-lg border border-line bg-paper/60 p-4 font-serif text-[15px] leading-relaxed whitespace-pre-wrap text-ink">
            {/* Page markers are for agents; show people a plain page label. */}
            {text.content?.replace(/<!-- page (\d+) -->/g, 'Page $1')}
          </pre>
          {text.range && text.range.totalLines > text.range.limit && (
            <p className="mt-2 text-[13px] text-ink-3">
              Showing the first {text.range.limit.toLocaleString()} of {text.range.totalLines.toLocaleString()} lines. Agents get
              all of it.
            </p>
          )}
        </>
      )}
    </section>
  )
}

function BinaryBody({ file, canWrite, onSaved }: { file: FileData['file']; canWrite: boolean; onSaved: () => void }) {
  const historical = 'currentVersion' in file && file.currentVersion !== file.version
  const src = `/api/files/${file.id}${historical ? `?v=${file.version}` : ''}`
  const mime = file.mimeType ?? ''
  const input = useRef<HTMLInputElement>(null)
  const [busy, setBusy] = useState(false)

  async function replace(f: File) {
    setBusy(true)
    const fd = new FormData()
    fd.set('file', f)
    fd.set('path', file.path)
    fd.set('message', `Replaced with ${f.name}`)
    const res = await fetch('/api/upload', { method: 'POST', body: fd })
    setBusy(false)
    if (!res.ok) toast.error(((await res.json().catch(() => ({}))) as { message?: string }).message ?? 'Upload failed')
    else {
      toast.success('New version uploaded')
      onSaved()
    }
  }

  return (
    <div className="mt-8 pb-16">
      <div className="grid min-h-72 place-items-center rounded-lg border border-line bg-[repeating-conic-gradient(#f2f0f5_0_25%,#fff_0_50%)] bg-[length:20px_20px] p-6">
        {mime.startsWith('image/') ? (
          <img src={src} alt={file.description ?? file.name} className="max-h-[60vh] max-w-full object-contain" />
        ) : mime === 'application/pdf' ? (
          <iframe src={src} title={file.name} className="h-[70vh] w-full rounded bg-white" />
        ) : mime === 'text/html' && file.size <= MAX_HTML_PREVIEW_BYTES ? (
          <HtmlPreview name={file.name} src={src} />
        ) : mime.startsWith('video/') ? (
          <video src={src} controls className="max-h-[60vh] max-w-full" />
        ) : (
          <div className="text-center">
            <p className="font-medium">{file.name}</p>
            <p className="mt-1 text-sm text-ink-2">No preview for {mime || 'this file type'}.</p>
          </div>
        )}
      </div>
      <div className="mt-4 flex flex-wrap items-center justify-between gap-3 text-sm text-ink-2">
        <span>
          {mime} · {bytes(file.size)} · updated {timeAgo(file.updatedAt)}
        </span>
        <span className="flex gap-2">
          <Button size="sm" onClick={() => window.open(`${src}${src.includes('?') ? '&' : '?'}download`)}>
            <Download className="size-3.5" /> Download
          </Button>
          {canWrite && (
            <>
              <Button size="sm" onClick={() => input.current?.click()} loading={busy}>
                <ArrowUpFromLine className="size-3.5" /> Upload new version
              </Button>
              <input ref={input} type="file" hidden onChange={(e) => e.target.files?.[0] && replace(e.target.files[0])} />
            </>
          )}
        </span>
      </div>
      {'text' in file && file.text && <ExtractedTextSection path={file.path} text={file.text as ExtractedText} canWrite={canWrite} onChanged={onSaved} />}
    </div>
  )
}

// ---------------------------------------------------------------------------
// History

type HistoryData = Awaited<ReturnType<typeof historyFn>>

function HistoryPanel({ path, viewing, focus, onClose }: { path: string; viewing: number; focus: 'versions' | 'readers'; onClose: () => void }) {
  const [data, setData] = useState<HistoryData | null>(null)
  const readersRef = useRef<HTMLElement>(null)
  useEffect(() => {
    // Scroll the panel only; scrollIntoView would move the page behind it too.
    const el = readersRef.current
    if (data && focus === 'readers' && el?.parentElement) el.parentElement.scrollTop = el.offsetTop
  }, [data, focus])
  const [diff, setDiff] = useState<{ from: number; to: number; patch: string } | null>(null)
  const navigate = useNavigate()
  useEffect(() => {
    historyFn({ data: { path } }).then(setData).catch((e) => toast.error(errMessage(e)))
  }, [path, viewing])

  async function showDiff(from: number, to: number) {
    const r = await attempt(() => diffFn({ data: { path, from, to } }))
    setDiff({ from, to, patch: r.patch })
  }

  return (
    <aside className="sticky top-0 hidden h-screen w-80 shrink-0 overflow-y-auto border-l border-line bg-paper md:block">
      <div className="flex items-center justify-between border-b border-line px-4 py-3">
        <h2 className="text-sm font-semibold">History</h2>
        <button onClick={onClose} className="rounded p-1 text-ink-3 hover:bg-wash hover:text-ink" aria-label="Close history">
          <X className="size-4" />
        </button>
      </div>
      {!data ? (
        <p className="p-4 text-sm text-ink-3">Loading…</p>
      ) : (
        <ol className="p-2">
          {data.versions.map((v, i) => (
            <li key={v.version} className={cn('rounded-lg px-3 py-2.5', v.version === viewing ? 'bg-sheet shadow-[0_0_0_1px_var(--color-line)]' : 'hover:bg-wash')}>
              <button
                className="w-full text-left"
                onClick={() => navigate({ to: '.', search: (v.current ? {} : { v: v.version }) as never })}
              >
                <div className="flex items-center gap-2">
                  <span className="font-mono text-[12px] text-ink-3">v{v.version}</span>
                  {v.current && <Badge tone="brand">current</Badge>}
                  <ViaMark via={v.via} client={v.clientName} />
                  <span className="ml-auto text-[12px] text-ink-3">{timeAgo(v.createdAt)}</span>
                </div>
                <div className="mt-1 text-[13.5px] leading-snug text-ink">{v.message || <span className="text-ink-3">No message</span>}</div>
                <div className="mt-1.5 flex items-center gap-1.5 text-[12px] text-ink-2">
                  <Avatar name={v.authorName} image={v.authorImage} size={16} />
                  {v.authorName ?? v.authorEmail}
                </div>
              </button>
              {/* The one before it in the list: a run of autosaves is kept as one version, so numbers can skip. */}
              {data.versions[i + 1] && (
                <button className="mt-1.5 text-[12px] text-brand-ink hover:underline" onClick={() => showDiff(data.versions[i + 1]!.version, v.version)}>
                  What changed
                </button>
              )}
            </li>
          ))}
        </ol>
      )}
      {data && (
        <section ref={readersRef} className="border-t border-line p-2 pb-6">
          <h3 className="px-3 pt-3 pb-1 text-sm font-semibold">Read by</h3>
          {data.readers.people.length === 0 ? (
            <p className="px-3 py-1 text-[13px] text-ink-3">Nobody has read this yet.</p>
          ) : (
            <>
              <p className="px-3 pb-1.5 text-[12px] text-ink-3">Each person counts once every 10 minutes, here or through an agent.</p>
              <ul>
                {data.readers.people.map((r) => (
                  <li key={r.userId} className="flex items-center gap-2 rounded-lg px-3 py-2 text-[13px]">
                    <Avatar name={r.name} image={r.image} size={18} />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-ink">{r.name ?? r.email ?? 'Someone'}</span>
                      <span className="flex items-center gap-1.5 text-[12px] text-ink-3">
                        {r.count} {r.count === 1 ? 'read' : 'reads'}, last {timeAgo(r.lastAt)}
                        <ViaMark via={r.via} client={r.clientName} />
                      </span>
                    </span>
                  </li>
                ))}
              </ul>
            </>
          )}
          {data.readers.flows.length > 0 && (
            <>
              <h3 className="px-3 pt-4 pb-1 text-sm font-semibold">Read by flows</h3>
              <p className="px-3 pb-1.5 text-[12px] text-ink-3">Not counted with people's reads.</p>
              <ul>
                {data.readers.flows.map((r) => (
                  <li key={r.userId} className="rounded-lg px-3 py-2 text-[13px]">
                    <span className="flex items-center gap-1.5">
                      <ViaMark via="flow" client={r.clientName} />
                      <span className="truncate text-[12px] text-ink-3">runs as {r.name ?? r.email ?? 'someone'}</span>
                    </span>
                    <span className="mt-0.5 block text-[12px] text-ink-3">
                      {r.count} {r.count === 1 ? 'read' : 'reads'}, last {timeAgo(r.lastAt)}
                    </span>
                  </li>
                ))}
              </ul>
            </>
          )}
        </section>
      )}
      <Modal open={!!diff} onClose={() => setDiff(null)} title={diff ? `Changes in v${diff.to}` : ''} width={820}>
        {diff && <DiffView patch={diff.patch} />}
      </Modal>
    </aside>
  )
}

function DiffView({ patch }: { patch: string }) {
  const lines = patch.split('\n').slice(4)
  if (!lines.some((l) => l.startsWith('+') || l.startsWith('-'))) return <p className="text-sm text-ink-2">No text changes.</p>
  return (
    <pre className="max-h-[65vh] overflow-auto rounded-md border border-line font-mono text-[12.5px] leading-relaxed">
      {lines.map((l, i) => (
        <div
          key={i}
          className={cn('px-3 whitespace-pre-wrap', l.startsWith('+') && 'diff-line-add', l.startsWith('-') && 'diff-line-del', l.startsWith('@@') && 'bg-wash text-ink-3')}
        >
          {l || ' '}
        </div>
      ))}
    </pre>
  )
}
