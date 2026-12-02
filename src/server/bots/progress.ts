/**
 * What a bot is doing right now, in a few words, for the person waiting on it in
 * Slack. The line goes in a channel other people read, so it names the kind of
 * work and never a path, a query or anything else from the arguments. The one
 * exception is a connection's name, which the answer would give away anyway.
 */

export type Step = { name: string; args: Record<string, unknown> }

/** [one, many]: the line for one call of this kind, and for several in the same turn. */
type Kind = [one: string, many?: (n: number) => string]

const READ: Kind = ['Reading a doc', (n) => `Reading ${n} docs`]
const WRITE: Kind = ['Writing a doc', (n) => `Writing ${n} docs`]
const EDIT: Kind = ['Editing a doc', (n) => `Editing ${n} docs`]
const FILES: Kind = ['Organising files']
const DB_READ: Kind = ['Querying a database', (n) => `Running ${n} database queries`]
const DB_WRITE: Kind = ['Updating a database']
const CONNECTIONS: Kind = ['Checking the connected tools']
const FLOWS: Kind = ['Looking at flows']
const BOTS: Kind = ['Looking at bots']

const KINDS: Record<string, Kind> = {
  list: ['Looking through folders'],
  read: READ,
  read_many: READ,
  search: ['Searching docs'],
  recent: ['Checking what changed recently'],
  history: ["Looking at a doc's history"],
  diff: ["Looking at a doc's history"],
  write: WRITE,
  edit: EDIT,
  append: EDIT,
  mkdir: FILES,
  describe: FILES,
  move: FILES,
  copy: FILES,
  folder_notes: ['Writing folder notes'],
  db_list: ['Looking at databases'],
  db_schema: ['Looking at databases'],
  db_query: DB_READ,
  db_create: ['Creating a database'],
  db_exec: DB_WRITE,
  db_insert: DB_WRITE,
  skills_list: ['Checking the team skills'],
  skill_get: ['Loading a team skill', (n) => `Loading ${n} team skills`],
  connections_list: CONNECTIONS,
  connection_tools: CONNECTIONS,
  connection_describe: CONNECTIONS,
  connection_result: ['Waiting on a connected tool'],
  flows_list: FLOWS,
  flow_get: FLOWS,
  flow_templates: FLOWS,
  flow_triggers_list: FLOWS,
  flow_run: ['Running a flow'],
  flow_run_get: ['Checking on a flow run'],
  flow_create: ['Building a flow'],
  flow_test: ['Testing a flow'],
  flow_trigger_set: ['Scheduling a flow'],
  bots_list: BOTS,
  bot_get: BOTS,
  bot_create: ['Creating a bot'],
  bot_update: ['Updating a bot'],
  bot_run: ['Running a bot'],
  bot_run_get: ['Checking on a bot run'],
  remember: ['Saving a note for next time'],
  shell: ['Running a command', (n) => `Running ${n} commands`],
  shell_put: ['Copying files into its sandbox'],
  shell_save: ['Saving files from its sandbox'],
}

/** A connection's slug, if it is one: short, and nothing but the characters slugs are made of. */
function connectionName(args: Record<string, unknown>) {
  const slug = typeof args.connection === 'string' ? args.connection : ''
  return /^[a-z0-9][a-z0-9_-]{0,39}$/i.test(slug) ? slug : null
}

function line(step: Step, count: number) {
  if (step.name === 'connection_call') {
    const name = connectionName(step.args)
    return name ? `Using ${name}` : 'Using a connected tool'
  }
  if (step.name === 'run_subagents') {
    const n = Array.isArray(step.args.tasks) ? step.args.tasks.length : 0
    return n > 1 ? `Splitting the work across ${n} subagents` : 'Handing the work to a subagent'
  }
  const kind = KINDS[step.name]
  if (!kind) return 'Working'
  return count > 1 && kind[1] ? kind[1](count) : kind[0]
}

/** How many docs a call reads: read_many takes a list. */
const weight = (s: Step) => (s.name === 'read_many' && Array.isArray(s.args.paths) ? Math.max(1, s.args.paths.length) : 1)

/**
 * One line for a model turn's tool calls. A turn that does several kinds of
 * thing is described by the kind it does most, the earliest on a tie.
 */
export function stepLabel(steps: Step[]): string {
  if (!steps.length) return 'Thinking'
  const groups = new Map<string, { first: Step; count: number }>()
  for (const s of steps) {
    // Calls to different connections are different work, so they don't add up.
    const key = s.name === 'connection_call' ? `connection:${connectionName(s.args) ?? ''}` : (KINDS[s.name]?.[0] ?? s.name)
    const g = groups.get(key)
    if (g) g.count += weight(s)
    else groups.set(key, { first: s, count: weight(s) })
  }
  let top: { first: Step; count: number } | undefined
  for (const g of groups.values()) if (!top || g.count > top.count) top = g
  return line(top!.first, top!.count)
}
