# Flows: design

Status: built (first version). Date: 2026-11-04.

A flow is a small program that a team member's agent writes and Brainspace runs. Flows run when someone asks, on a schedule, or when a webhook calls them. Each run takes inputs and sends its results to places the team chooses: a doc in a space, a connected tool like Slack or HubSpot, email, or a webhook.

Flows run on Cloudflare Workflows with Dynamic Workers (the `@cloudflare/dynamic-workflows` library). Every step is durable. A flow can sleep for days or wait for a person to approve something, and it picks up where it left off.

## Why build it this way

Brainspace already has the pieces a flow needs: the team's docs, search, connected tools, and agents that know how to use them. What's missing is a way to make that work repeat without someone opening a chat. "Every Monday, check what our competitors shipped and update the digest" should be something an agent sets up once.

Code flows suit this better than a drag-and-drop builder. Agents write code well, code covers loops and branches without a custom language, and Dynamic Workflows gives code-defined workflows durability for free. People still get a readable description of each flow, because every flow ships with a plain-English `FLOW.md`.

## Concepts

- **Flow.** A folder in a space containing `FLOW.md` (what it does, its inputs, what it may touch) and `flow.ts` (the code). Flows are space content, so they get versions, history, restore and promote like every other doc.
- **Trigger.** A saved way to start a flow: a manual preset, a schedule or a webhook. A trigger holds input values and the destinations for results. One flow can have many triggers. For example, the same digest flow can run weekly for competitor A into one folder, and daily for competitor B into Slack.
- **Run.** One execution, backed by one Workflow instance. A run records the exact code version it used, its inputs, each step, its outputs and where they were delivered.
- **Destination.** Where a run's outputs go. Destinations live on the trigger (or on a manual run request), not in the code, so the same flow can deliver to different places.

## Where flows live

Flows mirror skills. A skill is `/team/skills/<name>/SKILL.md`; a flow is `/team/flows/<name>/FLOW.md` plus `flow.ts`. Someone drafts a flow in `/me/flows/`, tests it, and promotes it to `/team/flows/` to share it. Editing a team flow creates a new version, and restoring an old version works the same way it does for docs.

```markdown
---
name: competitor-digest
description: Weekly summary of what competitors shipped, from their news and changelogs.
inputs:
  competitors:
    type: string[]
    description: Competitor domains, like linear.app
    required: true
  since_days:
    type: number
    default: 7
outputs:
  report:
    type: markdown
    description: The digest, one section per competitor
uses:
  connections: [context]
  read: [/team/research/competitors]
  write: [/team/research/digests]
  ai: true
---

# Competitor digest

Searches recent news for each competitor, reads our notes on them in
/team/research/competitors, and writes a digest in our brand voice.
```

```ts
import { defineFlow } from 'brainspace'

export default defineFlow(async ({ inputs, step, brain, connections, ai }) => {
  const findings = []
  for (const domain of inputs.competitors) {
    const news = await step.do(`news: ${domain}`, () =>
      connections.call('context', 'get-news-search', { query: domain, days: inputs.since_days }),
    )
    const notes = await step.do(`notes: ${domain}`, () =>
      brain.search(domain, { pathPrefix: '/team/research/competitors', limit: 3 }),
    )
    findings.push({ domain, news, notes })
  }
  const report = await step.do('write digest', () =>
    ai.write({ task: 'Write a competitor digest, one section per company.', context: findings, skill: 'brand-voice' }),
  )
  return { report }
})
```

`FLOW.md` frontmatter is YAML, parsed with the `yaml` package. The flat parser that skills use can't read nested inputs.

## What flow code can do

Flow code runs in a sandbox. It can't reach the internet or see any secret. Everything it does goes through the context passed to `defineFlow`:

| Name | What it does |
| --- | --- |
| `inputs` | The validated inputs for this run. |
| `step.do(name, options?, fn)` | A durable step: its result is saved and never runs twice. Retries and timeouts are configurable per step. `options.description` is one plain sentence the diagram shows under the step's name. This is the Workflows `step`. |
| `step.sleep(name, duration)` | Pause for minutes or days without using compute. |
| `approve({ title, summary, preview?, timeout? })` | Ask a person to approve before continuing. Built on `step.waitForEvent`. Returns `{ approved, by, note }`. |
| `flows.run(name, inputs)` | Run another flow listed in `uses.flows` and wait for its outputs. See Subflows. |
| `brain.read / search / list` | Read the spaces, limited to the paths in `uses.read`. |
| `brain.write / edit / append / upload` | Change docs, limited to `uses.write`. Each change is a new version, credited to the flow and the person it runs as. |
| `brain.pdf` | Print an HTML page to a PDF in a headless browser (the `BROWSER` binding) and save it under `uses.write`. The page loads only `uses.network` hosts and space files the flow may read. |
| `db.query / exec / batch / insert / create` | Read and change databases in the space (paths ending in `.db`), limited to `uses.read` and `uses.write`. A test run executes changes and rolls them back. |
| `connections.call(slug, tool, args)` | Call a connected service's tool, limited to `uses.connections`. Credentials stay on the server. |
| `ai.write / ai.extract / ai.classify / ai.chat` | Model calls through Vercel AI Gateway for writing, structured extraction and labeling. `skill` loads a team skill as instructions. |
| `fetch` | Only for hosts listed in `uses.network`. Everything else is blocked. |
| `log(message, data?)` | A line in the run log. |

The code returns an object whose keys match `outputs`. Destinations deliver those outputs.

Workflows replays code from the top when a run resumes. The skill has to drill this in: side effects go inside `step.do`, step names must be stable from one replay to the next, and code outside steps must not depend on the current time or randomness.

## Runtime architecture

```
          MCP / web / cron / webhook
                     │
                     ▼
 ┌─────────────── Brainspace Worker (host) ─────────────────┐
 │ flows service: validate, create run, start instance      │
 │                                                          │
 │ FLOWS (Workflow binding, class FlowWorkflow)             │
 │   FlowWorkflow.run(event, step)                          │
 │     1. load code for (flowId, codeHash) via LOADER       │
 │     2. dispatchWorkflow → FlowRunner.run in sandbox      │
 │     3. step.do("deliver: …") for each destination        │
 │     4. step.do("finish") writes the run record           │
 │                                                          │
 │ FlowBrain (WorkerEntrypoint, props {workspaceId, flowId})│
 │   read/search/write, connections.call, ai, log, approve  │
 │ FlowOutbound (WorkerEntrypoint): fetch allowlist         │
 └──────────────────────────┬───────────────────────────────┘
                            │ LOADER.get(`flow:${flowId}:${codeHash}`)
                            ▼
 ┌──────── Dynamic Worker (one per flow code version) ─────┐
 │ modules: sdk.js (ours), flow.js (compiled flow.ts)      │
 │ env: { BRAIN: FlowBrain stub }                          │
 │ globalOutbound: FlowOutbound stub                       │
 │ limits: { cpuMs, subRequests }                          │
 │ export class FlowRunner extends WorkflowEntrypoint      │
 └─────────────────────────────────────────────────────────┘
```

Notes on the wiring:

- **One Workflow binding for every flow.** `wrangler.jsonc` gets `worker_loaders: [{ binding: "LOADER" }]` and one workflow, `brainspace-flows`, whose class is `FlowWorkflow`. We subclass `WorkflowEntrypoint` ourselves and call the library's `dispatchWorkflow`, rather than using `createDynamicWorkflowEntrypoint` as it ships. That lets the host run delivery and bookkeeping steps around the user's code, inside the same durable run.
- **The host starts runs, not the sandbox.** The flows service calls `wrapWorkflowBinding({ workspaceId, flowId, codeHash, runId })` and calls `.create({ id: runId, params })` on it. Sandboxed code never gets a Workflow binding. It can only start another run through `FlowBrain`, with `flows.run` (see Subflows). Metadata holds routing ids only. The library persists it in the payload, where flow code can read it.
- **Code is pinned per run.** When a flow is saved, `flow.ts` is compiled (types stripped with `ts-blank-space`, and the `brainspace` import rewritten to the injected SDK). The result is stored in R2 at `flows/compiled/<sha256>.js`, which never changes. A run records the hash it started with. A run that sleeps for three days resumes on the code it started with, even if someone edited the flow in between. The Worker Loader id is `flow:<flowId>:<codeHash>`, so isolates are reused across runs of the same version.
- **Run identity uses a signed token.** The `FlowBrain` binding is fixed when the isolate loads, so it only knows the workspace and flow. Per-run context (run id, who it runs as, approved scope) travels in the payload as an HMAC-signed run token, which `FlowBrain` checks on every call. A flow can only act within its own run.
- **Status is reported best-effort.** The SDK wraps `step.do` to report step start and finish to `FlowBrain`, which writes `flow_run_step` rows and publishes a live event to the workspace's `WorkspaceLive` object. The UI then shows steps as they happen. Reports are keyed by step name, so replays don't duplicate rows.
- **Validation runs at save time.** Saving `FLOW.md` or `flow.ts` compiles the code and loads it once, to check that it exports a flow. The result is stored as the flow's status: `ok`, or `invalid` with the error. Agents see the error from `write`, and the UI shows it on the flow page.

## Triggers

| Kind | How it starts | Notes |
| --- | --- | --- |
| Manual | `flow_run` over MCP, or "Run" in the app | Inputs typed in or passed by the agent. Destinations are optional. |
| Schedule | Cron expression plus a timezone | Agents turn "weekdays at 9am Eastern" into `0 9 * * 1-5` and `America/New_York`. Minimum interval is 15 minutes. |
| Webhook | `POST /api/flows/hook/<token>` | The JSON body is validated against the inputs, or handed over whole as `body` when the flow declares a json input of that name. The token is shown once and stored hashed, like upload links. A trigger can also check the sender's signature (`verify`: Slack, GitHub, Stripe, Standard Webhooks, a generic HMAC-SHA256 header, or a secret in a header) against a saved secret, looked up as the person the trigger runs as; a request that fails gets a 401, starts nothing and is recorded as the trigger's last status. `oneAtATime` keeps a sender that fires in bursts to one run at a time: a request that comes while the trigger's run is queued or going is stored on the trigger as `held` (the latest replaces any earlier one) and answered 202 `held`, and `finishRun` starts one more run with it when that run ends, however it ends. A run still going after 30 minutes stops holding the trigger. Webhook runs aren't written to the activity log. |
| Gmail | A new email in the run-as person's mailbox, on a Gmail connection they signed in to | One run per email, with the email as the json input `email`. `gmail.label` picks which mail (INBOX by default; with another label, adding it to an older email counts too); sent mail, drafts, spam, trash, and unless `promotions` Promotions and Social, never count. `gmail-trigger.ts` keeps one `gmail_mailbox` row per mailbox with any trigger on, holding its place in Gmail's history (`historyId`). A check reads the history since then (`messageAdded`, `labelAdded`), starts runs and moves the place on; held back by a limit, it keeps the place and tries again a minute later. The run id is `run_gm_<trigger>_<message>`, so an email starts a trigger once however often it is seen. Checks come from the cron tick (every minute, or every 10 minutes with push) and, when an admin sets `push_topic` on the connection, from Gmail's push: each mailbox gets a `users.watch` on that topic (renewed daily), and a Pub/Sub push subscription posts to `/api/gmail/push/<connection id>.<hmac>`. The push only says which mailbox changed, so it can't inject mail; one check runs per mailbox at a time, and a push during a check makes it go round again. At most three runs per trigger at once and 15 starts per check. Like Slack message triggers, only on flows not open to everyone. |
| File event (phase 5) | A file lands in or changes under a folder | "When a PDF arrives in /team/contracts, summarize it." Hooks into the existing change events. |

Scheduling uses one cron trigger on the Worker (`* * * * *`). Each minute it selects triggers with `next_run_at <= now`, starts a run for each one and computes the next time with `croner`. The instance id is `run_<triggerId>_<slot>`, and Workflows rejects duplicate ids, so a slot can't fire twice even if the cron overlaps. After downtime, a trigger runs once to catch up instead of once for every missed slot.

## Destinations

A trigger's `deliver` list says where each output goes:

```json
[
  { "to": "space", "output": "report", "path": "/team/research/digests/{date}.md", "mode": "new" },
  { "to": "space", "output": "report", "path": "/team/research/digest-latest.md", "mode": "version" },
  { "to": "connection", "connection": "slack", "tool": "post_message", "args": { "channel": "#growth", "text": "{outputs.report.summary}\n{links.report}" } },
  { "to": "email", "members": ["owner"], "output": "report" },
  { "to": "webhook", "url": "https://hooks.example.com/digest" }
]
```

- **Space** has three modes: `new` (a fresh file per run), `version` (a new version of one doc, so the doc's history becomes the history of runs) and `append`. Paths accept `{date}`, `{run}`, `{trigger}` and `{inputs.x}`.
- **Connection** calls any connected tool with arguments filled in from outputs and links.
- **Email** goes to workspace members through Resend.
- **Webhook** posts the outputs as JSON, signed with an HMAC header.

Each delivery is its own durable step, so a Slack outage retries that delivery without re-running the flow. Destinations are checked when the trigger is saved: the trigger owner needs write access to space targets and use of any connection. Every run also keeps its outputs on the run page, whether or not it has destinations.

## Permissions and safety

The model is "a flow can do less than the person it runs as, never more."

- **Runs act as a person.** Scheduled and webhook runs act as the trigger's owner; manual runs act as the person who started them. Activity shows both, for example "competitor-digest (flow), run as Nith". Viewers can see flows and runs but can't start runs or create triggers.
- **Scope comes from `uses`.** `FlowBrain` rejects any read, write, connection or host the flow didn't declare, and its error says what to add to `uses`. Flows can't delete, purge, manage members or change connections in this version.
- **Team flows can't see personal spaces.** A flow in `/team/flows` can read and write `/team` only. A flow in someone's `/me/flows` runs only for that person and can use their `/me`.
- **Wider scope needs consent again.** A trigger stores a hash of the scope its owner approved. If a later edit widens `uses`, every trigger owned by someone other than the editor pauses, and the owner sees "This flow now asks for HubSpot access" with an approve button. Edits that stay inside the approved scope go through, and each run records which version it used. Without this, a member could edit a flow that an admin scheduled and act with the admin's access.
- **Secrets never enter the sandbox.** Connection credentials, API keys and the run token's signing key all stay on the host. `globalOutbound` sends all `fetch` calls through `FlowOutbound`, which allows only `uses.network` hosts and logs every request.
- **Resource limits.** The defaults are 30 seconds of CPU per step, 200 subrequests per step and 500 steps per run, plus 5 concurrent runs and 2,000 runs a month per workspace. Admins can raise the workspace limits. A run that hits a limit fails with a message saying which one.
- **Test runs.** `flow_test` runs the real code with real reads. Writes and deliveries are captured and shown instead of performed. Connection calls are allowed only for tools the connection marks read-only. Agents test this way before promoting a flow or scheduling it.

## Data model (D1)

```
flow             id, workspace_id, drive_id, folder_path, name, description,
                 manifest_json, code_node_id, code_version, code_hash,
                 status (ok | invalid), error, updated_at
flow_trigger     id, workspace_id, flow_id, kind (manual | schedule | webhook | file),
                 name, cron, timezone, next_run_at, inputs_json, deliver_json,
                 run_as_user_id, approved_scope_hash, enabled, paused_reason,
                 webhook_token_hash, verify, last_run_id, last_status, created_by, created_at
flow_run         id (= Workflow instance id), workspace_id, flow_id, trigger_id, parent_run_id,
                 code_hash, flow_version, run_as_user_id, started_by, inputs_json,
                 status (queued | running | waiting | succeeded | failed | cancelled),
                 outputs_json (capped, larger in R2), deliveries_json, error,
                 step_count, started_at, finished_at
flow_run_step    run_id, name, status, attempt, started_at, finished_at, error, preview
flow_run_log     run_id, at, level, message, data_json   (capped per run)
```

The `flow` table is an index. It is rebuilt whenever `FLOW.md` or `flow.ts` changes in a flows folder, the way `node_fts` is kept in step with docs today. Workflow instance state is kept for 7 days (`default_retention`). D1 keeps the long-term run history.

## MCP tools

| Tool | Purpose |
| --- | --- |
| `flows_list` | Team and private flows, their status, last run and next run. |
| `flow_get` | The manifest, triggers, recent runs and validation status. |
| `flow_create` | Creates `FLOW.md` and `flow.ts` in `/me/flows/<name>`, blank or from a template. |
| `flow_templates` | The starter gallery. |
| `flow_test` | A test run with captured side effects. Returns steps, logs, outputs and what would have been delivered. |
| `flow_run` | Starts a run with inputs and optional destinations. Returns the run id. |
| `flow_runs` / `flow_run_get` | Run history, and one run with steps, logs and outputs. |
| `flow_run_cancel` | Stops a running or waiting run. |
| `flow_run_approve` | Approves or rejects a run waiting on `approve()`. |
| `flow_trigger_set` | Creates or updates a schedule, webhook or saved manual preset, with inputs and destinations. |
| `flow_triggers_list` / `flow_trigger_remove` | Manages triggers. |

Editing code uses the existing `write` and `edit` tools. Sharing uses `promote`. Version history uses `history` and `restore_version`. `whoami` gains a short `flows` summary, and runs waiting on the caller's approval show up there too.

## App

- **Flows page** (`/app/flows`). Team and private flows, each with its last run, next run and a Run button. A run opens a form generated from `inputs`.
- **Flow page.** The `FLOW.md` body, scope shown in plain words ("Reads /team/research/competitors, writes /team/research/digests, uses Context.dev"), triggers with a schedule picker and destination editor, and a runs table built on the existing TanStack Table. `flow.ts` opens read-only with syntax highlighting, since agents do most of the editing.
- **Run page.** A live step timeline over the existing WebSocket, plus logs, outputs, deliveries with links to what was written, and an approval panel when the run is waiting.
- **Sidebar and activity.** A "Flows" entry, with a badge for runs waiting on you. Runs and failures show up in the activity feed.

## Skills

- **`brainspace-flows`** (new). How to write a flow: the SDK, the replay rules, `uses` scope, testing with `flow_test`, turning plain-English schedules into cron, choosing destinations, and asking the user before scheduling or promoting. `references/sdk.md` is generated from the SDK types, the same way `tools.md` is generated today.
- **Templates.** A starter gallery that ships with the skill and is available through `flow_create({ template })`:
  - competitor digest (Context.dev)
  - weekly product metrics write-up (PostHog)
  - CRM hygiene report (HubSpot)
  - contract intake: summarize new PDFs in a folder (file trigger)
  - stale doc review: flag team docs untouched for 90 days
  - meeting notes to action items
- **Existing skills.** `brainspace` gets a short Flows section pointing to the new skill. `brainspace-admin` covers pausing triggers, reviewing scope requests and the workspace limits.

## Cost

Workers Paid is already on the account. Dynamic Workers bill per unique (id, code) pair per day, with 1,000 included each month and then $0.002 each. A workspace with 20 flows that each run daily uses about 600 a month. Workflows bill CPU, requests, steps and stored state. Most flow time is spent waiting on APIs and models, which isn't CPU time. Setting retention to 7 days keeps stored state small. Model calls are likely to be the largest cost, which is why `ai` usage is metered per workspace.

## Build phases

1. **Spike (1 day).** Confirm locally that Worker Loader and Workflows work together under `wrangler dev`: passing `step` over RPC through `dispatchWorkflow`, a sleep and resume on pinned code, and `globalOutbound` blocking `fetch`.
2. **Engine.** Bindings, compile and pin, `FlowWorkflow`, `FlowBrain` (read, search, write, connections, ai, log), manual runs over MCP, run records and the flow index.
3. **Triggers and destinations.** Cron scheduler, webhooks, space, connection, email and webhook destinations, and input validation.
4. **App.** Flows, flow and run pages, live steps, and the run form.
5. **Safety and approvals.** Scope consent, test runs, `approve()`, outbound allowlist, limits and quotas.
6. **Skills, templates and file-event triggers.** Docs and the `install` bundles update automatically through `build-skills`.

## Decisions

1. **Code flows, with a diagram.** Flows are code, and the app draws each one as a diagram derived from the code: how it starts, its inputs, each step (loops, branches and parallel groups as boxes), approvals, outputs and destinations. On a run page the same diagram shows what happened.
2. **AI goes through Vercel AI Gateway.** Each workspace adds its own gateway key in Settings (or with `workspace_ai`) and picks a default model. Brainspace's default is `google/gemini-4-argon`. A flow can set `model:` in FLOW.md, and any call can pass `model`.
3. **Members can schedule team flows**, with the scope consent rule above.

## Subflows

`flows.run(name, inputs)` lets one flow run another as a step and use its outputs. Teams can build small flows and wire them together instead of copying code between them.

How it runs:

1. The parent records a durable step, `flow: <name>`, that calls `FlowBrain` (`flowStart`). The host starts the child as a normal run with `parent_run_id` set. The child's run id is a hash of the parent run id and the step name, so a retried step finds the run it already started instead of starting a second one.
2. The parent waits with `step.waitForEvent` for `subflow-<childRunId>`. When the child finishes for any reason, `finishRun` sends that event to the parent's Workflow instance. Workflows buffers events that arrive before the wait starts, so a fast child can't be missed. The wait times out after a day and then checks the child's status, in case an event was lost, and waits again if the child is still going.
3. A second durable step (`flowResult`) reads the child's status and outputs, from R2 if they were too big for D1. Success returns the outputs. Failure or cancellation throws in the parent, which can catch it.

The rules:

- **The child runs as the parent's run-as person, in the parent's mode.** A test run's subflows are test runs, and their captured changes are on their own run pages. Subflows have no destinations: their outputs go back to the parent.
- **The child must fit inside the parent's scope.** Every path, connection, host, secret and `ai` flag in the child's `uses` must be covered by the parent's run scope, or `flowStart` fails and lists what's missing. A trigger's consent covers the parent's scope, so this stops someone from widening a subflow to act with a trigger owner's access. Because of this rule, `uses.flows` doesn't widen access, and it's left out of the scope hash and the consent check: adding a subflow never pauses anyone's trigger.
- **Declared and checked early.** The parent lists each subflow by name in `uses.flows`. When `flow.ts` is saved, every `flows.run("literal")` must be listed, or the flow is invalid. Names built at runtime are checked when the run starts them.
- **Team flows only run team flows**, as team flows can't use personal spaces. A private flow prefers its owner's private flow with that name, then a team flow.
- **No loops, limited depth.** A child can't be a flow already running further up its chain, and flows nest at most 3 deep.
- **Children don't outlive their parent.** When a run ends for any reason (success, failure, cancel), any child still running is cancelled, and so are its own children.
- **Outputs pass through a Workflow step**, so they must stay under about 900 KB. Bigger results belong in a doc.
- Subflow runs count toward the workspace's concurrent and monthly run limits. If the concurrent limit is full, the start step retries with backoff.

## Sharing a private flow

Sharing moves the flow's folder from `/me/flows` to `/team/flows`, and a team flow can't use personal spaces. So `promote` works out what the flow needs from `/me` (`planFlowShare` in `src/server/services/flow-share.ts`) and takes it along:

- Every `/me` path under `uses.read` and `uses.write`. A path that doesn't exist yet, like a report the flow will write, only gets its path changed.
- Private subflows listed under `uses.flows`, unless a team flow already has that name, and whatever those need in turn.
- A path inside another private flow's folder brings that whole flow, since moving part of a flow's folder would break it.

Nothing private is shared without the person agreeing to that list. `promote` fails with the list and the audience unless `alsoShare` names every item, and the Share dialog shows the list before the Share button is pressed. Everything arrives at the same path under `/team`, restricted to the same people as the flow. `/me` paths in `FLOW.md` and `flow.ts` are rewritten to the new ones, in the flows being shared and in any other private flow of that person that used the same files.

It refuses when a destination already exists in `/team`, when `uses` lists all of `/me` or all of `/me/flows`, and with `keepCopy`. A plain `move` of such a flow into `/team` is refused and points at `promote`. Private bots under `uses.bots` are reported but not shared: a bot acts with its owner's access, so sharing one is a separate decision.

## Bots as steps

`bots.run(name, input)` runs a bot (see the Bots section of the README) as a step and returns `{ summary, runId }`. It follows the subflow pattern: a durable `bot: <name>` step calls `FlowBrain` (`botStart`), which records a bot run whose id is a hash of the flow run id and the step name; the flow waits on `bot-<runId>`, which the bots service sends when the run closes; a `botResult` step reads how it ended.

The differences from a subflow:

- **The bot keeps its own access.** It acts as its owner with its own paths, tools and connections, so `uses.bots` is real access and is part of the scope hash. A teammate who adds a bot they don't own to a team flow pauses other people's triggers until they approve.
- **Input is owner-only.** A flow run may hand the bot input only when it runs as the bot's owner. The bot sees it fenced off as data.
- **Team flows only run team bots.** A bot shared with named people reads Slack as its owner in a flow run only when everyone who can see the flow can also see the bot, because what the bot returns is kept in the flow's run.
- **Test runs don't start the bot.** The call is captured like a write.
- **A busy bot is retried.** A bot does one job at a time (a flow step, a scheduled run or a webhook batch), so the start step retries with backoff. Requests people make in Slack don't hold it up.
- A bot run still going when its flow run ends is cancelled.

## Secrets

Flows that call APIs directly need keys. Keys are saved as secrets: per workspace (team) or per person (`scope: me`), encrypted, and each bound to the hosts it may be sent to. A flow declares the names it uses in `uses.secrets`, and its code calls `secret('NAME')`, which returns a placeholder (`__bs_secret_NAME__`), not the value. `FlowOutbound` finds placeholders in the URL, headers and text body of outgoing requests, checks that the flow declared the name and that the host is one the secret is bound to, swaps in the value, refuses to follow redirects, and scrubs the value from text responses. Flow code never holds a key, so it can't leak one into a doc, a log or another host.

A secret saved with no hosts is never put on a request. That is what a webhook's signing secret is: the trigger's `verify` names it, and the webhook handler reads it to check each incoming request.

A run uses the run-as person's own secret first, then the team's. `flow_run` and `flow_test` (and the Run dialog) can also take values for a single run; those may go to the flow's `uses.network` hosts, are stored encrypted on the run, and are deleted when it finishes. Schedules and webhooks need saved secrets, checked when the trigger is saved and again at each run. Adding a name to `uses.secrets` widens the scope, so other people's triggers pause until they approve. Webhook destinations can put a saved secret in a header with `{secrets.NAME}`.

## Differences from the proposal

- Each run gets its own Dynamic Worker (`run:<runId>:<codeHash>`) instead of one per code version. Runs of a team flow can act as different people, and a shared isolate could leak module-level state between them. It also lets outbound request logs land on the right run.
- Policy errors from `FlowBrain` (not allowed, invalid input) are thrown as `NonRetryableError`, so they fail the step at once instead of retrying.
- File-event triggers are not built yet.
