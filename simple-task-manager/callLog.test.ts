import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createStore, type Store } from './tasks.js';
import { registerTools } from './mcp/registerTools.js';
import { attachCallLog, callLogFile, callLogState, redactArgs, setCallLogDir, appendCallLog, identify, logUiCall, type CallLogLine } from './mcp/callLog.js';

describe('redactArgs', () => {
  test('free text becomes its length; enums, identifiers, numbers and booleans stay', () => {
    assert.deepEqual(
      redactArgs({ type: 'bug', priority: 'high', title: 'Fix the thing', description: '', scope: 'example-scope', project: 'example', status: 'todo', parentId: 3 }),
      { type: 'bug', priority: 'high', title: '<13 chars>', description: '<0 chars>', scope: 'example-scope', project: 'example', status: 'todo', parentId: 3 },
    );
    assert.deepEqual(redactArgs({ id: 7, field: 'plan', anchor: 'abc', replace_with: 'de' }), { id: 7, field: 'plan', anchor: '<3 chars>', replace_with: '<2 chars>' });
    assert.deepEqual(redactArgs({ trackPrs: true, summary: null }), { trackPrs: true, summary: null });
    assert.deepEqual(redactArgs({ position: 'next' }), { position: 'next' });
    assert.deepEqual(redactArgs({ position: { after: 4 } }), { position: { after: 4 } });
  });

  test('arrays keep their element shape', () => {
    assert.deepEqual(redactArgs({ refs: [{ id: 2, relation: 'blocks' }] }), { refs: [{ id: 2, relation: 'blocks' }] });
    assert.deepEqual(redactArgs({ order: [1, [2, 3]] }), { order: [1, [2, 3]] });
    assert.deepEqual(
      redactArgs({ prs: [{ url: 'https://example.com/o/r/pull/1', number: 1, status: 'open' }] }),
      { prs: [{ url: '<30 chars>', number: 1, status: 'open' }] },
    );
  });
});

describe('call log file', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'stm-calllog-test-'));
    setCallLogDir(join(dir, 'task-logs'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  test('one file per UTC day', () => {
    assert.equal(callLogFile(new Date('2026-03-04T23:59:59.999Z')), join(dir, 'task-logs', '2026-03-04.jsonl'));
  });

  test('a failed write is swallowed and reported in the state', () => {
    writeFileSync(join(dir, 'not-a-dir'), '');
    setCallLogDir(join(dir, 'not-a-dir', 'task-logs'));
    const line: CallLogLine = { ts: new Date().toISOString(), session: 's', seq: 1, client: 'unknown', project: 'p', projectSource: 'env', transport: 'stdio', tool: 'health', args: {}, outcome: 'ok', ms: 0 };
    const stderr = process.stderr.write;
    process.stderr.write = (() => true) as typeof process.stderr.write;
    try {
      assert.doesNotThrow(() => appendCallLog(line));
    } finally {
      process.stderr.write = stderr;
    }
    assert.match(callLogState().lastWriteError ?? '', /\S/);
  });
});

describe('attachCallLog over a real MCP server', () => {
  let dir: string;
  let store: Store;
  let client: Client;
  let session: string;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'stm-calllog-test-'));
    setCallLogDir(join(dir, 'task-logs'));
    store = createStore(join(dir, 'tasks.db'));
    store.createProject('example');
    session = randomUUID();
    const server = new McpServer({ name: 'test', version: '0.0.0' });
    registerTools(server, store, { project: 'example', transport: 'stdio' });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    attachCallLog(serverSide, { store, session, project: 'example', projectSource: 'env', transport: 'stdio' });
    client = new Client({ name: 'test-client', version: '0.0.0' });
    await client.connect(clientSide);
  });

  afterEach(async () => {
    await client.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function lines(): CallLogLine[] {
    const file = callLogFile();
    if (!existsSync(file)) return [];
    return readFileSync(file, 'utf-8').trim().split('\n').map((l) => JSON.parse(l) as CallLogLine);
  }

  test('ok, tool error and schema-rejected calls each log one line', async () => {
    await client.callTool({ name: 'add', arguments: { type: 'bug', priority: 'high', title: 'Secret title' } });
    await client.callTool({ name: 'getById', arguments: { id: 999 } });
    await client.callTool({ name: 'getById', arguments: { id: 'abc' } });
    await client.callTool({ name: 'noSuchTool', arguments: {} });

    const log = lines();
    assert.equal(log.length, 4);
    assert.deepEqual(log.map((l) => [l.seq, l.tool, l.outcome]), [
      [1, 'add', 'ok'],
      [2, 'getById', 'error'],
      [3, 'getById', 'validation_error'],
      [4, 'noSuchTool', 'validation_error'],
    ]);
    const [add, missing] = log;
    assert.equal(add?.session, session);
    assert.equal(add?.project, 'example');
    assert.equal(add?.transport, 'stdio');
    assert.deepEqual(add?.args, { type: 'bug', priority: 'high', title: '<12 chars>' });
    assert.equal(add?.error, undefined);
    assert.equal(typeof add?.ms, 'number');
    assert.match(missing?.error ?? '', /not found/);
    assert.ok(!readFileSync(callLogFile(), 'utf-8').includes('Secret title'));
  });

  test('setStatus logs the status it moved from', async () => {
    const { id } = store.add({ type: 'bug', priority: 'low', title: 'x', project: 'example' });
    await client.callTool({ name: 'setStatus', arguments: { id, status: 'todo' } });
    const [line] = lines();
    assert.equal(line?.from, 'refinement');
    assert.deepEqual(line?.args, { id, status: 'todo' });
  });

  test('client: a real tool_use id is the agent, toolu_plugin_ a plugin, none unknown', async () => {
    await client.callTool({ name: 'getNext', arguments: {}, _meta: { 'claudecode/toolUseId': 'toolu_01abc' } });
    await client.callTool({ name: 'getNext', arguments: {}, _meta: { 'claudecode/toolUseId': 'toolu_plugin_ff' } });
    await client.callTool({ name: 'getNext', arguments: {} });
    const [agent, plugin, none] = lines();
    assert.deepEqual([agent?.client, agent?.toolUseId], ['agent', 'toolu_01abc']);
    assert.deepEqual([plugin?.client, plugin?.toolUseId], ['plugin', undefined]);
    assert.deepEqual([none?.client, none?.toolUseId, none?.claudeSession], ['unknown', undefined, undefined]);
  });

  test('a plugin tag names the client, is kept out of args, and stamps later calls of the session', async () => {
    await client.callTool({ name: 'getById', arguments: { id: 999, _client: { name: 'active-model', session: 'claude-session-1' } }, _meta: { 'claudecode/toolUseId': 'toolu_plugin_aa' } });
    await client.callTool({ name: 'getNext', arguments: {}, _meta: { 'claudecode/toolUseId': 'toolu_01def' } });
    const [tagged, agent] = lines();
    assert.deepEqual([tagged?.client, tagged?.claudeSession, tagged?.outcome], ['active-model', 'claude-session-1', 'error']);
    assert.deepEqual(tagged?.args, { id: 999 });
    assert.deepEqual([agent?.client, agent?.claudeSession], ['agent', 'claude-session-1']);
    assert.ok(!readFileSync(callLogFile(), 'utf-8').includes('_client'));
  });

  test('an unknown plugin name falls back to the tool_use id; a malformed tag is still stripped', async () => {
    await client.callTool({ name: 'getNext', arguments: { _client: { name: 'other', session: 'x'.repeat(101) } }, _meta: { 'claudecode/toolUseId': 'toolu_plugin_bb' } });
    await client.callTool({ name: 'getNext', arguments: { _client: 'task-watch' } });
    const [unknownName, malformed] = lines();
    assert.deepEqual([unknownName?.client, unknownName?.claudeSession], ['plugin', undefined]);
    assert.deepEqual([malformed?.client, malformed?.args], ['unknown', {}]);
  });

  test('project is the explicit arg when given (source arg), else the binding', async () => {
    store.createProject('other');
    await client.callTool({ name: 'getAll', arguments: { project: 'other' } });
    await client.callTool({ name: 'getAll', arguments: { project: '  ' } });
    const [explicit, blank] = lines();
    assert.deepEqual([explicit?.project, explicit?.projectSource], ['other', 'arg']);
    assert.deepEqual([blank?.project, blank?.projectSource], ['example', 'env']);
  });

  test('non-tool requests are not logged', async () => {
    await client.listTools();
    assert.equal(lines().length, 0);
  });
});

describe('identify', () => {
  test('the session map keeps the newest 1,000 MCP sessions and ignores "unknown"', () => {
    const prefix = randomUUID();
    for (let i = 0; i <= 1000; i++) identify(`${prefix}-${i}`, { _client: { name: 'pr-watch', session: `c-${i}` } }, undefined);
    assert.equal(identify(`${prefix}-0`, {}, undefined).claudeSession, undefined);
    assert.equal(identify(`${prefix}-1000`, {}, undefined).claudeSession, 'c-1000');
    assert.equal(identify('unknown', { _client: { name: 'pr-watch', session: 'c-x' } }, undefined).claudeSession, 'c-x');
    assert.equal(identify('unknown', {}, undefined).claudeSession, undefined);
  });
});

describe('logUiCall', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'stm-calllog-test-'));
    setCallLogDir(join(dir, 'task-logs'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  test('writes a ui row with redacted args', () => {
    logUiCall({ tool: 'ui:patch', args: { id: 4, title: 'Secret' }, project: 'example', outcome: 'ok', ms: 3 });
    const line = JSON.parse(readFileSync(callLogFile(), 'utf-8').trim()) as CallLogLine;
    assert.deepEqual(
      [line.session, line.client, line.transport, line.projectSource, line.project, line.tool, line.args],
      ['ui', 'ui', 'ui', 'ui', 'example', 'ui:patch', { id: 4, title: '<6 chars>' }],
    );
    assert.equal(typeof line.seq, 'number');
  });
});
