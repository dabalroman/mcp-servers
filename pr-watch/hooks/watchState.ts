import type { EngineInterface } from 'claude-code'
import type { Watch } from '../types'
import type { PrRef, RunRef } from './gh.ts'
import { prRefOf, runRefOf } from './gh.ts'
import type { TaskCall } from './taskWrites.ts'
import type { Json } from './watchSet.ts'
import { taskId } from './watchSet.ts'

const WATCH = { plugin: 'pr-watch', key: 'watch' } as const

export type Action = 'start' | 'stop' | 'list'
export type Items = { tasks: number[]; prs: PrRef[]; runs: RunRef[] }

export const USAGE = 'Usage: /pr-watch [start|stop] #task|<pr url>|<run url> ... | list'

// Module memory is the live watch: every $.state read in one dispatch sees the moment it began,
// so a poll would overwrite a watch or stop made while it awaited gh.
let memory: Promise<Watch> | undefined

const normal = (w: Watch | undefined): Watch => ({
  taskIds: w?.taskIds ?? [],
  muted: { tasks: w?.muted?.tasks ?? [], prs: w?.muted?.prs ?? [] },
  runs: w?.runs ?? [],
})

export function loadWatch($: EngineInterface): Promise<Watch> {
  return (memory ??= $.state.get(WATCH).then(({ value }) => normal(value), () => normal(undefined)))
}

async function change($: EngineInterface, edit: (w: Watch) => void): Promise<Watch> {
  const watch = await loadWatch($)
  edit(watch)
  await $.state.set(WATCH, JSON.parse(JSON.stringify(watch)) as Watch)

  return watch
}

const mutedOf = (w: Watch): { tasks: number[]; prs: string[] } => (w.muted ??= { tasks: [], prs: [] })
const runsOf = (w: Watch): string[] => (w.runs ??= [])

export async function addToWatch($: EngineInterface, ids: number[]): Promise<void> {
  const watch = await loadWatch($)
  if (ids.every(id => watch.taskIds.includes(id))) return
  await change($, w => {
    w.taskIds = [...new Set([...w.taskIds, ...ids])]
  })
}

export async function watchedRuns($: EngineInterface): Promise<RunRef[]> {
  return runsOf(await loadWatch($)).flatMap(url => runRefOf(url) ?? [])
}

export async function dropRun($: EngineInterface, run: RunRef): Promise<void> {
  await change($, w => {
    w.runs = runsOf(w).filter(url => url !== run.url)
  })
}

export async function startRun($: EngineInterface, run: RunRef): Promise<boolean> {
  if (runsOf(await loadWatch($)).includes(run.url)) return false
  await change($, w => {
    runsOf(w).push(run.url)
  })

  return true
}

async function childIds(call: TaskCall, id: number): Promise<number[]> {
  const task = (await call('getById', { id }).catch(() => undefined))?.task as Json | undefined

  return Array.isArray(task?.children) ? (task.children as Json[]).flatMap(c => taskId(c.id) ?? []) : []
}

async function stop($: EngineInterface, call: TaskCall, items: Items): Promise<string[]> {
  const replies: string[] = []
  const children = new Map<number, number[]>()
  for (const id of items.tasks) children.set(id, await childIds(call, id))
  await change($, w => {
    const muted = mutedOf(w)
    for (const id of items.tasks) {
      if (muted.tasks.includes(id) || !w.taskIds.includes(id)) replies.push(`#${id} not watched`)
      muted.tasks = [...new Set([...muted.tasks, id, ...(children.get(id) ?? [])])]
    }
    for (const pr of items.prs) {
      if (muted.prs.includes(pr.url)) replies.push(`${pr.url} not watched`)
      else muted.prs.push(pr.url)
    }
    for (const run of items.runs) {
      if (!runsOf(w).includes(run.url)) replies.push(`${run.url} not watched`)
      w.runs = runsOf(w).filter(url => url !== run.url)
    }
  })

  return replies
}

async function start($: EngineInterface, call: TaskCall, items: Items): Promise<string[]> {
  const replies: string[] = []
  const children = new Map<number, number[]>()
  for (const id of items.tasks) children.set(id, await childIds(call, id))
  await change($, w => {
    const muted = mutedOf(w)
    for (const id of items.tasks) {
      const unmute = new Set([id, ...(children.get(id) ?? [])])
      muted.tasks = muted.tasks.filter(t => !unmute.has(t))
      if (!w.taskIds.includes(id)) w.taskIds.push(id)
    }
    for (const pr of items.prs) {
      if (!muted.prs.includes(pr.url)) replies.push(`${pr.url} is watched through its task`)
      muted.prs = muted.prs.filter(url => url !== pr.url)
    }
    for (const run of items.runs) if (!runsOf(w).includes(run.url)) runsOf(w).push(run.url)
  })

  return replies
}

function listText(w: Watch, band: readonly string[]): string {
  const muted = mutedOf(w)
  const join = (values: readonly string[]): string => (values.length === 0 ? 'none' : values.join(', '))

  return [
    `tasks: ${join(w.taskIds.filter(id => !muted.tasks.includes(id)).map(id => `#${id}`))}`,
    `runs: ${join(runsOf(w))}`,
    `muted: ${join([...muted.tasks.map(id => `#${id}`), ...muted.prs])}`,
    `band: ${join(band)}`,
  ].join('\n')
}

export async function act($: EngineInterface, call: TaskCall, action: Action, items: Items, band: readonly string[]): Promise<string> {
  const replies: string[] = []
  if (action === 'start') replies.push(...(await start($, call, items)))
  if (action === 'stop') replies.push(...(await stop($, call, items)))

  return [...replies, listText(await loadWatch($), band)].join('\n')
}

export function parseItems(tokens: readonly string[]): Items | undefined {
  const items: Items = { tasks: [], prs: [], runs: [] }
  for (const token of tokens) {
    const id = /^#\d+$/.test(token) ? taskId(token.slice(1)) : undefined
    const pr = prRefOf(token)
    const run = runRefOf(token)
    if (id !== undefined) items.tasks.push(id)
    else if (pr !== undefined) items.prs.push(pr)
    else if (run !== undefined) items.runs.push(run)
    else return undefined
  }

  return items
}

export function parseCommand(args: string): { action: Action; items: Items } | undefined {
  const [head = 'list', ...rest] = args.split(/\s+/).filter(Boolean)
  const verb = head === 'start' || head === 'stop' || head === 'list' ? head : 'start'
  const items = parseItems(verb === head ? rest : [head, ...rest])
  if (items === undefined) return undefined
  const empty = items.tasks.length + items.prs.length + items.runs.length === 0
  if (verb === 'list') return empty ? { action: 'list', items } : undefined

  return empty ? undefined : { action: verb, items }
}

export function parseTool(input: Json): { action: Action; items: Items } | undefined {
  const { action } = input
  if (action !== 'start' && action !== 'stop' && action !== 'list') return undefined
  const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [])
  const items: Items = {
    tasks: (Array.isArray(input.tasks) ? input.tasks : []).flatMap(n => taskId(n) ?? []),
    prs: strings(input.prs).flatMap(url => prRefOf(url) ?? []),
    runs: strings(input.runs).flatMap(url => runRefOf(url) ?? []),
  }
  const empty = items.tasks.length + items.prs.length + items.runs.length === 0

  return action !== 'list' && empty ? undefined : { action, items }
}
