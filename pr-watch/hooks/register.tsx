import type { EngineInterface, Register } from 'claude-code'
import type { PrRef, RunRef } from './gh.ts'
import { ghOf, prRefOf, runRefOf } from './gh.ts'
import { commit, ledgerKey, loadLedger, pruneLedgers, runLedgerKey, unseen } from './ledger.ts'
import { claimTask, ownsTask, pruneOwners, WRITING_TOOLS } from './owner.ts'
import type { TaskLabel } from './messages.ts'
import { BACKOFF_LABEL, errorText, eventLine, promptText, rulesSection, runLabel, shortLine, watchLabel } from './messages.ts'
import type { Ledger, PollConfig, RunLedger } from './poll.ts'
import { newLedger, newRunLedger, pollPr, pollRun } from './poll.ts'
import type { TaskCall } from './taskWrites.ts'
import { writeDeployNote, writeStatus } from './taskWrites.ts'
import type { Json } from './watchSet.ts'
import { jiraIdOf, parseJson, taskId, touchedTaskIds } from './watchSet.ts'
import type { Action, Items } from './watchState.ts'
import { act, addToWatch, dropRun, loadWatch, parseCommand, parseTool, startRun, USAGE, watchedRuns } from './watchState.ts'

const TASK_SERVER = 'task-manager'
const TASK_PREFIX = 'mcp__task-manager__'
const BAND = { plugin: 'pr-watch', key: 'band' } as const
const POLL_MS = 60_000
const BACKOFF_MS = 10 * 60_000
const FAIL_LIMIT = 6
const WATCHED: ReadonlySet<string> = new Set(['draft', 'open', 'pipeline_pass', 'approved', 'merged'])
const DISPATCH = /\bgh\s+workflow\s+run\b/
const WATCH_DESCRIPTION =
  'Starts, stops or lists what pr-watch follows in this session: tasks (their PRs), single PRs (by url) and workflow runs (by url). A `gh workflow run` that prints its run URL is watched automatically. When work moves to the next task, stop the old one: stop mutes it for this session.'

type Config = PollConfig & { followUp: string }
type Watched = { pr: PrRef; task: TaskLabel }

class TaskManagerAbsent extends Error {}

let running = false
let fails = 0
let isLoud = false
let nextAt = 0

// Names this plugin and the Claude session in the task-manager's call log (#641); the server strips it.
const tagged = async ($: EngineInterface, args: Json): Promise<Json> => ({
  ...args,
  _client: { name: 'pr-watch', session: await $.session.id() },
})

const taskCall =
  ($: EngineInterface): TaskCall =>
  async (tool, args) => {
    const result = await $.mcp.call(TASK_SERVER, tool, await tagged($, args))
    const block = result.content.find(b => b.type === 'text')
    const answer = block?.type === 'text' ? parseJson(block.text) : undefined
    if (result.isError || answer === undefined || answer.error !== undefined) {
      throw new Error(`task-manager ${tool}: ${String(answer?.error ?? 'failed')}`)
    }

    return answer
  }

async function setBand($: EngineInterface, labels: string[]): Promise<void> {
  const { value = [] } = await $.state.get(BAND)
  if (value.join('\n') !== labels.join('\n')) await $.state.set(BAND, labels)
}

async function branchTaskIds($: EngineInterface, call: TaskCall): Promise<number[]> {
  const branch = await $.process.run(['git', 'branch', '--show-current']).catch(() => undefined)
  const jira = branch?.exitCode === 0 ? jiraIdOf(branch.stdout.trim()) : undefined
  if (jira === undefined) return []
  const answer = await call('getByExternalId', { externalId: jira })

  return Array.isArray(answer.tasks) ? (answer.tasks as Json[]).flatMap(t => taskId(t.id) ?? []) : []
}

// The watch set grows only; an epic brings its children, so their PRs are watched too.
// Only the task's owner polls its PRs: the ledger is shared, so another session's poll would consume the events.
async function watchedPrs($: EngineInterface, call: TaskCall): Promise<Watched[]> {
  const watch = await loadWatch($)
  const muted = new Set(watch.muted?.tasks ?? [])
  const mutedPrs = new Set(watch.muted?.prs ?? [])
  let start: number[]
  try {
    start = [...watch.taskIds, ...(await branchTaskIds($, call))]
  } catch {
    throw new TaskManagerAbsent()
  }
  const queue = [...new Set(start)].filter(id => !muted.has(id))
  const ids = new Set(queue)
  const prs = new Map<string, Watched>()
  const session = await $.session.id()
  const now = await $.clock.now()
  for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
    const task = (await call('getById', { id }).catch(() => undefined))?.task as Json | undefined
    if (task === undefined) continue
    if (Array.isArray(task.children)) {
      for (const child of task.children as Json[]) {
        const childId = taskId(child.id)
        if (childId !== undefined && !ids.has(childId) && !muted.has(childId)) {
          ids.add(childId)
          queue.push(childId)
        }
      }
    }
    const open = (Array.isArray(task.prs) ? (task.prs as Json[]) : []).flatMap(entry => {
      const pr = typeof entry.url === 'string' && WATCHED.has(String(entry.status)) ? prRefOf(entry.url) : undefined
      return pr === undefined || prs.has(pr.url) || mutedPrs.has(pr.url) ? [] : [pr]
    })
    if (open.length === 0 || !(await ownsTask($, id, session, now))) continue
    for (const pr of open) prs.set(pr.url, { pr, task: { id, title: String(task.title ?? '') } })
  }
  await addToWatch($, [...ids])

  return [...prs.values()]
}

async function watchPr($: EngineInterface, call: TaskCall, cfg: Config, { pr, task }: Watched, lines: string[]): Promise<string | undefined> {
  const key = ledgerKey(pr)
  const stored = await loadLedger<Ledger>($, key)
  if (stored?.phase === 'done') return undefined
  const ledger = stored ?? newLedger()
  const now = await $.clock.now()
  const { status, events } = await pollPr(ghOf($), pr, ledger, now, cfg, stored === undefined)
  const fresh = await unseen($, key, ledger, events)

  if (status !== undefined) await writeStatus(call, pr.url, status)
  for (const event of fresh) {
    if (event.note === true && ledger.quiet !== true) await writeDeployNote(call, pr.url, shortLine(pr, event))
  }
  await commit($, key, ledger, fresh)
  for (const event of fresh) {
    if (event.toast === true) $.ui.toast(shortLine(pr, event))
    if (!event.turn || ledger.quiet === true) continue
    lines.push(eventLine(pr, task, event))
  }

  return watchLabel(pr, status, ledger, cfg.workflow)
}

async function watchRun($: EngineInterface, run: RunRef, lines: string[]): Promise<string | undefined> {
  const key = runLedgerKey(run)
  const ledger = (await loadLedger<RunLedger>($, key)) ?? newRunLedger()
  const events = await pollRun(ghOf($), run, ledger, await $.clock.now())
  const fresh = await unseen($, key, ledger, events)
  await commit($, key, ledger, fresh)
  for (const event of fresh) {
    if (event.toast === true) $.ui.toast(event.line)
    if (event.turn) lines.push(event.line)
  }
  if (ledger.phase === 'done') await dropRun($, run)

  return runLabel(run, ledger)
}

async function answer($: EngineInterface, parsed: { action: Action; items: Items } | undefined): Promise<string> {
  if (parsed === undefined) return USAGE
  const { value: band = [] } = await $.state.get(BAND)

  return act($, taskCall($), parsed.action, parsed.items, band)
}

async function cycle($: EngineInterface, cfg: Config): Promise<void> {
  const call = taskCall($)
  let watched: Watched[]
  try {
    watched = await watchedPrs($, call)
  } catch (error) {
    // No task-manager in this session: no PRs to watch, runs still are.
    if (!(error instanceof TaskManagerAbsent)) throw error
    watched = []
  }
  const lines: string[] = []
  const labels: string[] = []
  let failure: string | undefined
  for (const run of await watchedRuns($)) {
    try {
      const label = await watchRun($, run, lines)
      if (label !== undefined) labels.push(label)
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error)
      labels.push(`run ${run.id} poll failed`)
    }
  }
  for (const entry of watched) {
    try {
      const label = await watchPr($, call, cfg, entry, lines)
      if (label !== undefined) labels.push(label)
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error)
      labels.push(`#${entry.pr.number} poll failed`)
    }
  }
  await setBand($, labels)
  if (lines.length > 0) void $.prompt.submit({ text: promptText(lines) })
  if (failure !== undefined) throw new Error(failure)
}

async function tick($: EngineInterface, cfg: Config): Promise<void> {
  if (running) return
  const now = await $.clock.now()
  if (now < nextAt) return
  running = true
  try {
    await cycle($, cfg)
    if (isLoud) $.ui.toast('pr-watch recovered')
    fails = 0
    isLoud = false
    nextAt = 0
  } catch (error) {
    fails += 1
    if (fails >= FAIL_LIMIT) {
      nextAt = now + BACKOFF_MS
      await setBand($, [BACKOFF_LABEL])
      if (!isLoud) {
        isLoud = true
        const reason = error instanceof Error ? error.message : String(error)
        $.ui.toast(`pr-watch error: ${reason}`)
        void $.prompt.submit({ text: errorText(reason) })
      }
    }
  } finally {
    running = false
  }
}

export const register: Register = (on, options) => {
  const cfg: Config = {
    workflow: typeof options.deployWorkflow === 'string' && options.deployWorkflow !== '' ? options.deployWorkflow : 'deploy-dev.yml',
    followUp: typeof options.deployFollowUp === 'string' ? options.deployFollowUp : '',
  }

  on('session.start', async ($, e, next) => {
    const started = await next(e)
    try {
      const now = await $.clock.now()
      await pruneLedgers($, now)
      await pruneOwners($, now)
    } catch {
      // A full or unreadable store only costs the prune.
    }
    $.clock.every(POLL_MS, () => void tick($, cfg))
    await $.command.register({
      name: 'pr-watch',
      description: 'Watch runs, PRs and tasks in this session',
      argumentHint: '[start|stop] #task|<pr url>|<run url> ... | list',
    })
    await $.tool.register({
      name: 'watch',
      description: WATCH_DESCRIPTION,
      inputSchema: {
        type: 'object',
        properties: {
          action: { enum: ['start', 'stop', 'list'] },
          tasks: { type: 'array', items: { type: 'integer' } },
          prs: { type: 'array', items: { type: 'string' } },
          runs: { type: 'array', items: { type: 'string' } },
        },
        required: ['action'],
      },
    })

    return started
  })

  on('command.run', { command: 'pr-watch' }, async ($, e) => ({ text: await answer($, parseCommand(e.args)) }))
  on('tool.run', { tool: 'mcp__pr-watch__watch' }, async ($, e) => ({ result: await answer($, parseTool(e as unknown as Json)) }))

  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const result = await next(e)
    try {
      const dispatched = result.deny === undefined && result.isError !== true && DISPATCH.test(String(e.command))
      const run = dispatched ? runRefOf(result.text ?? '') : undefined
      if (run !== undefined && (await startRun($, run))) $.ui.toast(`pr-watch: watching run ${run.id}`)
    } catch {
      // Watching must never fail a Bash call.
    }

    return result
  }).catch(($, e, next) => next(e))

  on('tool.call', { tool: /^mcp__task-manager__/ }, async ($, e, next) => {
    const result = await next(e)
    try {
      if (result.deny === undefined && result.isError !== true) {
        const tool = String(e.tool).slice(TASK_PREFIX.length)
        const ids = touchedTaskIds(tool, e as unknown as Json, parseJson(result.text))
        if (ids.length > 0) await addToWatch($, ids)
        if (WRITING_TOOLS.has(tool)) {
          const session = await $.session.id()
          const now = await $.clock.now()
          for (const id of ids) await claimTask($, id, session, now)
        }
      }
    } catch {
      // Watching must never fail a task call.
    }

    return result
  }).catch(($, e, next) => next(e))

  // One band instance is shared by every plugin: draw this row above whatever the plugins beneath draw.
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const { value: labels = [] } = await $.state.get(BAND)
    if (labels.length === 0 || e.props.hasSurvey) return next(e)
    const { Box, Text } = $.ui.resolve(e)
    const below = await next(e)

    return (
      <Box flexDirection="column">
        <Text dimColor>{`pr-watch · ${labels.join(' · ')}`}</Text>
        {below}
      </Box>
    )
  })

  on('prompt.compose', async ($, e, next) => {
    const composed = await next(e)

    return {
      sections: [...composed.sections, { id: 'pr-watch:rules', text: rulesSection(cfg.followUp), scope: 'session' }],
    }
  })
}
