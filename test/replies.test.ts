import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFile, mkdtemp, open, readFile, rm, stat, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createReplyReader, replyStatus } from '../src/server/replies.ts';

const timestamp = '2026-12-27T15:00:00.000Z';
const time = Date.parse(timestamp);
const jsonl = (...entries: object[]) => entries.map(entry => JSON.stringify(entry) + '\n').join('');
const assistant = (text: string, stop_reason: string | null = 'end_turn', id = 'msg_1') => ({
  type: 'assistant', timestamp, message: { id, stop_reason, content: [{ type: 'text', text }] },
});
const user = (content: unknown) => ({ type: 'user', message: { content } });

async function directory(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'agencia-replies-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('the last paragraph and the paragraph above a trailing list or fence can ask', () => {
  for (const [text, expected] of [
    ['Can I continue？\n\n', true],
    ['Can I continue?\n\nThe build passed.', false],
    ['Earlier?\n\nPick one.\n- first\n- second', false],
    ['Which one?\n\n1. first\n\n2. second', true],
    ['Which one?\n- first\n- second', true],
    ['Use this.\n\n~~~bash\nls ?\n~~~', false],
    ['Which command?\n\n```bash\necho ?\n\nls ?\n```', true],
    ['Use inline `a ? b` and ``a ` ? b``.', false],
    ['See https://example.test/a_(b)?x=1 and [this](https://example.test/?x=1).', false],
    ['See <https://example.test/?q=yes> or www.example.test/?q=yes.', false],
    ['See [this](https://example.test/?x=1)?', true],
  ] as const) assert.equal(replyStatus(text).asks, expected, text);
});

test('the last nonblank waiting line decides whether the reply asks', () => {
  for (const [text, expected] of [
    ['Waiting on you: pick a folder', true],
    ['Which folder?\nNot waiting on you.', false],
    ['Done.\r\n  > - **WAITING ON YOU**: pick a folder\r\n  \r\n', true],
    ['Which folder?\n> 1. _not Waiting on YOU_: I picked one.', false],
    ['Waiting on you: pick a folder\nI picked one.', false],
    ['Not waiting on you.\nWhich folder?', true],
    ['I wrote “Waiting on you” in the instructions.', false],
    ['Waiting on your command to finish.', false],
    ['Which folder?', true],
    ['I picked a folder.', false],
  ] as const) assert.equal(replyStatus(text).asks, expected, text);
});

test('an explicit wait on something else keeps only its cleaned, bounded name', () => {
  for (const [text, expected] of [
    ['Waiting on you', { asks: true, stated: true }],
    ['> **Waiting on “YOU”:** pick one', { asks: true, stated: true }],
    ['Which one?\nNot waiting on you.', { asks: false, stated: true }],
    ['Waiting on YouTube upload: Is it done?', { asks: false, stated: true, waitingOn: 'YouTube upload' }],
    ['Which one?\nWaiting on build 12:30: running tests?', { asks: false, stated: true, waitingOn: 'build 12:30' }],
    ['Waiting on build 12:30.', { asks: false, stated: true, waitingOn: 'build 12:30' }],
    ['> 1. **wAiTiNg On _“build”_:** details\r\n \r\n', { asks: false, stated: true, waitingOn: 'build' }],
    ['Waiting on `build\0\x7fqueue`:', { asks: false, stated: true, waitingOn: 'build  queue' }],
    ['Waiting on "": Which folder?', { asks: true }],
    ['Waiting on : details', { asks: false }],
    [`Waiting on ${'x'.repeat(79)}🚀tail: details`, { asks: false, stated: true, waitingOn: 'x'.repeat(79) + '🚀' }],
    ['Waiting on build: finishing\nDone.', { asks: false }],
    ['I am waiting on build: finishing', { asks: false }],
  ] as const) assert.deepEqual(replyStatus(text), expected, text);
});

test('Claude reads a multipart main reply and falls back for interrupted, cleared or failed turns', async t => {
  const path = join(await directory(t), 'claude.jsonl');
  const replies = createReplyReader();
  const question = assistant('Which one?');
  const statement = assistant('Finished.');
  const local = user([{ type: 'text', text: '<command-name>/help</command-name>' }]);
  const sidechain = { ...statement, isSidechain: true };
  const summary = { type: 'summary', summary: 'Earlier work?' };
  const interrupted = user([{ type: 'text', text: '[Request interrupted by user for tool use]' }]);
  for (const [entries, expected] of [
    [[question], { time, asks: true }],
    [[statement], { time, asks: false }],
    [[assistant('Which one?', null), assistant('- First\n- Second'), sidechain, local, summary], { time, asks: true }],
    [[question, sidechain, local, summary], { time, asks: true }],
    [[question, interrupted], undefined],
    [[question, user('<command-name>/clear</command-name>')], undefined],
    [[question, assistant('Incomplete', 'tool_use', 'other')], undefined],
    [[question, assistant('API error', 'stop_sequence', 'other')], undefined],
    [[question, assistant('Interrupted', null, 'other')], undefined],
  ] as const) {
    await writeFile(path, jsonl(...entries));
    assert.deepEqual(await replies.read('a', 'claude', { id: 'chat', path }), expected);
  }

  await writeFile(path, jsonl(question) + '{ "type":');
  assert.equal(await replies.read('a', 'claude', { id: 'chat', path }), undefined);
  await appendFile(path, ' "summary" }\n');
  assert.deepEqual(await replies.read('a', 'claude', { id: 'chat', path }), { time, asks: true });
});

test('Claude reads an expanding, bounded tail and reuses the result while the file is unchanged', async t => {
  const path = join(await directory(t), 'large.jsonl');
  const reads: Array<readonly [number, number]> = [];
  const replies = createReplyReader(async (...args) => {
    const file = await open(...args);
    const original = file.read;
    t.mock.method(file, 'read', (...args: unknown[]) => {
      reads.push([Number(args[2]), Number(args[3])]);
      return Reflect.apply(original, file, args);
    });
    return file;
  });
  const read = () => replies.read('a', 'claude', { id: 'chat', path });
  await writeFile(path, '');
  // Leave the earlier transcript sparse. The scan must seek directly to the tail.
  await truncate(path, 32 * 1024 * 1024);
  await appendFile(path, '\n' + jsonl(
    assistant('Older reply.', 'end_turn', 'older'),
    assistant('Finished.\n\nContinue?'),
    user('x'.repeat(160 * 1024)),
  ));
  const size = (await stat(path)).size;
  assert.deepEqual(await read(), { time, asks: true });
  assert.deepEqual(reads, [[128 * 1024, size - 128 * 1024], [128 * 1024, size - 256 * 1024]]);
  assert.deepEqual(await read(), { time, asks: true });
  assert.equal(reads.length, 2);

  await truncate(path, size + 9 * 1024 * 1024);
  reads.length = 0;
  assert.equal(await read(), undefined);
  assert.equal(reads.reduce((total, [length]) => total + length, 0), 8 * 1024 * 1024);

  const unreadable = createReplyReader(async () => { throw new Error('EACCES'); });
  assert.equal(await unreadable.read('a', 'claude', { id: 'chat', path }), undefined);
  await rm(path);
  assert.equal(await read(), undefined);
});

test('Codex only uses the latest turn event and converts the completion time to milliseconds', async t => {
  const path = join(await directory(t), 'codex.jsonl');
  const replies = createReplyReader();
  const event = (type: string, extra = {}) => ({ type: 'event_msg', payload: { type, ...extra } });
  const completed = (last_agent_message: string) => event('task_complete', { completed_at: time / 1_000, last_agent_message });
  const question = completed('Which one?\n\n- First\n- Second');
  const statement = completed('Done. See `filter ? x`.');
  for (const [entries, expected] of [
    [[question, event('unrelated')], { time, asks: true }],
    [[question, statement], { time, asks: false }],
    [[question, completed('Waiting on build: finishing')], { time, asks: false, stated: true, waitingOn: 'build' }],
    [[question, event('task_started')], undefined],
    [[question, event('task_started'), event('turn_aborted')], undefined],
    [[question, event('task_complete')], undefined],
  ] as const) {
    await writeFile(path, jsonl(...entries));
    assert.deepEqual(await replies.read('a', 'codex', { id: 'chat', path }), expected);
  }
});

test('OpenCode reads the newest message and notices WAL changes without changing agent files', async t => {
  const root = await directory(t);
  const path = join(root, 'opencode.db');
  const writer = spawn(process.execPath, ['--input-type=module', '-e', `
    import { DatabaseSync } from 'node:sqlite';
    import { createInterface } from 'node:readline';
    const db = new DatabaseSync(process.argv[1]);
    db.exec(\`CREATE TABLE message (id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
      CREATE TABLE part (id TEXT, message_id TEXT, data TEXT);
      PRAGMA journal_mode=WAL;\`);
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, data, parts } = JSON.parse(line);
      db.prepare('INSERT INTO message VALUES (?, ?, ?, ?)').run(String(id), 'chat', id, JSON.stringify(data));
      for (const [index, part] of parts.entries()) {
        db.prepare('INSERT INTO part VALUES (?, ?, ?)').run(String(index), String(id), JSON.stringify(part));
      }
      process.stdout.write('saved\\n');
    }
    db.close();
  `, path], {
    stdio: ['pipe', 'pipe', 'inherit'],
    env: { HOME: root, TMUX_TMPDIR: root, TMPDIR: root, XDG_CONFIG_HOME: root,
      XDG_DATA_HOME: root, XDG_STATE_HOME: root, XDG_CACHE_HOME: root },
  });
  const exited = once(writer, 'exit');
  try {
    const replies = createReplyReader();
    const read = () => replies.read('a', 'opencode', { id: 'chat', path });
    let id = 0;
    async function message(data: object, ...parts: object[]) {
      writer.stdin.write(JSON.stringify({ id: ++id, data, parts }) + '\n');
      await once(writer.stdout, 'data');
    }
    const finished = { role: 'assistant', finish: 'stop', time: { completed: time } };
    await message(finished, { type: 'text', text: 'Which one?' }, { type: 'text', text: '- First\n- Second' },
      { type: 'tool', text: 'Ignored.' });
    const files = [path, path + '-wal', path + '-shm'];
    const before = await Promise.all(files.map(file => readFile(file)));
    assert.deepEqual(await read(), { asks: true, time });
    assert.deepEqual(await Promise.all(files.map(file => readFile(file))), before);
    await message(finished, { type: 'text', text: 'See https://example.test/?q=1.' });
    assert.deepEqual(await read(), { asks: false, time });
    await message(finished, { type: 'text', text: 'Waiting on compile: finishing' });
    assert.deepEqual(await read(), { asks: false, stated: true, time, waitingOn: 'compile' });
    await message({ ...finished, error: { name: 'Aborted' } }, { type: 'text', text: 'Done?' });
    assert.equal(await read(), undefined);
    await message({ role: 'user' }, { type: 'text', text: 'Try again.' });
    assert.equal(await read(), undefined);
    await message({ role: 'assistant', finish: 'stop' }, { type: 'text', text: 'Try again?' });
    assert.equal(await read(), undefined);
  } finally {
    writer.stdin.end();
    assert.deepEqual(await exited, [0, null]);
  }
});
