import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import type { TestContext } from 'node:test';
import { promisify } from 'node:util';
import { spawn as spawnPty, type IPty } from 'node-pty';

const exec = promisify(execFile);

export async function until(check: () => unknown | Promise<unknown>, description: string) {
  // Allow time for a local tmux server or client to paint and react on a busy machine.
  const deadline = Date.now() + 3_000;
  do {
    if (await check()) return;
    await setTimeout(20);
  } while (Date.now() < deadline);
  assert.fail(description);
}

export async function tmuxFixture(t: TestContext, { cold = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'agencia-tmux-'));
  const bin = join(root, 'bin');
  await mkdir(bin);
  const env = {
    HOME: root, TMUX_TMPDIR: root, TMPDIR: root,
    XDG_CONFIG_HOME: root, XDG_DATA_HOME: root, XDG_STATE_HOME: root, XDG_CACHE_HOME: root,
    PATH: `${bin}:/usr/bin:/bin`, SHELL: '/bin/bash', TERM: 'xterm-256color',
    AGENCIA_TEST_LOG: join(root, 'agent.log'),
  };
  const server = cold ? undefined : spawn('tmux', ['-D', '-f', '/dev/null'], { env, stdio: 'ignore' });
  const serverExit = server && once(server, 'exit');
  const command = async (...args: string[]) => (await exec('tmux', ['-N', ...args], { env })).stdout.trim();
  const clients = new Map<IPty, Promise<void>>();

  t.after(async () => {
    for (const [client, exited] of clients) {
      process.kill(client.pid, 'SIGHUP');
      await exited;
    }
    if (server) {
      if (server.pid !== undefined && server.exitCode === null && server.signalCode === null) {
        process.kill(server.pid, 'SIGTERM');
      }
      await serverExit;
    } else {
      // This socket belongs to the fixture, even when new-session created the server itself.
      const pid = await command('display-message', '-p', '#{pid}').catch(() => '');
      if (/^\d+$/.test(pid)) {
        process.kill(Number(pid), 'SIGTERM');
        await until(async () => !await command('display-message', '-p', '#{pid}').catch(() => ''),
          'Isolated tmux did not stop.');
      }
    }
    await rm(root, { recursive: true, force: true });
  });

  function track(client: IPty) {
    let output = '';
    client.onData(data => { output += data; });
    const exited = new Promise<void>(resolve => {
      client.onExit(() => {
        clients.delete(client);
        resolve();
      });
    });
    clients.set(client, exited);
    return { client, exited, output: () => output };
  }

  if (!cold) await until(async () => {
    try {
      return Boolean(await command('show-options', '-sv', 'exit-empty'));
    } catch {
      return false;
    }
  }, 'Isolated tmux did not start.');

  return {
    root, bin, env, command, track,
    async verifyAgents(...names: string[]) {
      const { stdout } = await exec('/bin/bash', ['--noprofile', '--norc', '-c', 'type -P "$@"', 'test', ...names], { env });
      assert.deepEqual(stdout.trim().split('\n'), names.map(name => join(bin, name)));
    },
    client: (command: string, args: string[]) => track(spawnPty(command, args, {
      env, cwd: root, name: env.TERM, cols: 160, rows: 45,
    })),
  };
}
