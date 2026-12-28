import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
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
    agent: { id, tool: 'Codex', name: id, detail: 'Title', live: group === 'sessions', unloaded: false, background: false,
      status, group },
  });
  const records = [
    record('23-1', 'idle', 'other'), record('31-1', 'working', 'sessions'), record('22-1', 'needs', 'other'),
    record('21-1', 'needs', 'sessions'), record('24-1', 'idle', 'sessions'),
  ];
  const store = createUnloadedSessions(() => undefined, async () => assert.fail('Did not request a start'), { home, proc: home });
  const { running, unloaded } = await store.list(records);
  const list = agentList(running, unloaded);
  assert.deepEqual(list.agents.map(agent => agent.id), ['21-1', '31-1', '24-1', '33-1', '32-1', '22-1', '23-1']);
  assert.deepEqual(list.agents.slice(3, 5).map(agent => [agent.group, agent.status, agent.statusSince]),
    [['sessions', 'unloaded', undefined], ['sessions', 'unloaded', undefined]]);
  assert.equal(list.needsCount, 2);
});

test('remembering tracks changes and only forgets gone processes when systemd answers', async t => {
  const home = await mkdtemp(join(tmpdir(), 'agencia-remember-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const proc = join(home, 'proc');
  const saved = join(home, '.local/share/agencia/unloaded.json');
  const state = join(home, 'state');
  const checks = join(home, 'checks');
  const boot = join(proc, 'sys/kernel/random/boot_id');
  await mkdir(join(boot, '..'), { recursive: true });
  await writeFile(boot, 'test-boot\n');
  await writeFile(join(home, 'systemctl'), `#!/bin/bash
[[ $* = is-system-running ]] || exit 2
printf 'check\n' >> "$HOME/checks"
cat "$HOME/state"
exit 1
`, { mode: 0o700 });
  const env = { HOME: home, PATH: `${home}:/usr/bin:/bin` };
  const store = createUnloadedSessions(() => undefined, async () => assert.fail('Did not request a start'), { home, proc, env });
  const records: AgentRecord[] = [];
  for (const pid of [31, 32]) {
    const number = join(proc, String(pid));
    await mkdir(number);
    const fields = Array(20).fill('0');
    fields[0] = 'S';
    fields[19] = '123';
    await writeFile(join(number, 'stat'), `${pid} (grok) ${fields.join(' ')}\n`);
    records.push({
      agent: { id: `${pid}-123`, tool: 'Grok Build', name: `Session ${pid}`, detail: 'Task',
        status: 'running', group: 'sessions', live: true, unloaded: false, background: false },
      pane: { pane: `%${pid}`, window: `@${pid}`, session: `$${pid}` },
      session: { tool: 'grok', name: `Session ${pid}`, folder: home, title: 'Task' },
    });
  }
  const read = async () => JSON.parse(await readFile(saved, 'utf8'));
  await store.remember(records);
  assert.deepEqual((await store.list(records)).unloaded, []);
  const initial = await stat(saved);
  await store.remember(records);
  assert.equal((await stat(saved)).ino, initial.ino);
  records[0].session!.title = 'New title';
  await store.remember(records);
  assert.equal((await stat(saved)).ino, initial.ino);
  await store.remember([]); // tmux returned nothing, but the processes are still here.
  assert.equal((await stat(saved)).ino, initial.ino);
  assert.deepEqual((await store.list([])).unloaded, []);
  await assert.rejects(readFile(checks), { code: 'ENOENT' });
  for (const action of ['remove', 'reload'] as const) {
    await assert.rejects(store.actOnSaved(records[0].agent.id, action), { status: 404 });
  }

  records[1].session!.name = 'Renamed';
  await store.remember(records);
  assert.deepEqual((await read()).map(({ name, title }: { name: string; title: string }) => [name, title]),
    [['Session 31', 'New title'], ['Renamed', 'Task']]);

  await rm(join(proc, '31'), { recursive: true });
  // The second process number was reused.
  const statFile = join(proc, '32/stat');
  await writeFile(statFile, (await readFile(statFile, 'utf8')).replace(/123\n$/, '456\n'));
  for (const output of ['stopping\n', '']) {
    await writeFile(state, output);
    await store.remember([]);
    assert.equal((await read()).length, 2);
  }
  await writeFile(state, 'degraded\n');
  await store.remember([]);
  assert.deepEqual(await read(), []);
  assert.equal(await readFile(checks, 'utf8'), 'check\ncheck\ncheck\n');
});

test('a saved mark restores the age of a pane prompt with no timestamp', async t => {
  const home = await mkdtemp(join(tmpdir(), 'agencia-prompt-mark-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const boot = join(home, 'sys/kernel/random/boot_id');
  await mkdir(join(boot, '..'), { recursive: true });
  await writeFile(boot, 'test-boot\n');
  const id = '31-123';
  const record: AgentRecord = {
    agent: { id, tool: 'Codex', name: 'Session', detail: 'Task', status: 'needs', midTask: true,
      group: 'sessions', live: true, unloaded: false, background: false },
    pane: { pane: '%1', window: '@1', session: '$1' },
    session: { tool: 'codex', name: 'Session', folder: home, title: 'Task' },
  };
  const start = async () => assert.fail('Did not request a start');
  const store = () => createUnloadedSessions(() => record, start, { home, proc: home });
  const initial = store();
  const { running: [{ agent }] } = await initial.list([record]);
  assert.equal(typeof agent.statusSince, 'number');
  await initial.markRead(record, agent);
  const restarted = store();
  const { running: [restored] } = await restarted.list([record]);
  assert.equal(restored.agent.status, 'idle');
  assert.equal(restored.agent.statusSince, agent.statusSince);
  assert.equal(restored.agent.midTask, true);
});

test('a session without a saved record does not stop the others from moving', async t => {
  const home = await mkdtemp(join(tmpdir(), 'agencia-move-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const file = join(home, '.local/share/agencia/unloaded.json');
  await mkdir(join(home, '.local/share/agencia'), { recursive: true });
  const saved = { folder: home, tool: 'claude', title: 'Title', savedAt: 1 };
  await writeFile(file, JSON.stringify([{ ...saved, id: '21-1', name: 'one' }, { ...saved, id: '22-1', name: 'two' }]));
  const records = ['21-1', '22-1', '23-1'].map((id): AgentRecord => ({
    agent: { id, tool: 'Claude Code', name: id, detail: 'Title', live: true, status: 'idle', background: false, unloaded: false, group: 'sessions' },
  }));
  const store = createUnloadedSessions(() => undefined, async () => assert.fail('Did not request a start'), { home, proc: home });
  await store.moveSession('22-1', { section: 'sessions', previous: null, next: '21-1' }, () => records);
  const { running, unloaded, placements } = await store.list(records);
  assert.deepEqual(agentList(running, unloaded, placements).agents.map(({ id }) => id), ['22-1', '21-1', '23-1']);
  await assert.rejects(store.moveSession('23-1', { section: 'sessions', previous: null, next: '22-1' }, () => records), { status: 409 });
});

test('a session dropped while it asks stays there until its next question', async t => {
  const home = await mkdtemp(join(tmpdir(), 'agencia-stay-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const boot = join(home, 'sys/kernel/random/boot_id');
  await mkdir(join(boot, '..'), { recursive: true });
  await writeFile(boot, 'test-boot\n');
  await mkdir(join(home, '.local/share/agencia'), { recursive: true });
  const ids = ['21-1', '22-1', '23-1', '24-1'];
  const [a, b, c, d] = ids;
  await writeFile(join(home, '.local/share/agencia/unloaded.json'), JSON.stringify(ids.map((id, place) =>
    ({ id, name: id, folder: home, tool: 'claude', title: 'Title', savedAt: 1, boot: 'test-boot', place }))));
  const records = ids.map((id, index): AgentRecord => ({
    agent: { id, tool: 'Claude Code', name: id, detail: 'Title', live: true, status: 'idle', background: false, unloaded: false, group: 'sessions' },
    pane: { pane: `%${index}`, window: `@${index}`, session: `$${index}` },
    session: { tool: 'claude', name: id, folder: home, title: 'Title' },
  }));
  const open = () => createUnloadedSessions(() => undefined, async () => assert.fail('Did not request a start'), { home, proc: home });
  let store = open();
  const set = (id: string, status: Agent['status'], statusSince: number) =>
    Object.assign(records.find(({ agent }) => agent.id === id)!.agent, { status, statusSince });
  const move = (id: string, previous: string | null, next: string | null, section: 'sessions' | 'hold' = 'sessions') =>
    store.moveSession(id, { section, previous, next }, () => records);
  async function expectOrder(...expected: string[]) {
    const { running, unloaded, placements } = await store.list(records);
    assert.deepEqual(agentList(running, unloaded, placements).agents.map(({ id }) => id), expected);
  }

  set(c, 'needs', 10);
  set(d, 'needs', 10);
  await expectOrder(c, d, a, b);
  await move(c, a, b);
  await expectOrder(d, a, c, b);
  await store.remember(records);
  store = open();
  await expectOrder(d, a, c, b);

  // Another row's move leaves it alone, and it can be moved again.
  await move(b, a, c);
  await expectOrder(d, a, b, c);
  await move(c, d, a);
  await expectOrder(d, c, a, b);
  // Above a session that's at the top because it asks, it's at the top too.
  await move(c, null, d);
  await expectOrder(c, d, a, b);
  set(d, 'idle', 11);
  await expectOrder(c, a, b, d);

  await move(c, b, d);
  await expectOrder(a, b, c, d);
  set(c, 'needs', 20);
  await expectOrder(c, a, b, d);
  await move(c, d, null);
  await expectOrder(a, b, d, c);
  set(c, 'working', 21);
  await store.remember(records);
  await expectOrder(a, b, d, c);
  set(c, 'needs', 22);
  await expectOrder(c, a, b, d);

  await move(c, null, null, 'hold');
  await expectOrder(a, b, d, c);
  await move(c, a, b);
  await expectOrder(a, c, b, d);
});
