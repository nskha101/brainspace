import { sql } from 'drizzle-orm'
import {
  index,
  integer,
  primaryKey,
  real,
  sqliteTable,
  text,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core'
import { user } from './auth-schema'
import type { WebhookVerify } from '../flows/webhook-verify'

const now = sql`(cast(unixepoch('subsecond') * 1000 as integer))`
const ts = (name: string) =>
  integer(name, { mode: 'timestamp_ms' }).notNull().default(now)

export type Role = 'admin' | 'member' | 'viewer'

export type Json = string | number | boolean | null | Json[] | { [key: string]: Json }

export const workspace = sqliteTable('workspace', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  slug: text('slug').notNull().unique(),
  description: text('description'),
  /** People who sign in with a verified email on this domain join automatically. */
  autoJoinDomain: text('auto_join_domain'),
  autoJoinRole: text('auto_join_role').$type<Role>().notNull().default('member'),
  /** Vercel AI Gateway key for flows' ai.* calls, encrypted. */
  aiGatewayKey: text('ai_gateway_key'),
  /** Default model for flows, an AI Gateway id like "google/gemini-4-argon". */
  aiModel: text('ai_model'),
  /**
   * Lifts the caps that count across a workspace: how many bots it has, flow runs going at
   * once and in a month, how often a schedule may run, and a bot's runs per hour. Set by
   * hand in the database. Limits on the size of one call or one run still apply.
   */
  unlimited: integer('unlimited', { mode: 'boolean' }).notNull().default(false),
  createdBy: text('created_by').notNull(),
  createdAt: ts('created_at'),
}, (t) => [index('workspace_auto_join').on(t.autoJoinDomain)])

export const member = sqliteTable(
  'member',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspace.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    role: text('role').$type<Role>().notNull(),
    /** Set when the member finishes or skips the welcome flow for this workspace. */
    onboardedAt: integer('onboarded_at', { mode: 'timestamp_ms' }),
    /** Last time one of this member's agents called the MCP server, and which client it was. */
    agentSeenAt: integer('agent_seen_at', { mode: 'timestamp_ms' }),
    agentClient: text('agent_client'),
    createdAt: ts('created_at'),
  },
  (t) => [
    uniqueIndex('member_ws_user').on(t.workspaceId, t.userId),
    index('member_user').on(t.userId),
  ],
)

export const invitation = sqliteTable(
  'invitation',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspace.id, { onDelete: 'cascade' }),
    email: text('email'),
    role: text('role').$type<Role>().notNull(),
    token: text('token').notNull().unique(),
    invitedBy: text('invited_by').notNull(),
    expiresAt: integer('expires_at', { mode: 'timestamp_ms' }).notNull(),
    acceptedAt: integer('accepted_at', { mode: 'timestamp_ms' }),
    acceptedBy: text('accepted_by'),
    revokedAt: integer('revoked_at', { mode: 'timestamp_ms' }),
    createdAt: ts('created_at'),
  },
  (t) => [index('invitation_ws').on(t.workspaceId)],
)

/**
 * A file or folder. `spaceId` is "team" for the shared space or the owner's
 * user id for their personal space. `path` is the absolute path inside the
 * space, e.g. "/brand/voice.md".
 */
export const node = sqliteTable(
  'node',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspace.id, { onDelete: 'cascade' }),
    spaceId: text('drive_id').notNull(),
    parentId: text('parent_id'),
    name: text('name').notNull(),
    path: text('path').notNull(),
    /** A database's rows live in its own storage object (server/databases); `content` holds a summary of its tables. */
    kind: text('kind').$type<'folder' | 'doc' | 'file' | 'database'>().notNull(),
    mimeType: text('mime_type'),
    size: integer('size').notNull().default(0),
    content: text('content'),
    r2Key: text('r2_key'),
    version: integer('version').notNull().default(0),
    description: text('description'),
    /** Folders only: markdown notes for agents on what the folder holds and how to use it. */
    notes: text('notes'),
    chunkCount: integer('chunk_count').notNull().default(0),
    /** Text extraction for binary files (PDF, Word...): null when not applicable. */
    textStatus: text('text_status').$type<'pending' | 'done' | 'failed'>(),
    textError: text('text_error'),
    textChars: integer('text_chars'),
    /**
     * Team space only. Null means everyone in the workspace can see it. A list
     * of user ids restricts this node and everything under it to those people.
     */
    accessUsers: text('access_users', { mode: 'json' }).$type<string[] | null>(),
    /**
     * Set while in the trash: who could see it when it was deleted (restrictions
     * from folders above included). Null means everyone. Keeps trashed files
     * protected even if the restricted folder is later renamed or purged.
     */
    trashAccess: text('trash_access', { mode: 'json' }).$type<string[] | null>(),
    createdBy: text('created_by').notNull(),
    updatedBy: text('updated_by').notNull(),
    createdAt: ts('created_at'),
    updatedAt: ts('updated_at'),
    /**
     * Reads of a doc, file or database by people, in the app or through their
     * agents (services/reads). One person counts at most once per window, so
     * refreshes and agent retries don't inflate it.
     */
    readCount: integer('read_count').notNull().default(0),
    /** How many different people have read it. */
    readerCount: integer('reader_count').notNull().default(0),
    readAt: integer('read_at', { mode: 'timestamp_ms' }),
    readBy: text('read_by'),
    /** Reads by flows, kept apart so scheduled runs don't pass for people using it. */
    flowReadCount: integer('flow_read_count').notNull().default(0),
    flowReadAt: integer('flow_read_at', { mode: 'timestamp_ms' }),
    deletedAt: integer('deleted_at', { mode: 'timestamp_ms' }),
    deletedBy: text('deleted_by'),
  },
  (t) => [
    uniqueIndex('node_live_path')
      .on(t.workspaceId, t.spaceId, t.path)
      .where(sql`deleted_at is null`),
    index('node_parent').on(t.workspaceId, t.spaceId, t.parentId),
    index('node_updated').on(t.workspaceId, t.updatedAt),
    // Every request looks up the restricted folders. Without this it reads every live file in the space to find a handful.
    index('node_restricted')
      .on(t.workspaceId, t.spaceId)
      .where(sql`access_users is not null and deleted_at is null`),
  ],
)

export const nodeVersion = sqliteTable(
  'node_version',
  {
    id: text('id').primaryKey(),
    nodeId: text('node_id')
      .notNull()
      .references(() => node.id, { onDelete: 'cascade' }),
    workspaceId: text('workspace_id').notNull(),
    version: integer('version').notNull(),
    content: text('content'),
    r2Key: text('r2_key'),
    size: integer('size').notNull().default(0),
    hash: text('hash'),
    message: text('message'),
    authorId: text('author_id').notNull(),
    via: text('via').$type<'web' | 'mcp' | 'flow' | 'bot'>().notNull(),
    clientName: text('client_name'),
    createdAt: ts('created_at'),
  },
  (t) => [uniqueIndex('node_version_unique').on(t.nodeId, t.version)],
)

/**
 * Who has read a node, how often and when last. A person's own reads (app or
 * agent) and the flows that run as them are separate rows. Totals live on the node.
 */
export const nodeRead = sqliteTable(
  'node_read',
  {
    nodeId: text('node_id')
      .notNull()
      .references(() => node.id, { onDelete: 'cascade' }),
    userId: text('user_id').notNull(),
    source: text('source').$type<'person' | 'flow'>().notNull(),
    workspaceId: text('workspace_id').notNull(),
    count: integer('count').notNull().default(1),
    via: text('via').$type<'web' | 'mcp' | 'flow' | 'bot'>().notNull(),
    clientName: text('client_name'),
    firstAt: ts('first_at'),
    lastAt: ts('last_at'),
  },
  (t) => [primaryKey({ columns: [t.nodeId, t.userId, t.source] })],
)

export const activity = sqliteTable(
  'activity',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    actorId: text('actor_id').notNull(),
    via: text('via').$type<'web' | 'mcp' | 'flow' | 'bot'>().notNull(),
    clientName: text('client_name'),
    action: text('action').notNull(),
    nodeId: text('node_id'),
    spaceId: text('drive_id'),
    path: text('path'),
    details: text('details', { mode: 'json' }).$type<Record<string, Json>>(),
    /** Stamped when restricted files go to the trash: only these people may see this row. */
    audience: text('audience', { mode: 'json' }).$type<string[] | null>(),
    createdAt: ts('created_at'),
  },
  (t) => [index('activity_ws_time').on(t.workspaceId, t.createdAt)],
)

export const apiKey = sqliteTable(
  'api_key',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspace.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    prefix: text('prefix').notNull(),
    hash: text('hash').notNull().unique(),
    lastUsedAt: integer('last_used_at', { mode: 'timestamp_ms' }),
    revokedAt: integer('revoked_at', { mode: 'timestamp_ms' }),
    createdAt: ts('created_at'),
  },
  (t) => [index('api_key_user').on(t.userId)],
)

export type ConnectionAuth = 'none' | 'bearer' | 'headers' | 'oauth'

export const connection = sqliteTable(
  'connection',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspace.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    slug: text('slug').notNull(),
    presetId: text('preset_id'),
    type: text('type').$type<'mcp' | 'http' | 'slack' | 'gdrive' | 'gmail'>().notNull(),
    url: text('url').notNull(),
    authType: text('auth_type').$type<ConnectionAuth>().notNull(),
    /** shared: one credential for the whole team. per_user: everyone signs in. */
    credentialMode: text('credential_mode')
      .$type<'shared' | 'per_user'>()
      .notNull()
      .default('shared'),
    /** Encrypted JSON: static OAuth client id/secret for servers without DCR. */
    oauthClient: text('oauth_client'),
    oauthScope: text('oauth_scope'),
    minRole: text('min_role').$type<Role>().notNull().default('viewer'),
    accessMode: text('access_mode')
      .$type<'all' | 'restricted'>()
      .notNull()
      .default('all'),
    exposeTools: integer('expose_tools', { mode: 'boolean' })
      .notNull()
      .default(true),
    /** direct: every tool listed. search: tools found via connection_tools. auto: search above 30 tools. */
    toolMode: text('tool_mode').$type<'auto' | 'direct' | 'search'>().notNull().default('auto'),
    upstreamInstructions: text('upstream_instructions'),
    /** The icon an MCP server names for itself, when it has one. */
    iconUrl: text('icon_url'),
    toolAllowlist: text('tool_allowlist', { mode: 'json' }).$type<
      string[] | null
    >(),
    readOnlyTools: text('read_only_tools', { mode: 'json' }).$type<
      string[] | null
    >(),
    instructions: text('instructions'),
    /**
     * Gmail only: the Pub/Sub topic Gmail announces new mail on, as
     * projects/<project>/topics/<topic>, in the project of the OAuth client.
     * Without it, Gmail triggers check each mailbox every minute instead.
     */
    pushTopic: text('push_topic'),
    toolsCache: text('tools_cache', { mode: 'json' }).$type<CachedTool[]>(),
    toolsCachedAt: integer('tools_cached_at', { mode: 'timestamp_ms' }),
    status: text('status')
      .$type<'active' | 'needs_auth' | 'error'>()
      .notNull()
      .default('needs_auth'),
    statusMessage: text('status_message'),
    createdBy: text('created_by').notNull(),
    createdAt: ts('created_at'),
    updatedAt: ts('updated_at'),
  },
  (t) => [uniqueIndex('connection_slug').on(t.workspaceId, t.slug)],
)

export type CachedTool = {
  name: string
  /** Name agents see: <slug>__<tool>, hashed when too long or colliding. */
  exposedName?: string
  outputSchema?: Record<string, Json>
  title?: string
  description?: string
  inputSchema: Record<string, Json>
  annotations?: Record<string, Json>
}

/** Credentials for a connection. userId is "" for the shared credential. */
export const connectionCredential = sqliteTable(
  'connection_credential',
  {
    connectionId: text('connection_id')
      .notNull()
      .references(() => connection.id, { onDelete: 'cascade' }),
    userId: text('user_id').notNull().default(''),
    /** Encrypted JSON blob (headers, tokens, client info, PKCE verifier). */
    data: text('data').notNull(),
    oauthState: text('oauth_state'),
    updatedAt: ts('updated_at'),
  },
  (t) => [
    primaryKey({ columns: [t.connectionId, t.userId] }),
    index('connection_credential_state').on(t.oauthState),
  ],
)

export const connectionAccess = sqliteTable(
  'connection_access',
  {
    connectionId: text('connection_id')
      .notNull()
      .references(() => connection.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
  },
  (t) => [primaryKey({ columns: [t.connectionId, t.userId] })],
)

/**
 * A short-lived link that lets anyone holding it upload into one folder (or
 * one exact file path) as the member who created it. Agents hand these to
 * people, or use them with curl to send local files without base64.
 */
export const uploadLink = sqliteTable(
  'upload_link',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspace.id, { onDelete: 'cascade' }),
    createdBy: text('created_by')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    tokenHash: text('token_hash').notNull().unique(),
    spaceId: text('drive_id').notNull(),
    /** Folder path (mode "folder") or exact file path (mode "file") inside the space. */
    path: text('path').notNull(),
    mode: text('mode').$type<'folder' | 'file'>().notNull(),
    maxFiles: integer('max_files').notNull(),
    uses: integer('uses').notNull().default(0),
    message: text('message'),
    description: text('description'),
    note: text('note'),
    clientName: text('client_name'),
    uploaded: text('uploaded', { mode: 'json' }).$type<string[]>(),
    /** Who could see the target when the link was made (team space). Null means everyone. */
    audience: text('audience', { mode: 'json' }).$type<string[] | null>(),
    expiresAt: integer('expires_at', { mode: 'timestamp_ms' }).notNull(),
    revokedAt: integer('revoked_at', { mode: 'timestamp_ms' }),
    createdAt: ts('created_at'),
  },
  (t) => [index('upload_link_ws').on(t.workspaceId)],
)

/**
 * Text extracted from a binary file (PDF, Word, slides, sheets) by Context.dev,
 * kept apart from `node` so listings don't load it. Covers the current version.
 */
export const nodeText = sqliteTable('node_text', {
  nodeId: text('node_id')
    .primaryKey()
    .references(() => node.id, { onDelete: 'cascade' }),
  version: integer('version').notNull(),
  /** Markdown, capped for D1. The full text is in R2 at `r2Key` when longer. */
  markdown: text('markdown').notNull(),
  r2Key: text('r2_key'),
  chars: integer('chars').notNull(),
  pages: integer('pages'),
  createdAt: ts('created_at'),
})

export type FlowInputSpec = {
  type: 'string' | 'number' | 'boolean' | 'string[]' | 'number[]' | 'markdown' | 'json'
  description?: string
  required?: boolean
  default?: Json
  enum?: string[]
}
export type FlowOutputSpec = { type: 'markdown' | 'string' | 'json' | 'number' | 'boolean'; description?: string }
export type FlowScope = {
  connections: string[]
  read: string[]
  write: string[]
  network: string[]
  /** Names of secrets the flow may use, e.g. WEATHER_API_KEY. */
  secrets: string[]
  ai: boolean
  /**
   * Flows this flow may run with flows.run(), by name. Not part of the scope
   * hash: a subflow can only touch what the calling flow's own uses allow.
   */
  flows?: string[]
  /** Bots this flow may run with bots.run(), by name. Part of the scope: starting someone's bot is access. */
  bots?: string[]
}
export type FlowManifest = {
  name: string
  description: string
  /** What people see instead of the name, like "Returning signups digest". */
  title?: string
  /** One emoji. */
  icon?: string
  model?: string
  inputs: Record<string, FlowInputSpec>
  outputs: Record<string, FlowOutputSpec>
  uses: FlowScope
}
export type FlowDiagramNode =
  /** `description` comes from the step's options in the code: step.do(name, { description }, fn). */
  | { kind: 'step'; label: string; description?: string; uses?: string[] }
  | { kind: 'sleep'; label: string; duration?: string }
  | { kind: 'approval'; label: string }
  /** `title` and `description` are the called flow's or bot's own. They are looked up when the diagram is read, never stored. */
  | { kind: 'flow'; label: string; title?: string; description?: string }
  | { kind: 'bot'; label: string; title?: string; description?: string }
  | { kind: 'loop'; label: string; body: FlowDiagramNode[] }
  | { kind: 'branch'; label: string; then: FlowDiagramNode[]; else: FlowDiagramNode[] }
  | { kind: 'parallel'; label: string; body: FlowDiagramNode[] }
export type FlowDestination =
  | { to: 'space'; output?: string; path: string; mode?: 'new' | 'version' | 'append' }
  | { to: 'connection'; connection: string; tool: string; args: Record<string, Json> }
  | { to: 'email'; members: string[]; output?: string; subject?: string }
  | { to: 'webhook'; url: string; headers?: Record<string, string> }

/**
 * A flow is a folder in a space with FLOW.md and flow.ts (or flow.js). This
 * table is an index over those files, refreshed whenever they change.
 */
export const flow = sqliteTable(
  'flow',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspace.id, { onDelete: 'cascade' }),
    spaceId: text('drive_id').notNull(),
    folderNodeId: text('folder_node_id').notNull().unique(),
    folderPath: text('folder_path').notNull(),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    manifest: text('manifest', { mode: 'json' }).$type<FlowManifest>(),
    manifestNodeId: text('manifest_node_id'),
    manifestVersion: integer('manifest_version'),
    codeNodeId: text('code_node_id'),
    codeVersion: integer('code_version'),
    /** sha256 of the compiled code. The compiled module is in R2 at flows/compiled/<hash>.js. */
    codeHash: text('code_hash'),
    diagram: text('diagram', { mode: 'json' }).$type<FlowDiagramNode[]>(),
    scopeHash: text('scope_hash'),
    status: text('status').$type<'ok' | 'invalid' | 'missing'>().notNull(),
    error: text('error'),
    updatedAt: ts('updated_at'),
  },
  (t) => [index('flow_ws').on(t.workspaceId, t.spaceId)],
)

/**
 * What starts a Slack trigger. `messages`: every new message the run-as person can
 * see in Slack. `actions`: clicks on buttons with these action_ids, on messages the
 * Brainspace app posted for that person.
 */
export type SlackTriggerOn = { messages?: boolean; actions?: string[] }

/**
 * What starts a Gmail trigger: a new email in the run-as person's mailbox, on
 * the Gmail connection they signed in to. `label`: the label the email has to
 * carry, INBOX by default; with another label, adding it to an older email
 * counts too. `promotions`: also emails Gmail files under Promotions or Social.
 */
export type GmailTriggerOn = { connectionId: string; label: string; labelName?: string; promotions?: boolean }

export const flowTrigger = sqliteTable(
  'flow_trigger',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspace.id, { onDelete: 'cascade' }),
    flowId: text('flow_id')
      .notNull()
      .references(() => flow.id, { onDelete: 'cascade' }),
    kind: text('kind').$type<'manual' | 'schedule' | 'webhook' | 'slack' | 'gmail'>().notNull(),
    name: text('name').notNull(),
    cron: text('cron'),
    timezone: text('timezone'),
    nextRunAt: integer('next_run_at', { mode: 'timestamp_ms' }),
    inputs: text('inputs', { mode: 'json' }).$type<Record<string, Json>>().notNull(),
    deliver: text('deliver', { mode: 'json' }).$type<FlowDestination[]>().notNull(),
    runAsUserId: text('run_as_user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    /** The flow scope this trigger last ran with. A teammate's edit that reaches past their own access pauses it until the run-as person approves. */
    approvedScopeHash: text('approved_scope_hash').notNull(),
    approvedScope: text('approved_scope', { mode: 'json' }).$type<FlowScope>().notNull(),
    enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
    pausedReason: text('paused_reason'),
    webhookTokenHash: text('webhook_token_hash').unique(),
    /** Webhooks only: how to check a request came from the service it is for. Null starts a run for anyone who has the URL. */
    verify: text('verify', { mode: 'json' }).$type<WebhookVerify>(),
    /** Slack triggers only: what in the run-as person's Slack starts a run. */
    slack: text('slack', { mode: 'json' }).$type<SlackTriggerOn>(),
    /** Gmail triggers only: which mailbox, and which new emails start a run. */
    gmail: text('gmail', { mode: 'json' }).$type<GmailTriggerOn>(),
    /**
     * Webhooks only: one run at a time. A request that comes while this trigger's
     * run is going is held in `held` (the latest one wins) and starts one more run
     * when that run ends. For senders that fire in bursts, like Gmail push.
     */
    oneAtATime: integer('one_at_a_time', { mode: 'boolean' }).notNull().default(false),
    held: text('held', { mode: 'json' }).$type<Record<string, Json>>(),
    lastRunId: text('last_run_id'),
    lastStatus: text('last_status'),
    lastRunAt: integer('last_run_at', { mode: 'timestamp_ms' }),
    createdBy: text('created_by').notNull(),
    createdAt: ts('created_at'),
    updatedAt: ts('updated_at'),
  },
  (t) => [index('flow_trigger_flow').on(t.flowId), index('flow_trigger_due').on(t.enabled, t.nextRunAt)],
)

/**
 * A mailbox Gmail triggers listen to, while any trigger on it is on: one
 * sign-in on one Gmail connection. `credentialKey` is the connection
 * credential's key: the person's user id, or "" for a team mailbox that one
 * shared sign-in opens. `historyId` is where the
 * last check got to in Gmail's history of the mailbox. With a push topic on the
 * connection, Gmail announces changes there and the mailbox is checked within
 * seconds (gmail-trigger.ts); otherwise, and as a safety net, on the cron tick.
 */
export const gmailMailbox = sqliteTable(
  'gmail_mailbox',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspace.id, { onDelete: 'cascade' }),
    connectionId: text('connection_id')
      .notNull()
      .references(() => connection.id, { onDelete: 'cascade' }),
    credentialKey: text('credential_key').notNull(),
    /** The mailbox's address, lowercased. Gmail's push names the mailbox by it. */
    email: text('email').notNull(),
    historyId: text('history_id'),
    /** The topic and labels of the Gmail watch in place. No topic: no watch, checked on the cron tick. */
    topic: text('topic'),
    labelIds: text('label_ids', { mode: 'json' }).$type<string[]>(),
    watchExpiresAt: integer('watch_expires_at', { mode: 'timestamp_ms' }),
    watchedAt: integer('watched_at', { mode: 'timestamp_ms' }),
    nextCheckAt: integer('next_check_at', { mode: 'timestamp_ms' }).notNull(),
    /** One check at a time per mailbox. A push during a check sets `again`, and the check goes round once more. */
    leaseUntil: integer('lease_until', { mode: 'timestamp_ms' }),
    again: integer('again', { mode: 'boolean' }).notNull().default(false),
    lastCheckAt: integer('last_check_at', { mode: 'timestamp_ms' }),
    lastPushAt: integer('last_push_at', { mode: 'timestamp_ms' }),
    error: text('error'),
    createdAt: ts('created_at'),
    updatedAt: ts('updated_at'),
  },
  (t) => [uniqueIndex('gmail_mailbox_conn_key').on(t.connectionId, t.credentialKey), index('gmail_mailbox_email').on(t.email), index('gmail_mailbox_due').on(t.nextCheckAt)],
)

export type FlowRunStatus = 'queued' | 'running' | 'waiting' | 'succeeded' | 'failed' | 'cancelled'
export type FlowDelivery = { to: string; target: string; ok: boolean; link?: string; error?: string; preview?: string }
export type FlowApproval = { key: string; title: string; summary?: string; preview?: string; requestedAt: number; timeoutAt?: number }

export const flowRun = sqliteTable(
  'flow_run',
  {
    /** Also the Workflow instance id. */
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspace.id, { onDelete: 'cascade' }),
    flowId: text('flow_id')
      .notNull()
      .references(() => flow.id, { onDelete: 'cascade' }),
    triggerId: text('trigger_id'),
    /** Set when another run started this one with flows.run(). */
    parentRunId: text('parent_run_id'),
    mode: text('mode').$type<'live' | 'test'>().notNull(),
    flowName: text('flow_name').notNull(),
    codeHash: text('code_hash').notNull(),
    codeVersion: integer('code_version'),
    manifestVersion: integer('manifest_version'),
    scope: text('scope', { mode: 'json' }).$type<FlowScope>().notNull(),
    model: text('model'),
    runAsUserId: text('run_as_user_id').notNull(),
    startedBy: text('started_by').notNull(),
    inputs: text('inputs', { mode: 'json' }).$type<Record<string, Json>>().notNull(),
    deliver: text('deliver', { mode: 'json' }).$type<FlowDestination[]>().notNull(),
    status: text('status').$type<FlowRunStatus>().notNull(),
    outputs: text('outputs', { mode: 'json' }).$type<Record<string, Json>>(),
    /** Set when outputs were too big for D1; the full JSON is in R2. */
    outputsKey: text('outputs_key'),
    deliveries: text('deliveries', { mode: 'json' }).$type<FlowDelivery[]>(),
    /** Test runs: writes and deliveries that were captured instead of performed. */
    captured: text('captured', { mode: 'json' }).$type<{ kind: string; target: string; preview: string }[]>(),
    pendingApproval: text('pending_approval', { mode: 'json' }).$type<FlowApproval>(),
    /** Secrets passed for this run only, encrypted. Cleared when the run finishes. */
    runSecrets: text('run_secrets'),
    error: text('error'),
    aiCalls: integer('ai_calls').notNull().default(0),
    aiTokens: integer('ai_tokens').notNull().default(0),
    /** Of `aiTokens`, everything sent to the models, cached or not. Zero on runs from before this was counted. */
    aiInputTokens: integer('ai_input_tokens').notNull().default(0),
    /** Of `aiTokens`, what the models wrote back. */
    aiOutputTokens: integer('ai_output_tokens').notNull().default(0),
    /**
     * What the run's ai.* calls cost in US dollars, at AI Gateway's list price for each call's model.
     * Null when no call could be priced: an older run, or a model the gateway lists no price for.
     * A bot the run started keeps its own cost, on its bot_run.
     */
    aiCost: real('ai_cost'),
    createdAt: ts('created_at'),
    finishedAt: integer('finished_at', { mode: 'timestamp_ms' }),
  },
  (t) => [
    index('flow_run_ws').on(t.workspaceId, t.createdAt),
    index('flow_run_flow').on(t.flowId, t.createdAt),
    index('flow_run_status').on(t.workspaceId, t.status),
    index('flow_run_parent').on(t.parentRunId),
  ],
)

export const flowRunStep = sqliteTable(
  'flow_run_step',
  {
    id: text('id').primaryKey(),
    runId: text('run_id')
      .notNull()
      .references(() => flowRun.id, { onDelete: 'cascade' }),
    seq: integer('seq').notNull(),
    name: text('name').notNull(),
    kind: text('kind').$type<'step' | 'sleep' | 'approval' | 'flow' | 'bot'>().notNull(),
    status: text('status').$type<'running' | 'done' | 'failed' | 'waiting' | 'sleeping'>().notNull(),
    attempt: integer('attempt').notNull().default(1),
    startedAt: integer('started_at', { mode: 'timestamp_ms' }).notNull(),
    finishedAt: integer('finished_at', { mode: 'timestamp_ms' }),
    until: integer('until', { mode: 'timestamp_ms' }),
    error: text('error'),
    preview: text('preview'),
  },
  (t) => [uniqueIndex('flow_run_step_name').on(t.runId, t.name)],
)

export const flowRunLog = sqliteTable(
  'flow_run_log',
  {
    id: text('id').primaryKey(),
    runId: text('run_id')
      .notNull()
      .references(() => flowRun.id, { onDelete: 'cascade' }),
    at: integer('at', { mode: 'timestamp_ms' }).notNull(),
    level: text('level').$type<'info' | 'warn' | 'error'>().notNull(),
    message: text('message').notNull(),
    data: text('data', { mode: 'json' }).$type<Json>(),
    /** Replays re-run code outside steps; the hash keeps a log line from appearing twice. */
    hash: text('hash').notNull(),
  },
  (t) => [uniqueIndex('flow_run_log_hash').on(t.runId, t.hash)],
)

/**
 * API keys for flows. Flow code never sees the value: it uses a placeholder,
 * and Brainspace swaps the real value in on requests to the secret's hosts.
 * `ownerId` is "team" for workspace secrets or a user id for personal ones;
 * a person's own secret wins over a team secret with the same name.
 * A team secret with `accessUsers` set can only be used by runs that act as
 * one of those people (null means any run in the workspace).
 */
export const flowSecret = sqliteTable(
  'flow_secret',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspace.id, { onDelete: 'cascade' }),
    ownerId: text('owner_id').notNull(),
    name: text('name').notNull(),
    value: text('value').notNull(),
    /** Hosts the value may be sent to, e.g. ["api.openweathermap.org"]. */
    hosts: text('hosts', { mode: 'json' }).$type<string[]>().notNull(),
    description: text('description'),
    accessUsers: text('access_users', { mode: 'json' }).$type<string[] | null>(),
    createdBy: text('created_by').notNull(),
    createdAt: ts('created_at'),
    updatedAt: ts('updated_at'),
    lastUsedAt: integer('last_used_at', { mode: 'timestamp_ms' }),
  },
  (t) => [uniqueIndex('flow_secret_name').on(t.workspaceId, t.ownerId, t.name)],
)

// Bots --------------------------------------------------------------------

/** Paths a bot may read and change. Paths are as people write them: /team/..., /me/... */
export type BotPaths = { read: string[]; write: string[] }

/**
 * A Slack channel a bot watches. A new message there that has every phrase in
 * `contains` starts a run, whoever posted it, another app included.
 */
export type SlackWatch = { connectionId: string; channel: string; name: string | null; private: boolean; contains: string[] }
/** owner_id of a workspace bot, which no person owns. */
export const WORKSPACE_BOT_OWNER = 'workspace'
export type BotRunStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled'

/**
 * A bot is an agent that runs on its own schedule: instructions, a model, a
 * set of tools and the part of the brain it may touch. Each one is backed by
 * a Durable Object (the BrainBot agent), named by this row's id, which holds
 * its schedule and its memory. This row is what the app and agents list.
 */
export const bot = sqliteTable(
  'bot',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspace.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    /**
     * workspace: the one bot every workspace has, asked as @Brainspace. It has no owner
     * (owner_id is WORKSPACE_BOT_OWNER): each run acts as the person who asked.
     */
    kind: text('kind').$type<'bot' | 'workspace'>().notNull().default('bot'),
    description: text('description'),
    /** One emoji, shown next to its name. */
    icon: text('icon'),
    /** What the bot does on each run, in plain words. */
    instructions: text('instructions').notNull(),
    /** private: only the owner sees it. team: everyone sees it and its runs. */
    visibility: text('visibility').$type<'private' | 'team'>().notNull(),
    /** For a team bot: the people it is shared with, besides its owner. Null means everyone. */
    accessUsers: text('access_users', { mode: 'json' }).$type<string[] | null>(),
    /** The person every run acts as. A bot never has more access than they do. Not a person for the workspace bot. */
    ownerId: text('owner_id').notNull(),
    /** AI Gateway model id. Null uses the workspace default. */
    model: text('model'),
    /** Null for a bot that only runs when asked. */
    cron: text('cron'),
    timezone: text('timezone').notNull().default('UTC'),
    /** Tool names the bot may call. Null means every bot tool. */
    tools: text('tools', { mode: 'json' }).$type<string[] | null>(),
    /** Connection slugs the bot may call. It has none until some are added, so null is read as none. */
    connections: text('connections', { mode: 'json' }).$type<string[] | null>(),
    paths: text('paths', { mode: 'json' }).$type<BotPaths>().notNull(),
    /** Whether its runs get a Linux sandbox to run commands in. Bots are made with it on (createBot), and their owner can turn it off. */
    shell: integer('shell', { mode: 'boolean' }).notNull().default(false),
    /** Whether that sandbox can reach the internet. Off, its commands work only with what the image holds and the files the bot copies in. */
    shellInternet: integer('shell_internet', { mode: 'boolean' }).notNull().default(true),
    /** Its working folder in the brain, like /team/bots/deal-hunter: what it keeps between runs. Set the first time a run needs it. */
    workDir: text('work_dir'),
    enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
    pausedReason: text('paused_reason'),
    /** Set when the bot can be woken by POST /api/bots/hook/<token>. Only the hash is kept. */
    webhookTokenHash: text('webhook_token_hash'),
    /** Whether people can ask the bot things in Slack, by its handle or as "@Brainspace <name>". */
    slackEnabled: integer('slack_enabled', { mode: 'boolean' }).notNull().default(false),
    /** The Slack connection it answers through, and that connection's Slack workspace. */
    slackConnectionId: text('slack_connection_id'),
    slackTeamId: text('slack_team_id'),
    /** The Slack user group that is the bot's handle (@handle), kept when Slack is turned off so it can come back. */
    slackGroupId: text('slack_group_id'),
    slackHandle: text('slack_handle'),
    /** The Slack channel it watches for messages, if any, and that channel's Slack workspace, which is how an event finds its watchers. */
    slackWatch: text('slack_watch', { mode: 'json' }).$type<SlackWatch | null>(),
    slackWatchTeamId: text('slack_watch_team_id'),
    /** Ids of the bots it may send messages to (message_bot). All have the same owner. It can message none until some are listed, so null is read as none. */
    canMessage: text('can_message', { mode: 'json' }).$type<string[] | null>(),
    nextRunAt: integer('next_run_at', { mode: 'timestamp_ms' }),
    lastRunId: text('last_run_id'),
    lastRunAt: integer('last_run_at', { mode: 'timestamp_ms' }),
    lastStatus: text('last_status').$type<BotRunStatus>(),
    createdAt: ts('created_at'),
    updatedAt: ts('updated_at'),
  },
  (t) => [uniqueIndex('bot_ws_owner_name').on(t.workspaceId, t.ownerId, t.name), index('bot_ws').on(t.workspaceId), index('bot_webhook').on(t.webhookTokenHash), index('bot_slack').on(t.slackTeamId), index('bot_slack_watch').on(t.slackWatchTeamId)],
)

export const botRun = sqliteTable(
  'bot_run',
  {
    id: text('id').primaryKey(),
    botId: text('bot_id')
      .notNull()
      .references(() => bot.id, { onDelete: 'cascade' }),
    workspaceId: text('workspace_id').notNull(),
    status: text('status').$type<BotRunStatus>().notNull(),
    /** slack: someone asked it there. watch: a message landed in the Slack channel it watches. bot: another bot sent it a message. */
    trigger: text('trigger').$type<'schedule' | 'manual' | 'webhook' | 'flow' | 'slack' | 'watch' | 'bot'>().notNull(),
    /** Who started a manual run, or asked the bot in Slack. A run from a watched channel has the bot's owner. A run from another bot's message has whoever started that bot's run. Scheduled and webhook runs have none. A run of the workspace bot acts as this person. */
    startedBy: text('started_by'),
    /** An extra request for this one run, on top of the bot's instructions. */
    prompt: text('prompt'),
    /** What came with the run: the webhook's events, what a flow passed, or the messages other bots sent. Data, never instructions. */
    input: text('input'),
    /** The flow run that started this one with bots.run(), and is waiting on it. */
    flowRunId: text('flow_run_id'),
    /**
     * Only whoever started it can open it. Set when the run was handed what was said in a
     * Slack channel that not everyone who can see the bot is in, or a message from a bot in
     * such a run. Everyone else sees that it ran, and nothing it was asked, read or said.
     */
    private: integer('private', { mode: 'boolean' }).notNull().default(false),
    model: text('model'),
    /** What the bot said it did, in its own words. */
    summary: text('summary'),
    error: text('error'),
    steps: integer('steps').notNull().default(0),
    tokens: integer('tokens').notNull().default(0),
    /** Of `tokens`, the input the provider read from its prompt cache. */
    cachedTokens: integer('cached_tokens').notNull().default(0),
    /** Of `tokens`, everything sent to the model, cached or not. Zero on runs from before this was counted. */
    inputTokens: integer('input_tokens').notNull().default(0),
    /** Of `tokens`, what the model wrote back, reasoning included. */
    outputTokens: integer('output_tokens').notNull().default(0),
    /**
     * What the run's model turns cost in US dollars, at AI Gateway's list price for the model when
     * each turn ran. Null when no turn could be priced: an older run, or a model the gateway lists no price for.
     */
    cost: real('cost'),
    startedAt: integer('started_at', { mode: 'timestamp_ms' }),
    finishedAt: integer('finished_at', { mode: 'timestamp_ms' }),
    createdAt: ts('created_at'),
  },
  (t) => [index('bot_run_bot').on(t.botId, t.createdAt), index('bot_run_ws').on(t.workspaceId, t.createdAt), index('bot_run_flow').on(t.flowRunId)],
)

/** What happened in a run, in order: what the bot said, each tool call, each subagent. */
export const botRunEvent = sqliteTable(
  'bot_run_event',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    runId: text('run_id')
      .notNull()
      .references(() => botRun.id, { onDelete: 'cascade' }),
    at: ts('at'),
    kind: text('kind').$type<'say' | 'think' | 'tool' | 'subagent' | 'note'>().notNull(),
    /** Set for events from a subagent: its name. */
    agent: text('agent'),
    /** Tool name, or the subagent's name. */
    name: text('name'),
    input: text('input'),
    output: text('output'),
    ok: integer('ok', { mode: 'boolean' }).notNull().default(true),
  },
  (t) => [index('bot_run_event_run').on(t.runId, t.id)],
)

/**
 * Slack threads a bot answered in. A reply in one from the person who asked, with
 * no @mention in it, goes to the same bot, so a conversation can carry on.
 */
export const botSlackThread = sqliteTable(
  'bot_slack_thread',
  {
    id: text('id').primaryKey(),
    slackTeamId: text('slack_team_id').notNull(),
    channel: text('channel').notNull(),
    threadTs: text('thread_ts').notNull(),
    botId: text('bot_id')
      .notNull()
      .references(() => bot.id, { onDelete: 'cascade' }),
    /** The Slack user who last asked the bot something in this thread. */
    slackUserId: text('slack_user_id').notNull(),
    updatedAt: ts('updated_at'),
  },
  (t) => [uniqueIndex('bot_slack_thread_key').on(t.slackTeamId, t.channel, t.threadTs), index('bot_slack_thread_at').on(t.updatedAt)],
)

// Slack accounts --------------------------------------------------------------

/**
 * One person's own Slack account, connected through the Brainspace Slack app.
 * The token is a Slack user token: it sees what that person sees and posts as
 * them, so it is only ever used for them, in their own runs and private bots.
 */
export const slackAccount = sqliteTable(
  'slack_account',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspace.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    slackTeamId: text('slack_team_id').notNull(),
    slackTeamName: text('slack_team_name'),
    slackUserId: text('slack_user_id').notNull(),
    /** The person's Slack user token, encrypted. */
    token: text('token').notNull(),
    scope: text('scope'),
    lastEventAt: integer('last_event_at', { mode: 'timestamp_ms' }),
    createdAt: ts('created_at'),
  },
  (t) => [uniqueIndex('slack_account_ws_user').on(t.workspaceId, t.userId), index('slack_account_slack').on(t.slackTeamId, t.slackUserId)],
)

/**
 * Messages with buttons that the Brainspace app posted for someone, so a click
 * goes to that person's flows and nobody else's.
 */
export const slackPost = sqliteTable(
  'slack_post',
  {
    slackTeamId: text('slack_team_id').notNull(),
    channel: text('channel').notNull(),
    ts: text('ts').notNull(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspace.id, { onDelete: 'cascade' }),
    userId: text('user_id').notNull(),
    createdAt: ts('created_at'),
  },
  (t) => [primaryKey({ columns: [t.slackTeamId, t.channel, t.ts] }), index('slack_post_created').on(t.createdAt)],
)

export type SignupStatus = 'pending' | 'approved' | 'denied'

/**
 * Someone from outside the open domains (SIGNUP_OPEN_DOMAINS) who tried to sign up.
 * They get an account only once an approver says yes from the card posted in Slack.
 */
export const signupRequest = sqliteTable('signup_request', {
  id: text('id').primaryKey(),
  /** Lower case. One request per address. */
  email: text('email').notNull().unique(),
  name: text('name'),
  via: text('via'),
  status: text('status').$type<SignupStatus>().notNull().default('pending'),
  /** The card in Slack, so it can be rewritten once someone decides. */
  slackChannel: text('slack_channel'),
  slackTs: text('slack_ts'),
  decidedBy: text('decided_by'),
  decidedAt: integer('decided_at', { mode: 'timestamp_ms' }),
  createdAt: ts('created_at'),
})
