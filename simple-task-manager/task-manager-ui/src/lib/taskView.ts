import type { Task, TaskPriority, TaskStatus, TaskType } from '@/types/task';

export type GroupBy = 'none' | 'scope' | 'status' | 'type' | 'priority';
export type SortBy = 'priority' | 'status' | 'created_at' | 'updated_at';
export type SortDir = 'asc' | 'desc';

export type ViewState = {
  groupBy: GroupBy;
  groupDir: SortDir;
  sortBy: SortBy;
  sortDir: SortDir;
  // Repo filter choice per project id; a missing entry means All.
  repos: Record<string, string>;
};

export type GroupSection = {
  label: string;
  value: string;
  tasks: Task[];
};

const PRIORITY_RANK: Record<TaskPriority, number> = { critical: 4, high: 3, medium: 2, low: 1 };
const STATUS_RANK: Record<TaskStatus, number> = { in_progress: 5, todo: 4, plan: 3, refinement: 2, done: 1 };

const PRIORITY_ORDER: TaskPriority[] = ['critical', 'high', 'medium', 'low'];
const STATUS_ORDER: TaskStatus[] = ['in_progress', 'todo', 'plan', 'refinement', 'done'];
const TYPE_ORDER: TaskType[] = ['bug', 'tool', 'feature', 'idea', 'other', 'epic'];

export const NO_SCOPE = '(no scope)';

export const DEFAULT_VIEW: ViewState = { groupBy: 'scope', groupDir: 'asc', sortBy: 'priority', sortDir: 'desc', repos: {} };

const GROUP_BY_VALUES: readonly string[] = ['none', 'scope', 'status', 'type', 'priority'];
const SORT_BY_VALUES: readonly string[] = ['priority', 'status', 'created_at', 'updated_at'];
const DIR_VALUES: readonly string[] = ['asc', 'desc'];

// Anything missing or malformed in the stored JSON falls back to the default, field by field.
export function parseViewState(raw: string | null): ViewState {
  if (!raw) return DEFAULT_VIEW;
  try {
    const p = JSON.parse(raw) as Partial<Record<keyof ViewState, unknown>> | null;
    if (typeof p !== 'object' || p === null) return DEFAULT_VIEW;
    const pick = <T extends string>(v: unknown, allowed: readonly string[], fallback: T): T =>
      typeof v === 'string' && allowed.includes(v) ? v as T : fallback;
    const repos: Record<string, string> = {};
    if (typeof p.repos === 'object' && p.repos !== null) {
      for (const [project, choice] of Object.entries(p.repos)) if (typeof choice === 'string') repos[project] = choice;
    }
    return {
      groupBy: pick(p.groupBy, GROUP_BY_VALUES, DEFAULT_VIEW.groupBy),
      groupDir: pick(p.groupDir, DIR_VALUES, DEFAULT_VIEW.groupDir),
      sortBy: pick(p.sortBy, SORT_BY_VALUES, DEFAULT_VIEW.sortBy),
      sortDir: pick(p.sortDir, DIR_VALUES, DEFAULT_VIEW.sortDir),
      repos,
    };
  } catch {
    return DEFAULT_VIEW;
  }
}

export function sortTasks(tasks: Task[], sortBy: SortBy, sortDir: SortDir): Task[] {
  const dir = sortDir === 'asc' ? 1 : -1;
  return [...tasks].sort((a, b) => {
    let diff = 0;
    if (sortBy === 'priority') {
      diff = PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority]; // asc base: low first
    } else if (sortBy === 'status') {
      diff = STATUS_RANK[a.status] - STATUS_RANK[b.status]; // asc base: done first
    } else if (sortBy === 'created_at') {
      diff = a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0;
    } else {
      diff = a.updated_at < b.updated_at ? -1 : a.updated_at > b.updated_at ? 1 : 0;
    }
    if (diff !== 0) return diff * dir;
    return b.id - a.id; // secondary: always newer id first
  });
}

export function getSectionValue(task: Task, groupBy: GroupBy): string {
  if (groupBy === 'scope') return task.scope ?? NO_SCOPE;
  if (groupBy === 'status') return task.status;
  if (groupBy === 'type') return task.type;
  if (groupBy === 'priority') return task.priority;
  return '';
}

function sectionLabel(groupBy: GroupBy, value: string): string {
  if (groupBy === 'none') return '';
  if (groupBy === 'status') {
    const map: Record<TaskStatus, string> = {
      in_progress: 'In Progress', todo: 'To Do', plan: 'Plan', refinement: 'Refinement', done: 'Done',
    };
    return map[value as TaskStatus] ?? value;
  }
  if (value === NO_SCOPE) return '(no scope)';
  return value.charAt(0).toUpperCase() + value.slice(1);
}

function sectionOrder(groupBy: GroupBy, value: string): number {
  if (groupBy === 'priority') return PRIORITY_ORDER.indexOf(value as TaskPriority);
  if (groupBy === 'status') return STATUS_ORDER.indexOf(value as TaskStatus);
  if (groupBy === 'type') return TYPE_ORDER.indexOf(value as TaskType);
  return 0;
}

// `anchors` maps a task id to the task whose group value it takes (see EpicTree).
export function groupTasks(tasks: Task[], groupBy: GroupBy, groupDir: SortDir = 'desc', anchors?: Map<number, Task>): GroupSection[] {
  if (groupBy === 'none') {
    return [{ label: '', value: '', tasks }];
  }

  const map = new Map<string, Task[]>();
  for (const task of tasks) {
    const value = getSectionValue(anchors?.get(task.id) ?? task, groupBy);
    const bucket = map.get(value);
    if (bucket) bucket.push(task);
    else map.set(value, [task]);
  }

  const sections = [...map.entries()].map(([value, sectionTasks]) => ({
    label: sectionLabel(groupBy, value),
    value,
    tasks: sectionTasks,
  }));

  if (groupBy === 'scope') {
    sections.sort((a, b) => {
      if (a.value === NO_SCOPE) return 1;
      if (b.value === NO_SCOPE) return -1;
      const cmp = a.value.localeCompare(b.value);
      return groupDir === 'asc' ? cmp : -cmp;
    });
  } else {
    // canonical arrays are already in "desc" (most important first) order;
    // ascending by index = desc by importance, so flip dir for asc
    const dir = groupDir === 'desc' ? 1 : -1;
    sections.sort((a, b) => (sectionOrder(groupBy, a.value) - sectionOrder(groupBy, b.value)) * dir);
  }

  return sections;
}

export type EpicProgress = { done: number; total: number };

// `anchors`: an epic pulled in from `others` is grouped by its first own child (by the current sort),
// so the block lands in the group of the children the tab is about (e.g. Done under Group by = status).
export type EpicTree = { roots: Task[]; childrenByEpic: Map<number, Task[]>; anchors: Map<number, Task> };

// Nests over the whole tab, before grouping, so a child sits under its epic whatever the Group by.
// An epic's children in execution order: seq asc (unset last), then id asc. Ignores the list sort.
export function sortBySeq(tasks: Task[]): Task[] {
  return [...tasks].sort((a, b) => {
    const sa = a.seq ?? Infinity;
    const sb = b.seq ?? Infinity;
    if (sa !== sb) return sa < sb ? -1 : 1;
    return a.id - b.id;
  });
}

export type SeqGroup = { step?: number; total: number; tasks: Task[] };

// Children (already in seq order) grouped per step: distinct seq values ranked 1..n, so 10/20/20/30
// becomes three groups with the 20s together. Unsequenced children share one final group with no step.
export function groupBySeq(kids: Task[]): SeqGroup[] {
  const total = new Set(kids.flatMap((k) => (k.seq === undefined ? [] : [k.seq]))).size;
  const groups: SeqGroup[] = [];
  let lastSeq: number | undefined;
  for (const k of kids) {
    if (groups.length > 0 && k.seq === lastSeq) groups[groups.length - 1]!.tasks.push(k);
    else groups.push({ step: k.seq === undefined ? undefined : groups.length + 1, total, tasks: [k] });
    lastSeq = k.seq;
  }
  return groups;
}

// `group` / `before` index into groupBySeq's result; a gap `before = i` sits above group i.
export type DropTarget = { kind: 'join'; group: number } | { kind: 'gap'; before: number };
export type ReorderOrder = (number | number[])[];

// The `reorder` payload after dropping `draggedId` on `target`: numbered groups only (the no-seq group
// stays unlisted, so its children lose their seq), singletons as plain ids. null = the drop changes nothing.
export function reorderAfterDrop(groups: SeqGroup[], draggedId: number, target: DropTarget): ReorderOrder | null {
  const src = groups.findIndex((g) => g.tasks.some((t) => t.id === draggedId));
  if (src < 0) return null;
  const srcAlone = groups[src]!.tasks.length === 1 && groups[src]!.step !== undefined;
  if (target.kind === 'join' && target.group === src) return null;
  if (target.kind === 'gap' && srcAlone && (target.before === src || target.before === src + 1)) return null;

  const work = groups.map((g) => ({ numbered: g.step !== undefined, ids: g.tasks.map((t) => t.id).filter((id) => id !== draggedId) }));
  if (target.kind === 'join') work[target.group]!.ids.push(draggedId);
  else work.splice(target.before, 0, { numbered: true, ids: [draggedId] });
  return work.filter((g) => g.numbered && g.ids.length > 0).map((g) => (g.ids.length === 1 ? g.ids[0]! : g.ids));
}

// What the drop does, in words, for the drag ghost. Steps are named in the current numbering.
export function dropLabel(groups: SeqGroup[], target: DropTarget): string {
  if (target.kind === 'join') {
    const step = groups[target.group]?.step;
    return step === undefined ? 'No step' : `Join step ${step}`;
  }
  if (target.before === 0) return 'New first step';
  return `New step after ${groups[target.before - 1]?.step}`;
}

// Roots are `own` (the tab's tasks) plus any epic from `others` (the other tab) with an own child,
// ordered by the current sort; an epic's children are drawn from `own` + `others` in seq order.
// A child whose epic is in neither list stays a root.
export function nestEpicChildren(own: Task[], others: Task[], sortBy: SortBy, sortDir: SortDir): EpicTree {
  const ownEpicIds = new Set(own.filter((t) => t.type === 'epic').map((t) => t.id));
  const ownParentIds = new Set(own.map((t) => t.parentId));
  const pulledIn = others.filter((t) => t.type === 'epic' && !ownEpicIds.has(t.id) && ownParentIds.has(t.id));
  const epicIds = new Set([...ownEpicIds, ...pulledIn.map((t) => t.id)]);
  const isNested = (t: Task) => t.parentId !== undefined && epicIds.has(t.parentId);
  const roots = sortTasks([...own.filter((t) => !isNested(t)), ...pulledIn], sortBy, sortDir);
  const ownIds = new Set(own.map((t) => t.id));
  const childrenByEpic = new Map<number, Task[]>();
  const anchors = new Map<number, Task>();
  // Anchors (which group a pulled-in epic sits in) follow the list sort; the children themselves run in seq order.
  for (const task of sortTasks([...own, ...others].filter(isNested), sortBy, sortDir)) {
    if (task.parentId === undefined) continue;
    const bucket = childrenByEpic.get(task.parentId);
    if (bucket) bucket.push(task);
    else childrenByEpic.set(task.parentId, [task]);
    if (!ownEpicIds.has(task.parentId) && ownIds.has(task.id) && !anchors.has(task.parentId)) anchors.set(task.parentId, task);
  }
  for (const [epicId, kids] of childrenByEpic) childrenByEpic.set(epicId, sortBySeq(kids));
  return { roots, childrenByEpic, anchors };
}

// Section badge: the tab's own tasks in these blocks; children pulled in from the other tab don't count.
export function countOwnTasks(roots: Task[], childrenByEpic: Map<number, Task[]>, ownIds: Set<number>): number {
  let n = 0;
  for (const root of roots) {
    if (ownIds.has(root.id)) n += 1;
    for (const child of childrenByEpic.get(root.id) ?? []) if (ownIds.has(child.id)) n += 1;
  }
  return n;
}

// Pass active + done together so the count is independent of the current tab.
export function epicProgress(allTasks: Task[]): Map<number, EpicProgress> {
  const progress = new Map<number, EpicProgress>();
  for (const task of allTasks) {
    if (task.parentId === undefined) continue;
    const p = progress.get(task.parentId) ?? { done: 0, total: 0 };
    p.total += 1;
    if (task.status === 'done') p.done += 1;
    progress.set(task.parentId, p);
  }
  return progress;
}

// Project names are case-insensitive in the store (COLLATE NOCASE).
export function filterByProject(tasks: Task[], project: string): Task[] {
  const key = project.toLowerCase();
  return tasks.filter((t) => t.project.toLowerCase() === key);
}

// Not a valid repo slug, so it can't collide with a registered id.
export const UNASSIGNED_REPO = '(unassigned)';

// Same rule as the server's repo filter: the repo, its touches, or no repo at all. `choice`
// undefined = All; UNASSIGNED_REPO = only tasks with no repo. An epic also stays when any of
// its children in `tasks` matches, so the matching children keep their container.
export function filterByRepo(tasks: Task[], choice: string | undefined): Task[] {
  if (choice === undefined) return tasks;
  const matches = choice === UNASSIGNED_REPO
    ? (t: Task) => t.repo === undefined
    : (t: Task) => t.repo === undefined || t.repo === choice || (t.touches?.includes(choice) ?? false);
  const parentsOfMatches = new Set<number>();
  for (const t of tasks) if (t.parentId != null && matches(t)) parentsOfMatches.add(t.parentId);
  return tasks.filter((t) => matches(t) || parentsOfMatches.has(t.id));
}

// The stored choice if it still names a registered repo (or Unassigned), else All.
export function activeRepoChoice(stored: string | undefined, repoIds: readonly string[]): string | undefined {
  // With no repos the picker is hidden, so a stored choice (Unassigned included) must not filter.
  if (repoIds.length === 0) return undefined;
  return stored === UNASSIGNED_REPO || (stored !== undefined && repoIds.includes(stored)) ? stored : undefined;
}

// Task-picker search: matches "#<id>" substrings or the title, ignoring case.
export function matchesTaskQuery(task: Task, query: string): boolean {
  return query === '' ||
    `#${task.id}`.includes(query) ||
    task.title.toLowerCase().includes(query.toLowerCase());
}

// Global search: matches only once there is a query. Exact id ("#612" or "612") first, then open
// before done, then newest id first.
export function rankSearchResults(tasks: Task[], query: string): Task[] {
  const q = query.trim();
  if (q === '') return [];
  const exactId = /^#?\d+$/.test(q) ? Number(q.replace('#', '')) : null;
  const rank = (t: Task) => (t.id === exactId ? 0 : 1);
  return tasks
    .filter((t) => matchesTaskQuery(t, q))
    .sort((a, b) =>
      rank(a) - rank(b) ||
      Number(a.status === 'done') - Number(b.status === 'done') ||
      b.id - a.id);
}

// The repo choices to keep so `target` is not hidden by its own project's Repo filter: the same
// object when it is visible (or the project has no choice), else without that project's entry.
export function revealRepoChoice(repos: Record<string, string>, tasks: Task[], target: Task): Record<string, string> {
  const key = Object.keys(repos).find((k) => k.toLowerCase() === target.project.toLowerCase());
  if (key === undefined) return repos;
  const inProject = filterByProject(tasks, target.project);
  if (filterByRepo(inProject, repos[key]).some((t) => t.id === target.id)) return repos;
  const { [key]: _dropped, ...rest } = repos;
  return rest;
}

// The remembered selection if it still exists, otherwise the first project
// alphabetically; null only when there are no projects at all.
export function pickProject(names: string[], remembered: string | null): string | null {
  const sorted = [...names].sort((a, b) => a.localeCompare(b));
  const match = remembered === null ? undefined : sorted.find((n) => n.toLowerCase() === remembered.toLowerCase());
  return match ?? sorted[0] ?? null;
}

// The selected project lives in the URL's first path segment (/<project>).
export function projectFromPath(pathname: string): string | null {
  const segment = pathname.split('/').find((s) => s !== '');
  if (segment === undefined) return null;
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

export function projectPath(name: string): string {
  return `/${encodeURIComponent(name)}`;
}

// Settings live one segment below the project: /<project>/settings.
export function settingsPath(name: string): string {
  return `${projectPath(name)}/settings`;
}

export function isSettingsPath(pathname: string): boolean {
  return pathname.split('/').filter((s) => s !== '')[1] === 'settings';
}

export type CardView = 'compact' | 'collapsed' | 'full';
export type CardTab = 'active' | 'done';

// Only open tasks in the Active tab start collapsed; the Done tab is skimmed one line per card.
export function defaultView(status: TaskStatus, tab: CardTab): CardView {
  return tab === 'active' && status !== 'done' ? 'collapsed' : 'compact';
}

export type CardViewEntry = { status: TaskStatus; tab: CardTab; view: CardView };

// A card keeps its view across status changes (UI or MCP); only a first sight, a tab switch or
// entering done picks the default.
export function resolveView(prev: CardViewEntry | undefined, status: TaskStatus, tab: CardTab): CardView {
  if (!prev || prev.tab !== tab || (status === 'done' && prev.status !== 'done')) return defaultView(status, tab);
  return prev.view;
}

// Held above the cards so a view survives a remount (a section move under Group by status, an epic
// child leaving its block). Cards not shown are dropped, so one that comes back starts fresh.
// Returns `prev` itself when nothing changed, so it can be set during render without looping.
export function resolveCardViews(
  prev: ReadonlyMap<number, CardViewEntry>,
  shown: ReadonlyArray<Pick<Task, 'id' | 'status'>>,
  tab: CardTab,
): ReadonlyMap<number, CardViewEntry> {
  const next = new Map<number, CardViewEntry>();
  let changed = false;
  for (const { id, status } of shown) {
    const old = prev.get(id);
    const view = resolveView(old, status, tab);
    if (old && old.status === status && old.tab === tab && old.view === view) {
      next.set(id, old);
    } else {
      next.set(id, { status, tab, view });
      changed = true;
    }
  }
  return changed || next.size !== prev.size ? next : prev;
}

const NEXT_VIEW: Record<CardView, CardView> = { compact: 'collapsed', collapsed: 'full', full: 'compact' };

export function nextView(view: CardView): CardView {
  return NEXT_VIEW[view];
}
