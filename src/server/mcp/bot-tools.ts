import { z } from 'zod'
import * as bots from '../services/bots'
import type { ToolDef } from './tools'

const botRef = z.string().describe('Bot name (e.g. "Monday competitor digest") or id.')

const settings = {
  description: z.string().max(300).optional().describe('One line on what it does, for the list of bots.'),
  icon: z.string().max(16).nullable().optional().describe('One emoji shown next to its name in the app, e.g. "🔭". Pick one that fits the job. Null removes it.'),
  model: z
    .string()
    .nullable()
    .optional()
    .describe('AI Gateway model id, like anthropic/claude-sonnet-5.5. It has to support tool calling. Omit (or null) for the workspace default; workspace_ai with listModels shows what there is.'),
  cron: z
    .string()
    .nullable()
    .optional()
    .describe('When it runs: five cron fields, e.g. "0 9 * * 1" = Mondays 09:00. At most every 15 minutes. Null for a bot that only runs when asked.'),
  timezone: z.string().optional().describe('IANA name for the schedule, e.g. America/New_York. Use the user\'s own. Default UTC.'),
  tools: z
    .array(z.string())
    .nullable()
    .optional()
    .describe('Limit the bot to these tools, e.g. ["read","search","db_query","append"]. Null (default) gives it every bot tool; bot_get lists them under allTools.'),
  connections: z.array(z.string()).nullable().optional().describe('The connections (slugs) the bot may call, from connections_list. It has none unless you list them here, so name each one its job needs. Passing this replaces the whole list.'),
  shell: z
    .boolean()
    .optional()
    .describe('Whether each run gets a Linux sandbox with a shell tool: bash, Python, Node.js, git, curl and the open internet, for jobs that need to run code, crunch a file or use a command-line tool. On by default. The sandbox starts empty on every run and holds no credentials. The bot copies files in and out of the brain with shell_put and shell_save, inside the paths it may touch, and gets a working folder (workDir on bot_get, /me/bots/<name> or /team/bots/<name>) for what it keeps between runs. Pass false for a bot that should never run code. For one that reads private or customer data but still needs to run code, keep the shell and pass shellInternet false.'),
  shellInternet: z
    .boolean()
    .optional()
    .describe('Whether the bot\'s sandbox can reach the internet. On by default. false cuts the sandbox off from every network: commands still run and Python, Node.js and the installed packages still work on files the bot copies in, but nothing can be downloaded or installed (no pip install, npm install, apt-get, curl or git clone), and nothing the bot read can be sent out through a command. Use false for a bot that takes requests or reads text from people outside the team, or that reads customer data. It does not change what the bot may do through its connections.'),
  webhook: z
    .boolean()
    .optional()
    .describe('true gives the bot a webhook URL (replacing any old one), returned once as webhookUrl: a POST to it wakes the bot, and the body reaches the run as data. false removes it. Use it when something outside should trigger the bot, like a monitor, a form or another system. A bot can have a schedule and a webhook.'),
  slack: z
    .boolean()
    .optional()
    .describe('true lets people in the workspace ask the bot things in Slack: it gets an @handle there (a Slack user group), and a message that mentions it starts a run whose answer is posted in the thread. People can also message the Brainspace app directly and start with the bot\'s name. A team bot answers any member of this Brainspace workspace; a private bot answers only you. Needs the workspace\'s Slack connection. false takes it out of Slack.'),
  slackHandle: z
    .string()
    .max(22)
    .nullable()
    .optional()
    .describe('Its Slack handle without the @, like "research-bot". Defaults to one made from the bot\'s name. Has to be free in that Slack workspace.'),
  slackWatch: z
    .object({
      channel: z.string().describe('The channel to watch: its ID (C0123ABCD) or #name. The Brainspace app has to be in it; it joins a public channel by itself, and a private one needs /invite first.'),
      contains: z.array(z.string().max(200)).max(5).optional().describe('Phrases a message must all contain to wake the bot, ignoring case, like ["Charge Failed", "Charge ID"]. Checked against everything the message shows, blocks and attachments included. Leave out to wake on every message.'),
    })
    .nullable()
    .optional()
    .describe('Wake the bot when a message is posted in a Slack channel, whoever posts it, another app included (a billing alert, a monitor, a form). Each new top-level message that has every phrase starts a run that is handed the message with its channel and ts; messages that land during a run wait for the next one. Nothing is posted for the bot: to reply under the message, give it the slack connection and have its instructions post with thread_ts set to that ts. The app\'s own posts, replies in threads and edits never wake it. On a private channel you have to be in the channel yourself, and a team bot\'s runs from it are private to you. One channel per bot. Null stops watching.'),
  canMessage: z
    .array(z.string())
    .max(20)
    .nullable()
    .optional()
    .describe('The bots this bot may send messages to, by name or id. They have to be your own bots. With some listed it gets a message_bot tool and is told what each of them does, so it can hand work over or pass on what it found: the message wakes the other bot, which starts a run of its own and acts on it under its own instructions. It can message no bot until you list some. The list is one-way: for the other bot to answer, list this one on it too. Passing this replaces the whole list, and null or [] clears it. If messageNote comes back, pass it on.'),
  paths: z
    .object({
      read: z.array(z.string()).optional().describe('Folders or files it may read, e.g. ["/team/research"].'),
      write: z.array(z.string()).optional().describe('Folders or files it may change, e.g. ["/team/research/digests"]. It may read these too.'),
    })
    .nullable()
    .optional()
    .describe('Limit what it may touch. Default: all of /team, plus your /me for a private bot. Give a bot only what its job needs.'),
}

export const BOT_TOOLS: ToolDef[] = [
  {
    name: 'bots_list',
    title: 'List bots',
    description:
      'Bots are agents that work on their own schedule: each has instructions, a model, tools, and the part of the brain it may touch. Lists the team\'s bots and your private ones, with their schedule, next run and last run. One has kind "workspace": the workspace\'s own bot, which people ask things in Slack as @Brainspace or with bot_run and a prompt. It acts as whoever asks, in /team, and can build flows, bots and artifacts.',
    schema: z.object({}),
    readOnly: true,
    run: async (actor) => bots.listBots(actor),
  },
  {
    name: 'bot_get',
    title: 'Get a bot',
    description: 'One bot: its instructions, schedule, model, tools, connections, paths, whether it has a shell, the bots it may message (canMessage) and the ones that may message it (messagedBy), and recent runs. Your own bots also show their memory, the notes a bot keeps between runs.',
    schema: z.object({ bot: botRef }),
    readOnly: true,
    run: async (actor, a) => bots.getBot(actor, a.bot),
  },
  {
    name: 'bot_create',
    title: 'Create a bot',
    description:
      'Set up a bot that does a job on a schedule, as you, without anyone opening a chat. Write instructions the way you would brief a colleague: what to check, where to write the result, what to skip. You choose the schedule from what the user asked for ("every Monday morning" is cron "0 9 * * 1" in their timezone; "keep an eye on" is usually hourly or daily, not every 15 minutes). A bot reads and changes docs and databases, calls connections, runs flows and can hand work to subagents, and can run commands in a Linux sandbox (shell: false takes that away); every change is versioned and shows in the activity log under the bot\'s name. Besides a schedule, a bot can be woken by a webhook (webhook: true), by messages in a Slack channel it watches (slackWatch), asked things in Slack by its @handle (slack: true), or run as a step of a flow (bots.run in flow code), or woken by a message from another of your bots that lists it in canMessage. Private by default; visibility "team" shares it and limits it to /team, and people shares it with only the people named. Tell the user the schedule and what it may touch, then run it once with bot_run to check it.',
    schema: z.object({
      name: z.string().max(60).describe('A name people will recognize in a list, e.g. "Monday competitor digest".'),
      instructions: z.string().describe('What to do on every run. The bot sees nothing else from this conversation.'),
      visibility: z.enum(['private', 'team']).optional().describe('private (default): only you see it, and it can use /team and your /me. team: everyone sees it and its runs, or only the people named in people, and it works in /team only. Shared with everyone it can\'t read Slack as you; shared with named people it still can, in runs you or your flows start. On connections where each person signs in with their own account it uses yours; loginNote says when, and what changes for Slack, so tell the user.'),
      people: z.array(z.string()).optional().describe('Share a team bot with only these people (emails, names or ids) instead of everyone. They and you see it and its runs, and can run it and ask it things. Passing people makes the bot a team bot.'),
      ...settings,
    }),
    minRole: 'member',
    run: async (actor, a) => bots.createBot(actor, a),
  },
  {
    name: 'bot_update',
    title: 'Change a bot',
    description:
      'Change a bot you own: its instructions, schedule, model, tools, connections, paths, shell, shellInternet, name, icon, visibility, who it is shared with, whether it answers in Slack, the Slack channel it watches, or the bots it may message (canMessage). Pass only what changes. enabled false pauses it and true resumes it (an admin can pause any team bot). Sharing a private bot with the team takes it out of your /me space. Any member can change the workspace\'s own bot (kind "workspace"): its name, icon, description, instructions, model, tools, connections, shell and whether it answers in Slack. Its visibility, schedule, webhook, Slack watch and paths are fixed, and it messages no other bots.',
    schema: z.object({
      bot: botRef,
      name: z.string().max(60).optional(),
      instructions: z.string().optional(),
      visibility: z.enum(['private', 'team']).optional(),
      people: z.array(z.string()).nullable().optional().describe('Who a team bot is shared with besides you (emails, names or ids). Replaces the list. null shares it with everyone.'),
      enabled: z.boolean().optional(),
      ...settings,
    }),
    minRole: 'member',
    run: async (actor, { bot, ...input }) => bots.updateBot(actor, bot, input),
  },
  {
    name: 'bot_run',
    title: 'Run a bot now',
    description:
      'Start a run now, without waiting for the schedule. Returns the run id; follow it with bot_run_get. Runs act as the bot\'s owner. The owner can add a request for this one run (prompt), e.g. "only look at last week". The workspace\'s own bot (kind "workspace") is different: any member can ask it, the prompt is the request and is required, and the run acts as you.',
    schema: z.object({ bot: botRef, prompt: z.string().max(4000).optional().describe('An extra request for this run only. Owner only, except for the workspace\'s own bot, where it is what you are asking.') }),
    minRole: 'member',
    run: async (actor, a) => bots.runBot(actor, a.bot, a),
  },
  {
    name: 'bot_runs',
    title: 'Bot runs',
    description: 'Recent runs, newest first, with what each bot said it did and what started each one (schedule, a person, a webhook, a flow, a message in the Slack channel it watches, or a message from another bot). Filter by bot or status.',
    schema: z.object({
      bot: botRef.optional(),
      status: z.enum(['queued', 'running', 'succeeded', 'failed', 'cancelled']).optional(),
      limit: z.number().int().min(1).max(200).optional(),
    }),
    readOnly: true,
    run: async (actor, a) => bots.listRuns(actor, a),
  },
  {
    name: 'bot_run_get',
    title: 'Get a bot run',
    description: 'One run step by step: what the bot said, each tool it called with the result, its subagents, and how it ended. A run marked private (asked in a private Slack channel) opens only for the person who asked.',
    schema: z.object({ runId: z.string() }),
    readOnly: true,
    run: async (actor, a) => bots.getRun(actor, a.runId),
  },
  {
    name: 'bot_spend',
    title: 'Bot spend',
    description:
      'What bots spent on their model over the last days (30 by default, 90 at most): the total, then by bot, by model and by day (UTC), with runs and input, output and cached tokens for each (cachedTokens is the part of inputTokens read from the prompt cache; tokens is everything, and also counts older runs whose input and output were not split). cost is US dollars at Vercel AI Gateway\'s list price for the model when each turn ran, so it is an estimate of the bill, not the bill. unpricedRuns counts runs that used tokens but have no cost: ones from before costs were recorded, or on a model the gateway lists no price for. Pass bot for one bot. Each run\'s own cost is on bot_runs and bot_run_get.',
    schema: z.object({ bot: botRef.optional(), days: z.number().int().min(1).max(90).optional() }),
    readOnly: true,
    run: async (actor, a) => bots.botSpend(actor, a),
  },
  {
    name: 'bot_run_cancel',
    title: 'Cancel a bot run',
    description: 'Stop a run that is queued or running. Changes it already made stay; undo them with restore_version if needed.',
    schema: z.object({ runId: z.string() }),
    minRole: 'member',
    run: async (actor, a) => bots.cancelRun(actor, a.runId),
  },
  {
    name: 'bot_delete',
    title: 'Delete a bot',
    description: 'Delete a bot, its schedule, its memory and its run history. What it wrote stays. Your own bots, or any team bot if you are an admin. The workspace\'s own bot can be paused but not deleted. Confirm with the user first; to stop a bot for a while, pause it with bot_update instead.',
    schema: z.object({ bot: botRef }),
    minRole: 'member',
    destructive: true,
    run: async (actor, a) => bots.deleteBot(actor, a.bot),
  },
]
