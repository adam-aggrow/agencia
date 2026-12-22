import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createAgentScanner, runTmux } from '../src/server/agents.ts';
import { startAgencia } from '../src/server/main.ts';
import { tmuxFixture } from './tmux-fixture.ts';

const host = 'localhost:8767';
const origin = `http://${host}`;

function send(socketPath: string, path: string, headers: Record<string, string>, body?: string) {
  return new Promise<{ status: number | undefined; body: string }>((resolve, reject) => {
    const incoming = request({ socketPath, path, headers, method: body === undefined ? 'GET' : 'POST' });
    incoming.on('error', reject);
    incoming.on('response', async response => {
      try {
        const chunks: Buffer[] = [];
        for await (const chunk of response) chunks.push(chunk);
        resolve({ status: response.statusCode, body: Buffer.concat(chunks).toString() });
      } catch (error) {
        reject(error);
      }
    });
    incoming.end(body);
  });
}

test('folder requests filter and group paths under a temporary home', async t => {
  const home = await mkdtemp(join(tmpdir(), 'agencia-folders-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const path = join(home, 'http.sock');
  for (const folder of ['Projects/zulu', 'Projects/Alpha', 'Projects/.hidden', 'Workspaces/alphabets']) {
    await mkdir(join(home, folder), { recursive: true });
  }
  await writeFile(join(home, 'Projects', 'file'), '');
  await symlink(join(home, 'Projects', 'file'), join(home, 'Projects', 'file-link'));
  await symlink(join(home, 'Projects', 'Alpha'), join(home, 'Workspaces', 'Alpha link'));
  await symlink(join(home, 'gone'), join(home, 'Projects', 'broken-link'));
  const service = await startAgencia({
    assets: new Map(), sessions: { home }, scan: async () => [], getTailnet: async () => undefined,
    bind: async server => {
      server.listen(path);
      await once(server, 'listening');
    },
  });
  t.after(() => service.close());

  async function folders(find: string) {
    const response = await send(path, `/folders?${new URLSearchParams({ find })}`, { Host: host });
    assert.equal(response.status, 200);
    return JSON.parse(response.body);
  }
  const group = (directory: string, ...names: string[]) => ({
    heading: `~/${directory}`, folders: names.map(name => ({ name, path: join(home, directory, name) })),
  });
  assert.deepEqual(await folders(''), [group('Projects', 'Alpha', 'zulu'), group('Workspaces', 'Alpha link', 'alphabets')]);
  assert.deepEqual(await folders('LPH'), [group('Projects', 'Alpha'), group('Workspaces', 'Alpha link', 'alphabets')]);
  assert.deepEqual(await folders('~/Projects/lph'), []);
  assert.deepEqual(await folders(join(home, 'Projects', 'aL')), [group('Projects', 'Alpha')]);
  assert.deepEqual(await folders('~/Projects/'), [group('Projects', 'Alpha', 'zulu')]);
  assert.deepEqual(await folders('~/Projects/.'), [group('Projects', '.hidden')]);
  assert.deepEqual(await folders('.h'), [group('Projects', '.hidden')]);
  assert.deepEqual(await folders('~'), [{ heading: '~', folders: [{ name: '~', path: home }] }]);
  assert.deepEqual(await folders('~/gone/'), []);
});

async function sessionsFixture(t: TestContext, cold = false) {
  const f = await tmuxFixture(t, { cold });
  const path = join(f.root, 'http.sock');
  const proc = join(f.root, 'proc');
  const scopeLog = join(f.root, 'scope.log');
  await mkdir(proc);
  await writeFile(join(f.root, '.bashrc'), `export AGENCIA_TEST_BASHRC=loaded
codex() { printf 'Fake agent failed to open\\n'; return 7; }
grok() { printf 'Fake agent exited cleanly\\n'; }
`);
  await writeFile(join(f.bin, 'claude'), `#!/bin/bash
printf '%s\\0' "$PWD" "$AGENCIA_TEST_BASHRC" > "$HOME/agent-$$"
ln -s "/proc/$$" "$HOME/proc/$$"
IFS= read -r
`, { mode: 0o700 });
  await writeFile(join(f.bin, 'systemd-run'), `#!/bin/bash
[[ ! -v TMUX && ! -v TMUX_PANE && ! -v npm_config_prefix && ! -v INIT_CWD && $PATH != */node_modules/* ]] || exit 8
printf '%s\\0' "$@" > "$HOME/scope.log"
[[ "$1 $2 $3 $4" = '--user --scope --quiet --collect' ]] || exit 9
shift 4
exec "$@"
`, { mode: 0o700 });

  const scan = createAgentScanner({
    proc, home: f.root, command: (...args) => runTmux(args, f.env),
  });
  const service = await startAgencia({
    assets: new Map(), scan, getTailnet: async () => undefined,
    sessions: {
      home: f.root, env: {
        ...f.env, TMUX: 'inherited', TMUX_PANE: 'inherited', npm_config_prefix: 'inherited', INIT_CWD: 'inherited',
        PATH: `/repo/node_modules/.bin:${f.env.PATH}`,
      },
      scope: cold ? [] : undefined,
    },
    bind: async server => {
      server.listen(path);
      await once(server, 'listening');
    },
  });
  t.after(() => service.close());

  const post = (folder: string, tool = 'claude', headers: Record<string, string> = { Host: host, Origin: origin }) =>
    send(path, '/sessions', headers, JSON.stringify({ folder, tool }));

  async function started(result: Awaited<ReturnType<typeof post>>, folder: string) {
    assert.equal(result.status, 201, result.body);
    const { id } = JSON.parse(result.body);
    assert.match(id, /^\d+-\d+$/);
    const record = (await scan()).find(({ agent }) => agent.id === id);
    assert.ok(record?.agent.live);
    assert.ok(record.pane);
    const [pid] = id.split('-');
    assert.equal(await readFile(join(f.root, `agent-${pid}`), 'utf8'), `${folder}\0loaded\0`);
    return record.agent.name;
  }
  return { ...f, path, scopeLog, post, started };
}

test('starts in the selected folder, scopes the command, and gives simultaneous sessions distinct names', async t => {
  const f = await sessionsFixture(t);
  const folder = join(f.root, 'agencia');
  await mkdir(folder);
  const results = await Promise.all([f.post(folder), f.post(folder)]);
  const names = await Promise.all(results.map(result => f.started(result, folder)));
  assert.deepEqual(names.sort(), ['agencia', 'agencia-2']);
  assert.deepEqual((await readFile(f.scopeLog, 'utf8')).split('\0').slice(0, 10),
    ['--user', '--scope', '--quiet', '--collect', 'tmux', '-u', 'new-session', '-d', '-P', '-F']);
});

test('creates a cold tmux server and keeps literal folder and session arguments', async t => {
  const f = await sessionsFixture(t, true);
  await assert.rejects(f.command('list-sessions'), /no server|error connecting/);
  const folder = join(f.root, "two words.'\" $cash #S ## #{session_name};");
  await mkdir(folder);
  assert.equal(await f.started(await f.post(folder), folder), "two words_'\" $cash #S ## #{session_name};");
  const duplicate = folder.replace('.', '_');
  await mkdir(duplicate);
  assert.equal(await f.started(await f.post(duplicate), duplicate), "two words_'\" $cash #S ## #{session_name};-2");
});

test('startup errors include the pane output and leave no session behind', async t => {
  const f = await sessionsFixture(t);
  const ended = await f.post(f.root, 'grok');
  assert.equal(ended.status, 500);
  assert.match(ended.body, /Fake agent exited cleanly/);
  assert.equal(await f.command('list-sessions'), '');
  const failed = await f.post(f.root, 'codex');
  assert.equal(failed.status, 500);
  assert.match(failed.body, /Fake agent failed to open/);
  assert.match(failed.body, /Stopped with error 7\. Press Enter to close\./);
  assert.equal(await f.command('list-sessions'), '');
});

test('access and validation failures start nothing', async t => {
  const f = await sessionsFixture(t);
  assert.equal((await f.post(f.root, 'claude', { Host: 'wrong.example', Origin: 'http://wrong.example' })).status, 403);
  assert.equal((await f.post(f.root, 'claude', { Host: host, Origin: 'http://wrong.example' })).status, 403);
  assert.equal((await f.post(f.root, 'claude', { Host: host })).status, 403);
  assert.equal((await f.post(f.root, 'constructor')).status, 400);
  assert.equal((await f.post(join(f.root, 'missing'))).status, 400);
  assert.equal((await f.post(join(f.bin, 'claude'))).status, 400);
  assert.equal((await send(f.path, '/sessions', { Host: host, Origin: origin }, '{')).status, 400);
  assert.equal((await send(f.path, '/sessions', { Host: host, Origin: origin }, ' '.repeat(33 * 1024))).status, 413);
  assert.equal(await f.command('list-sessions'), '');
  await assert.rejects(readFile(f.scopeLog), { code: 'ENOENT' });
});
