---
name: brainspace
description: Use whenever the Brainspace MCP server is connected and a task touches company knowledge, such as brand kit, voice, docs, project notes, team skills or connected tools like HubSpot and PostHog. Covers how to find, read, write, version and share things in the team brain.
---

# Brainspace

Brainspace is the team's shared brain. It holds docs and files in two spaces, versions every change, and routes tools from connected services (HubSpot, PostHog, Context.dev and others) through one MCP server. You can do almost everything through tools. People rarely need to open the app.

## First call

Call `whoami` once per session. It tells you the workspace, your role, what that role allows, which skills exist and which connections are live. Don't guess any of that.

## Paths

Every path starts with a space:

- `/team/...` is the shared space. Everyone in the workspace reads it. Members and admins edit it.
- `/me/...` is the personal space of whoever you're acting for. Nobody else sees it.

Some `/team` folders and files are restricted to certain people. `list` marks them `restricted: true`, and everything inside a restricted folder is restricted too. Anything you write there is only visible to those people, so don't put something the whole team needs inside one. `access` shows who can see a path. If you aren't on the list, the folder doesn't show up for you at all, and reading or writing inside it fails with `forbidden`.

Members and admins can restrict anything in `/team` they can see, and anyone on a list can change it:

- `access_set` with `{ path: "/team/admin", people: ["farris@acme.com"] }` restricts it to those people. You stay on the list automatically. Names work too when they're unambiguous.
- Call it again with a new `people` list to change who's in, or with `{ open: true }` to share it with the whole workspace again.
- A restricted folder inside another restricted folder is visible only to people on both lists.

Check the list of people with the user before restricting anything: everyone else, admins included, stops seeing it.

`/team/brand/voice.md` and `/me/drafts/launch-email.md` are typical. A path without an extension becomes a markdown doc. Folders are created for you on write.

## Folder notes

A folder can carry notes for agents: what it holds, what to read first, how files are named, what doesn't belong there. They apply to everything inside it, subfolders included. You get them without asking: `list` returns them as `folderNotes`, `read` puts them above the content, and `write`, `upload` and `mkdir` return them when you create something new in a noted folder. `whoami` lists every folder that has notes.

Follow them. If a note says meeting notes go in `notes/` with a date prefix, put yours there with that name. If you just created something that breaks a note, fix it (`move` it, or rename it) before moving on.

`folder_notes` sets or clears a folder's notes. It replaces what's there, so `list` the folder first and keep what still holds. Keep them short and concrete. For one-line summaries of a file or folder, use `describe` instead.

## Link what you mention

`read`, `read_many`, `write`, `edit`, `append`, `search`, `list`, `move`, `copy`, `promote`, `restore_version` and `upload` return a `link`: the page for that doc, file, database or folder in the Brainspace app. When you tell the user about something you made, changed or found, put the link in your reply as a markdown link on its name, like `[Launch email](https://...)`. A bare path is something they have to go and find.

Use the `link` the tool gave you. Don't build one from the path. A link into `/me` only opens for that user, and a link into `/team` opens for workspace members who can see that folder.

## Before you write

1. `search` for the topic. Hybrid search covers meaning and keywords across both spaces.
2. If a doc exists, `read` it and note its `version`.
3. Update it rather than creating `voice-v2.md` or `voice-new.md`. Versions already keep the history.

## Changing docs

- `edit` applies exact find-and-replace edits to the latest version. Use it for most changes. Copy `oldText` exactly from what you read.
- `write` replaces the whole doc. Pass `baseVersion` (the version you read) so you don't overwrite someone else's change. A version conflict means: re-read, merge, retry.
- `append` adds to the end, which suits logs and running notes.
- Always pass a short `message`, like a commit message: "Add Q4 pricing tiers", not "update".
- Set `description` on new docs. It shows up in listings and search and helps the next agent pick the right file.
- When you set up a folder that others will add to, give it notes with `folder_notes` saying what goes there and how to name it.

## Versions

Versioning works like git for every doc and file, logos included. Each write is a new version with its author, time, the agent that made it and the message. Everyone gets the latest version by default, so when someone promotes a new brand kit, the next agent that reads `/team/brand/brand-kit.md` gets the new one.

- `history` lists versions.
- `read` with `version` checks out an older one without changing anything.
- `diff` shows what changed between two versions.
- `restore_version` makes an old version current by adding a new version on top. Nothing is lost.

## Private to team

Draft in `/me`, then share:

- `promote` puts a private doc or folder into `/team`. If nothing exists at the team path, it moves there with its history. If a team doc already exists there, yours becomes its next version, and the old one stays in history. Folders merge file by file.
- To share something private with only certain people, pass `people` (emails, names or ids) to `promote`. It arrives in `/team` already restricted to them and the user, so nobody else sees it. This needs a team path where nothing exists yet.
- Promoting a flow that uses private files or subflows moves those to `/team` too. `promote` fails first and lists them. Tell the user what will become shared, then pass the paths back in `alsoShare`.
- To revise a team doc privately: `copy` it into `/me`, note the team version you started from, edit, then `promote` with `baseVersion` set to that version. If someone changed the team doc meanwhile you get a `conflict`. `diff` the two and merge before promoting.

Ask the user before promoting unless they told you to share it. Promoting publishes it to the whole team.

## Deleting

`delete` moves things to the trash. `trash_list` and `trash_restore` bring them back. In `/team`, admins can delete anything. Members can delete what they created, and a folder only when they created everything inside it. Entries from `list` carry `canDelete`. If you're a member and someone else's file should go away, move it to `/team/archive/` or tell the user an admin needs to delete it.

## Roles

- admin: full control, including deleting any team file, managing members and roles, and removing connections.
- member: everything except destructive actions. Deletes only the team files they created.
- viewer: read-only. Write tools are hidden.

If a tool returns `forbidden`, don't try to work around it. Tell the user what role is needed.

## Skills

Team playbooks live at `/team/skills/<name>/SKILL.md`. Private ones live at `/me/skills/`. At the start of a task, check `skills_list` (or the list from `whoami`). If one matches, load it with `skill_get` and follow it. It encodes how this team does that job.

## Connections

Connected services show up as tools named `<slug>__<tool>`, for example `hubspot__search_crm_objects`. You can also call any connection tool with `connection_call`. `connections_list` shows what's connected and any agent instructions per connection. See the `brainspace-connections` skill for adding new ones.

## Files

- A file at a public URL: `upload` with `url`. Brainspace fetches it, which is how you pull in logos from a website.
- A file on your machine: `upload_link` with the target path, then run the `forAgents` curl command it returns. The bytes go straight to storage, up to 95 MB, without passing through the conversation. Don't base64 local files into `upload`.
- A file the user has: `upload_link`, then give them the `url`. It opens a page where they drop files or whole folders, no sign-in needed. Add a `note` saying what you need. Check `upload_link_status` to see what arrived, then `read` or `describe` it.
- Target a folder with a trailing slash (`/team/brand/assets/`) or name an exact file path (`/me/contracts/msa.pdf`). Uploading to an existing path adds a new version.
- Every successful upload comes back with a `link` too: from `upload`, in the JSON the `forAgents` curl command prints, and for each file in `upload_link_status`. Pass it on the same way.

PDF, Word, PowerPoint, Excel, RTF, OpenDocument and EPUB files get their text extracted by Context.dev right after upload. `read` returns that text (PDF pages are marked `<!-- page N -->`, so you can cite pages) along with the download link, `search` finds them by content, and `offset`/`limit` page through long ones. If `read` says extraction failed, the workspace needs a Context.dev connection with an API key. Then run `extract_text`.

`read` on any binary file returns a download URL that is valid for an hour. Describe assets with `describe` ("Primary logo, dark backgrounds, SVG") so other agents can pick the right one.

## Databases

A database is a SQLite database kept in a folder, at a path ending in `.db` (`/team/customers/customers.db`). It holds records that get added to, updated and queried: active customers and their channels, leads a flow has already handled, a queue of things to review. Any agent or flow that can see the folder can use it, so several flows can share one.

Use a database when the data is rows that change over time or that you'd filter, join or count. Use a doc for prose, and for a short list a person maintains by hand. Don't keep a growing table in a markdown doc: every update rewrites the whole doc and nothing can query it.

- `whoami` and `db_list` show the databases you can use, with their tables and columns. `search` finds them by table and column names and by description. `list` marks them `kind: "database"`.
- `db_schema` gives the columns, keys and row counts. Call it before writing SQL against a database you haven't used this session.
- `db_query` runs one read-only statement. Filter and aggregate in SQL instead of pulling every row. Results stop at 200 rows unless you raise `maxRows`; when `truncated` is true, page with `LIMIT` and `OFFSET`.
- `db_create` makes one. Put it next to the docs or the flow it belongs to, pass `sql` with the `CREATE TABLE` statements, and set a `description` saying what the data is and what keeps it current. Give the columns that identify a row a `PRIMARY KEY` or `UNIQUE` constraint.
- `db_insert` adds rows from JSON objects. With `upsertOn: ["domain"]` it updates the rows that already exist and inserts the rest, which is how you keep a table in step with another system without duplicates.
- `db_exec` runs any other change: `UPDATE`, `DELETE`, `ALTER TABLE`, `CREATE INDEX`. Everything in one call is one transaction.

Always pass values through `params` (`WHERE domain = ?`), never by writing them into the SQL. It's SQLite: dates are text (`2026-11-18` or ISO timestamps, so they sort), booleans are 0 and 1, and JSON goes in a text column you read with `json_extract`.

Rows have no version history and no undo, unlike docs. Before an `UPDATE` or `DELETE`, run the same `WHERE` through `db_query` to see what it will touch, and ask the user before deleting rows or dropping a table. The database itself moves, copies, restricts and deletes like a file (`move`, `copy`, `access_set`, `delete`), and a deleted one can be restored from the trash with its rows.

Read-only members can query but not change databases.

## Artifacts

An artifact is a page the app runs for the team: a dashboard, a tracker, a report with charts, a small tool. It's a doc ending in `.html` with `<meta name="brainspace" content="artifact">` in its head, usually `index.html` in its own folder next to the database it shows, so `write`, `edit`, versions, `promote` and `access_set` all work on it. The page reads and updates databases through a `brain` object and redraws when a flow or an agent changes the data. `list` marks artifacts `artifact: true`; an `.html` doc without the tag is a plain file. When the user wants something to look at or click instead of a doc to read, follow the `brainspace-artifacts` skill.

## Flows

Flows are small programs the team runs on demand, on a schedule or from a webhook: a weekly competitor digest, meeting notes turned into action items, a daily summary of new contracts. Each one is a folder at `/team/flows/<name>` or `/me/flows/<name>` with `FLOW.md` and `flow.ts`. `flows_list` shows them, `flow_run` runs one, and runs waiting for a person's approval show up in `whoami`. When the user wants something to happen automatically or repeatedly, follow the `brainspace-flows` skill.

## Bots

Bots are agents that work on a schedule without anyone opening a chat: a bot that tidies the meeting notes every evening, one that reviews new docs against the voice guide, one that writes up what changed in the pipeline each Monday. Each has instructions, a model, a set of tools and the paths it may touch, and runs as the person who made it. `bots_list` shows them, `bot_run` starts one now, and `bot_runs` shows what each run did. Use a flow when the steps are fixed and a bot when the job needs judgment. When the user wants an agent to keep doing something on its own, follow the `brainspace-bots` skill.

## Errors

Errors come back as JSON with `error`, `message` and usually a `hint`. Follow the hint. Common ones:

- `conflict`: the doc changed since you read it. Re-read and merge.
- `not_found`: check the path starts with `/team/` or `/me/`, or `search` for it.
- `forbidden`: your role can't do this, or the path is in a restricted folder you aren't part of. Tell the user, and say who has access if the message names them.

## Keep it clean

- One topic per doc. Link related docs by full path.
- Never store secrets in docs or databases. Credentials belong in connections.
- Don't create files just to report what you did. Answer the user instead.

## More detail

- Every tool with its arguments and who can call it is in [references/tools.md](references/tools.md).
- Related skills cover specific jobs:
  - `brainspace-setup` fills in a new workspace.
  - `brainspace-import` brings in what the agent already knows: instructions files, local skills and notes.
  - `brainspace-capture` saves decisions and facts from a session.
  - `brainspace-review` digests recent changes and rolls back bad edits.
  - `brainspace-skills` writes team playbooks.
  - `brainspace-brand-kit` handles logos, colors and fonts.
  - `brainspace-connections` connects services like HubSpot and PostHog.
  - `brainspace-flows` writes, tests, schedules and debugs flows.
  - `brainspace-bots` sets up and looks after bots: agents that run on a schedule.
  - `brainspace-artifacts` builds dashboards, trackers and other live pages over databases.
  - `brainspace-admin` manages people, roles and API keys.
