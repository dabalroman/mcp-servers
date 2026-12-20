import { describe, it, expect } from 'vitest';
import { sortTasks, sortBySeq, groupBySeq, reorderAfterDrop, dropLabel, groupTasks, getSectionValue, nestEpicChildren, countOwnTasks, epicProgress, filterByProject, filterByRepo, activeRepoChoice, UNASSIGNED_REPO, parseViewState, DEFAULT_VIEW, settingsPath, isSettingsPath, matchesTaskQuery, rankSearchResults, revealRepoChoice, pickProject, projectFromPath, projectPath, defaultView, resolveView, resolveCardViews, nextView } from './taskView';
import type { CardView, CardViewEntry, SortDir } from './taskView';
import type { Task, TaskStatus } from '@/types/task';

function makeTask(partial: Partial<Task> & { id: number }): Task {
  return {
    type: 'feature',
    priority: 'medium',
    status: 'todo',
    project: 'example-project',
    externalId: null,
    title: `Task ${partial.id}`,
    created_at: '2026-01-01T00:00:00',
    updated_at: '2026-01-01T00:00:00',
    ...partial,
  };
}

const TASKS: Task[] = [
  makeTask({ id: 1, priority: 'low',      status: 'done',        type: 'bug',     scope: 'api',  created_at: '2026-01-01T10:00:00', updated_at: '2026-01-04T10:00:00' }),
  makeTask({ id: 2, priority: 'critical', status: 'in_progress', type: 'feature', scope: 'api',  created_at: '2026-01-02T10:00:00', updated_at: '2026-01-03T10:00:00' }),
  makeTask({ id: 3, priority: 'high',     status: 'todo',        type: 'tool',    scope: 'auth', created_at: '2026-01-03T10:00:00', updated_at: '2026-01-02T10:00:00' }),
  makeTask({ id: 4, priority: 'medium',   status: 'refinement',  type: 'idea',                   created_at: '2026-01-04T10:00:00', updated_at: '2026-01-01T10:00:00' }),
];

describe('sortTasks', () => {
  it('priority desc — critical first', () => {
    const sorted = sortTasks(TASKS, 'priority', 'desc');
    expect(sorted[0]!.id).toBe(2);
    expect(sorted[1]!.id).toBe(3);
    expect(sorted[2]!.id).toBe(4);
    expect(sorted[3]!.id).toBe(1);
  });

  it('priority asc — low first', () => {
    const sorted = sortTasks(TASKS, 'priority', 'asc');
    expect(sorted[0]!.id).toBe(1);
    expect(sorted[1]!.id).toBe(4);
    expect(sorted[2]!.id).toBe(3);
    expect(sorted[3]!.id).toBe(2);
  });

  it('status desc — in_progress first', () => {
    const sorted = sortTasks(TASKS, 'status', 'desc');
    expect(sorted[0]!.id).toBe(2);
    expect(sorted[1]!.id).toBe(3);
    expect(sorted[2]!.id).toBe(4);
    expect(sorted[3]!.id).toBe(1);
  });

  it('status asc — done first', () => {
    const sorted = sortTasks(TASKS, 'status', 'asc');
    expect(sorted[0]!.id).toBe(1);
    expect(sorted[1]!.id).toBe(4);
    expect(sorted[2]!.id).toBe(3);
    expect(sorted[3]!.id).toBe(2);
  });

  it('created_at asc — oldest first', () => {
    expect(sortTasks(TASKS, 'created_at', 'asc').map((t) => t.id)).toEqual([1, 2, 3, 4]);
  });

  it('created_at desc — newest first', () => {
    expect(sortTasks(TASKS, 'created_at', 'desc').map((t) => t.id)).toEqual([4, 3, 2, 1]);
  });

  it('updated_at desc — most recently updated first', () => {
    const sorted = sortTasks(TASKS, 'updated_at', 'desc');
    expect(sorted[0]!.id).toBe(1);
    expect(sorted[3]!.id).toBe(4);
  });

  it('updated_at asc — least recently updated first', () => {
    const sorted = sortTasks(TASKS, 'updated_at', 'asc');
    expect(sorted[0]!.id).toBe(4);
    expect(sorted[3]!.id).toBe(1);
  });

  it('empty input returns empty array', () => {
    expect(sortTasks([], 'priority', 'desc')).toEqual([]);
  });

  it('secondary sort by id desc within same priority', () => {
    const tasks = [
      makeTask({ id: 1, priority: 'high' }),
      makeTask({ id: 3, priority: 'high' }),
      makeTask({ id: 2, priority: 'high' }),
    ];
    expect(sortTasks(tasks, 'priority', 'desc').map((t) => t.id)).toEqual([3, 2, 1]);
  });
});

describe('groupTasks', () => {
  it('none — single section with all tasks', () => {
    const sections = groupTasks(TASKS, 'none');
    expect(sections).toHaveLength(1);
    expect(sections[0]!.value).toBe('');
    expect(sections[0]!.tasks).toHaveLength(TASKS.length);
  });

  it('scope — alphabetical, (no scope) last', () => {
    const sections = groupTasks(TASKS, 'scope', 'asc');
    expect(sections).toHaveLength(3);
    expect(sections[0]!.value).toBe('api');
    expect(sections[1]!.value).toBe('auth');
    expect(sections[2]!.value).toBe('(no scope)');
  });

  it('scope — correct task counts per section', () => {
    const sections = groupTasks(TASKS, 'scope', 'asc');
    expect(sections.find((s) => s.value === 'api')!.tasks).toHaveLength(2);
    expect(sections.find((s) => s.value === 'auth')!.tasks).toHaveLength(1);
    expect(sections.find((s) => s.value === '(no scope)')!.tasks).toHaveLength(1);
  });

  it('status desc — canonical order: in_progress, todo, refinement, done', () => {
    expect(groupTasks(TASKS, 'status', 'desc').map((s) => s.value)).toEqual(['in_progress', 'todo', 'refinement', 'done']);
  });

  it('status asc — reversed: done, refinement, todo, in_progress', () => {
    expect(groupTasks(TASKS, 'status', 'asc').map((s) => s.value)).toEqual(['done', 'refinement', 'todo', 'in_progress']);
  });

  it('type — canonical order: bug, tool, feature, idea (other absent)', () => {
    expect(groupTasks(TASKS, 'type', 'desc').map((s) => s.value)).toEqual(['bug', 'tool', 'feature', 'idea']);
  });

  it('priority desc — canonical order: critical, high, medium, low', () => {
    expect(groupTasks(TASKS, 'priority', 'desc').map((s) => s.value)).toEqual(['critical', 'high', 'medium', 'low']);
  });

  it('priority asc — reversed: low, medium, high, critical', () => {
    expect(groupTasks(TASKS, 'priority', 'asc').map((s) => s.value)).toEqual(['low', 'medium', 'high', 'critical']);
  });

  it('scope asc — alphabetical A→Z, (no scope) last', () => {
    const sections = groupTasks(TASKS, 'scope', 'asc');
    expect(sections[0]!.value).toBe('api');
    expect(sections[1]!.value).toBe('auth');
    expect(sections[2]!.value).toBe('(no scope)');
  });

  it('scope desc — reverse alphabetical Z→A, (no scope) last', () => {
    const sections = groupTasks(TASKS, 'scope', 'desc');
    expect(sections[0]!.value).toBe('auth');
    expect(sections[1]!.value).toBe('api');
    expect(sections[2]!.value).toBe('(no scope)');
  });

  it('empty input returns one empty section for none', () => {
    const sections = groupTasks([], 'none');
    expect(sections).toHaveLength(1);
    expect(sections[0]!.tasks).toHaveLength(0);
  });

  it('empty input returns empty array for scoped grouping', () => {
    expect(groupTasks([], 'scope')).toHaveLength(0);
    expect(groupTasks([], 'status')).toHaveLength(0);
    expect(groupTasks([], 'priority')).toHaveLength(0);
  });

  it('all tasks in one group — single section', () => {
    const tasks = TASKS.map((t) => ({ ...t, scope: 'one' }));
    const sections = groupTasks(tasks, 'scope', 'asc');
    expect(sections).toHaveLength(1);
    expect(sections[0]!.value).toBe('one');
    expect(sections[0]!.tasks).toHaveLength(tasks.length);
  });

  it('tasks retain their incoming order within sections', () => {
    const tasks = [makeTask({ id: 5, scope: 'x' }), makeTask({ id: 3, scope: 'x' }), makeTask({ id: 7, scope: 'x' })];
    expect(groupTasks(tasks, 'scope', 'asc')[0]!.tasks.map((t) => t.id)).toEqual([5, 3, 7]);
  });
});

describe('getSectionValue', () => {
  const t = makeTask({ id: 1, scope: 'api', status: 'todo', type: 'bug', priority: 'high' });

  it('scope', () => expect(getSectionValue(t, 'scope')).toBe('api'));
  it('scope fallback for missing scope', () => expect(getSectionValue(makeTask({ id: 1 }), 'scope')).toBe('(no scope)'));
  it('status', () => expect(getSectionValue(t, 'status')).toBe('todo'));
  it('type', () => expect(getSectionValue(t, 'type')).toBe('bug'));
  it('priority', () => expect(getSectionValue(t, 'priority')).toBe('high'));
  it('none', () => expect(getSectionValue(t, 'none')).toBe(''));
});

describe('nestEpicChildren', () => {
  const epic = makeTask({ id: 10, type: 'epic', status: 'in_progress' });
  const a = makeTask({ id: 11, parentId: 10, priority: 'low' });
  const b = makeTask({ id: 12, parentId: 10, priority: 'high' });
  const orphan = makeTask({ id: 13, parentId: 99 });
  const plain = makeTask({ id: 14 });
  const ids = (ts: Task[] | undefined) => (ts ?? []).map((t) => t.id);

  it('nests children under an epic in the same list, by id when none has a seq', () => {
    const { roots, childrenByEpic } = nestEpicChildren([a, epic, b, plain], [], 'priority', 'desc');
    expect(ids(roots)).toEqual([14, 10]);
    expect(ids(childrenByEpic.get(10))).toEqual([11, 12]);
  });

  it('keeps a child flat when its epic is not in the list', () => {
    const { roots, childrenByEpic } = nestEpicChildren([orphan, plain], [], 'priority', 'desc');
    expect(ids(roots)).toEqual([14, 13]);
    expect(childrenByEpic.size).toBe(0);
  });

  it('leaves an epic with no children as a plain root', () => {
    const { roots, childrenByEpic } = nestEpicChildren([epic], [], 'priority', 'desc');
    expect(roots).toEqual([epic]);
    expect(childrenByEpic.size).toBe(0);
  });

  it('interleaves other-tab children with own ones in execution order, never as roots, whatever the sort', () => {
    const doneMid = makeTask({ id: 15, parentId: 10, status: 'done', priority: 'medium' });
    const doneCrit = makeTask({ id: 16, parentId: 10, status: 'done', priority: 'critical' });
    const unrelatedDone = makeTask({ id: 17, status: 'done' });
    const { roots, childrenByEpic } = nestEpicChildren([a, epic, b], [doneMid, doneCrit, unrelatedDone], 'priority', 'desc');
    expect(ids(roots)).toEqual([10]);
    expect(ids(childrenByEpic.get(10))).toEqual([11, 12, 15, 16]);
    const asc = nestEpicChildren([a, epic, b], [doneMid, doneCrit], 'priority', 'asc');
    expect(ids(asc.childrenByEpic.get(10))).toEqual([11, 12, 15, 16]);
  });

  it('lists an epic whose children are all in the other tab', () => {
    const d1 = makeTask({ id: 18, parentId: 10, status: 'done', created_at: '2026-01-02T00:00:00' });
    const d2 = makeTask({ id: 19, parentId: 10, status: 'done', created_at: '2026-01-03T00:00:00' });
    const { roots, childrenByEpic } = nestEpicChildren([epic, plain], [d1, d2], 'created_at', 'asc');
    expect(ids(roots)).toEqual([14, 10]);
    expect(ids(childrenByEpic.get(10))).toEqual([18, 19]);
  });

  it('nests across Group by = status: a child never forms its own group', () => {
    const doneChild = makeTask({ id: 20, parentId: 10, status: 'done' });
    const { roots, childrenByEpic } = nestEpicChildren([epic, a, plain], [doneChild], 'priority', 'desc');
    const sections = groupTasks(roots, 'status', 'desc');
    expect(sections.map((s) => [s.value, ids(s.tasks)])).toEqual([['in_progress', [10]], ['todo', [14]]]);
    expect(ids(childrenByEpic.get(10))).toEqual([11, 20]);
  });

  it('orders children by seq, unset last, regardless of the list sort', () => {
    const s30 = makeTask({ id: 21, parentId: 10, seq: 30, priority: 'critical' });
    const s10 = makeTask({ id: 22, parentId: 10, seq: 10, priority: 'low' });
    const s20a = makeTask({ id: 24, parentId: 10, seq: 20 });
    const s20b = makeTask({ id: 23, parentId: 10, seq: 20 });
    for (const dir of ['asc', 'desc'] as SortDir[]) {
      const { childrenByEpic } = nestEpicChildren([epic, a, s30, s20a, s10, s20b], [], 'priority', dir);
      expect(ids(childrenByEpic.get(10))).toEqual([22, 23, 24, 21, 11]);
    }
    expect(ids(sortBySeq([a, s30, s10]))).toEqual([22, 21, 11]);
  });
});

describe('groupBySeq', () => {
  it('groups equal seq into one ranked step, unset children into one final group', () => {
    const groups = groupBySeq([
      makeTask({ id: 1, seq: 10 }),
      makeTask({ id: 2, seq: 20 }),
      makeTask({ id: 3, seq: 20 }),
      makeTask({ id: 4, seq: 35 }),
      makeTask({ id: 5 }),
      makeTask({ id: 6 }),
    ]);
    expect(groups.map((g) => [g.step, g.tasks.map((t) => t.id)])).toEqual([
      [1, [1]],
      [2, [2, 3]],
      [3, [4]],
      [undefined, [5, 6]],
    ]);
    expect(groups[0]!.total).toBe(3);
  });

  it('puts all-unsequenced children in one group', () => {
    const groups = groupBySeq([makeTask({ id: 1 }), makeTask({ id: 2 })]);
    expect(groups.map((g) => [g.step, g.tasks.map((t) => t.id)])).toEqual([[undefined, [1, 2]]]);
  });
});

describe('reorderAfterDrop', () => {
  // step 1: [1], step 2: [2, 3], step 3: [4], no step: [5, 6]
  const groups = groupBySeq([
    makeTask({ id: 1, seq: 10 }),
    makeTask({ id: 2, seq: 20 }),
    makeTask({ id: 3, seq: 20 }),
    makeTask({ id: 4, seq: 30 }),
    makeTask({ id: 5 }),
    makeTask({ id: 6 }),
  ]);

  it('joins another step', () => {
    expect(reorderAfterDrop(groups, 1, { kind: 'join', group: 1 })).toEqual([[2, 3, 1], 4]);
  });

  it('leaves a parallel step for a new step', () => {
    expect(reorderAfterDrop(groups, 3, { kind: 'gap', before: 2 })).toEqual([1, 2, 3, 4]);
    expect(reorderAfterDrop(groups, 3, { kind: 'gap', before: 1 })).toEqual([1, 3, 2, 4]);
  });

  it('makes a new step at the start, middle and end', () => {
    expect(reorderAfterDrop(groups, 4, { kind: 'gap', before: 0 })).toEqual([4, 1, [2, 3]]);
    expect(reorderAfterDrop(groups, 4, { kind: 'gap', before: 1 })).toEqual([1, 4, [2, 3]]);
    expect(reorderAfterDrop(groups, 1, { kind: 'gap', before: 3 })).toEqual([[2, 3], 4, 1]);
    const noUnset = groupBySeq([makeTask({ id: 1, seq: 10 }), makeTask({ id: 2, seq: 20 })]);
    expect(reorderAfterDrop(noUnset, 1, { kind: 'gap', before: 2 })).toEqual([2, 1]);
  });

  it('moves into the no-step group (unlisted) and out of it', () => {
    expect(reorderAfterDrop(groups, 4, { kind: 'join', group: 3 })).toEqual([1, [2, 3]]);
    expect(reorderAfterDrop(groups, 5, { kind: 'join', group: 0 })).toEqual([[1, 5], [2, 3], 4]);
    expect(reorderAfterDrop(groups, 5, { kind: 'gap', before: 3 })).toEqual([1, [2, 3], 4, 5]);
  });

  it('returns null for no-op drops', () => {
    expect(reorderAfterDrop(groups, 2, { kind: 'join', group: 1 })).toBeNull();
    expect(reorderAfterDrop(groups, 5, { kind: 'join', group: 3 })).toBeNull();
    expect(reorderAfterDrop(groups, 4, { kind: 'gap', before: 2 })).toBeNull();
    expect(reorderAfterDrop(groups, 4, { kind: 'gap', before: 3 })).toBeNull();
    expect(reorderAfterDrop(groups, 99, { kind: 'gap', before: 0 })).toBeNull();
  });
});

describe('dropLabel', () => {
  const groups = groupBySeq([makeTask({ id: 1, seq: 10 }), makeTask({ id: 2, seq: 20 }), makeTask({ id: 3 })]);
  it('names the outcome', () => {
    expect(dropLabel(groups, { kind: 'join', group: 1 })).toBe('Join step 2');
    expect(dropLabel(groups, { kind: 'join', group: 2 })).toBe('No step');
    expect(dropLabel(groups, { kind: 'gap', before: 0 })).toBe('New first step');
    expect(dropLabel(groups, { kind: 'gap', before: 2 })).toBe('New step after 2');
  });
});

describe('nestEpicChildren — Done tab', () => {
  const epic = makeTask({ id: 30, type: 'epic', status: 'in_progress', priority: 'high', scope: 'example-scope' });
  const openChild = makeTask({ id: 31, parentId: 30, priority: 'critical', type: 'feature', scope: 'example-scope' });
  const doneBug = makeTask({ id: 32, parentId: 30, status: 'done', priority: 'medium', type: 'bug', scope: 'example-scope' });
  const doneFeature = makeTask({ id: 33, parentId: 30, status: 'done', priority: 'low', type: 'feature', scope: 'example-scope' });
  const lonelyEpic = makeTask({ id: 34, type: 'epic', status: 'todo' });
  const lonelyChild = makeTask({ id: 35, parentId: 34 });
  const plainDone = makeTask({ id: 36, status: 'done', priority: 'critical', type: 'tool', scope: 'other-scope' });
  const doneEpic = makeTask({ id: 40, type: 'epic', status: 'done', scope: 'other-scope' });
  const doneEpicChild = makeTask({ id: 41, parentId: 40, status: 'done', scope: 'other-scope' });
  const active = [epic, openChild, lonelyEpic, lonelyChild];
  const done = [doneBug, doneFeature, plainDone, doneEpic, doneEpicChild];
  const ids = (ts: Task[] | undefined) => (ts ?? []).map((t) => t.id);

  it('pulls in an open epic with a done child, with all its children by the current sort', () => {
    const { roots, childrenByEpic, anchors } = nestEpicChildren(done, active, 'priority', 'desc');
    expect(ids(roots)).toEqual([36, 30, 40]);
    expect(ids(childrenByEpic.get(30))).toEqual([31, 32, 33]);
    expect(childrenByEpic.has(34)).toBe(false);
    expect(anchors.get(30)?.id).toBe(32);
  });

  it('keeps a done epic unchanged', () => {
    const { childrenByEpic, anchors } = nestEpicChildren(done, active, 'priority', 'desc');
    expect(ids(childrenByEpic.get(40))).toEqual([41]);
    expect(anchors.has(40)).toBe(false);
  });

  it('Group by = status: the pulled-in block sits in Done and no other status group appears', () => {
    const tree = nestEpicChildren(done, active, 'priority', 'desc');
    const sections = groupTasks(tree.roots, 'status', 'desc', tree.anchors);
    expect(sections.map((s) => [s.value, ids(s.tasks)])).toEqual([['done', [36, 30, 40]]]);
  });

  it('Group by = scope / none: the block sits with its done children', () => {
    const tree = nestEpicChildren(done, active, 'priority', 'desc');
    const byScope = groupTasks(tree.roots, 'scope', 'asc', tree.anchors);
    expect(byScope.map((s) => [s.value, ids(s.tasks)])).toEqual([['example-scope', [30]], ['other-scope', [36, 40]]]);
    expect(ids(groupTasks(tree.roots, 'none', 'asc', tree.anchors)[0]?.tasks)).toEqual([36, 30, 40]);
  });

  it('Group by = type: done children that disagree put the block with the first done child by sort', () => {
    const desc = nestEpicChildren(done, active, 'priority', 'desc');
    expect(groupTasks(desc.roots, 'type', 'desc', desc.anchors).find((s) => ids(s.tasks).includes(30))?.value).toBe('bug');
    const asc = nestEpicChildren(done, active, 'priority', 'asc');
    expect(groupTasks(asc.roots, 'type', 'desc', asc.anchors).find((s) => ids(s.tasks).includes(30))?.value).toBe('feature');
  });

  it('section badges count only done tasks', () => {
    const tree = nestEpicChildren(done, active, 'priority', 'desc');
    const doneIds = new Set(done.map((t) => t.id));
    expect(countOwnTasks(tree.roots, tree.childrenByEpic, doneIds)).toBe(done.length);
    const byScope = groupTasks(tree.roots, 'scope', 'asc', tree.anchors);
    expect(byScope.map((s) => countOwnTasks(s.tasks, tree.childrenByEpic, doneIds))).toEqual([2, 3]);
  });
});

describe('countOwnTasks', () => {
  it('counts own roots and own children, not ones pulled in from the other tab', () => {
    const epic = makeTask({ id: 10, type: 'epic' });
    const own = [epic, makeTask({ id: 11, parentId: 10 }), makeTask({ id: 12 })];
    const done = [makeTask({ id: 13, parentId: 10, status: 'done' }), makeTask({ id: 14, parentId: 10, status: 'done' })];
    const { roots, childrenByEpic } = nestEpicChildren(own, done, 'priority', 'desc');
    expect(countOwnTasks(roots, childrenByEpic, new Set(own.map((t) => t.id)))).toBe(3);
  });
});

describe('epicProgress', () => {
  it('counts done and total children per epic across the given tasks', () => {
    const p = epicProgress([
      makeTask({ id: 1, parentId: 10, status: 'done' }),
      makeTask({ id: 2, parentId: 10, status: 'todo' }),
      makeTask({ id: 3, parentId: 20, status: 'done' }),
      makeTask({ id: 4 }),
    ]);
    expect(p.get(10)).toEqual({ done: 1, total: 2 });
    expect(p.get(20)).toEqual({ done: 1, total: 1 });
    expect(p.has(4)).toBe(false);
  });
});

describe('filterByProject', () => {
  it('keeps only tasks of the given project, ignoring case', () => {
    const tasks = [makeTask({ id: 1, project: 'a-project' }), makeTask({ id: 2, project: 'b-project' }), makeTask({ id: 3, project: 'A-Project' })];
    expect(filterByProject(tasks, 'a-project').map((t) => t.id)).toEqual([1, 3]);
    expect(filterByProject(tasks, 'nope')).toEqual([]);
  });
});

describe('matchesTaskQuery', () => {
  const task = makeTask({ id: 371, title: 'Use the References picker' });

  it('matches everything on an empty query', () => {
    expect(matchesTaskQuery(task, '')).toBe(true);
  });

  it('matches by id with or without the hash', () => {
    expect(matchesTaskQuery(task, '37')).toBe(true);
    expect(matchesTaskQuery(task, '#371')).toBe(true);
    expect(matchesTaskQuery(task, '#71')).toBe(false);
  });

  it('matches the title ignoring case', () => {
    expect(matchesTaskQuery(task, 'references PICK')).toBe(true);
    expect(matchesTaskQuery(task, 'epic')).toBe(false);
  });
});

describe('pickProject', () => {
  it('returns the remembered project when it still exists, in its stored spelling', () => {
    expect(pickProject(['b-project', 'A-Project'], 'a-project')).toBe('A-Project');
  });

  it('falls back to the first project alphabetically', () => {
    expect(pickProject(['b-project', 'a-project'], 'gone')).toBe('a-project');
    expect(pickProject(['b-project', 'a-project'], null)).toBe('a-project');
  });

  it('returns null when there are no projects', () => {
    expect(pickProject([], 'a-project')).toBeNull();
  });
});

describe('projectFromPath / projectPath', () => {
  it('reads the first path segment', () => {
    expect(projectFromPath('/')).toBeNull();
    expect(projectFromPath('')).toBeNull();
    expect(projectFromPath('/a-project')).toBe('a-project');
    expect(projectFromPath('/a-project/')).toBe('a-project');
    expect(projectFromPath('/a-project/extra')).toBe('a-project');
  });

  it('round-trips names that need encoding', () => {
    for (const name of ['my project', 'zażółć', 'a/b', 'x?y#z']) {
      expect(projectFromPath(projectPath(name))).toBe(name);
    }
  });

  it('returns null for malformed percent-encoding', () => {
    expect(projectFromPath('/%E2')).toBeNull();
  });
});

describe('defaultView', () => {
  const open: TaskStatus[] = ['refinement', 'plan', 'todo', 'in_progress'];

  it.each(open)('active tab: %s is collapsed', (status) => {
    expect(defaultView(status, 'active')).toBe('collapsed');
  });

  it('active tab: done is compact', () => {
    expect(defaultView('done', 'active')).toBe('compact');
  });

  it.each(open)('done tab: %s is compact', (status) => {
    expect(defaultView(status, 'done')).toBe('compact');
  });

  it('done tab: done is compact', () => {
    expect(defaultView('done', 'done')).toBe('compact');
  });
});

describe('resolveView', () => {
  const entry = (status: TaskStatus, view: CardView, tab: 'active' | 'done' = 'active'): CardViewEntry => ({ status, tab, view });

  it('starts at the default without a previous entry', () => {
    expect(resolveView(undefined, 'todo', 'active')).toBe('collapsed');
  });

  it('keeps the view across an open-to-open status change', () => {
    expect(resolveView(entry('todo', 'full'), 'in_progress', 'active')).toBe('full');
    expect(resolveView(entry('refinement', 'compact'), 'plan', 'active')).toBe('compact');
  });

  it('folds to compact when the task enters done', () => {
    expect(resolveView(entry('in_progress', 'full'), 'done', 'active')).toBe('compact');
  });

  it('keeps a view chosen while already done', () => {
    expect(resolveView(entry('done', 'full'), 'done', 'active')).toBe('full');
  });

  it('keeps the view when reopened from done', () => {
    expect(resolveView(entry('done', 'compact'), 'todo', 'active')).toBe('compact');
  });

  it('resets to the default on a tab switch', () => {
    expect(resolveView(entry('todo', 'full', 'done'), 'todo', 'active')).toBe('collapsed');
  });
});

describe('resolveCardViews', () => {
  it('returns the same map when nothing changed', () => {
    const prev = new Map([[1, { status: 'todo' as const, tab: 'active' as const, view: 'full' as const }]]);
    expect(resolveCardViews(prev, [{ id: 1, status: 'todo' }], 'active')).toBe(prev);
  });

  it('adds new cards at the default and drops ones no longer shown', () => {
    const prev = new Map([[1, { status: 'todo' as const, tab: 'active' as const, view: 'full' as const }]]);
    const next = resolveCardViews(prev, [{ id: 2, status: 'todo' }], 'active');
    expect([...next.keys()]).toEqual([2]);
    expect(next.get(2)?.view).toBe('collapsed');
  });

  it('records the new status so a later reopen keeps the folded view', () => {
    const start = new Map([[1, { status: 'in_progress' as const, tab: 'active' as const, view: 'full' as const }]]);
    const folded = resolveCardViews(start, [{ id: 1, status: 'done' }], 'active');
    expect(folded.get(1)).toEqual({ status: 'done', tab: 'active', view: 'compact' });
    const reopened = resolveCardViews(folded, [{ id: 1, status: 'todo' }], 'active');
    expect(reopened.get(1)?.view).toBe('compact');
    expect(resolveCardViews(reopened, [{ id: 1, status: 'todo' }], 'active')).toBe(reopened);
  });

  it('settles with duplicate ids', () => {
    const once = resolveCardViews(new Map(), [{ id: 1, status: 'todo' }, { id: 1, status: 'todo' }], 'active');
    expect(resolveCardViews(once, [{ id: 1, status: 'todo' }, { id: 1, status: 'todo' }], 'active')).toBe(once);
  });
});

describe('nextView', () => {
  it('cycles compact -> collapsed -> full -> compact', () => {
    expect(nextView('compact')).toBe('collapsed');
    expect(nextView('collapsed')).toBe('full');
    expect(nextView('full')).toBe('compact');
  });

  it('returns to the start after three steps from any view', () => {
    for (const v of ['compact', 'collapsed', 'full'] as CardView[]) {
      expect(nextView(nextView(nextView(v)))).toBe(v);
    }
  });
});

describe('filterByRepo', () => {
  const tasks = [
    makeTask({ id: 1, repo: 'fw' }),
    makeTask({ id: 2, repo: 'app', touches: ['fw'] }),
    makeTask({ id: 3, repo: 'app' }),
    makeTask({ id: 4 }),
  ];

  it('keeps everything when no repo is chosen', () => {
    expect(filterByRepo(tasks, undefined)).toBe(tasks);
  });

  it('matches repo, touches or no repo, like the server', () => {
    expect(filterByRepo(tasks, 'fw').map((t) => t.id)).toEqual([1, 2, 4]);
    expect(filterByRepo(tasks, 'app').map((t) => t.id)).toEqual([2, 3, 4]);
  });

  it('Unassigned shows only tasks with no repo', () => {
    expect(filterByRepo(tasks, UNASSIGNED_REPO).map((t) => t.id)).toEqual([4]);
  });

  describe('epics', () => {
    const epic = (repo?: string) => makeTask({ id: 10, type: 'epic', repo });
    const child = (id: number, repo?: string) => makeTask({ id, parentId: 10, repo });

    it('keeps an epic with a non-matching repo while a child matches', () => {
      const list = [epic('app'), child(11, 'fw'), child(12, 'app')];
      expect(filterByRepo(list, 'fw').map((t) => t.id)).toEqual([10, 11]);
    });

    it('drops the epic when neither it nor any child matches', () => {
      const list = [epic('app'), child(11, 'app')];
      expect(filterByRepo(list, 'fw')).toEqual([]);
    });

    it('keeps an epic with a repo for Unassigned when a child has none', () => {
      const list = [epic('app'), child(11), child(12, 'app')];
      expect(filterByRepo(list, UNASSIGNED_REPO).map((t) => t.id)).toEqual([10, 11]);
    });
  });
});

describe('activeRepoChoice', () => {
  it('drops a stored repo that is no longer registered', () => {
    expect(activeRepoChoice('fw', ['fw', 'app'])).toBe('fw');
    expect(activeRepoChoice('gone', ['fw'])).toBeUndefined();
    expect(activeRepoChoice(undefined, ['fw'])).toBeUndefined();
    expect(activeRepoChoice(UNASSIGNED_REPO, ['fw'])).toBe(UNASSIGNED_REPO);
    // No repos (or the registry not loaded yet): the picker is hidden, so nothing may filter.
    expect(activeRepoChoice(UNASSIGNED_REPO, [])).toBeUndefined();
  });
});

describe('settingsPath / isSettingsPath', () => {
  it('lives one segment below the project', () => {
    expect(settingsPath('a-project')).toBe('/a-project/settings');
    expect(isSettingsPath('/a-project/settings')).toBe(true);
    expect(isSettingsPath('/a-project/settings/')).toBe(true);
    expect(isSettingsPath('/a-project')).toBe(false);
    expect(isSettingsPath('/settings')).toBe(false);
    expect(isSettingsPath('/')).toBe(false);
  });

  it('round-trips the project through projectFromPath', () => {
    for (const name of ['my project', 'a/b', 'settings']) {
      expect(projectFromPath(settingsPath(name))).toBe(name);
      expect(isSettingsPath(settingsPath(name))).toBe(true);
    }
  });
});

describe('parseViewState', () => {
  it('falls back to the default for nothing or garbage', () => {
    expect(parseViewState(null)).toEqual(DEFAULT_VIEW);
    expect(parseViewState('not json')).toEqual(DEFAULT_VIEW);
    expect(parseViewState('null')).toEqual(DEFAULT_VIEW);
  });

  it('loads an old state without repos', () => {
    const v = parseViewState(JSON.stringify({ groupBy: 'type', groupDir: 'desc', sortBy: 'status', sortDir: 'asc' }));
    expect(v).toEqual({ groupBy: 'type', groupDir: 'desc', sortBy: 'status', sortDir: 'asc', repos: {} });
  });

  it('keeps per-project repo choices and ignores invalid fields', () => {
    const v = parseViewState(JSON.stringify({ groupBy: 'bogus', sortBy: 7, repos: { 'a-project': 'fw', b: 3 } }));
    expect(v.groupBy).toBe(DEFAULT_VIEW.groupBy);
    expect(v.sortBy).toBe(DEFAULT_VIEW.sortBy);
    expect(v.repos).toEqual({ 'a-project': 'fw' });
  });
});

describe('rankSearchResults', () => {
  const tasks = [
    makeTask({ id: 5, title: 'Fix #612 crash' }),
    makeTask({ id: 612, title: 'Search box' }),
    makeTask({ id: 700, title: 'Search later', status: 'done' }),
    makeTask({ id: 710, title: 'Search newest' }),
    makeTask({ id: 600, title: 'Search older' }),
  ];

  it('returns nothing for an empty or blank query', () => {
    expect(rankSearchResults(tasks, '')).toEqual([]);
    expect(rankSearchResults(tasks, '   ')).toEqual([]);
  });

  it('puts the exact id first, with or without the hash', () => {
    expect(rankSearchResults(tasks, '#612')[0]?.id).toBe(612);
    expect(rankSearchResults(tasks, ' 612 ')[0]?.id).toBe(612);
  });

  it('ranks open before done, then newest id first', () => {
    expect(rankSearchResults(tasks, 'search').map((t) => t.id)).toEqual([710, 612, 600, 700]);
  });

  it('keeps id substring matches after the exact one', () => {
    expect(rankSearchResults(tasks, '61').map((t) => t.id)).toEqual([612, 5]);
  });
});

describe('revealRepoChoice', () => {
  const tasks = [
    makeTask({ id: 1, project: 'a', repo: 'fw' }),
    makeTask({ id: 2, project: 'a', repo: 'app' }),
    makeTask({ id: 3, project: 'a' }),
    makeTask({ id: 4, project: 'b', repo: 'fw' }),
  ];
  const find = (id: number) => tasks.find((t) => t.id === id)!;

  it('keeps the same object when the target passes the filter', () => {
    const repos = { a: 'fw', b: 'fw' };
    expect(revealRepoChoice(repos, tasks, find(1))).toBe(repos);
    expect(revealRepoChoice(repos, tasks, find(3))).toBe(repos);
  });

  it('keeps the same object when the project has no choice', () => {
    const repos = { b: 'fw' };
    expect(revealRepoChoice(repos, tasks, find(2))).toBe(repos);
  });

  it('drops only the target project entry when it hides the target', () => {
    expect(revealRepoChoice({ a: 'fw', b: 'fw' }, tasks, find(2))).toEqual({ b: 'fw' });
  });

  it('drops an Unassigned choice that hides a task with a repo', () => {
    expect(revealRepoChoice({ a: UNASSIGNED_REPO }, tasks, find(1))).toEqual({});
  });

  it('keeps an Unassigned choice for a task without a repo', () => {
    const repos = { a: UNASSIGNED_REPO };
    expect(revealRepoChoice(repos, tasks, find(3))).toBe(repos);
  });

  it('matches the project case-insensitively', () => {
    expect(revealRepoChoice({ A: 'fw' }, tasks, find(2))).toEqual({});
  });
});
