import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { once } from 'node:events';
import { request, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import WebSocket from 'ws';
import type { AgentRecord } from '../src/server/agents.ts';
import { loadAssets, startAgencia } from '../src/server/main.ts';

test('HTTP and WebSocket access checks use only the allowed hosts and same origin', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'agencia-http-'));
  const path = join(directory, 'agencia.sock');
  const addresses: string[] = [];
  let records: AgentRecord[] = [];
  async function bind(server: Server, host: string) {
    addresses.push(host);
    server.listen(host === '127.0.0.1' ? path : join(directory, 'tailnet.sock'));
    await once(server, 'listening');
  }
  const service = await startAgencia({
    scan: async () => records,
    getTailnet: async () => ({ address: '100.85.10.11', names: ['test-box.example.ts.net', 'test-box'] }),
    bind, assets: await loadAssets(), sessions: { home: directory, proc: directory },
  });
  t.after(async () => {
    service.close();
    await rm(directory, { recursive: true, force: true });
  });
  await service.tailnetReady;
  assert.deepEqual(addresses, ['127.0.0.1', '100.85.10.11']);

  async function get(host: string, resource = '/') {
    const incoming = request({ socketPath: path, path: resource, headers: { Host: host } });
    incoming.end();
    const [response] = await once(incoming, 'response');
    const chunks: Buffer[] = [];
    for await (const chunk of response) chunks.push(chunk);
    return { status: response.statusCode, body: Buffer.concat(chunks).toString(), headers: response.headers };
  }

  const host = 'localhost:8767';
  const page = await get(host);
  assert.equal(page.status, 200);
  assert.match(page.body, /<title>Agencia<\/title>/);
  assert.match(page.body, /<head>[\s\S]*<script src="\/sidebar-start\.js"><\/script>[\s\S]*<\/head>/);
  assert.equal((await get(host, '/sidebar-start.js')).status, 200);
  assert.match(page.headers['content-security-policy'], /frame-ancestors 'none'/);
  assert.equal((await get('evil.example:8767')).status, 403);
  assert.equal((await get('127.0.0.1:8767')).status, 200);
  assert.equal((await get('100.85.10.11:8767')).status, 200);
  assert.equal((await get('test-box.example.ts.net:8767')).status, 200);
  assert.equal((await get('test-box:8767')).status, 200);
  assert.equal((await get(host, '/main.js')).status, 200);
  const css = await get(host, '/main.css');
  const fonts = Array.from(css.body.matchAll(/url\("([^"]+\.woff2)"\)/g), match => match[1]);
  assert.equal(fonts.length, 4);
  for (const font of fonts) assert.equal((await get(host, '/' + font.replace(/^\.\//, ''))).status, 200);

  async function refused(host: string, origin: string | undefined, resource = '/agents') {
    const client = new WebSocket(`ws+unix://${path}:${resource}`, { headers: { Host: host }, origin });
    client.on('error', () => {});
    const [, response] = await once(client, 'unexpected-response');
    response.resume();
    const closed = new Promise<void>(resolve => client.once('close', resolve));
    client.terminate();
    await closed;
    return response.statusCode;
  }
  assert.equal(await refused('evil.example:8767', 'http://evil.example:8767'), 403);
  assert.equal(await refused(host, 'http://other.example:8767'), 403);
  assert.equal(await refused(host, 'http://localhost:8766'), 403);
  assert.equal(await refused(host, 'https://localhost:8767'), 403);
  assert.equal(await refused(host, undefined), 403);
  assert.equal(await refused(host, `http://${host}`, '/terminal/42-100?cols=48&rows=40'), 404);

  const client = new WebSocket(`ws+unix://${path}:/agents`, { headers: { Host: host }, origin: `http://${host}` });
  const [snapshot] = await once(client, 'message');
  assert.deepEqual(JSON.parse(snapshot.toString()), { agents: [], needsCount: 0 });
  const agent = { id: '42-100', tool: 'Claude Code', name: 'Fake agent', detail: 'test',
    status: 'needs', live: false, unloaded: false, background: false, group: 'other' } as const;
  records = [{ agent }];
  const [updated] = await once(client, 'message', { signal: AbortSignal.timeout(3_000) });
  assert.deepEqual(JSON.parse(updated.toString()), { agents: [agent], needsCount: 1 });
  client.close();
  await once(client, 'close');
});

test('an unavailable or invalid Tailscale address leaves loopback as the only listener', async t => {
  const home = await mkdtemp(join(tmpdir(), 'agencia-http-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  for (const tailnet of [undefined, { address: '0.0.0.0', names: [] }, { address: '192.168.1.1', names: [] }]) {
    const addresses: string[] = [];
    const service = await startAgencia({
      scan: async () => [], getTailnet: async () => tailnet, assets: new Map(), sessions: { home, proc: home },
      bind: async (_server, host) => { addresses.push(host); },
    });
    try {
      await service.tailnetReady;
      assert.deepEqual(addresses, ['127.0.0.1']);
    } finally {
      service.close();
    }
  }
});

test('an agent outside tmux is markable and its mark ends when Agencia restarts', async t => {
  const home = await mkdtemp(join(tmpdir(), 'agencia-read-outside-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const host = 'localhost:8767';
  const headers = { Host: host, Origin: `http://${host}` };
  const agent = {
    id: '42-100', tool: 'Claude Code', name: 'Outside', detail: 'test', status: 'done',
    statusSince: 1234, midTask: false, live: false, unloaded: false, background: false, group: 'other',
  } as const;

  async function run(name: string) {
    const path = join(home, name + '.sock');
    const service = await startAgencia({
      scan: async () => [{ agent }], getTailnet: async () => undefined,
      sessions: { home, proc: home }, assets: new Map(), bind: async server => {
        server.listen(path);
        await once(server, 'listening');
      },
    });
    t.after(() => service.close());
    const client = new WebSocket(`ws+unix://${path}:/agents`, { headers });
    const [data] = await once(client, 'message');
    return { path, client, close: service.close, initial: JSON.parse(data.toString()) };
  }

  const { path, client, close, initial } = await run('first');
  assert.deepEqual(initial, { agents: [agent], needsCount: 0 });
  const updated = once(client, 'message', { signal: AbortSignal.timeout(3_000) });
  const post = request({ socketPath: path, path: '/sessions/42-100/read', method: 'POST', headers });
  const responding = once(post, 'response');
  post.end();
  const [response] = await responding;
  response.resume();
  assert.equal(response.statusCode, 204);
  const [data] = await updated;
  assert.deepEqual(JSON.parse(data.toString()), { agents: [{ ...agent, status: 'idle' }], needsCount: 0 });
  close();
  assert.deepEqual((await run('second')).initial, initial);
});
