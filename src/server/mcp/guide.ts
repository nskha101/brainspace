const files = import.meta.glob('../../../plugin/skills/*/SKILL.md', { query: '?raw', import: 'default', eager: true }) as Record<string, string>

/** Agent skills that ship with Brainspace, keyed by folder name (packaged by scripts/build-skills.mjs). */
export const AGENT_SKILLS: Record<string, string> = Object.fromEntries(
  Object.entries(files).map(([path, content]) => [path.split('/').at(-2)!, content]),
)

export { default as FLOW_SDK_TYPES } from '../flows/sdk.d.ts?raw'

const core = AGENT_SKILLS['brainspace']!
const connections = AGENT_SKILLS['brainspace-connections']!
const teamSkills = AGENT_SKILLS['brainspace-skills']!
const admin = AGENT_SKILLS['brainspace-admin']!
const flows = AGENT_SKILLS['brainspace-flows']!
const artifacts = AGENT_SKILLS['brainspace-artifacts']!
const bots = AGENT_SKILLS['brainspace-bots']!

export function skillDescription(md: string) {
  return md.match(/^description:\s*(.+)$/m)?.[1]?.trim() ?? ''
}

const strip = (md: string) => md.replace(/^---[\s\S]*?---\s*/, '')

export const GUIDE = [core, connections, teamSkills, flows, bots, artifacts, admin].map(strip).join('\n\n---\n\n')

export const INSTRUCTIONS = `Brainspace is this team's shared brain: versioned docs and files in two spaces, team skills, and tools from connected services.

- Call whoami first. It returns your role, the skills and the connections.
- Paths start with a space: /team/... (shared with everyone) or /me/... (private to you).
- Folders can carry notes on what they hold and how to use them. list, read and write show them to you. Follow them.
- Search before creating docs. Read before writing. Prefer edit for changes, pass baseVersion with write, and always include a short commit message.
- When you tell the user about a doc, file, database or folder you made, changed or found, link it. read, write, edit, append, search, list and the other file tools return \`link\`, its page in the Brainspace app. Write it as a markdown link on the name, not as a bare path they can't click. A link into /me only opens for that user.
- Draft in /me and use promote to share with /team (ask the user first).
- If a team skill in skills_list matches the task, load it with skill_get and follow it.
- Tools from connected services appear as <slug>__<tool>. Big connections are left out of the list: find their tools with connection_tools (search by task), read schemas with connection_describe, run them with connection_call.
- Databases (paths ending in .db) hold records that change over time, like the list of active customers. Find them with db_list, read with db_query, change with db_insert and db_exec. Keep rows there, not in a doc you rewrite.
- Artifacts are pages the app runs: dashboards, trackers, small tools. One is an .html doc, marked as an artifact, that reads and updates databases. To build one, load the brainspace-artifacts skill (skill_get) and follow it.
- Flows are team automations that run on demand, on a schedule or from a webhook. To build, run or schedule one, load the brainspace-flows skill (skill_get) and follow it.
- Bots are agents that do a job on their own schedule, with their own instructions, model, tools and access. To create, run or change one, or to set up your own copy of a teammate's bot from a template (templates_list), load the brainspace-bots skill (skill_get) and follow it.
- If the user asks to set up Brainspace in this agent (skills, an instructions rule) or to bring in their existing notes and skills, fetch setup.md from the app URL that whoami returns and follow it.
- Errors include a hint. Follow it. "forbidden" means your role can't do it: tell the user.
- Call guide for the full manual.`
