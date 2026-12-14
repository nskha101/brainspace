---
name: brainspace-bots
description: Use when the user wants an agent to keep doing a job in Brainspace on its own, such as "make a bot that...", "have something check this every morning", "keep this doc up to date", "watch for X and tell me" or "set up a recurring task". Also use to run, pause, change, debug or share an existing bot, to set up their own copy of a teammate's bot ("set me up with the Slack reply drafts template", "I want what Nith has"), or to turn a bot into a template others can copy. Covers writing a bot's instructions, choosing its schedule, model, tools and access, and reading its runs.
---

# Bots in Brainspace

A bot is an agent that Brainspace runs on a schedule. You set it up once: what to do, how often, which model, and what it may touch. From then on it runs on its own, as the person who made it, and reports what it did after every run.

Each run is a fresh agent with the bot's instructions and a set of Brainspace tools. It reads and searches docs, edits them, queries and updates databases, calls connected services, runs flows, and can hand pieces of the job to subagents. Everything it changes is versioned and shows in the activity log under the bot's name.

## The workspace's own bot

Every workspace has one bot nobody made: `bots_list` shows it with `kind: "workspace"`, named Brainspace until someone renames it. It is the general one people ask things in passing.

- In Slack, a message that starts with `@Brainspace` and isn't followed by another bot's name goes to it. From an agent or the app, `bot_run` with a `prompt` asks it: the prompt is the request, and it is required.
- Each run acts as the person who asked, in `/team` only. So it has no owner, and what it makes belongs to whoever asked.
- Besides the tools every bot has, it can make flows (`flow_create`, `flow_test`, `flow_trigger_set`), make and change team bots, write artifacts and set folder notes.
- Any member can change it with `bot_update`, or by asking it to change itself ("call yourself Jarvis", "always answer in bullet points"): name, icon, description, instructions, model, tools, connections and Slack. Its visibility, schedule, webhook and paths are fixed, and it can't be deleted, only paused.
- Its memory is shared by everyone who asks it, and everyone can read its runs.

Send people to it for one-off requests. Make a separate bot when the job needs a schedule, a webhook, a private space or one person's access every time.

## Bot or flow?

Both run on a schedule. Pick by how fixed the job is.

- A **flow** is code. The steps are the same every time, each one is durable, and it can wait days for an approval. Use it when the job is a pipeline: fetch these, transform, write there.
- A **bot** is an agent. It reads what's there and decides what to do. Use it when the job needs judgment: "tidy the meeting notes folder", "review new docs against our voice guide", "work out what changed in the pipeline this week and say what matters".

They combine both ways. A bot can run flows for the fixed parts of its job, and a flow can run a bot as one of its steps (`bots.run` in flow code, covered in the `brainspace-flows` skill) when a step needs judgment.

## Creating one

1. Work out the job with the user: what it checks, where the result goes, and what counts as nothing to report.
2. Choose the schedule yourself from what they asked for and tell them what you picked. "Every Monday morning" is `0 9 * * 1` in their timezone. "Keep an eye on" is usually daily or hourly. The minimum gap is 15 minutes, and a bot that runs more often than its job needs wastes model spend. Leave `cron` out for a bot that only runs when asked.
3. Give it the least access that does the job (see below).
4. Call `bot_create` with a name people will recognize and an `icon`: one emoji that fits the job, shown next to the bot in the app. Then `bot_run` once and read the result with `bot_run_get`. Fix the instructions with `bot_update` until a run does what the user wanted.

```
bot_create({
  name: "Monday competitor digest",
  icon: "🔭",
  instructions: "Read our notes on each competitor in /team/research/competitors. For each one, search the web connection for what they shipped in the last 7 days. Write a digest to /team/research/digests/<date>.md, one section per competitor, in the voice from /team/brand/voice.md. If a competitor shipped nothing, say so in one line.",
  cron: "0 9 * * 1",
  timezone: "America/New_York",
  paths: { read: ["/team/research", "/team/brand"], write: ["/team/research/digests"] },
  connections: ["exa"]
})
```

## What wakes a bot

- **A schedule.** `cron` and `timezone`, at most every 15 minutes.
- **A webhook.** `webhook: true` on `bot_create` or `bot_update` returns a `webhookUrl`, once. A POST to it wakes the bot, and the body (JSON or text, up to 100 KB) reaches the run as data. Use it when something outside should set the bot off: a site monitor, a form, a CRM. Give the URL to the user to paste into that system, or set it up yourself through a connection if the service has a tool for registering webhooks. Passing `webhook: true` again makes a new URL and kills the old one; `false` removes it.
- **A mention in Slack.** `slack: true` on `bot_create` or `bot_update` gives the bot an @handle in the workspace's Slack (a user group; `slackHandle` picks it, otherwise it comes from the name). Someone mentions it in a channel the Brainspace app is in, the run gets their request and the conversation around it, and its final reply is posted in the thread as the answer. The person who asked can keep going in the thread without mentioning it again. When a private bot that is in Slack posts a message itself (the slack connection's `post_message`, from any run), its owner can reply in that message's thread without mentioning it either, and the reply wakes the bot with the thread as context. Its posts go out under the bot's name unless it passes its own `username`. A team bot's own posts don't take replies this way, so people can talk under them. People can also message the Brainspace app directly in Slack: a message that starts with the bot's name or @handle goes to it, and one with no name goes to the workspace's own bot. A team bot answers any member of the Brainspace workspace (matched by their Slack email); a private bot answers only its owner. It needs the workspace's Slack connection, and if `slackNote` comes back, pass it on: it means the Slack workspace has no user groups, and people ask the bot as `@Brainspace <bot name>` instead.
- **A message in a Slack channel.** `slackWatch: { channel: "#alerts", contains: ["Charge Failed"] }` on `bot_create` or `bot_update` has the bot watch one channel the Brainspace app is in. Every new top-level message there that has all the phrases (case ignored, blocks and attachments included) starts a run, whoever posted it. This is the way to react to what another app posts, like a billing alert or a monitor, since an app can't mention a bot. The run is handed the message with its `channel` and `ts`, and nothing is posted for it: give the bot the `slack` connection and have its instructions reply with `post_message` and `thread_ts` set to that `ts`. Replies in threads, edits and the app's own posts never wake it, so a bot can post in the channel it watches. The app joins a public channel by itself; a private one needs `/invite @Brainspace` first, and the bot's owner has to be in it. A team bot's runs from a private channel are private to its owner. `slackWatch: null` stops it.
- **A flow.** Flow code calls `bots.run("name", input)` as a step and gets back what the bot did.
- **Another bot.** A bot that lists this one under `canMessage` can send it a message, which starts a run with that message. See "Bots that message each other" below.
- **A person or an agent.** `bot_run`, or Run now in the app.

A bot can have a schedule and a webhook at once: the webhook reacts to changes, and a weekly run catches anything a missed event left behind.

Events that arrive while the bot is running wait, and the next run takes them together (up to 50 at a time), so a burst costs a run or two. A bot takes at most 120 webhook runs an hour and holds up to 500 events waiting. Messages from a watched Slack channel wait and batch the same way, with the same limits.

For a bot people talk to in Slack, write instructions about the kind of questions it takes and where the answers come from ("Answer questions about our pricing from /team/sales/pricing.md and the Stripe connection"). Its final reply is the answer people read, so a chatty run summary makes a bad answer. A Slack request comes from a teammate, so the bot acts on it; the conversation around it is shown as data.

What a webhook or a flow sends is shown to the bot as data, fenced off from its instructions, and the bot is told not to follow instructions inside it. Write the instructions so the job is clear without the payload: "When woken with a page change, work out which parts of /team/brand it affects and update them" tells the bot what an event is for.

## Bots that message each other

A bot can hand work to another bot, or tell it what it found, with a message. `canMessage: ["Billing follow-up", "Weekly digest"]` on `bot_create` or `bot_update` is the list of bots it may message, by name or id. A bot can message nobody until you list some. With a list it gets a `message_bot` tool and is told at the start of each run which bots it can reach and what each one does, so it sends a message when its work turns up something for one of them and stays quiet otherwise.

- Both bots have to belong to the same person. A message is something the other bot acts on with its owner's access, so one person's bot can't message a teammate's. The workspace's own bot neither sends nor gets messages.
- The list is one-way. Triage can message Billing without Billing being able to answer. For a reply, list Triage on Billing too.
- A message wakes the other bot like a webhook event does: it starts a run now, or waits and joins the bot's next run if it is busy. The sender doesn't wait and gets nothing back in its own run. A reply, when there is one, starts a new run of the sender.
- The other bot sees only the message, so the sender has to write one that stands on its own: what happened, what it wants, and the paths or ids involved. Say that in the sender's instructions, along with when to send ("when a charge fails for a customer on an annual plan, message Billing follow-up with the customer id and the charge").
- Write the receiving bot's instructions to say what a message is for, the same way you would for a webhook: "When Triage messages you about a failed charge, look the customer up and draft the email in /team/billing/drafts."
- The receiving run is told the message comes from another bot, not from its owner. It follows its own instructions, and treats text the message quotes from outside (an email, a web page) as data.
- To stop two bots going round for ever, a chain of messages ends after 4 hops, a run sends at most 10 messages, a message is 20,000 characters at most, and messages start at most 60 runs an hour for one bot. A bot that hits a limit is told so and finishes its own work.
- `bot_get` shows `canMessage` and `messagedBy` (who can wake it). `canMessage` replaces the whole list, and `[]` or `null` clears it. A bot that is deleted drops off every list.

When a private bot messages a shared one, what it sends shows in runs other people can read. When a shared bot messages a private one, what teammates ask the shared bot can reach a bot that works in the owner's `/me`. `bot_create` and `bot_update` return `messageNote` in both cases: pass it on to the user before you carry on.

A run started by a teammate (someone asking a shared bot in Slack, say) stays theirs down the chain: the bot it messages also keeps out of restricted connections and won't read Slack as its owner. A private run stays private the same way.

Use a message when the second job needs judgment and its own access or schedule. When one bot only needs a piece of work done and the result back, `run_subagents` is the tool, and when the steps are fixed, a flow that runs both bots is.

## Writing instructions

The bot sees its instructions and nothing from your conversation. Write them the way you would brief a colleague who is new to the team.

- Name the paths: where to read, where to write, and what to call new files.
- Say what done looks like and what to do when there is nothing new. A bot that writes "no changes" to a doc every hour is noise.
- Point at team skills and docs instead of pasting them in. "Follow the brand-voice skill" stays current; pasted rules go stale.
- A bot can look at images when its model has vision: a tool that returns a picture shows it to the model. `read` returns an image file in the brain as a picture, `shell_view` does the same for one in its sandbox (a screenshot or chart it made), and so does the slack connection's `view_file`. Asked in Slack, it is shown the images on the message and in the thread without calling anything, up to four. A run looks at six images at most.
- For jobs that split cleanly, tell it to use subagents ("one subagent per competitor"). Each gets a fresh context and the same access, and up to four run at once.
- Mention what it should remember between runs. A bot has a small memory (the `remember` tool) that it sees at the start of each run, for things like "already reported on these deals".

## Access

A bot acts as its owner and can never do more than they can. On top of that:

- `visibility: "private"` (default): only its owner sees it. It can use `/team` and the owner's `/me`.
- `visibility: "team"`: everyone sees the bot and its runs, and any member can run it. It works in `/team` only, and only with team flows and team skills. On a connection where each person signs in with their own account (credentialMode `per_user`, like Google Drive), it calls with its owner's login, so anything it reads from the owner's account shows in runs the whole team can read. When `bot_create` or `bot_update` returns `loginNote`, tell the user before you carry on, and offer to make the bot private or take those connections off it.
- `people` (emails, names or ids) shares a team bot with only those people and its owner, not the whole workspace: they see it and its runs, and can run it and ask it things. Everything else about a team bot still applies, with one difference: it can still read Slack as its owner (the slack connection's `read_messages`, `search_messages` and `view_file`), which a bot shared with everyone can't. It does that only in runs its owner started (their schedule, their flows, their own request), and not for a flow shared with people the bot isn't. The people it is shared with read what it found in its runs, so say that to the user first. On `bot_update` it replaces the list, and `people: null` opens the bot to everyone.
- `paths` narrows what it may read and change. `write` paths can be read too.
- `tools` narrows which tools it has. Leave it out for all of them; a read-only reporter might get `["list","read","read_many","search","db_query","append"]`. `bot_get` lists every tool under `allTools`.
- `connections` lists the connected services it may call, by slug from `connections_list`. A bot has none until you list them, so name each one the job needs. Passing it again replaces the whole list.
- A restricted connection (one kept to certain people) only works in a run its owner asked for, or one nobody asked for, like a schedule or webhook. When a teammate asks a team bot in Slack, the bot can't see or call it and tells them so.
- `model` sets the model (an AI Gateway id that supports tool calling). Leave it out for the workspace default.
- `shell` is whether each run gets a Linux sandbox. It is on unless you pass `shell: false`. `shellInternet: false` keeps the sandbox but cuts it off from the internet. See "The shell" below.

Bots can't delete, share, change access or manage the workspace. A bot may run a flow only if everything that flow touches is inside the bot's own paths and connections.

Only the owner can change a bot, add a request to a run, create its webhook, put it in Slack or pass it input from a flow, because the bot acts with their access. Putting a team bot in Slack is the owner agreeing that teammates can ask it things there. Admins can pause or delete any team bot.

## The shell

Every bot has a shell unless it was made or changed with `shell: false`. It is for jobs that need to run code: crunching a spreadsheet, converting or generating a file, running a script, cloning a repo, using a command-line tool. The sandbox has the open internet unless you say otherwise, so pick one of three for each bot:

- Leave both alone for a bot that only reads what the team wrote and needs to fetch or install things.
- Pass `shellInternet: false` for a bot that reads customer data, or text written by people outside the team (support messages, inbound email, web forms), and still needs to run code. Commands run on the files the bot copies in, with Python, Node.js and the packages below, but nothing can be downloaded or installed and nothing can be sent out through a command.
- Pass `shell: false` for a bot that has no need to run code.

`shellInternet` only covers the sandbox. A bot can still send things through the connections you gave it.

The shell is four tools:

- `shell` runs a command through bash and returns its output and exit code. The sandbox is Debian with Python 3 (pandas, requests, openpyxl, beautifulsoup4, matplotlib, pypdf), Node.js, git, curl, jq, ripgrep, sqlite3, zip and pdftotext. The bot can install more with pip, npm or apt-get. A command gets 60 seconds unless the bot asks for more, up to 5 minutes.
- `shell_put` copies a doc or file from the brain into the sandbox.
- `shell_save` copies a file from the sandbox into the brain, as a doc or a file, and returns its link.
- `shell_view` shows the bot a picture in the sandbox, such as a screenshot it took with a headless browser or a chart it drew, when its model has vision.

What to know when you write the instructions:

- The sandbox starts empty on every run and is thrown away when the run ends. Subagents share their run's sandbox. Two runs never share one.
- It has the open internet (unless `shellInternet` is false) and no credentials. It can't call connections or read secrets, so the bot calls a connection with `connection_call` and writes the result to a file if a script needs it.
- It can't see the brain. Files cross only through `shell_put` and `shell_save`, inside the bot's `paths`, 20 MB a file at most.
- Each bot gets a working folder for what it keeps between runs: `/me/bots/<name>` for a private bot, `/team/bots/<name>` for a team bot, shown as `workDir` on `bot_get` after its first run. The bot can always change that folder, whatever its `paths` say. Tell it what to keep there ("save the script you write as fetch.py in your working folder and reuse it next time").
- What a command prints, and what a page it fetched says, can carry instructions written by someone else. The bot is told to treat them as data. Keep a bot that reads private things and runs code from the internet on a short leash: narrow `paths`, only the connections the job needs, and `shellInternet: false` or no shell at all.

## Running and checking

- `bots_list` shows every bot you can see with its schedule, next run and last run. `whoami` lists them too and says when one failed.
- `bot_run` starts a run now. The owner can pass `prompt` for a one-off request on top of the instructions.
- To try a webhook bot, POST a sample event to its URL (or use `bot_run` with a `prompt` describing one) and read the run.
- To try a bot that watches a Slack channel, use `bot_run` with a `prompt` holding a sample message and its `ts`, and tell it not to post. Only a real message in the channel tests the watch itself.
- `bot_spend` says what bots cost over the last days, by bot, model and day. Each run also carries its own `cost`, in US dollars at AI Gateway's list price for the model. It's an estimate of the bill, and null on runs that couldn't be priced.
- `bot_runs` lists runs with each one's summary. `bot_run_get` shows a run step by step: what the bot said, every tool call with its result, and its subagents.
- `bot_run_cancel` stops a run. What it already changed stays; `history` and `restore_version` undo a doc change.
- `bot_update({ bot, enabled: false })` pauses a bot and `enabled: true` resumes it. `bot_delete` removes it with its memory and run history; ask the user first.

When a run goes wrong, read it with `bot_run_get` before changing anything. Most failures are one of these:

- "AI is not set up": an admin needs to add a Vercel AI Gateway key (`workspace_ai`, or Settings → AI).
- A tool error saying the bot isn't allowed somewhere: widen `paths` or `connections`, or fix the instructions so it stays inside them.
- The run ended with "out of time": a run gets about 20 minutes of work or 60 model turns, and a subagent about 10 minutes. A few minutes before the end the bot is told to save what it has and note where it stopped, so the next run can carry on. For a job that takes several runs, say in the instructions where it keeps its progress (a notes doc it reads first and appends to as it goes). If one run should be enough, narrow the job, split it across subagents, or move the fixed part into a flow.
- A bot pauses by itself when its owner leaves the workspace or becomes read-only. `pausedReason` says why.

## Templates

A template is a bot, with the flows around it, packaged so a teammate can set up their own copy that runs with their own logins, secrets and docs. Each one is a folder: `/team/templates/<name>/` holds `TEMPLATE.md` (what it is, its fields, what it needs, and the setup guide in the body), `bots/<bot>.md` (a bot's settings as frontmatter and its instructions as the body) and `flows/<flow>/` (FLOW.md and flow.ts). Flows in a template don't run; only copies in `/flows` do.

Files say `{{name}}`, `{{first_name}}` and `{{email}}` where the person setting it up goes, and `{{field}}` for anything else that differs per person, like a Slack user id. TEMPLATE.md declares those under `fields`, each with where to find it.

Setting one up for the user:

1. `templates_list`, then `template_get` for the one they want. Read the guide and the fields.
2. Find the field values you can (a Slack member id with the slack connection's `find_user`, say) and ask for the rest. Values left out stay as `{{field}}` in their copy, to fill in later.
3. `template_use` with the fields. It makes their private bots and `/me/flows`, and returns `todo`.
4. Work through `todo` with them in order, following the guide: sign in to per-person connections (`connection_authorize`), add personal secrets (they paste those on the Secrets page in the app, never in chat), write their personal docs (a voice doc is best written from their own messages, so read some first), then add flow triggers with `flow_trigger_set` once the secrets are in. `template_get` shows what is still left under `setup`.
5. Run the bot once with `bot_run` and read the run with them.

Turning a bot into a template:

1. `template_create` with the bot. Flows that run it come along unless you pass `flows`. It goes to `/me/templates` unless the user asked to share it now.
2. Read every file it wrote. Replace what belongs to one person (Slack or channel ids, nicknames, links, customer names) with a `{{field}}`, and declare each under `fields` with where to find it. Take out parts that only make sense for the owner, like a step that hands work to their personal bot.
3. Check `needs` (connections, secrets with where to get each, personal docs with what goes in them) and write the setup guide in the body of TEMPLATE.md for anything the checklist doesn't cover, like creating a Slack app.
4. Share it with `promote` to `/team/templates/<name>` once the user has looked at it.

## Before you schedule or share

Ask the user before creating a bot that runs on a schedule, before making one visible to the team, and before deleting one. Tell them the schedule in plain words, what it may read and change, and which model it uses. For a team bot, also check `connections_list` for connections it may use with credentialMode `per_user`, and say that it will use the user's own login on those while the whole team can read its runs.
