import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createAgentScanner } from '../src/server/agents.ts';

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'agencia-proc-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const proc = join(root, 'proc');
  const home = join(root, 'home');
  const sessions = join(home, '.claude', 'sessions');
  await mkdir(proc);
  await mkdir(sessions, { recursive: true });

  const titles = new Map<string, string>();
  const screens = new Map<string, string>();
  const panes: string[] = [];
  const captures: string[] = [];
  let now = 10_000;
  const scan = createAgentScanner({
    proc, home, now: () => now,
    device: async path => Number(path.split('/').at(-1)),
    command: async (command, ...args) => {
      if (command === 'list-panes') return panes.join('\n');
      const pane = args[args.indexOf('-t') + 1];
      if (command === 'display-message') return titles.get(pane) ?? '';
      assert.equal(command, 'capture-pane');
      captures.push(pane);
      return screens.get(pane) ?? '';
    },
  });

  async function process(pid: number, name: string, tty: number, start: number, folder = name, parent = 1, args = '') {
    const dir = join(proc, String(pid));
    await mkdir(dir, { recursive: true });
    const fields = Array<string>(20).fill('0');
    fields[0] = 'S';
    fields[1] = String(parent);
    fields[4] = String(tty);
    fields[19] = String(start);
    await writeFile(join(dir, 'stat'), `${pid} (${name}) ${fields.join(' ')}\n`);
    await writeFile(join(dir, 'cmdline'), `${name}\0${args}`);
    await rm(join(dir, 'cwd'), { force: true });
    await symlink(join(root, folder), join(dir, 'cwd'));
  }

  return {
    scan, process, panes, titles, screens, captures,
    setTime: (time: number) => { now = time; },
    claude: (pid: number, body: string) => writeFile(join(sessions, `${pid}.json`), body),
  };
}

test('discovers each tool by controlling terminal and keeps the outer agent', async t => {
  const f = await fixture(t);
  await f.process(42, 'claude', 1, 8);
  await f.process(41, 'bash ) helper', 1, 8, 'project', 42);
  await f.process(40, 'codex', 1, 8, 'nested', 41);
  await f.process(50, 'codex', 2, 9);
  await f.process(51, 'grok', 3, 10);
  await f.process(52, 'agy', 4, 11);
  await f.process(53, 'opencode', 5, 12);
  await f.process(54, 'claude', 6, 13, 'outside');
  await f.process(55, 'codex', 0, 14, 'background', 42, 'exec\0');
  await f.process(56, 'codex', 7, 15, 'server', 1, 'app-server\0');
  await f.process(57, 'codex', 8, 16, 'background', 1, 'exec\0');
  f.panes.push('$99\t@1\t%1\t/dev/pts/1\tagencia-ff956a3d-e80a-4915-a23d-c8c5736ce557');
  for (const tty of [1, 2, 3, 4, 5]) f.panes.push(`$${tty}\t@${tty}\t%${tty}\t/dev/pts/${tty}\t0`);
  const records = await f.scan();
  assert.deepEqual(records.map(({ agent }) => [agent.id, agent.tool, agent.live]), [
    ['42-8', 'Claude Code', true], ['50-9', 'Codex', true], ['51-10', 'Grok Build', true],
    ['52-11', 'Antigravity', true], ['53-12', 'OpenCode', true], ['54-13', 'Claude Code', false],
  ]);
  assert.equal(records[0].pane?.session, '$1');

  await f.process(50, 'codex', 2, 30);
  f.panes.length = 0;
  const after = await f.scan();
  assert.equal(after.at(-1)?.agent.id, '50-30');
  assert.ok(after.every(({ agent }) => !agent.live));
});

test('Claude status, timestamp and name also work outside tmux', async t => {
  const f = await fixture(t);
  await f.process(42, 'claude', 1, 8, 'engram');
  const read = async () => (await f.scan())[0].agent;
  for (const [status, expected] of [
    ['waiting', 'needs'], ['busy', 'working'], ['shell', 'working'], ['idle', 'idle'],
  ]) {
    await f.claude(42, JSON.stringify({ status, statusUpdatedAt: 1234, name: 'Agent task' }));
    const agent = await read();
    assert.equal(agent.name, 'Agent task');
    assert.equal(agent.status, expected);
    assert.equal(agent.statusSince, 1234);
  }
});

test('missing, partial and unrecognised Claude status files give Running', async t => {
  const f = await fixture(t);
  await f.process(42, 'claude', 1, 8, 'engram');
  const read = async () => (await f.scan())[0].agent;
  assert.equal((await read()).status, 'running');
  await f.claude(42, '{"status":');
  assert.equal((await read()).status, 'running');
  assert.equal((await read()).name, 'engram');
  await f.claude(42, '{"status":"unknown","statusUpdatedAt":100,"name":"Own name"}');
  const agent = await read();
  assert.equal(agent.status, 'running');
  assert.equal(agent.statusSince, undefined);
  assert.equal(agent.name, 'Own name');
});

test('Codex titles, priorities and first observed status age', async t => {
  const f = await fixture(t);
  await f.process(20, 'grok', 1, 7, 'showcraft');
  await f.process(42, 'codex', 2, 8, 'codex');
  f.panes.push('$2\t@2\t%2\t/dev/pts/2\t0');
  f.titles.set('%2', '⠧ Approve creating probe2.txt | codex');
  let [, { agent }] = await f.scan();
  assert.equal(agent.name, 'Approve creating probe2.txt');
  assert.equal((await f.scan())[1].conversationTitle, 'Approve creating probe2.txt');
  assert.equal(agent.status, 'working');
  assert.equal(agent.statusSince, undefined);

  f.setTime(12_000);
  f.titles.set('%2', '[ ! ] Action Required | Approve creating probe2.txt | codex');
  const pending = await f.scan();
  assert.deepEqual(pending.map(({ agent }) => agent.status), ['needs', 'running']);
  assert.equal(pending[0].agent.name, 'Approve creating probe2.txt');
  assert.equal(pending[0].conversationTitle, 'Approve creating probe2.txt');
  assert.equal(pending[1].agent.name, 'showcraft');
  assert.equal(pending[0].agent.statusSince, 12_000);

  f.setTime(15_000);
  f.titles.set('%2', '[ . ] Action Required | …');
  [ { agent } ] = await f.scan();
  assert.equal(agent.status, 'needs');
  assert.equal(agent.name, '…');
  assert.equal(agent.statusSince, 12_000);

  f.titles.set('%2', 'Approve creating probe2.txt | codex');
  [, { agent }] = await f.scan();
  assert.equal(agent.status, 'idle');
  assert.equal(agent.statusSince, 15_000);

  await f.process(42, 'codex', 2, 30, 'codex');
  [, { agent }] = await f.scan();
  assert.equal(agent.statusSince, undefined);
  f.titles.clear();
  [, { agent }] = await f.scan();
  assert.equal(agent.status, 'running');
  assert.equal(agent.name, 'codex');
  f.titles.set('%2', 'codex');
  assert.equal((await f.scan())[1].conversationTitle, '');
  // Measured with Codex 0.179.0: long names and folders are shortened, and a subfolder shows its repository.
  f.titles.set('%2', 'A long | conversation name... | a-very-long-project-f...');
  const long = (await f.scan())[1];
  assert.equal(long.conversationTitle, 'A long | conversation name...');
  assert.equal(long.agent.name, 'A long | conversation name...');
  f.titles.set('%2', hostname());
  assert.equal((await f.scan())[1].conversationTitle, undefined);
});

test('OpenCode supplies the conversation title while keeping its existing list name', async t => {
  const f = await fixture(t);
  await f.process(42, 'opencode', 1, 8, 'project');
  f.panes.push('$1\t@1\t%1\t/dev/pts/1\tnamed');
  f.titles.set('%1', 'OC | My conversation...');
  const [record] = await f.scan();
  assert.equal(record.conversationTitle, 'My conversation...');
  assert.equal(record.agent.name, 'named');
  assert.equal(record.agent.detail, 'project');
  f.titles.set('%1', 'OpenCode');
  assert.equal((await f.scan())[0].conversationTitle, '');
});

test('Antigravity resolves the title before looking at the last non-empty line', async t => {
  const f = await fixture(t);
  await f.process(42, 'agy', 1, 8, 'infer-pool');
  await f.process(43, 'opencode', 2, 9, 'agencia');
  f.panes.push('$1\t@1\t%1\t/dev/pts/1\t0');
  f.titles.set('%1', '⚑ 1 needs you · Antigravity CLI · Create Probe.txt Shell Command');
  f.screens.set('%1', '? for shortcuts');
  const [pending, unknown] = (await f.scan()).map(record => record.agent);
  assert.equal(pending.status, 'needs');
  assert.equal(pending.name, 'Create Probe.txt Shell Command');
  assert.equal(unknown.status, 'running');
  assert.equal(unknown.name, 'agencia');
  assert.deepEqual(f.captures, []);

  f.titles.set('%1', 'Antigravity CLI · Create Probe.txt Shell Command');
  for (const [line, expected] of [
    ['  esc to cancel now', 'working'], ['  ? for shortcuts', 'idle'], ['  still open', 'running'],
  ]) {
    f.screens.set('%1', `esc to cancel\n${line}\n   \n\n`);
    assert.equal((await f.scan())[0].agent.status, expected);
  }
});

test('a named tmux session gives the title, and an unnamed one keeps the agent title', async t => {
  const f = await fixture(t);
  await f.process(42, 'claude', 1, 8, 'workbench');
  await f.process(43, 'claude', 2, 9, 'workbench');
  await f.process(44, 'grok', 3, 10, 'showcraft');
  await f.process(45, 'claude', 4, 11, 'engram');
  for (const pid of [42, 43, 45]) await f.claude(pid, JSON.stringify({ status: 'idle', name: 'Agent task' }));
  const uuid = 'agencia-ff956a3d-e80a-4915-a23d-c8c5736ce557';
  f.panes.push(`$9\t@1\t%1\t/dev/pts/1\t${uuid}`, `$10\t@4\t%4\t/dev/pts/4\t${uuid}`);
  ['river-notes', '7', 'agencia-2'].forEach((name, index) => {
    const id = index + 1;
    f.panes.push(`$${id}\t@${id}\t%${id}\t/dev/pts/${id}\t${name}`);
  });
  assert.deepEqual((await f.scan()).map(({ agent }) => [agent.name, agent.detail, agent.live]), [
    ['river-notes', 'Agent task', true], ['Agent task', 'workbench', true],
    ['agencia-2', 'showcraft', true], ['Agent task', 'engram', false],
  ]);
});
