import handler, { createServerEntry } from '@tanstack/react-start/server-entry'
import { handleRaw } from './server/http'
import { handleExtractBatch, type ExtractMessage } from './server/services/extract'
import { runDueSchedules } from './server/services/flows'

export { WorkspaceLive } from './server/live'
// Folder databases: each one is a SQLite database in its own Durable Object.
export { BrainDatabase } from './server/databases/object'
// Flows: the Workflow class, the sandbox's bindings back into Brainspace, and
// the library class that tags workflow instances (must be a top-level export).
export { FlowWorkflow, FlowBrain, FlowOutbound } from './server/flows/runtime'
export { DynamicWorkflowBinding } from '@cloudflare/dynamic-workflows'
// Bots: each bot is an agent that schedules itself, and its subagents are child agents.
export { BrainBot, BrainBotWorker } from './server/bots/agent'
// The shell: a bot run's Linux sandbox, one container per run.
export { BotSandbox } from './server/bots/sandbox'

const entry = createServerEntry({
  async fetch(request) {
    const raw = await handleRaw(request)
    if (raw) return raw
    return handler.fetch(request)
  },
})

export default {
  fetch: entry.fetch,
  // Text extraction jobs (PDF, Word...) run here, with retries and no 30-second limit.
  async queue(batch: MessageBatch<ExtractMessage>) {
    await handleExtractBatch(batch)
  },
  // Every minute: start flow schedules that are due, and check the mailboxes of Gmail triggers.
  async scheduled(controller: ScheduledController) {
    const now = new Date(controller.scheduledTime)
    await Promise.all([
      runDueSchedules(now),
      import('./server/services/gmail-trigger').then((m) => m.runDueMailboxes(now)).catch((err) => console.error('[gmail] tick failed', err)),
    ])
  },
}
