import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { mountTaskApi } from './taskRouter.js';
import { createStore } from '../../../tasks.js';
import { callLogFile, type CallLogLine } from '../../../mcp/callLog.js';

let dir: string;
let dbPath: string;
let app: express.Express;
let disposeApi: () => void;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'taskrouter-test-'));
  dbPath = path.join(dir, 'tasks.db');
  app = express();
  app.use(express.json());
  ({ dispose: disposeApi } = mountTaskApi(app, { dbPath }));
});

afterEach(() => {
  try { disposeApi(); } catch { /* already disposed */ }
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('POST /api/tasks — validation error', () => {
  it('returns 400 with Content-Type: application/json for empty title', async () => {
    const res = await request(app)
      .post('/api/tasks/')
      .send({ type: 'bug', priority: 'high', title: '   ' });
    expect(res.status).toBe(400);
    expect(res.headers['content-type']).toMatch(/application\/json/);
    expect(res.body).toHaveProperty('error');
    expect(typeof res.body.error).toBe('string');
  });

  it('error message mentions title', async () => {
    const res = await request(app)
      .post('/api/tasks/')
      .send({ type: 'bug', priority: 'high', title: '' });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/title/i);
  });
});

describe('POST /api/tasks — success', () => {
  it('returns 200 with Content-Type: application/json and an id', async () => {
    const res = await request(app)
      .post('/api/tasks/')
      .send({ project: 'default', type: 'bug', priority: 'high', title: 'Valid task' });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/application\/json/);
    expect(res.body).toHaveProperty('id');
  });
});

describe('GET /api/tasks — success', () => {
  it('returns 200 with Content-Type: application/json', async () => {
    const res = await request(app).get('/api/tasks/');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/application\/json/);
  });
});

describe('POST /api/tasks — project', () => {
  it('returns 400 when project is missing or unknown', async () => {
    const missing = await request(app).post('/api/tasks/').send({ type: 'bug', priority: 'high', title: 'T' });
    expect(missing.status).toBe(400);
    expect(missing.body.error).toMatch(/project is required/);
    const unknown = await request(app).post('/api/tasks/').send({ project: 'nope', type: 'bug', priority: 'high', title: 'T' });
    expect(unknown.status).toBe(400);
    expect(unknown.body.error).toMatch(/project "nope" does not exist/);
  });
});

describe('POST /api/tasks/:epicId/reorder', () => {
  const add = async (body: Record<string, unknown>) =>
    (await request(app).post('/api/tasks/').send({ project: 'default', priority: 'medium', ...body })).body.id as number;

  it('renumbers the children and returns them', async () => {
    const epic = await add({ type: 'epic', title: 'E' });
    const [a, b, c] = [await add({ type: 'feature', title: 'A', parentId: epic }), await add({ type: 'feature', title: 'B', parentId: epic }), await add({ type: 'feature', title: 'C', parentId: epic })];
    const res = await request(app).post(`/api/tasks/${epic}/reorder`).send({ order: [c, [a, b]] });
    expect(res.status).toBe(200);
    const seqs = Object.fromEntries((res.body.children as { id: number; seq?: number }[]).map((k) => [k.id, k.seq]));
    expect(seqs).toEqual({ [a]: 20, [b]: 20, [c]: 10 });
  });

  it('returns 400 with the reason for a non-epic, a foreign child, or a bad payload', async () => {
    const epic = await add({ type: 'epic', title: 'E' });
    const plain = await add({ type: 'feature', title: 'P' });
    const nonEpic = await request(app).post(`/api/tasks/${plain}/reorder`).send({ order: [] });
    expect(nonEpic.status).toBe(400);
    expect(nonEpic.body.error).toMatch(/is not an epic/);
    const foreign = await request(app).post(`/api/tasks/${epic}/reorder`).send({ order: [plain] });
    expect(foreign.status).toBe(400);
    expect(foreign.body.error).toMatch(/not children of epic/);
    expect((await request(app).post(`/api/tasks/${epic}/reorder`).send({})).status).toBe(400);
    expect((await request(app).post(`/api/tasks/${epic}/reorder`).send({ order: ['x'] })).status).toBe(400);
  });
});

describe('/api/projects', () => {
  it('GET lists projects with counts', async () => {
    await request(app).post('/api/tasks/').send({ project: 'default', type: 'bug', priority: 'high', title: 'T' });
    const res = await request(app).get('/api/projects/');
    expect(res.status).toBe(200);
    expect(res.body).toEqual([{ id: 'default', name: 'default', description: '', total: 1, open: 1, trackPrs: false }]);
  });

  it('POST creates a project with a derived id; a taken id or empty name is a 400', async () => {
    const created = await request(app).post('/api/projects/').send({ name: 'Example Project' });
    expect(created.status).toBe(200);
    expect(created.body).toEqual({ id: 'example-project', name: 'Example Project', description: '' });
    expect((await request(app).post('/api/projects/').send({ name: 'Example-Project' })).status).toBe(400);
    expect((await request(app).post('/api/projects/').send({ name: ' ' })).status).toBe(400);
    const list = await request(app).get('/api/projects/');
    expect(list.body.map((p: { id: string }) => p.id)).toEqual(['default', 'example-project']);
  });

  it('PATCH /:id renames and toggles trackPrs, keeping the id', async () => {
    await request(app).post('/api/projects/').send({ name: 'example-project' });
    const res = await request(app).patch('/api/projects/example-project').send({ name: 'Example Project', trackPrs: true });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ id: 'example-project', name: 'Example Project', description: '', trackPrs: true });
    const list = await request(app).get('/api/projects/');
    expect(list.body.find((p: { id: string }) => p.id === 'example-project')).toMatchObject({ name: 'Example Project', trackPrs: true });
  });

  it('POST and PATCH carry a description; an over-long one is a 400', async () => {
    const created = await request(app).post('/api/projects/').send({ name: 'example-project', description: ' Covers the example tool. ' });
    expect(created.body).toEqual({ id: 'example-project', name: 'example-project', description: 'Covers the example tool.' });
    const res = await request(app).patch('/api/projects/example-project').send({ description: 'Example scope' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ id: 'example-project', name: 'example-project', description: 'Example scope', trackPrs: false });
    expect((await request(app).patch('/api/projects/example-project').send({ description: 'x'.repeat(281) })).status).toBe(400);
    const list = await request(app).get('/api/projects/');
    expect(list.body.find((p: { id: string }) => p.id === 'example-project')).toMatchObject({ description: 'Example scope' });
  });

  it('PATCH /:id is a 400 for a duplicate name, an empty patch or an unknown id', async () => {
    await request(app).post('/api/projects/').send({ name: 'example-project' });
    expect((await request(app).patch('/api/projects/example-project').send({ name: 'DEFAULT' })).status).toBe(400);
    expect((await request(app).patch('/api/projects/example-project').send({})).status).toBe(400);
    expect((await request(app).patch('/api/projects/nope').send({ name: 'Nope' })).status).toBe(400);
  });
});

describe('/api/projects/:id/repos and /contracts (#569)', () => {
  it('PUT upserts repos and contracts, GET lists them, DELETE removes them', async () => {
    const empty = await request(app).get('/api/projects/default/repos');
    expect(empty.status).toBe(200);
    expect(empty.body).toEqual({ repos: [], contracts: [] });

    const put = await request(app).put('/api/projects/default/repos/core').send({ id: 'ignored', folder: 'example-core', commands: { test: 'make test' } });
    expect(put.status).toBe(200);
    expect(put.body).toEqual({ id: 'core', name: 'core', folder: 'example-core', role: '', commands: { test: 'make test' }, rulesFile: 'CLAUDE.md' });
    await request(app).put('/api/projects/default/repos/app-a').send({ folder: 'example-app-a' });
    const contract = await request(app).put(`/api/projects/default/contracts/${encodeURIComponent('Wire v1')}`).send({ owner: 'core', consumers: ['app-a'] });
    expect(contract.status).toBe(200);
    expect(contract.body).toEqual({ name: 'Wire v1', owner: 'core', source: '', consumers: ['app-a'], rule: '' });

    const list = await request(app).get('/api/projects/default/repos');
    expect(list.body.repos.map((r: { id: string }) => r.id)).toEqual(['app-a', 'core']);
    expect(list.body.contracts).toHaveLength(1);

    expect((await request(app).delete('/api/projects/default/repos/core')).status).toBe(400);
    expect((await request(app).delete(`/api/projects/default/contracts/${encodeURIComponent('Wire v1')}`)).body).toEqual({ ok: true });
    expect((await request(app).delete(`/api/projects/default/contracts/${encodeURIComponent('Wire v1')}`)).status).toBe(404);
    expect((await request(app).delete('/api/projects/default/repos/core')).body).toEqual({ ok: true });
    expect((await request(app).delete('/api/projects/default/repos/core')).status).toBe(404);
  });

  it('a validation error is 400 with the reason', async () => {
    const res = await request(app).put('/api/projects/default/repos/core').send({ folder: '../escape' });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/folder/);
    expect((await request(app).get('/api/projects/nope/repos')).status).toBe(400);
    expect((await request(app).put('/api/projects/default/repos/%E0%A4%A').send({ folder: 'x' })).status).toBe(400);
  });

  it('task POST/PATCH carry repo and touches through', async () => {
    await request(app).put('/api/projects/default/repos/core').send({ folder: 'example-core' });
    await request(app).put('/api/projects/default/repos/app-a').send({ folder: 'example-app-a' });
    const { body } = await request(app).post('/api/tasks/').send({ project: 'default', type: 'bug', priority: 'high', title: 'T', repo: 'core' });
    expect((await request(app).patch(`/api/tasks/${body.id}`).send({ touches: ['app-a'] })).status).toBe(200);
    const task = (await request(app).get('/api/tasks/')).body.active.find((t: { id: number }) => t.id === body.id);
    expect(task).toMatchObject({ repo: 'core', touches: ['app-a'] });
    expect((await request(app).patch(`/api/tasks/${body.id}`).send({ repo: 'ghost' })).status).toBe(400);
  });
});

describe('DB migrated past this build mid-session', () => {
  it('refuses writes with 409 and the rebuild/restart message, but still serves reads', async () => {
    const other = createStore(dbPath);
    other.db.prepare('INSERT INTO schema_migrations (version, name) VALUES (?, ?)').run(99, 'future-migration');
    other.close();

    const write = await request(app).post('/api/tasks/').send({ project: 'default', type: 'bug', priority: 'high', title: 'x' });
    expect(write.status).toBe(409);
    expect(write.body.error).toMatch(/future-migration.*Rebuild .* restart/);

    const read = await request(app).get('/api/tasks/');
    expect(read.status).toBe(200);
  });
});

describe('/api/keys', () => {
  it('POST returns the key once; GET lists rows without hash or key', async () => {
    const created = await request(app).post('/api/keys/').send({ label: 'laptop', project: 'default' });
    expect(created.status).toBe(200);
    expect(created.headers['cache-control']).toBe('no-store');
    expect(created.body).toEqual({ id: expect.any(Number), label: 'laptop', project: 'default', key: expect.stringMatching(/^stm_[A-Za-z0-9_-]{43}$/) });

    const list = await request(app).get('/api/keys/');
    expect(list.status).toBe(200);
    expect(list.body).toHaveLength(1);
    expect(Object.keys(list.body[0]).sort()).toEqual(['createdAt', 'id', 'label', 'lastUsedAt', 'project', 'revokedAt']);
    expect(JSON.stringify(list.body)).not.toContain(created.body.key);
  });

  it('POST with an empty label → 400', async () => {
    const res = await request(app).post('/api/keys/').send({ label: '  ' });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/label/);
  });

  it('POST with an unknown project → 400', async () => {
    const res = await request(app).post('/api/keys/').send({ label: 'laptop', project: 'nope' });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/nope/);
  });

  it('revoke marks the key and stops it verifying; unknown id → 404', async () => {
    const { body } = await request(app).post('/api/keys/').send({ label: 'laptop', project: 'default' });
    const res = await request(app).post(`/api/keys/${body.id}/revoke`);
    expect(res.status).toBe(200);
    expect(res.body.revokedAt).toEqual(expect.any(String));

    const store = createStore(dbPath);
    try {
      expect(store.verifyApiKey(body.key)).toBeNull();
      expect(store.listApiKeys()).toEqual([]);
    } finally {
      store.close();
    }
    expect((await request(app).post('/api/keys/999/revoke')).status).toBe(404);
  });

  it('task list and SSE-backed routes never carry keys', async () => {
    await request(app).post('/api/keys/').send({ label: 'laptop', project: 'default' });
    const tasks = await request(app).get('/api/tasks/');
    expect(JSON.stringify(tasks.body)).not.toMatch(/stm_|laptop/);
  });
});

describe('call log (#641)', () => {
  const logLines = (): CallLogLine[] => {
    const file = callLogFile();
    if (!fs.existsSync(file)) return [];
    return fs.readFileSync(file, 'utf-8').trim().split('\n').map((l) => JSON.parse(l) as CallLogLine);
  };

  it('each write becomes one ui row once the response is sent; reads are not logged', async () => {
    const added = await request(app).post('/api/tasks/').send({ project: 'default', type: 'bug', priority: 'high', title: 'Secret title' });
    await request(app).patch(`/api/tasks/${added.body.id}`).send({ priority: 'low' });
    await request(app).post('/api/tasks/').send({ project: 'default', type: 'bug', priority: 'high', title: '' });
    await request(app).get('/api/tasks/');
    await request(app).put('/api/projects/default/repos/web').send({ folder: 'web', role: 'frontend' });
    await request(app).delete(`/api/tasks/${added.body.id}`);

    const log = logLines();
    expect(log.map((l) => [l.tool, l.outcome])).toEqual([
      ['ui:add', 'ok'],
      ['ui:patch', 'ok'],
      ['ui:add', 'validation_error'],
      ['ui:setRepo', expect.any(String)],
      ['ui:delete', 'ok'],
    ]);
    const [add, patch, , repo, del] = log;
    expect([add?.session, add?.client, add?.transport, add?.projectSource, add?.project]).toEqual(['ui', 'ui', 'ui', 'ui', 'default']);
    expect(add?.args).toMatchObject({ project: 'default', type: 'bug', priority: 'high', title: '<12 chars>' });
    expect(patch?.args).toEqual({ id: added.body.id, priority: 'low' });
    expect(patch?.project).toBeUndefined();
    expect([repo?.project, (repo?.args as { repo?: string }).repo]).toEqual(['default', 'web']);
    expect(del?.args).toEqual({ id: added.body.id });
    expect(fs.readFileSync(callLogFile(), 'utf-8')).not.toContain('Secret title');
  });

  it('a created key is never in the log', async () => {
    const created = await request(app).post('/api/keys/').send({ label: 'laptop', project: 'default' });
    await request(app).post(`/api/keys/${created.body.id}/revoke`);
    expect(logLines().map((l) => l.tool)).toEqual(['ui:createKey', 'ui:revokeKey']);
    expect(fs.readFileSync(callLogFile(), 'utf-8')).not.toContain(created.body.key);
  });
});
