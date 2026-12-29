import assert from 'node:assert/strict';
import { once } from 'node:events';
import { appendFile, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import WebSocket from 'ws';
import { createAgentScanner, runTmux } from '../src/server/agents.ts';
import { startAgencia } from '../src/server/main.ts';
import { connectTerminal } from '../src/server/terminal.ts';
import type { AgentList, MoveSession } from '../src/shared/messages.ts';
import { tmuxFixture, until } from './tmux-fixture.ts';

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
    assets: new Map(), sessions: { home, proc: home }, scan: async () => [], getTailnet: async () => undefined,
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

test('folder requests reread the configured starting folders and leave typed paths available', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agencia-folders-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const socket = join(root, 'http.sock');
  const configDir = join(home, '.config', 'agencia');
  const config = join(configDir, 'config.json');
  const xdg = join(root, 'xdg');
  const env: NodeJS.ProcessEnv = {};
  for (const path of [configDir, join(home, 'Projects', 'Alpha'), join(home, 'Workspaces', 'Beta'),
    join(home, 'Other'), join(root, 'Elsewhere', 'Gamma'), join(xdg, 'agencia')]) {
    await mkdir(path, { recursive: true });
  }
  await writeFile(join(home, 'file'), '');
  const service = await startAgencia({
    assets: new Map(), sessions: { home, proc: root, env }, scan: async () => [], getTailnet: async () => undefined,
    bind: async server => {
      server.listen(socket);
      await once(server, 'listening');
    },
  });
  t.after(() => service.close());

  const get = (find = '') => send(socket, `/folders?${new URLSearchParams({ find })}`, { Host: host });
  async function folders(find = '') {
    const response = await get(find);
    assert.equal(response.status, 200);
    return JSON.parse(response.body);
  }
  const group = (heading: string, directory: string, ...names: string[]) => ({
    heading, folders: names.map(name => ({ name, path: join(directory, name) })),
  });
  const projects = group('~/Projects', join(home, 'Projects'), 'Alpha');
  const workspaces = group('~/Workspaces', join(home, 'Workspaces'), 'Beta');
  const homeGroup = group('~', home, 'Other', 'Projects', 'Workspaces');
  const elsewhere = join(root, 'Elsewhere');
  const externalGroup = group(elsewhere, elsewhere, 'Gamma');

  assert.deepEqual(await folders(), [projects, workspaces]);
  await rm(join(home, 'Projects', 'Alpha'), { recursive: true });
  assert.deepEqual(await folders(), [workspaces], 'An empty default directory is omitted.');
  await rm(join(home, 'Projects'), { recursive: true });
  assert.deepEqual(await folders(), [workspaces]);
  await rm(join(home, 'Workspaces'), { recursive: true });
  assert.deepEqual(await folders(), [group('~', home, 'Other')]);
  await mkdir(join(home, 'Projects', 'Alpha'), { recursive: true });
  await mkdir(join(home, 'Workspaces', 'Beta'), { recursive: true });

  await writeFile(config, JSON.stringify({ futureSetting: ['ignored'] }));
  assert.deepEqual(await folders(), [projects, workspaces]);
  await writeFile(config, JSON.stringify({
    folders: [elsewhere, '~/gone', '~/file', '~/Workspaces', join(home, 'Workspaces'), '~', '~/'], futureSetting: false,
  }));
  assert.deepEqual(await folders(), [externalGroup, workspaces, homeGroup]);
  assert.deepEqual(await folders('AMM'), [externalGroup]);
  await writeFile(config, '{"folders":[]}');
  assert.deepEqual(await folders(), []);
  assert.deepEqual(await folders('~/Projects/'), [projects]);

  env.XDG_CONFIG_HOME = xdg;
  const xdgConfig = join(xdg, 'agencia', 'config.json');
  await writeFile(xdgConfig, '{"folders":["~/Projects"]}');
  assert.deepEqual(await folders(), [projects]);
  await writeFile(xdgConfig, '{"folders":["~/Workspaces"]}');
  assert.deepEqual(await folders(), [workspaces]);

  async function checkError(message: string) {
    assert.deepEqual(await get(), { status: 500, body: message });
    assert.deepEqual(await folders(`${elsewhere}/G`), [externalGroup]);
    assert.deepEqual(await folders('~/Projects/A'), [projects]);
    assert.deepEqual(await folders('~'), [{ heading: '~', folders: [{ name: '~', path: home }] }]);
  }
  await writeFile(xdgConfig, '{');
  await checkError(`${xdgConfig} is not valid JSON.`);
  for (const invalid of [null, '~/Projects', ['~/Projects', false], ['Projects'], ['~someone']]) {
    await writeFile(xdgConfig, JSON.stringify({ folders: invalid }));
    await checkError(`In ${xdgConfig}, folders must be a list of full paths, ~, or paths starting with ~/.`);
  }
  await rm(xdgConfig);
  await mkdir(xdgConfig);
  await checkError(`Could not read ${xdgConfig}.`);
});

async function sessionsFixture(t: TestContext, cold = false) {
  const f = await tmuxFixture(t, { cold });
  const proc = join(f.root, 'proc');
  const scopeLog = join(f.root, 'scope.log');
  const saved = join(f.root, '.local/share/agencia/unloaded.json');
  await mkdir(proc);
  const boot = join(proc, 'sys/kernel/random/boot_id');
  await mkdir(join(boot, '..'), { recursive: true });
  await writeFile(boot, 'test-boot-one\n');
  await writeFile(join(f.bin, 'systemctl'), '#!/bin/bash\n[[ $* = is-system-running ]] || exit 1\nprintf "degraded\\n"\nexit 1\n',
    { mode: 0o700 });
  const readSaved = async () => JSON.parse(await readFile(saved, 'utf8')) as
    { id: string; boot?: string; conversation?: string; read?: number; place?: number; hold?: true }[];
  await writeFile(join(f.root, '.bashrc'), `export AGENCIA_TEST_BASHRC=loaded
codex() { printf 'Fake agent failed to open\\n'; return 7; }
grok() { printf 'Fake agent exited cleanly\\n'; }
`);
  await writeFile(join(f.bin, 'claude'), `#!/bin/bash
trap 'exit 0' TERM
printf '%s\\0' "$PWD" "$AGENCIA_TEST_BASHRC" "$@" > "$HOME/agent-$$"
ln -s "/proc/$$" "$HOME/proc/$$"
IFS= read -r
`, { mode: 0o700 });
  for (const tool of ['codex', 'grok', 'agy', 'opencode']) {
    await writeFile(join(f.bin, tool), '#!/bin/bash\nexit 127\n', { mode: 0o700 });
  }
  await writeFile(join(f.bin, 'systemd-run'), `#!/bin/bash
[[ ! -v TMUX && ! -v TMUX_PANE && ! -v npm_config_prefix && ! -v INIT_CWD && $PATH != */node_modules/* ]] || exit 8
printf '%s\\0' "$@" > "$HOME/scope.log"
[[ "$1 $2 $3 $4" = '--user --scope --quiet --collect' ]] || exit 9
shift 4
exec "$@"
`, { mode: 0o700 });

  await f.verifyAgents('claude', 'codex', 'grok', 'agy', 'opencode');
  const scan = createAgentScanner({
    proc, home: f.root, command: (...args) => runTmux(args, f.env),
  });
  let starts = 0;
  async function startServer(scanAgents = scan) {
    const path = join(f.root, `http-${starts++}.sock`);
    const service = await startAgencia({
      assets: new Map(), scan: scanAgents, getTailnet: async () => undefined,
      attach: (socket, pane, size) => connectTerminal(socket, pane, size, f.env),
      sessions: {
        home: f.root, proc, env: {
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
    const action = (id: string, kind: string, headers: Record<string, string> = { Host: host, Origin: origin }) =>
      send(path, `/sessions/${id}/${kind}`, headers, '');
    const rename = (id: string, name: string, headers: Record<string, string> = { Host: host, Origin: origin }) =>
      send(path, `/sessions/${id}/rename`, headers, JSON.stringify({ name }));
    const move = (id: string, previous: MoveSession['previous'], next: MoveSession['next'], section: MoveSession['section'] = 'sessions') =>
      send(path, `/sessions/${id}/move`, { Host: host, Origin: origin }, JSON.stringify({ section, previous, next }));
    const hold = (id: string, hold: boolean) =>
      send(path, `/sessions/${id}/hold`, { Host: host, Origin: origin }, JSON.stringify({ hold }));
    async function watch() {
      const client = new WebSocket(`ws+unix://${path}:/agents`, { headers: { Host: host }, origin });
      let latest: AgentList;
      client.on('message', data => { latest = JSON.parse(data.toString()); });
      await once(client, 'message');
      return () => latest;
    }
    return { path, action, rename, move, hold, watch, close: service.close };
  }
  const server = await startServer();

  const post = (folder: string, tool = 'claude', headers: Record<string, string> = { Host: host, Origin: origin }) =>
    send(server.path, '/sessions', headers, JSON.stringify({ folder, tool }));

  async function started(result: Awaited<ReturnType<typeof post>>, folder: string, ...args: string[]) {
    assert.equal(result.status, 201, result.body);
    const { id } = JSON.parse(result.body);
    assert.match(id, /^\d+-\d+$/);
    const record = (await scan()).find(({ agent }) => agent.id === id);
    assert.ok(record?.agent.live);
    assert.ok(record.pane);
    const [pid] = id.split('-');
    assert.equal(await readFile(join(f.root, `agent-${pid}`), 'utf8'), [folder, 'loaded', ...args, ''].join('\0'));
    return record.agent.name;
  }
  return { ...f, ...server, proc, boot, saved, readSaved, scopeLog, post, started, startServer, scan };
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
  const duplicate = join(f.root, basename(folder).replace('.', '_'));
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

test('rename keeps the agent processes and linked terminal, and sends the new name to both devices', async t => {
  const f = await sessionsFixture(t);
  const list = await f.watch();
  const otherDevice = await f.watch();
  const { id } = JSON.parse((await f.post(f.root)).body);
  const { pane } = (await f.scan()).find(record => record.agent.id === id)!;
  assert.ok(pane);
  await f.command('split-window', '-t', pane.pane, '-c', f.root, 'claude');
  await until(() => list().agents.length === 2, 'Both agents did not appear.');
  const ids = list().agents.map(agent => agent.id).sort();

  const terminal = new WebSocket(`ws+unix://${f.path}:/terminal/${id}?cols=48&rows=40`,
    { headers: { Host: host }, origin });
  await once(terminal, 'message');
  const result = await f.rename(id, ' \t-café.a:b ⚑ #{pid}; \n');
  assert.deepEqual(result, { status: 204, body: '' });
  const name = '-café_a_b ⚑ #{pid};';
  assert.equal(await f.command('-u', 'display-message', '-p', '-t', pane.session, '#{session_name}'), name);
  for (const device of [list, otherDevice]) {
    assert.deepEqual(device().agents.map(agent => agent.id).sort(), ids);
    assert.ok(device().agents.every(agent => agent.name === name));
  }
  assert.equal(terminal.readyState, WebSocket.OPEN);
  terminal.send(JSON.stringify({ type: 'resize', cols: 62, rows: 31 }));
  await until(async () => (await f.command('display-message', '-p', '-t', pane.pane, '#{window_width}x#{window_height}')) === '62x31',
    'The linked terminal no longer controls its original window.');
  terminal.close();
  await once(terminal, 'close');

  for (const invalid of [' \r\n\t\u0000', '42', 'Agencia-12345678-1234-1234-1234-123456789ABC']) {
    assert.equal((await f.rename(id, invalid)).status, 400);
  }
  assert.equal((await f.rename(id, '42')).body, 'Use at least one letter. Agencia treats a number as an unnamed session.');
  assert.equal(await f.command('-u', 'display-message', '-p', '-t', pane.session, '#{session_name}'), name);
  assert.equal((await f.rename(id, 'line\r\nnext\tcolumn\u0000\u007f')).status, 204);
  assert.equal(await f.command('display-message', '-p', '-t', pane.session, '#{session_name}'), 'line  next column');
});

test('rename checks all names and allows only one simultaneous claimant', async t => {
  const f = await sessionsFixture(t);
  const { id: one } = JSON.parse((await f.post(f.root)).body);
  const { id: two } = JSON.parse((await f.post(f.root)).body);
  await f.command('new-session', '-ds', 'no-agent', 'bash', '-c', 'read -r');
  const saved = { id: '31-11', folder: f.root, tool: 'claude', name: 'saved', title: 'Task', savedAt: 1 };
  await mkdir(join(f.saved, '..'), { recursive: true });
  await writeFile(f.saved, JSON.stringify([saved]));
  const taken = (name: string) => ({ status: 409, body: `Another session is already called ${name}.` });
  assert.deepEqual(await f.rename(one, 'no-agent'), taken('no-agent'));
  assert.deepEqual(await f.rename(one, 'saved'), taken('saved'));
  assert.deepEqual(await f.rename(saved.id, 'no-agent'), taken('no-agent'));
  for (const [a, b, name] of [[one, two, 'same'], [one, saved.id, 'another']]) {
    const results = await Promise.all([f.rename(a, name), f.rename(b, name)]);
    assert.deepEqual(results.map(result => result.status).sort(), [204, 409]);
    assert.deepEqual(results.find(result => result.status === 409), taken(name));
  }
});

test('rename waits for a fresh scan after a scan already in progress', async t => {
  const f = await sessionsFixture(t);
  const { id } = JSON.parse((await f.post(f.root)).body);
  f.close();
  const release = Promise.withResolvers<void>();
  let scans = 0;
  let held = false;
  const server = await f.startServer(async () => {
    assert.equal(held, false, 'Scans overlapped.');
    const number = ++scans;
    const records = await f.scan();
    if (number === 2) {
      held = true;
      await release.promise;
      held = false;
    }
    return records;
  });
  try {
    const list = await server.watch();
    await until(() => held, 'The refresh scan did not start.');
    const renaming = server.rename(id, 'fresh name');
    await until(async () => (await f.command('list-sessions', '-F', '#{session_name}')) === 'fresh name',
      'The session did not rename while the earlier scan was held.');
    assert.notEqual(list().agents[0]?.name, 'fresh name');
    const unloading = server.action(id, 'unload');
    release.resolve();
    assert.equal((await renaming).status, 204);
    assert.ok(scans >= 3);
    assert.equal(list().agents[0]?.name, 'fresh name');
    assert.equal((await unloading).status, 204);
    assert.equal(JSON.parse(await readFile(f.saved, 'utf8'))[0].name, 'fresh name');
  } finally {
    release.resolve();
  }
});

test('unload immediately after rename saves the new name, and an unloaded rename survives restart and reload', async t => {
  const f = await sessionsFixture(t, true);
  const folder = join(f.root, 'original');
  await mkdir(folder);
  const { id } = JSON.parse((await f.post(folder)).body);
  // Pressing Unload while typing a name sends both at once. The delay keeps them in the browser's order.
  const renamed = f.rename(id, 'before unload');
  await setTimeout(20);
  const unloaded = f.action(id, 'unload');
  assert.deepEqual([(await renamed).status, (await unloaded).status], [204, 204]);
  const [original] = JSON.parse(await readFile(f.saved, 'utf8'));
  assert.equal(original.name, 'before unload');
  original.conversation = 'kept_chat';
  await writeFile(f.saved, JSON.stringify([original]));
  const name = 'after unload';
  assert.equal((await f.rename(id, name)).status, 204);
  assert.deepEqual(JSON.parse(await readFile(f.saved, 'utf8')), [{ ...original, name }]);
  f.close();
  const restarted = await f.startServer();
  const list = await restarted.watch();
  assert.equal(list().agents[0]?.name, name);
  assert.equal(list().agents[0]?.status, 'unloaded');
  assert.equal(await f.started(await restarted.action(id, 'reload'), folder, '--resume', 'kept_chat'), name);
});

test('unload saves the title and conversation, keeps the other window, and reloads once after a restart', async t => {
  const f = await sessionsFixture(t);
  const firstDevice = await f.watch();
  const secondDevice = await f.watch();
  const folder = join(f.root, 'folder');
  await mkdir(folder);
  await mkdir(join(f.root, '.claude/sessions'), { recursive: true });
  await mkdir(join(f.root, '.claude/projects/project'), { recursive: true });

  const opened = await f.post(folder);
  assert.equal(opened.status, 201);
  const { id } = JSON.parse(opened.body);
  const [pid] = id.split('-');
  const { pane } = (await f.scan()).find(({ agent }) => agent.id === id)!;
  await f.command('rename-session', '-t', pane!.session, 'picked-name');
  await f.command('new-window', '-t', pane!.session, '-n', 'keep', 'bash', '-c', 'read -r');
  await writeFile(join(f.root, '.claude/sessions', `${pid}.json`),
    JSON.stringify({ sessionId: 'chat_A-1', name: 'Agent title', status: 'idle' }));
  await writeFile(join(f.root, '.claude/projects/project/chat_A-1.jsonl'), '{}\n');
  await until(() => firstDevice().agents.some(agent => agent.id === id && agent.status === 'idle'),
    'The idle Claude session did not appear.');
  assert.equal((await f.action(id, 'unload')).status, 204);
  await until(() => [firstDevice, secondDevice].every(device => device().agents.some(
    agent => agent.id === id && agent.status === 'unloaded' && agent.hasConversation && !agent.live)),
  'Both devices did not see the saved row.');
  assert.equal(await f.command('list-windows', '-t', pane!.session, '-F', '#{window_name}'), 'keep');
  assert.equal((await stat(f.saved)).mode & 0o777, 0o600);
  const [saved] = JSON.parse(await readFile(f.saved, 'utf8'));
  assert.deepEqual({ ...saved, savedAt: 0 }, {
    id, tool: 'claude', folder, name: 'picked-name', title: 'Agent title', conversation: 'chat_A-1', savedAt: 0,
  });

  f.close();
  const restarted = await f.startServer();
  const list = await restarted.watch();
  assert.equal(list().agents[0]?.status, 'unloaded');
  const results = await Promise.all([restarted.action(id, 'reload'), restarted.action(id, 'reload')]);
  assert.deepEqual(results.map(result => result.status).sort(), [201, 409]);
  const result = results.find(result => result.status === 201)!;
  assert.equal(await f.started(result, folder, '--resume', 'chat_A-1'), 'picked-name-2');
  const { id: newId } = JSON.parse(result.body);
  assert.notEqual(newId, id);
  await until(() => list().agents.length === 1 && list().agents[0]?.id === newId,
    'The reloaded row did not replace the saved row.');
  assert.deepEqual((await f.readSaved()).filter(entry => !entry.boot), []);
  assert.equal(await readFile(join(f.root, '.claude/projects/project/chat_A-1.jsonl'), 'utf8'), '{}\n');
});

test('Codex receives Escape while working, waits for idle, and quits on its second Ctrl-C', async t => {
  const f = await sessionsFixture(t);
  const list = await f.watch();
  const log = join(f.root, 'keys');
  await writeFile(join(f.bin, 'codex'), `#!/bin/bash
ln -s "/proc/$$" "$HOME/proc/$$"
stty -icanon -echo -isig
printf 'codex resume old_chat\\n'
printf '\\033]2;⠋ Working | folder\\007'
typed=unfinished
while key=$(dd bs=1 count=1 status=none) && [[ -n $key ]]; do
  case "$key" in
    $'\\e')
      printf 'Escape\\n' >> "$HOME/keys"
      sleep .45
      printf '\\033]2;Working | folder\\007'
      printf 'idle\\n' >> "$HOME/keys"
      ;;
    $'\\003')
      printf 'Ctrl-C\\n' >> "$HOME/keys"
      if [[ -n $typed ]]; then typed=; continue; fi
      printf 'Continue: codex resume wrapped_id_and_more_characters\\n'
      exit 0
      ;;
  esac
done
`, { mode: 0o700 });
  await f.command('new-session', '-d', '-s', 'codex-test', '-x', '30', '-c', f.root, 'codex');
  await until(() => list().agents[0]?.status === 'working', 'The working Codex session did not appear.');
  const id = list().agents[0].id;
  const result = await f.action(id, 'unload');
  assert.equal(result.status, 204, result.body);
  assert.equal(await readFile(log, 'utf8'), 'Escape\nidle\nCtrl-C\nCtrl-C\n');
  const [saved] = JSON.parse(await readFile(f.saved, 'utf8'));
  assert.equal(saved.conversation, 'wrapped_id_and_more_characters');
  assert.equal(await f.command('list-sessions'), '');

  await f.command('new-session', '-d', '-s', 'idle-codex', 'codex');
  const pane = await f.command('display-message', '-p', '-t', 'idle-codex:', '#{pane_id}');
  // The first session can still be in the last list, shown as working.
  await until(() => list().agents.some(agent => agent.id !== id && agent.status === 'working'),
    'The second Codex session did not appear.');
  await f.command('select-pane', '-t', pane, '-T', 'Idle Codex');
  await until(() => list().agents.some(agent => agent.status === 'idle'), 'The idle Codex title did not appear.');
  assert.equal((await f.action(list().agents.find(agent => agent.status === 'idle')!.id, 'unload')).status, 204);
  assert.equal(await readFile(log, 'utf8'), 'Escape\nidle\nCtrl-C\nCtrl-C\nCtrl-C\nCtrl-C\n');
});

test('Codex stops the commands it left running, and keeps the conversation it was reopened with', async t => {
  const f = await sessionsFixture(t);
  const list = await f.watch();
  await writeFile(join(f.bin, 'codex'), `#!/bin/bash
ln -s "/proc/$$" "$HOME/proc/$$"
stty raw -echo
printf '  1 background terminal running · /ps to view · /stop to close\\r\\n'
while key=$(dd bs=1 count=1 status=none) && [[ -n $key ]]; do
  printf '%s' "$key" >> "$HOME/keys"
  [[ $key = $'\\003' ]] && exit 0
done
`, { mode: 0o700 });
  await f.command('new-session', '-d', '-s', 'reopened', '-c', f.root, 'codex', 'resume', 'given_chat');
  await until(() => list().agents[0]?.status === 'idle', 'The idle Codex session did not appear.');
  assert.equal(list().agents[0].detail, basename(f.root));
  const result = await f.action(list().agents[0].id, 'unload');
  assert.equal(result.status, 204, result.body);
  assert.equal(await readFile(join(f.root, 'keys'), 'utf8'), '\x15/stop\r\x03');
  assert.equal(JSON.parse(await readFile(f.saved, 'utf8'))[0].conversation, 'given_chat');
});

test('a SIGTERM timeout leaves the agent running and remembered, and restores its pane option', async t => {
  const f = await sessionsFixture(t);
  const list = await f.watch();
  await writeFile(join(f.bin, 'grok'), `#!/bin/bash
trap '' TERM
ln -s "/proc/$$" "$HOME/proc/$$"
while IFS= read -r line; do :; done
`, { mode: 0o700 });
  await f.command('new-session', '-ds', 'ignores-stop', 'grok');
  const pane = await f.command('display-message', '-p', '-t', 'ignores-stop:', '#{pane_id}');
  await f.command('set-option', '-p', '-t', pane, 'remain-on-exit', 'failed');
  await until(() => list().agents[0]?.tool === 'Grok Build', 'The fake Grok session did not appear.');
  const id = list().agents[0].id;
  const stopping = f.action(id, 'unload');
  await until(async () => (await f.readSaved().catch(() => [])).some(entry => entry.id === id && !entry.boot),
    'The pre-stop record was not written.');
  assert.equal(list().agents[0]?.status, 'running');
  assert.equal((await f.rename(id, 'racing')).status, 409);
  const result = await stopping;
  assert.equal(result.status, 409);
  assert.match(result.body, /did not quit within 10 seconds/);
  assert.deepEqual((await f.readSaved()).map(({ id, boot }) => ({ id, boot })), [{ id, boot: 'test-boot-one' }]);
  assert.equal(await f.command('show-options', '-pqv', '-t', pane, 'remain-on-exit'), 'failed');
  assert.equal(await f.command('display-message', '-p', '-t', pane, '#{pane_dead}'), '0');
});

test('missing folders and failed reloads keep their records, and remove forgets only the record', async t => {
  const f = await sessionsFixture(t);
  await mkdir(join(f.saved, '..'), { recursive: true });
  const missing = { id: '31-11', folder: join(f.root, 'missing'), tool: 'claude', name: 'saved', title: 'Task', savedAt: 1 };
  const failure = { ...missing, id: '32-12', folder: f.root, tool: 'codex', savedAt: 2 };
  const fresh = { ...missing, id: '33-13', folder: f.root, savedAt: 3 };
  await writeFile(f.saved, JSON.stringify([missing, failure, fresh]));
  const gone = await f.action(missing.id, 'reload');
  assert.equal(gone.status, 400);
  assert.match(gone.body, /saved folder is unavailable/);
  const error = await f.action(failure.id, 'reload');
  assert.equal(error.status, 500);
  assert.match(error.body, /Fake agent failed to open/);
  assert.deepEqual(JSON.parse(await readFile(f.saved, 'utf8')), [missing, failure, fresh]);
  assert.equal(await f.started(await f.action(fresh.id, 'reload'), f.root), 'saved');
  assert.equal((await f.action(failure.id, 'remove')).status, 204);
  assert.deepEqual((await f.readSaved()).filter(entry => !entry.boot), [missing]);
});

test('action requests reject disallowed origins, hosts, unknown ids and agents outside tmux', async t => {
  const f = await sessionsFixture(t);
  const running = await f.post(f.root);
  const { id } = JSON.parse(running.body);
  const list = await f.watch();
  const outside = f.client(join(f.bin, 'claude'), []);
  await until(() => list().agents.some(agent => agent.group === 'other'), 'The outside fake agent was not listed.');
  const away = list().agents.find(agent => agent.group === 'other')!.id;
  const saved = { id: '31-11', folder: f.root, tool: 'claude', name: 'saved', title: 'Task', savedAt: 1 };
  await mkdir(join(f.saved, '..'), { recursive: true });
  await until(async () => (await f.readSaved().catch(() => [])).some(entry => entry.id === id),
    'The running agent was not remembered.');
  const original = JSON.stringify([saved, ...await f.readSaved()]);
  await writeFile(f.saved, original);
  const forbidden: Record<string, string>[] = [
    { Host: 'wrong.example', Origin: 'http://wrong.example' },
    { Host: host, Origin: 'http://wrong.example' },
    { Host: host },
  ];
  const originalName = await f.command('list-sessions', '-F', '#{session_name}');
  for (const [kind, target] of [['unload', id], ['reload', saved.id], ['remove', saved.id], ['rename', id]]) {
    const action = (target: string, headers?: Record<string, string>) =>
      kind === 'rename' ? f.rename(target, 'new name', headers) : f.action(target, kind, headers);
    for (const headers of forbidden) {
      assert.equal((await action(target, headers)).status, 403);
    }
    assert.equal((await action('999-999')).status, 404);
    assert.equal((await action(away)).status, 404);
  }
  assert.equal((await send(f.path, `/sessions/${id}/rename`, { Host: host, Origin: origin }, '{')).status, 400);
  assert.equal((await f.rename(id, 'x'.repeat(33 * 1024))).status, 413);
  assert.equal(await readFile(f.saved, 'utf8'), original);
  assert.equal(await f.command('list-sessions', '-F', '#{session_name}'), originalName);
  process.kill(outside.client.pid, 'SIGHUP');
  await outside.exited;
});

test('an unreadable saved record or unsafe id is left alone and prevents any unload or reload', async t => {
  const logged = t.mock.method(console, 'error', () => {});
  const f = await sessionsFixture(t);
  const running = await f.post(f.root);
  const { id } = JSON.parse(running.body);
  const savedId = '31-11';
  const list = await f.watch();
  await until(() => list().agents.some(agent => agent.id === id), 'The test agent did not appear.');
  await mkdir(join(f.saved, '..'), { recursive: true });
  const marker = join(f.root, 'shell-marker');
  const invalid = { id: savedId, folder: f.root, tool: 'claude', name: 'saved', title: 'Task', savedAt: 1,
    conversation: `ok; touch '${marker}'` };
  for (const damaged of ['{', JSON.stringify([invalid])]) {
    await writeFile(f.saved, damaged);
    assert.equal((await f.action(id, 'unload')).status, 500);
    assert.equal((await f.action(savedId, 'reload')).status, 500);
    assert.equal(await readFile(f.saved, 'utf8'), damaged);
    assert.equal(await f.command('list-sessions', '-F', '#{session_id}'), '$0');
    await assert.rejects(stat(marker), { code: 'ENOENT' });
  }
  assert.equal(logged.mock.calls[0]?.arguments[0], 'Could not read unloaded sessions.');
});

test('OpenCode prints its resume command on SIGTERM and the starter receives resume ids as arguments', async t => {
  const f = await sessionsFixture(t);
  await writeFile(join(f.root, '.bashrc'), 'export AGENCIA_TEST_BASHRC=loaded\n');
  const quiet = join(f.root, 'quiet');
  const database = join(f.root, '.local/share/opencode/opencode.db');
  await mkdir(quiet);
  await mkdir(join(database, '..'), { recursive: true });
  const db = new DatabaseSync(database);
  try {
    db.exec('CREATE TABLE session (id TEXT, parent_id TEXT, directory TEXT, title TEXT, time_updated INTEGER)');
    const insert = db.prepare("INSERT INTO session VALUES (?, NULL, ?, 'Task', 1)");
    insert.run('on_disk', f.root);
    insert.run('quiet_chat', quiet);
  } finally {
    db.close();
  }
  const originalDb = await readFile(database);
  for (const tool of ['codex', 'grok', 'agy', 'opencode']) {
    await writeFile(join(f.bin, tool), `#!/bin/bash
trap 'if [[ "$PWD" == "$HOME" ]]; then printf "opencode -s saved_open\\n"; fi; exit' TERM
printf '\\033]2;OC | Task\\007'
printf '%s\\0' "$PWD" "$AGENCIA_TEST_BASHRC" "$@" > "$HOME/agent-$$"
ln -s "/proc/$$" "$HOME/proc/$$"
IFS= read -r
`, { mode: 0o700 });
  }
  const open = await f.post(f.root, 'opencode');
  assert.equal(open.status, 201, open.body);
  const { id } = JSON.parse(open.body);
  await until(async () => (await f.readSaved().catch(() => [])).some(entry =>
    entry.id === id && entry.conversation === 'on_disk'), 'The OpenCode conversation was not remembered.');
  assert.equal((await f.action(id, 'unload')).status, 204);
  const [saved] = JSON.parse(await readFile(f.saved, 'utf8'));
  assert.equal(saved.conversation, 'saved_open');
  const tools = [['codex', 'resume'], ['grok', '--resume'], ['agy', '--conversation']];
  const entries = tools.map(([tool], index) => ({
    ...saved, id: `31-${index}`, tool, name: tool, conversation: `saved_${tool}`,
  }));
  await writeFile(f.saved, JSON.stringify([saved, ...entries]));

  const list = await f.watch();
  await until(() => list().agents.some(agent => agent.id === id && agent.status === 'unloaded'),
    'The OpenCode session did not unload.');
  const reloaded = await f.action(id, 'reload');
  assert.equal(await f.started(reloaded, f.root, '-s', 'saved_open'), saved.name);
  await Promise.all(entries.map(async (entry, index) => {
    const resumed = await f.action(entry.id, 'reload');
    assert.equal(await f.started(resumed, f.root, tools[index][1], entry.conversation), entry.name);
  }));
  assert.deepEqual((await f.readSaved()).filter(entry => !entry.boot), []);
  const shellArgs = (await readFile(f.scopeLog, 'utf8')).split('\0');
  const script = shellArgs[shellArgs.indexOf('-ic') + 1];
  assert.match(script, /^"\$@"/);
  assert.doesNotMatch(script, /saved_/);
  assert.match(shellArgs[shellArgs.indexOf('-ic') + 5], /^saved_/);

  const silent = await f.post(quiet, 'opencode');
  assert.equal(silent.status, 201, silent.body);
  const silentId = JSON.parse(silent.body).id;
  assert.equal((await f.action(silentId, 'unload')).status, 204);
  assert.equal((await f.readSaved()).find(entry => entry.id === silentId)?.conversation, 'quiet_chat');
  assert.deepEqual(await readFile(database), originalDb);
});

test('an Agencia restart forgets a finished agent, and a new boot offers the other sessions for reload', async t => {
  const f = await sessionsFixture(t);
  const legacy = { id: '31-11', folder: f.root, tool: 'claude', name: 'legacy', title: 'Task', savedAt: 1 };
  await mkdir(join(f.saved, '..'), { recursive: true });
  await writeFile(f.saved, JSON.stringify([legacy]));
  await mkdir(join(f.root, '.claude/sessions'), { recursive: true });
  const project = join(f.root, '.claude/projects/project');
  await mkdir(project, { recursive: true });

  const replyTime = Date.now();
  const running: { id: string; pid: number; name: string; folder: string; conversation: string }[] = [];
  for (const name of ['first', 'second', 'finished']) {
    const folder = join(f.root, name);
    await mkdir(folder);
    const response = await f.post(folder);
    assert.equal(response.status, 201, response.body);
    const { id } = JSON.parse(response.body);
    const pid = Number(id.split('-')[0]);
    const conversation = `chat_${name}`;
    await writeFile(join(f.root, '.claude/sessions', `${pid}.json`), JSON.stringify({
      sessionId: conversation, status: name === 'second' ? 'idle' : undefined,
    }));
    const reply = { type: 'assistant', timestamp: new Date(replyTime).toISOString(),
      message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Which one?' }] } };
    await writeFile(join(project, `${conversation}.jsonl`), name === 'second' ? JSON.stringify(reply) + '\n' : '{}\n');
    running.push({ id, pid, name, folder, conversation });
  }
  await until(async () => {
    const saved = await f.readSaved();
    return running.every(({ id, conversation }) =>
      saved.some(entry => entry.id === id && entry.boot === 'test-boot-one' && entry.conversation === conversation));
  }, 'The sessions and their conversations were not remembered.');
  const [first, second, finished] = running;
  const beforeRestart = await f.watch();
  await until(() => beforeRestart().agents[0]?.id === second.id && beforeRestart().needsCount === 1,
    'The second session should show its question.');
  assert.equal((await f.action(second.id, 'read')).status, 204);
  assert.equal((await f.move(second.id, null, first.id)).status, 204);
  assert.equal((await f.hold(second.id, true)).status, 204);
  f.close();
  process.kill(finished.pid, 'SIGTERM');
  await until(async () => !(await f.scan()).some(({ agent }) => agent.id === finished.id),
    'The finished fake agent was still running.');

  const sameBoot = await f.startServer();
  const inSameBoot = await sameBoot.watch();
  assert.deepEqual(inSameBoot().agents.map(({ name, status }) => [name, status]),
    [['first', 'running'], ['legacy', 'unloaded'], ['second', 'hold']]);
  await until(async () => !(await f.readSaved()).some(entry => entry.id === finished.id),
    'The session that ended while Agencia was closed was not forgotten.');
  for (const kind of ['reload', 'remove']) assert.equal((await sameBoot.action(first.id, kind)).status, 404);

  assert.equal((await sameBoot.rename(first.id, 'temporary')).status, 204);
  assert.equal((await sameBoot.rename(first.id, 'first')).status, 204);
  sameBoot.close();
  for (const { pid } of [first, second]) process.kill(pid, 'SIGTERM');
  await until(async () => !(await f.scan()).length, 'The fake agents did not exit.');
  await until(async () => (await f.command('list-sessions')) === '', 'The fake tmux sessions did not close.');
  await writeFile(f.boot, 'test-boot-two\n');

  const newBoot = await f.startServer();
  const afterBoot = await newBoot.watch();
  assert.deepEqual(afterBoot().agents.map(({ name, status }) => [name, status]),
    [['first', 'unloaded'], ['legacy', 'unloaded'], ['second', 'hold']]);
  assert.equal(afterBoot().agents.find(agent => agent.id === second.id)?.unloaded, true);
  assert.equal(await f.command('list-sessions'), '', 'An agent started without Reload.');
  const savedPreferences = async (id: string) => {
    const { read, hold, place } = (await f.readSaved()).find(entry => entry.id === id)!;
    return { read, hold, place };
  };
  assert.deepEqual(await savedPreferences(second.id), { read: replyTime, hold: true, place: 0 });
  assert.equal((await newBoot.rename(second.id, 'renamed')).status, 204);
  for (const { id, name, folder, conversation } of [first, second]) {
    assert.equal(await f.started(await newBoot.action(id, 'reload'), folder, '--resume', conversation),
      name === second.name ? 'renamed' : name);
  }
  await until(() => afterBoot().agents.some(agent => agent.name === 'renamed' && agent.status === 'hold' && agent.live),
    'The reloaded session should stay on hold.');
  const reopened = afterBoot().agents.find(agent => agent.name === 'renamed')!;
  assert.deepEqual(await savedPreferences(reopened.id), { read: replyTime, hold: true, place: 0 });
  assert.equal((await newBoot.hold(reopened.id, false)).status, 204);
  assert.equal((await newBoot.action(legacy.id, 'remove')).status, 204);
  await until(() => afterBoot().agents.filter(agent => agent.live).map(agent => agent.name).join() === 'renamed,first',
    'The places should follow both reloaded sessions.');
  assert.deepEqual((await f.readSaved()).filter(entry => entry.boot !== 'test-boot-two'), []);
});

test('moves share one durable order across list parts and devices', async t => {
  const f = await sessionsFixture(t);
  const unloaded = { folder: f.root, tool: 'claude', name: 'Saved', title: 'Task' };
  const [u, v] = ['31-11', '32-11'];
  await mkdir(join(f.saved, '..'), { recursive: true });
  await writeFile(f.saved, JSON.stringify([{ ...unloaded, id: v, savedAt: 1 }, { ...unloaded, id: u, savedAt: 2 }]));

  async function start(): Promise<string> {
    const response = await f.post(f.root);
    await f.started(response, f.root);
    return JSON.parse(response.body).id;
  }
  const a = await start();
  const b = await start();
  const c = await start();
  const first = await f.watch();
  const second = await f.watch();
  const expectOrder = (...ids: string[]) => until(() => [first, second].every(view =>
    view().agents.map(agent => agent.id).join() === ids.join()), `Expected both viewers to see ${ids.join(', ')}.`);
  async function move(id: string, previous: string | null, next: string | null) {
    assert.deepEqual(await f.move(id, previous, next), { status: 204, body: '' });
  }
  await expectOrder(a, b, c, u, v);
  assert.ok((await f.readSaved()).every(record => record.place === undefined));
  await move(c, null, a);
  await expectOrder(c, a, b, u, v);
  const d = await start();
  await expectOrder(c, a, b, d, u, v);
  await move(c, a, b);
  await expectOrder(a, c, b, d, u, v);
  await move(c, d, u);
  await expectOrder(a, b, d, c, u, v);
  const before = [first(), second()];
  await move(u, a, b);
  await until(() => first() !== before[0] && second() !== before[1], 'Both viewers should receive the unchanged visible order.');
  await expectOrder(a, b, d, c, u, v);
  const savedOrder = async () => (await f.readSaved()).filter(record => record.place !== undefined)
    .sort((a, b) => a.place! - b.place!).map(record => [record.id, record.place]);
  assert.deepEqual(await savedOrder(), [a, u, b, v, d, c].map((id, place) => [id, place]));
  await move(v, null, u);
  await expectOrder(a, b, d, c, v, u);

  const pidFiles = join(f.root, '.claude/sessions');
  await mkdir(pidFiles, { recursive: true });
  const status = (id: string, status: string) => writeFile(join(pidFiles, id.split('-')[0] + '.json'),
    JSON.stringify({ status, statusUpdatedAt: Date.now() }));
  await Promise.all([status(b, 'waiting'), status(d, 'waiting')]);
  await expectOrder(b, d, a, c, v, u);
  await move(d, c, v);
  await expectOrder(b, a, c, d, v, u);
  assert.equal(first().needsCount, 2);
  await status(d, 'waiting');
  await expectOrder(b, d, a, c, v, u);
  await Promise.all([status(b, 'idle'), status(d, 'idle')]);
  await expectOrder(a, b, c, d, v, u);

  assert.equal((await f.action(v, 'remove')).status, 204);
  await move(c, v, b);
  await expectOrder(a, c, b, d, u);
  await Promise.all([move(b, null, a), move(d, a, c)]);
  await expectOrder(b, a, d, c, u);
  // The unloaded session keeps its own place among the others, though the list shows it below the running ones.
  assert.deepEqual(await savedOrder(), [b, a, u, d, c].map((id, place) => [id, place]));

  async function drop(id: string, section: MoveSession['section'], previous: string | null, next: string | null) {
    assert.deepEqual(await f.move(id, previous, next, section), { status: 204, body: '' });
  }
  await drop(u, 'hold', null, null);
  await until(() => first().agents.at(-1)?.status === 'hold' && second().agents.at(-1)?.status === 'hold',
    'Both viewers should see the unloaded session in the new section.');
  assert.equal(first().agents.at(-1)?.unloaded, true);
  await Promise.all([drop(a, 'hold', null, u), drop(c, 'hold', u, null)]);
  await expectOrder(b, d, a, u, c);
  assert.deepEqual(first().agents.map(agent => agent.group), ['sessions', 'sessions', 'hold', 'hold', 'hold']);
  await drop(c, 'hold', null, a);
  await expectOrder(b, d, c, a, u);
  await drop(a, 'sessions', null, b);
  await expectOrder(a, b, d, c, u);
  assert.deepEqual(await savedOrder(), [a, b, d, c, u].map((id, place) => [id, place]));
  assert.deepEqual((await f.readSaved()).filter(entry => entry.hold).map(entry => entry.id).sort(), [c, u].sort());
  assert.equal((await f.hold(u, false)).status, 204);
  await expectOrder(a, b, d, u, c);
  assert.equal((await f.readSaved()).find(entry => entry.id === u)?.place, 4);
});

test('move and hold requests leave saved records alone when access, body or neighbours are invalid', async t => {
  const f = await sessionsFixture(t);
  const first = JSON.parse((await f.post(f.root)).body).id;
  const second = JSON.parse((await f.post(f.root)).body).id;
  assert.equal((await f.move(second, null, first)).status, 204);
  f.close();

  const outside = '42-100';
  const server = await f.startServer(async () => [...await f.scan(), {
    agent: { id: outside, tool: 'Claude Code', name: 'Outside', detail: 'Fake', status: 'idle', live: false, group: 'other',
      unloaded: false, background: false },
  }]);
  const watch = await server.watch();
  const before = await readFile(f.saved, 'utf8');
  const valid = JSON.stringify({ section: 'sessions', previous: null, next: first });
  for (const headers of [
    { Host: 'wrong.test', Origin: 'http://wrong.test' },
    { Host: host, Origin: 'http://wrong.test' },
    { Host: host },
  ] as Record<string, string>[]) {
    assert.equal((await send(server.path, `/sessions/${second}/move`, headers, valid)).status, 403);
    assert.equal((await send(server.path, `/sessions/${second}/hold`, headers, '{"hold":true}')).status, 403);
  }
  const post = (body: string) => send(server.path, `/sessions/${second}/move`, { Host: host, Origin: origin }, body);
  for (const body of ['{', 'null', '{"previous":null,"next":null}',
    '{"section":"sessions","previous":false,"next":null}', '{"section":"other","previous":null,"next":null}']) {
    assert.equal((await post(body)).status, 400);
  }
  for (const body of ['{', 'null', 'true', '{}', '{"hold":"true"}']) {
    assert.equal((await send(server.path, `/sessions/${second}/hold`, { Host: host, Origin: origin }, body)).status, 400);
  }
  assert.equal((await post(valid + ' '.repeat(32 * 1024))).status, 413);
  assert.equal((await server.move('3-4', null, first)).status, 404);
  assert.equal((await server.move(outside, null, first)).status, 404);
  assert.equal((await server.hold('3-4', true)).status, 404);
  assert.equal((await server.hold(outside, true)).status, 404);
  const missing = await server.move(first, '3-4', outside);
  assert.equal(missing.status, 409);
  assert.match(missing.body, /sessions beside that position have gone/);
  assert.equal(await readFile(f.saved, 'utf8'), before);
  assert.deepEqual(watch().agents.map(agent => agent.id), [second, first, outside]);
});

test('marking a finished reply updates both viewers, survives restart and reload, and expires on new work', async t => {
  const f = await sessionsFixture(t);
  const project = join(f.root, '.claude/projects/fake');
  const pidFiles = join(f.root, '.claude/sessions');
  await mkdir(project, { recursive: true });
  await mkdir(pidFiles, { recursive: true });
  const order = await f.post(f.root);
  await f.started(order, f.root);
  const older: string = JSON.parse(order.body).id;
  const start = await f.post(f.root);
  await f.started(start, f.root);
  let id: string = JSON.parse(start.body).id;
  const { name } = (await f.scan()).find(record => record.agent.id === id)!.agent;
  const status = (current: string, statusUpdatedAt: number) =>
    writeFile(join(pidFiles, id.split('-')[0] + '.json'), JSON.stringify({ sessionId: 'chat', status: current, statusUpdatedAt }));
  const reply = (text: string, time: number) => appendFile(join(project, 'chat.jsonl'), JSON.stringify({
    type: 'assistant', timestamp: new Date(time).toISOString(),
    message: { stop_reason: 'end_turn', content: [{ type: 'text', text }] },
  }) + '\n');
  const first = 10_000;
  await reply('Which one?', first);
  await status('shell', 11_000);
  const watch = await f.watch();
  const otherViewer = await f.watch();
  await until(() => watch().agents[0]?.id === id && otherViewer().needsCount === 1, 'Both viewers should see the question.');
  assert.deepEqual(watch().agents.map(agent => agent.id), [id, older]);
  assert.equal(watch().agents[0].midTask, true);
  assert.equal(watch().agents[0].background, true);

  assert.equal((await f.hold(id, true)).status, 204);
  await until(() => [watch(), otherViewer()].every(view => view.needsCount === 0 && view.agents[1]?.status === 'hold'),
    'Both viewers should see the question move below the active sessions.');
  assert.equal(watch().agents[1].midTask, true);
  assert.equal(watch().agents[1].background, true);
  assert.equal(watch().agents[1].live, true);
  const savedInode = (await stat(f.saved)).ino;
  const unchanged = watch();
  assert.equal((await f.hold(id, true)).status, 204);
  await until(() => watch() !== unchanged, 'An unchanged hold request should still send the list.');
  assert.equal((await stat(f.saved)).ino, savedInode);
  assert.equal((await f.hold(id, false)).status, 204);
  await until(() => watch().agents[0]?.id === id && otherViewer().needsCount === 1,
    'Taking the session off hold should restore the question at the top.');

  for (const headers of [
    { Host: 'wrong.test', Origin: 'http://wrong.test' },
    { Host: host, Origin: 'http://wrong.test' },
    { Host: host },
  ] as Record<string, string>[]) {
    assert.equal((await f.action(id, 'read', headers)).status, 403);
    assert.equal(watch().needsCount, 1);
  }
  assert.equal((await f.action('3-4', 'read')).status, 404);
  assert.equal((await f.action(older, 'read')).status, 204);
  assert.equal((await f.action(id, 'read')).status, 204);
  await until(() => watch().needsCount === 0 && otherViewer().needsCount === 0, 'Both viewers should see the mark.');
  assert.deepEqual(watch().agents.map(agent => agent.id), [older, id]);
  assert.equal(watch().agents[1].status, 'idle');
  assert.equal(watch().agents[1].background, true);
  assert.equal(watch().agents[1].statusSince, first);
  assert.equal(watch().agents[1].midTask, true);
  assert.equal((await f.readSaved()).find(entry => entry.id === id)?.read, first);
  assert.equal((await f.move(older, id, null)).status, 204);
  await until(() => watch().agents[0].id === id, 'The saved move should put the marked session first.');
  assert.equal((await f.readSaved()).find(entry => entry.id === id)?.read, first);

  await status('idle', 12_000);
  await until(() => watch().agents[0]?.midTask === false, 'The background command should finish.');
  assert.equal(watch().agents[0].status, 'idle');
  assert.equal(watch().agents[0].statusSince, first);
  assert.equal(watch().agents[0].background, false);
  assert.equal((await f.hold(id, true)).status, 204);
  f.close();

  const restarted = await f.startServer();
  const afterRestart = await restarted.watch();
  assert.equal(afterRestart().agents.find(agent => agent.id === id)?.status, 'hold');

  assert.equal((await restarted.action(id, 'unload')).status, 204);
  await until(() => afterRestart().agents.find(agent => agent.id === id)?.unloaded, 'The held session should unload.');
  assert.equal(afterRestart().agents.find(agent => agent.id === id)?.status, 'hold');
  assert.equal((await f.readSaved()).find(entry => entry.id === id)?.read, first);
  assert.equal((await f.readSaved()).find(entry => entry.id === id)?.place, 0);
  const reloaded = await restarted.action(id, 'reload');
  assert.equal(await f.started(reloaded, f.root, '--resume', 'chat'), name);
  const previous = id;
  id = JSON.parse(reloaded.body).id;
  assert.notEqual(id, previous);
  await status('idle', 13_000);
  await until(() => afterRestart().agents.find(agent => agent.id === id)?.statusSince === first, 'Reload should show the same reply.');
  assert.equal(afterRestart().agents.find(agent => agent.id === id)?.status, 'hold');
  assert.equal(afterRestart().agents.find(agent => agent.id === id)?.unloaded, false);
  assert.equal((await f.readSaved()).find(entry => entry.id === id)?.read, first);
  assert.equal((await f.readSaved()).find(entry => entry.id === id)?.place, 0);
  assert.equal((await restarted.hold(id, false)).status, 204);
  await until(() => afterRestart().agents.find(agent => agent.id === id)?.status === 'idle', 'The question should stay read.');

  await reply('How about now?', 14_000);
  await until(() => afterRestart().agents[0]?.status === 'needs', 'A new question should take priority.');
  assert.equal(afterRestart().needsCount, 1);
  await status('waiting', 15_000);
  await until(() => afterRestart().agents[0]?.midTask === true, 'The live prompt should take priority.');
  assert.equal((await restarted.action(id, 'read')).status, 204);
  await until(() => afterRestart().needsCount === 0, 'The live prompt should be marked.');
  assert.equal(afterRestart().agents.find(agent => agent.id === id)?.midTask, true);

  await status('busy', 16_000);
  await until(async () => afterRestart().agents.find(agent => agent.id === id)?.status === 'working' &&
    (await f.readSaved()).find(entry => entry.id === id)?.read === undefined, 'Work should clear the stored mark.');
  await reply('Finished.', 17_000);
  await status('idle', 18_000);
  await until(() => afterRestart().agents.find(agent => agent.id === id)?.status === 'done', 'The finished reply should be Done.');
  assert.equal((await restarted.action(id, 'read')).status, 204);
  await until(() => afterRestart().agents.find(agent => agent.id === id)?.status === 'idle', 'Done should be markable.');
  assert.equal((await f.readSaved()).find(entry => entry.id === id)?.place, 0);

  await status('busy', 19_000);
  await until(() => afterRestart().agents[0]?.status === 'working', 'The next task should start.');
  assert.equal((await restarted.hold(id, true)).status, 204);
  const held = () => afterRestart().agents.at(-1);
  await until(() => held()?.id === id && held()?.status === 'hold', 'A working session can go on hold.');
  for (const [state, time, midTask] of [
    ['waiting', 20_000, true], ['busy', 21_000, true], ['idle', 22_000, false],
  ] as const) {
    if (state === 'idle') await reply('Done again.', time);
    await status(state, time);
    await until(() => held()?.statusSince === time, 'The held session should keep updating.');
    assert.equal(held()?.status, 'hold');
    assert.equal(held()?.midTask, midTask);
    assert.equal(afterRestart().needsCount, 0);
  }
  assert.equal((await restarted.hold(id, false)).status, 204);
  await until(() => afterRestart().agents[0]?.status === 'done', 'Taking the session off hold should show its finished reply.');

  assert.equal((await restarted.move(older, null, id)).status, 204);
  await reply('Waiting on Nightly build: this detail stays in the reply.', 23_000);
  await until(() => afterRestart().agents[1]?.status === 'waiting', 'The wait should keep its place.');
  const waitingAgent = () => afterRestart().agents.find(agent => agent.id === id)!;
  assert.deepEqual(afterRestart().agents.map(agent => agent.id), [older, id]);
  assert.equal(afterRestart().needsCount, 0);
  assert.equal(waitingAgent().waitingOn, 'Nightly build');
  assert.equal(waitingAgent().statusSince, 23_000);
  assert.equal(waitingAgent().midTask, false);

  assert.equal((await restarted.hold(id, true)).status, 204);
  await until(() => waitingAgent().status === 'hold', 'Hold should hide the wait.');
  assert.equal(waitingAgent().waitingOn, undefined);
  assert.equal(afterRestart().needsCount, 0);
  assert.equal((await restarted.hold(id, false)).status, 204);
  await until(() => waitingAgent().status === 'waiting', 'Taking the session off hold should show the wait.');
  assert.equal((await restarted.action(id, 'read')).status, 204);
  await until(() => waitingAgent().status === 'idle', 'Mark as read should clear the wait.');
  assert.equal(waitingAgent().waitingOn, undefined);
  assert.equal(waitingAgent().statusSince, 23_000);
  assert.equal((await f.readSaved()).find(entry => entry.id === id)?.read, 23_000);
  assert.doesNotMatch(await readFile(f.saved, 'utf8'), /Nightly build|this detail stays/);

  await reply('Waiting on another build.', 24_000);
  await until(() => waitingAgent().status === 'waiting', 'A new reply should replace the read wait.');
  assert.equal(waitingAgent().waitingOn, 'another build');
  await status('busy', 25_000);
  await until(() => waitingAgent().status === 'working', 'New work should clear the wait.');
  assert.equal(waitingAgent().waitingOn, undefined);
});
