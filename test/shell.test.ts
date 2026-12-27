import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { tmuxFixture, until } from './tmux-fixture.ts';

const wrapper = fileURLToPath(new URL('../shell/agents-in-tmux.bash', import.meta.url));

test('the shell wrapper routes chats into tmux and preserves arguments', async t => {
  const { env, bin, root, command, client, verifyAgents } = await tmuxFixture(t);
  for (const agent of ['claude', 'codex', 'grok', 'agy', 'opencode']) {
    await writeFile(join(bin, agent), `#!/bin/bash
printf '%s\\0' "${'${0##*/}'}" "${'${TMUX:+tmux}'}" "$PWD" "$@" >> "$AGENCIA_TEST_LOG"
case "$1" in --resume) [[ ${'${2-}'} != error ]] || exit 7 ;; esac
`, { mode: 0o700 });
  }

  await verifyAgents('claude', 'codex', 'grok', 'agy', 'opencode');
  const shell = (source: string, ...args: string[]) =>
    client('bash', ['--noprofile', '--norc', '-c', source, 'test-shell', wrapper, ...args]);
  const chat = 'source "$1"; shift; "$@"';
  const expected: string[] = [];
  const checkLog = async () => {
    const logged = await readFile(env.AGENCIA_TEST_LOG, 'utf8');
    assert.deepEqual(logged.split('\0').slice(0, -1), expected);
  };

  const cases = [
    ['tmux', 'claude'], ['tmux', 'codex', '-c'], ['tmux', 'grok', '--continue'],
    ['tmux', 'agy', '-r', 'session'], ['tmux', 'opencode', '--resume', 'session'],
    ['tmux', 'codex', 'resume'], ['tmux', 'claude', 'a prompt with a final ;'],
    ['tmux', 'codex', 'keep "quotes", \$dollars and \'single quotes\''],
    ['', 'claude', '--version'], ['', 'claude', '-p', 'a prompt'],
    ['', 'claude', '--model', 'local'], ['', 'codex', 'exec', 'a prompt'],
    ['', 'claude', '--print', 'a prompt'],
  ];

  for (const [where, name, ...args] of cases) {
    await shell(chat, name, ...args).exited;
    expected.push(name, where, root, ...args);
    await checkLog();
  }

  await shell('source "$1"; printf "" | claude; claude | cat; TMUX=existing claude').exited;
  expected.push('claude', '', root, 'claude', '', root, 'claude', 'tmux', root);
  await checkLog();

  // Bash removes quotes before calling the wrapper, so a single word takes the direct path.
  await shell('source "$1"; claude "hello"').exited;
  expected.push('claude', '', root, 'hello');
  await checkLog();

  const failed = shell(chat, 'claude', '--resume', 'error');
  await until(() => failed.output().includes('Stopped with error 7. Press Enter to close.'),
    'A failing fake agent did not leave its error on screen.');
  const sessions = await command('list-sessions', '-F', '#{session_id}');
  assert.ok(sessions);
  failed.client.write('\r');
  await failed.exited;
  expected.push('claude', 'tmux', root, '--resume', 'error');
  await checkLog();
});
