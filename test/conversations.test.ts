import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import type { AgentRecord } from '../src/server/agents.ts';
import { createConversationFinder } from '../src/server/conversations.ts';
import { resumeFlags } from '../src/server/sessions.ts';
import { tools } from '../src/shared/messages.ts';

async function fixture(t: TestContext, tool: 'codex' | 'opencode' | 'claude') {
  const home = await mkdtemp(join(tmpdir(), 'agencia-conversations-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const proc = join(home, 'proc');
  const folder = join(home, 'work');
  await mkdir(join(proc, '42'), { recursive: true });
  const record: AgentRecord = {
    agent: { id: '42-123', tool: tools[tool], name: 'Session', detail: 'Task',
      live: true, unloaded: false, background: false, status: 'idle', group: 'sessions' },
    session: { tool, folder, name: 'Session', title: 'Task' },
  };
  const finder = createConversationFinder(home, proc);
  const find = (title?: string, cwd = folder) =>
    finder.find({ ...record, conversationTitle: title, session: { ...record.session!, folder: cwd } });
  const reopen = () => writeFile(join(proc, '42/cmdline'), [tool, resumeFlags[tool], 'given', ''].join('\0'));
  return { home, folder, find, reopen };
}

test('Codex uses the latest name per id, update time, chats only and the full folder', async t => {
  const f = await fixture(t, 'codex');
  const index = join(f.home, '.codex/session_index.jsonl');
  const day = join(f.home, '.codex/sessions/2026/12/23');
  await mkdir(day, { recursive: true });
  const title = 'A task | with a separator';
  const other = join(f.home, 'another/work');
  const entries = [
    ['older', title, '01:00:00'], ['newest', title, '03:00:00'], ['renamed', title, '04:00:00'],
    ['renamed', 'New name', '05:00:00'], ['outside', title, '06:00:00'], ['exec', title, '07:00:00'],
    ['subagent', title, '07:30:00'],
    ['broken', title, '08:00:00'],
  ];
  const sources: Record<string, unknown> = { newest: 'vscode', exec: 'exec', subagent: { subagent: 'review' } };
  await writeFile(index, entries.map(([id, thread_name, time]) =>
    JSON.stringify({ id, thread_name, updated_at: `2026-12-23T${time}Z` })).join('\n') + '\n{broken\n');
  for (const [id] of entries) {
    await writeFile(join(day, `rollout-2026-12-23T00-00-00-${id}.jsonl`), id === 'broken' ? '{\n' :
      JSON.stringify({ payload: { cwd: id === 'outside' ? other : f.folder, source: sources[id] ?? 'cli' } }) +
      '\n{another line\n');
  }
  assert.equal(await f.find(''), undefined);
  assert.equal(await f.find(title), 'newest');
  const original = await readFile(index);
  await rm(index);
  assert.equal(await f.find(title), 'newest', 'An unchanged title should use its cached match.');
  assert.equal(await f.find(title, other), undefined, 'Changing folders must invalidate the match.');
  await writeFile(index, original);
  assert.equal(await f.find(title, other), 'outside', 'An unmatched title should be retried.');
  assert.equal(await f.find('New name'), 'renamed');
  assert.equal(await f.find('A task | with...'), 'newest', 'A shortened name should match.');
  assert.equal(await f.find(''), undefined, '/new has no conversation yet.');
});

test('OpenCode matches only root sessions in the folder, including shortened and renamed titles', async t => {
  const f = await fixture(t, 'opencode');
  const path = join(f.home, '.local/share/opencode/opencode.db');
  const title = 'A conversation title long enough to be shortened';
  const short = title.slice(0, 37) + '...';
  await f.reopen();
  assert.equal(await f.find(''), 'given');
  assert.equal(await f.find(short), undefined, 'An observed title supersedes the command-line fallback.');
  await mkdir(join(path, '..'), { recursive: true });
  const db = new DatabaseSync(path);
  try {
    db.exec('CREATE TABLE session (id TEXT, title TEXT)');
    assert.equal(await f.find(short), undefined);
    db.exec('DROP TABLE session; CREATE TABLE session (id TEXT, parent_id TEXT, directory TEXT, title TEXT, time_updated INTEGER)');
    const insert = db.prepare('INSERT INTO session VALUES (?, ?, ?, ?, ?)');
    insert.run('older', null, f.folder, title, 1);
    insert.run('newer', null, f.folder, title + ' again', 2);
    insert.run('child', 'older', f.folder, title, 3);
    insert.run('outside', null, join(f.home, 'another/work'), title, 4);
    db.exec("UPDATE session SET title = 'Renamed', time_updated = 5 WHERE id = 'older'");
    assert.equal(await f.find(short), 'newer');
    assert.equal(await f.find('Renamed'), 'older');
    assert.equal(await f.find(''), undefined);
  } finally {
    db.close();
  }
});

test('a reopened Codex conversation is only a fallback before a conversation title appears', async t => {
  const f = await fixture(t, 'codex');
  await f.reopen();
  assert.equal(await f.find(), 'given');
  assert.equal(await f.find(''), 'given');
  assert.equal(await f.find('A conversation'), undefined);
  assert.equal(await f.find(''), undefined);
});

test('Claude reuses the project match until the session id changes', async t => {
  const f = await fixture(t, 'claude');
  const sessions = join(f.home, '.claude/sessions');
  const project = join(f.home, '.claude/projects/project');
  await mkdir(sessions, { recursive: true });
  await mkdir(project, { recursive: true });
  const pidFile = join(sessions, '42.json');
  await writeFile(pidFile, '{"sessionId":"first"}');
  assert.equal(await f.find(), undefined);
  await writeFile(join(project, 'first.jsonl'), '');
  assert.equal(await f.find(), 'first');
  await rm(join(project, 'first.jsonl'));
  assert.equal(await f.find(), 'first');
  await writeFile(pidFile, '{"sessionId":"second"}');
  await writeFile(join(project, 'second.jsonl'), '');
  assert.equal(await f.find(), 'second');
});
