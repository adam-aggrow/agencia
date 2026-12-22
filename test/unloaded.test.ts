import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { agentList, type AgentRecord } from '../src/server/agents.ts';
import { createUnloadedSessions, conversationOnDisk, printedConversation } from '../src/server/unloaded.ts';
import type { Agent } from '../src/shared/messages.ts';

test('Claude requires a conversation file, Grok matches the process start, and Antigravity uses its open database', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agencia-conversations-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const proc = join(root, 'proc');
  const projects = join(root, '.claude/projects/project');
  const sessions = join(root, '.claude/sessions');
  const grok = join(root, '.grok');
  const agy = join(root, '.gemini/antigravity-cli/conversations');
  const fd = join(proc, '42/fd');
  for (const folder of [projects, sessions, grok, agy, fd]) await mkdir(folder, { recursive: true });
  const find = (tool: 'claude' | 'grok' | 'agy') => conversationOnDisk(tool, root, proc, 42, '123');

  await writeFile(join(sessions, '42.json'), '{"sessionId":"claude-id"}');
  assert.equal(await find('claude'), undefined);
  await writeFile(join(projects, 'claude-id.jsonl'), '');
  assert.equal(await find('claude'), 'claude-id');
  await writeFile(join(sessions, '42.json'), '{"sessionId":"../claude-id"}');
  assert.equal(await find('claude'), undefined);

  const entries = [{ pid: 42, pid_start: 122, session_id: 'stale' }, { pid: 43, pid_start: 123, session_id: 'other' }];
  const active = join(grok, 'active_sessions.json');
  await writeFile(active, JSON.stringify(entries));
  assert.equal(await find('grok'), undefined);
  await writeFile(active, JSON.stringify([...entries, { pid: 42, pid_start: '123', session_id: 'grok_id' }]));
  assert.equal(await find('grok'), 'grok_id');

  await symlink(join(root, 'another.db'), join(fd, '3'));
  await symlink(join(agy, '-invalid.db'), join(fd, '4'));
  await symlink(join(agy, 'agy-id.db-wal'), join(fd, '5'));
  assert.equal(await find('agy'), undefined);
  await symlink(join(agy, 'agy-id.db'), join(fd, '6'));
  assert.equal(await find('agy'), 'agy-id');
});

test('printed ids are whole quit commands below the last screen', () => {
  const before = 'codex resume old\nAgent screen with text\n';
  assert.equal(printedConversation('codex', before, [before]), undefined);
  assert.equal(printedConversation('codex', before + '  Continue: codex resume new_id-2\n', [before]), 'new_id-2');
  assert.equal(printedConversation('codex', before + 'codex resume old\n', [before]), 'old');
  assert.equal(printedConversation('codex', before + 'codex resume --oops\n', [before]), undefined);
  assert.equal(printedConversation('codex', before + 'codex resume x;.\n', [before]), undefined);
  assert.equal(printedConversation('opencode', 'opencode -s old\n Continue opencode -s new_id\n', []), 'new_id');
  assert.equal(printedConversation('opencode', 'The command is opencode -s old\nopencode -s foo more\n', []), undefined);
});

test('the server orders tmux sessions, newest unloaded sessions, and outside agents', async t => {
  const home = await mkdtemp(join(tmpdir(), 'agencia-saved-list-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const dir = join(home, '.local/share/agencia');
  await mkdir(dir, { recursive: true });
  const saved = { folder: home, tool: 'claude', name: 'Saved', title: 'Title', savedAt: 1 };
  await writeFile(join(dir, 'unloaded.json'), JSON.stringify([
    { ...saved, id: '33-1', savedAt: 3 },
    { ...saved, id: '31-1' },
    { ...saved, id: '32-1', savedAt: 2 },
  ]));
  const record = (id: string, status: Agent['status'], group: Agent['group']): AgentRecord => ({
    agent: { id, tool: 'Codex', name: id, detail: 'Title', live: group === 'sessions', status, group },
  });
  const records = [
    record('23-1', 'idle', 'other'), record('31-1', 'working', 'sessions'), record('22-1', 'needs', 'other'),
    record('21-1', 'needs', 'sessions'), record('24-1', 'idle', 'sessions'),
  ];
  const store = createUnloadedSessions(() => undefined, async () => assert.fail('Did not request a start'), { home });
  const { running, unloaded } = await store.list(records);
  const list = agentList(running, unloaded);
  assert.deepEqual(list.agents.map(agent => agent.id), ['21-1', '31-1', '24-1', '33-1', '32-1', '22-1', '23-1']);
  assert.deepEqual(list.agents.slice(3, 5).map(agent => [agent.group, agent.status, agent.statusSince]),
    [['sessions', 'unloaded', undefined], ['sessions', 'unloaded', undefined]]);
  assert.equal(list.needsCount, 2);
});
