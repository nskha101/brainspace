// Before `wrangler deploy`: wait for bot runs that are working right now to finish.
//
// A deploy moves every bot onto the new code, and Cloudflare restarts a bot that is mid-run
// within the deferral window (see the deploy script). Runs pick up from their last checkpoint
// after a restart, but a call in flight at that moment may or may not have gone through, so
// it's better not to cut a run at all when a short wait avoids it.
//
// A run counts as working when it is queued or running and did something in the last
// ACTIVE_MINUTES. Older ones are already dead and the server will clear them. The wait gives
// up after DEPLOY_WAIT_MINUTES (default 15) and deploys anyway, so a stuck run can't block a
// release. DEPLOY_NOW=1 skips the wait.

import { execFileSync } from 'node:child_process'

const ACTIVE_MINUTES = 5
const POLL_SECONDS = 20
const maxMinutes = Number(process.env.DEPLOY_WAIT_MINUTES ?? 15)

if (process.env.DEPLOY_NOW === '1') {
  console.log('[deploy] DEPLOY_NOW=1: not waiting for bot runs.')
  process.exit(0)
}

function working() {
  const since = Date.now() - ACTIVE_MINUTES * 60_000
  const sql = `SELECT b.name AS bot, r.id AS run
    FROM bot_run r JOIN bot b ON b.id = r.bot_id
    WHERE r.status IN ('queued', 'running')
      AND (r.created_at >= ${since} OR EXISTS (SELECT 1 FROM bot_run_event e WHERE e.run_id = r.id AND e.at >= ${since}))`
  const out = execFileSync('npx', ['wrangler', 'd1', 'execute', 'brainspace', '--remote', '--json', '--command', sql], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  return JSON.parse(out)[0]?.results ?? []
}

const deadline = Date.now() + maxMinutes * 60_000
for (;;) {
  let runs
  try {
    runs = working()
  } catch (err) {
    // Not being able to look is no reason to block a deploy.
    console.warn(`[deploy] Couldn't check for running bots (${String(err.message ?? err).split('\n')[0]}). Deploying.`)
    process.exit(0)
  }
  if (!runs.length) {
    console.log('[deploy] No bot runs are working. Deploying.')
    process.exit(0)
  }
  const left = Math.ceil((deadline - Date.now()) / 60_000)
  if (left <= 0) {
    console.warn(`[deploy] Still ${runs.length} bot run(s) working after ${maxMinutes} minutes. Deploying anyway; they pick up from their last checkpoint.`)
    process.exit(0)
  }
  const names = [...new Set(runs.map((r) => r.bot))].join(', ')
  console.log(`[deploy] Waiting for ${runs.length} bot run(s) to finish: ${names}. Up to ${left} more minute(s); DEPLOY_NOW=1 skips this.`)
  await new Promise((r) => setTimeout(r, POLL_SECONDS * 1000))
}
