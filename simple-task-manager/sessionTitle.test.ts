// plugin/hooks/session-title.mjs, run as Claude Code runs it: a child process fed the
// UserPromptSubmit JSON on stdin. Async spawn, not spawnSync: the getById stub below
// lives in this process and must keep answering while the hook waits on it.
import { test, describe, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { AddressInfo } from 'node:net';
import { PACKAGE_DIR } from './packageDir.js';

const HOOK = join(PACKAGE_DIR, 'plugin', 'hooks', 'session-title.mjs');
const TASKS: Record<number, { title: string; type: string }> = {
  693: { title: 'Retitle /tm sessions to the run they work on', type: 'feature' },
  500: { title: 'Vault API', type: 'epic' },
  7: { title: 'A'.repeat(80), type: 'bug' },
};

let server: Server;
let url: string;
let status = 200;
let calls: unknown[] = [];

before(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const msg = JSON.parse(body);
      calls.push({ auth: req.headers.authorization, msg });
      if (status !== 200) return res.writeHead(status).end();
      const id = msg.params.arguments.id;
      const task = TASKS[id];
      const text = task ? JSON.stringify({ task: { id, ...task } }) : `Task ${id} not found`;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text }] } }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
});
after(() => server.close());

describe('plugin UserPromptSubmit hook (session-title.mjs)', () => {
  let projectDir: string;
  let home: string;
  let data: string;
  let transcript: string;

  beforeEach(() => {
    projectDir = mkdtempSync(join(tmpdir(), 'stm-title-'));
    home = mkdtempSync(join(tmpdir(), 'stm-title-home-'));
    data = mkdtempSync(join(tmpdir(), 'stm-title-data-'));
    transcript = join(projectDir, 'session.jsonl');
    status = 200;
    calls = [];
    bindHttp();
  });
  afterEach(() => {
    for (const d of [projectDir, home, data]) rmSync(d, { recursive: true, force: true });
  });

  function bindHttp(headers: Record<string, string> = { Authorization: 'Bearer k' }) {
    const entry = { type: 'http', url, headers };
    writeFileSync(join(home, '.claude.json'), JSON.stringify({ projects: { [projectDir]: { mcpServers: { 'task-manager': entry } } } }));
  }

  function bindStdio() {
    writeFileSync(join(home, '.claude.json'), '{}');
    writeFileSync(join(projectDir, '.mcp.json'), JSON.stringify({ mcpServers: { 'task-manager': { command: 'node', args: [] } } }));
  }

  function lines(...entries: unknown[]) {
    writeFileSync(transcript, entries.map((e) => (typeof e === 'string' ? e : JSON.stringify(e))).join('\n') + '\n');
  }

  const typedCommand = (skill: string, args: string) => ({
    type: 'user',
    message: { role: 'user', content: `<command-message>tm:${skill}</command-message>\n<command-name>/tm:${skill}</command-name>\n<command-args>${args}</command-args>` },
  });
  const skillCall = (skill: string, args: string) => ({
    type: 'assistant',
    message: { content: [{ type: 'tool_use', id: 't1', name: 'Skill', input: { skill: `tm:${skill}`, args } }] },
  });
  const customTitle = (customTitle: string) => ({ type: 'custom-title', customTitle, sessionId: 's' });
  const taskResult = (id: number, title: string) => ({
    type: 'user',
    message: { content: [{ type: 'tool_result', tool_use_id: 't2', content: [{ type: 'text', text: JSON.stringify({ task: { id, title } }) }] }] },
  });

  async function run(prompt: string, transcriptPath = transcript): Promise<{ code: number | null; title?: string; stdout: string }> {
    const { CLAUDE_PROJECT_DIR: _, CLAUDE_PLUGIN_DATA: __, ...base } = process.env;
    const child = spawn(process.execPath, [HOOK], {
      env: { ...base, HOME: home, USERPROFILE: home, CLAUDE_PROJECT_DIR: projectDir, CLAUDE_PLUGIN_DATA: data },
    });
    let stdout = '';
    child.stdout.on('data', (c) => (stdout += c));
    child.stdin.end(JSON.stringify({ session_id: 's', transcript_path: transcriptPath, cwd: projectDir, hook_event_name: 'UserPromptSubmit', prompt }));
    const code = await new Promise<number | null>((r) => child.on('close', r));
    const title = stdout ? JSON.parse(stdout).hookSpecificOutput.sessionTitle : undefined;
    return { code, title, stdout };
  }

  const log = () => (existsSync(join(data, 'session-title.log')) ? readFileSync(join(data, 'session-title.log'), 'utf8') : '');

  test('a typed /tm command on the first prompt titles the task, before any transcript exists', async () => {
    const r = await run('/tm:refine #693');
    assert.equal(r.code, 0);
    assert.equal(r.title, '#693 Refine · Retitle /tm sessions to the run they work on');
    assert.deepEqual(calls, [{ auth: 'Bearer k', msg: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'getById', arguments: { id: 693 } } } }]);
  });

  test('a bare id works like #id', async () => {
    assert.equal((await run('/tm:implement 693')).title, '#693 Implement · Retitle /tm sessions to the run they work on');
  });

  test('an epic keeps its own title for the whole run', async () => {
    assert.equal((await run('/tm:implement-as-coordinator #500')).title, '#500 Coordinate · Vault API');
  });

  test('a long task title is clipped to 60 chars', async () => {
    assert.equal((await run('/tm:implement #7')).title, `#7 Implement · ${'A'.repeat(59)}…`);
  });

  test('scope, empty and several-id args', async () => {
    assert.equal((await run('/tm:implement svg  joiner')).title, 'Implement · svg joiner');
    assert.equal((await run('/tm:refine')).title, 'Refine · queue');
    assert.equal((await run('/tm:implement-as-coordinator #45 #50 43')).title, 'Coordinate · #45 #50 #43');
    assert.equal((await run('/tm:implement eink 2')).title, 'Implement · eink 2');
  });

  test('/tm:init and unknown tm skills set nothing', async () => {
    assert.equal((await run('/tm:init')).stdout, '');
    assert.equal((await run('/tm:nope #693')).stdout, '');
  });

  test('a plain prompt re-derives the title from the stored command line', async () => {
    lines(typedCommand('refine', '#693'));
    assert.equal((await run('lgtm')).title, '#693 Refine · Retitle /tm sessions to the run they work on');
  });

  test('emits nothing when the title is already set', async () => {
    lines(typedCommand('refine', '#693'), customTitle('#693 Refine · Retitle /tm sessions to the run they work on'));
    assert.equal((await run('lgtm')).stdout, '');
  });

  test('a Skill handoff (implement #epic → coordinator) switches the verb', async () => {
    lines(typedCommand('implement', '#500'), customTitle('#500 Implement · Vault API'), skillCall('implement-as-coordinator', '#500'));
    assert.equal((await run('lgtm')).title, '#500 Coordinate · Vault API');
  });

  test('task activity never changes the title', async () => {
    lines(
      typedCommand('implement', 'svg joiner'),
      customTitle('Implement · svg joiner'),
      { type: 'assistant', message: { content: [{ type: 'tool_use', id: 't3', name: 'mcp__task-manager__setStatus', input: { id: 693, status: 'in_progress' } }] } },
      taskResult(693, 'Something'),
    );
    assert.equal((await run('lgtm')).stdout, '');
  });

  test('a /rename is never overwritten by a plain prompt', async () => {
    lines(typedCommand('refine', '#693'), customTitle('#693 Refine · x'), customTitle('my own name'));
    assert.equal((await run('lgtm')).stdout, '');
  });

  test('a new typed /tm command overrides a /rename', async () => {
    lines(customTitle('my own name'));
    assert.equal((await run('/tm:refine #500')).title, '#500 Refine · Vault API');
  });

  test('a session with no /tm signal keeps its auto title', async () => {
    lines({ type: 'ai-title', aiTitle: 'whatever' }, { type: 'user', message: { content: 'hello' } });
    assert.equal((await run('hi')).stdout, '');
  });

  test('a command tag quoted inside a longer message or a tool result does not count', async () => {
    lines(
      { type: 'user', message: { content: 'look at this: <command-name>/tm:refine</command-name><command-args>#693</command-args>' } },
      { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'x', content: '<command-name>/tm:refine</command-name><command-args>#693</command-args>' }] } },
    );
    assert.equal((await run('hi')).stdout, '');
  });

  test('sidechain entries are ignored', async () => {
    lines({ ...skillCall('implement', '#693'), isSidechain: true });
    assert.equal((await run('hi')).stdout, '');
  });

  test('malformed lines are skipped', async () => {
    lines('{"type":"user","message":{"content":"<command-name>', typedCommand('refine', '#693'), 'not json "Skill"');
    assert.equal((await run('ok')).title, '#693 Refine · Retitle /tm sessions to the run they work on');
  });

  test('a stdio binding takes the title from a task result in the transcript', async () => {
    bindStdio();
    lines(taskResult(693, 'From the transcript'));
    assert.equal((await run('/tm:refine #693')).title, '#693 Refine · From the transcript');
    assert.equal(calls.length, 0);
  });

  test('with no title anywhere, the id and verb alone', async () => {
    bindStdio();
    assert.equal((await run('/tm:refine #693')).title, '#693 Refine');
  });

  test('${VAR} headers skip the HTTP lookup', async () => {
    bindHttp({ Authorization: 'Bearer ${TM_KEY}' });
    assert.equal((await run('/tm:refine #693')).title, '#693 Refine');
    assert.equal(calls.length, 0);
  });

  test('an unknown id is no error and leaves no log', async () => {
    assert.equal((await run('/tm:refine #999')).title, '#999 Refine');
    assert.equal(log(), '');
  });

  test('an HTTP failure falls back and lands in the log', async () => {
    status = 500;
    const r = await run('/tm:refine #693');
    assert.equal(r.code, 0);
    assert.equal(r.title, '#693 Refine');
    assert.match(log(), /^\S+ s getById #693: HTTP 500\n$/);
  });

  test('a failed lookup keeps a title already set for the same run', async () => {
    status = 500;
    lines(typedCommand('refine', '#693'), customTitle('#693 Refine · Retitle /tm sessions to the run they work on'));
    assert.equal((await run('lgtm')).stdout, '');
  });

  test('an unbound repo prints nothing and makes no call', async () => {
    writeFileSync(join(home, '.claude.json'), '{}');
    const r = await run('/tm:refine #693');
    assert.equal(r.code, 0);
    assert.equal(r.stdout, '');
    assert.equal(calls.length, 0);
  });

  test('an unreadable transcript is logged, exit 0, no output', async () => {
    const r = await run('hi', projectDir);
    assert.equal(r.code, 0);
    assert.equal(r.stdout, '');
    assert.match(log(), /EISDIR/);
  });

  test('the log keeps its last 200 lines once it passes 500', async () => {
    status = 500;
    writeFileSync(join(data, 'session-title.log'), Array.from({ length: 500 }, (_, i) => `old ${i}`).join('\n') + '\n');
    await run('/tm:refine #693');
    const kept = log().trimEnd().split('\n');
    assert.equal(kept.length, 200);
    assert.match(kept.at(-1)!, /HTTP 500/);
    assert.equal(kept[0], 'old 301');
  });
});
