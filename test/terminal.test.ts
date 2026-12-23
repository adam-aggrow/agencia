import assert from 'node:assert/strict';
import { once } from 'node:events';
import { join } from 'node:path';
import { test } from 'node:test';
import WebSocket from 'ws';
import { runTmux } from '../src/server/agents.ts';
import { startAgencia } from '../src/server/main.ts';
import { connectTerminal, openTerminal } from '../src/server/terminal.ts';
import { tmuxFixture, until } from './tmux-fixture.ts';

test('the linked client shows and types into the selected pane and leaves the desktop alone', async t => {
  const { command, env, root, client } = await tmuxFixture(t);
  await command('new-session', '-ds', 'desktop', '-n', 'agent', 'bash', '-c',
    'printf "✳ fake agent ready\\n"; while IFS= read -r input; do printf "agent read: %s\\n" "$input"; done');
  const [session, window, pane, agentPid] = (await command('display-message', '-p', '-t', 'desktop:agent',
    '#{session_id} #{window_id} #{pane_id} #{pane_pid}')).split(' ');
  await command('split-window', '-h', '-t', 'desktop:agent', 'bash', '-c', 'read -r');
  const otherPane = await command('display-message', '-p', '-t', 'desktop:agent', '#{pane_id}');
  assert.notEqual(otherPane, pane);
  await command('new-window', '-t', 'desktop', '-n', 'other', 'bash', '-c', 'read -r');
  const desktop = client('tmux', ['-N', 'attach-session', '-t', session]);
  await until(async () => (await command('list-clients', '-F', '#{session_name}')) === 'desktop', 'Desktop client did not attach.');

  const path = join(root, 'terminal.sock');
  const service = await startAgencia({
    scan: async () => [{
      agent: { id: '42-100', tool: 'Claude Code', name: 'Fake agent', detail: 'test',
        status: 'idle', live: true, group: 'sessions' },
      pane: { session, window, pane },
    }],
    getTailnet: async () => undefined,
    sessions: { home: root, proc: root },
    assets: new Map(),
    bind: async server => {
      server.listen(path);
      await once(server, 'listening');
    },
    attach: (socket, target, size) => connectTerminal(socket, target, size, env),
  });
  t.after(() => service.close());
  const phone = new WebSocket(`ws+unix://${path}:/terminal/42-100?cols=48&rows=40`,
    { headers: { Host: 'localhost:8767' }, origin: 'http://localhost:8767' });
  let output = '';
  phone.on('message', data => { output += data.toString(); });
  await once(phone, 'open');
  await until(() => output.includes('✳ fake agent ready'), 'Agent output did not reach the linked client.');
  phone.send(JSON.stringify({ type: 'input', data: 'test input\r' }));
  await until(() => output.includes('agent read: test input'), 'Input did not reach the selected pane.');
  assert.equal(await command('display-message', '-p', '-t', 'desktop:', '#{window_name}'), 'other');
  assert.equal(await command('display-message', '-p', '-t', 'desktop:agent', '#{pane_id}'), otherPane);
  assert.equal(await command('show-options', '-gv', 'status'), 'on');
  assert.equal(await command('show-options', '-gv', 'destroy-unattached'), 'off');
  assert.equal(await command('show-options', '-gv', 'mouse'), 'off');

  phone.send(JSON.stringify({ type: 'resize', cols: 62, rows: 31 }));
  await until(async () => (await command('display-message', '-p', '-t', pane, '#{window_width}x#{window_height}')) === '62x31',
    'Resizing did not reach tmux.');

  phone.close();
  await once(phone, 'close');
  await until(async () => (await command('list-sessions', '-F', '#{session_name}')) === 'desktop',
    'The linked session remained after closing the terminal.');
  assert.equal(await command('display-message', '-p', '-t', pane, '#{pane_pid}'), agentPid);
  process.kill(Number(agentPid), 0);
  desktop.client.kill();
  await desktop.exited;
});

test('typing on the desktop restores the shared window to its size', async t => {
  const { command, env, track, client } = await tmuxFixture(t);
  await command('new-session', '-ds', 'desktop', 'bash', '-c',
    'while IFS= read -r input; do printf "read: %s\\n" "$input"; done');
  const [session, window, pane] = (await command('display-message', '-p', '-t', 'desktop:',
    '#{session_id} #{window_id} #{pane_id}')).split(' ');
  const desktop = client('tmux', ['-N', 'attach-session', '-t', session]);
  const dimensions = () => command('display-message', '-p', '-t', pane, '#{window_width}x#{window_height}');
  await until(async () => (await dimensions()) === '160x44', 'Desktop window did not reach its initial size.');
  const phone = track(openTerminal({ session, window, pane }, { cols: 48, rows: 40 }, env));
  await until(async () => (await dimensions()) === '48x40', 'Phone did not resize the shared window.');
  desktop.client.write('take back size\r');
  await until(async () => (await dimensions()) === '160x44', 'Desktop typing did not restore the window size.');
  await until(() => desktop.output().includes('read: take back size'), 'Desktop typing did not reach the fake agent.');
  phone.client.kill();
  await phone.exited;
});

test('tabs and symbols survive without a UTF-8 locale', async t => {
  const { command, env } = await tmuxFixture(t);
  await command('new-session', '-ds', 'agent', 'bash', '-c', 'printf "\\033]2;⚑ 1 needs you · Antigravity CLI\\007"; read -r');
  const read = () => runTmux(['list-panes', '-a', '-F', '#{session_name}\t#{pane_title}'], env);
  await until(async () => (await read()) === 'agent\t⚑ 1 needs you · Antigravity CLI\n', 'tmux changed the tabs or symbols.');
});
