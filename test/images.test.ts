import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { build } from 'esbuild';
import WebSocket from 'ws';
import type { AgentRecord } from '../src/server/agents.ts';
import { startAgencia } from '../src/server/main.ts';
import { connectTerminal } from '../src/server/terminal.ts';
import { pasteInterval, type SavedImage } from '../src/shared/messages.ts';
import { tmuxFixture, until } from './tmux-fixture.ts';

const host = 'localhost:8767';
const headers = { Host: host, Origin: `http://${host}` };
const agent = { id: '42-100', tool: 'Claude Code', name: 'Fake agent', detail: 'test',
  status: 'idle', live: true, unloaded: false, background: false, group: 'sessions' } as const;

async function imageServer(t: TestContext, home: string, records: AgentRecord[], env: NodeJS.ProcessEnv) {
  const socketPath = join(home, 'images.sock');
  const service = await startAgencia({
    assets: new Map(), sessions: { home, proc: home, env }, scan: async () => records,
    getTailnet: async () => undefined,
    bind: async server => {
      server.listen(socketPath);
      await once(server, 'listening');
    },
    attach: (socket, pane, size) => connectTerminal(socket, pane, size, env),
  });
  t.after(() => service.close());
  return socketPath;
}

async function responseTo(post: ReturnType<typeof request>) {
  const [response] = await once(post, 'response');
  const chunks: Buffer[] = [];
  for await (const chunk of response) chunks.push(chunk);
  return { status: response.statusCode, body: Buffer.concat(chunks).toString() };
}

function upload(socketPath: string, type = 'image/png', id = agent.id as string, extra = {}) {
  return request({ socketPath, path: `/sessions/${id}/images`, method: 'POST',
    headers: { ...headers, 'Content-Type': type, ...extra } });
}

async function postImage(socketPath: string, bytes: Buffer, type?: string, id?: string, extra?: object) {
  const post = upload(socketPath, type, id, extra);
  const reply = responseTo(post);
  post.end(bytes);
  return reply;
}

test('images use the session access checks, cache location, private permissions and retention', async t => {
  const home = await mkdtemp(join(tmpdir(), 'agencia-images-'));
  t.after(() => rm(home, { force: true, recursive: true }));
  const cache = join(home, 'cache');
  const directory = join(cache, 'agencia', 'images');
  await mkdir(directory, { recursive: true });
  const stale = new Date(Date.now() - 31 * 24 * 60 * 60 * 1_000);
  const expired = async (file: string) => {
    await writeFile(file, 'old');
    await utimes(file, stale, stale);
  };
  const old = join(directory, `${randomUUID()}.png`);
  const recent = join(directory, `${randomUUID()}.webp`);
  const unrelated = join(directory, 'other.png');
  const link = join(directory, `${randomUUID()}.png`);
  const matchingDirectory = join(directory, `${randomUUID()}.png`);
  await expired(old);
  await expired(unrelated);
  await writeFile(recent, 'recent');
  await symlink(unrelated, link);
  await mkdir(matchingDirectory);
  await utimes(matchingDirectory, stale, stale);
  await mkdir(join(home, '.local/share/agencia'), { recursive: true });
  await writeFile(join(home, '.local/share/agencia/unloaded.json'), JSON.stringify([
    { id: '44-100', name: 'Unloaded', title: '', tool: 'claude', folder: home, savedAt: Date.now() },
  ]));

  const socketPath = await imageServer(t, home, [
    { agent, pane: { session: '$1', window: '@1', pane: '%1' } },
    { agent: { ...agent, id: '43-100', group: 'other', live: false } },
  ], { XDG_CACHE_HOME: cache });
  assert.deepEqual((await readdir(directory)).sort(), [recent, unrelated, link, matchingDirectory].map(path => basename(path)).sort());
  const bytes = Buffer.from([0, 255, 128, 13, 10]);
  assert.equal((await postImage(socketPath, bytes, 'image/png', agent.id, { Host: 'example.test' })).status, 403);
  assert.equal((await postImage(socketPath, bytes, 'image/png', agent.id, { Origin: 'http://example.test' })).status, 403);
  assert.equal((await postImage(socketPath, bytes, 'image/png', agent.id, { Origin: '' })).status, 403);
  for (const id of ['43-100', '44-100', '45-100']) assert.equal((await postImage(socketPath, bytes, 'image/png', id)).status, 404);
  assert.equal((await postImage(socketPath, bytes, 'image/svg+xml')).status, 415);
  assert.equal((await postImage(socketPath, bytes, 'image/png', agent.id, { 'Content-Length': '100000001' })).status, 413);

  await expired(old);
  await chmod(directory, 0o755);
  const names = new Set<string>();
  for (const [type, extension] of [['png', 'png'], ['jpeg', 'jpg'], ['gif', 'gif'], ['webp', 'webp']]) {
    const result = await postImage(socketPath, bytes, `image/${type}`, agent.id, { 'Content-Disposition': 'attachment; filename="outside.png"' });
    assert.equal(result.status, 201);
    const { paste }: SavedImage = JSON.parse(result.body);
    assert.equal(dirname(paste), directory);
    assert.match(basename(paste), new RegExp(`^[a-f0-9-]{36}\\.${extension}$`));
    assert.ok(!names.has(paste));
    names.add(paste);
    assert.deepEqual(await readFile(paste), bytes);
    assert.equal((await lstat(paste)).mode & 0o777, 0o600);
  }
  assert.equal((await lstat(directory)).mode & 0o777, 0o700);
  assert.deepEqual((await readdir(directory)).sort(), [recent, unrelated, link, matchingDirectory, ...names].map(path => basename(path)).sort());
  assert.ok((await lstat(link)).isSymbolicLink());
});

test('chunked uploads are bounded, and a dropped upload removes its partial file', async t => {
  const home = await mkdtemp(join(tmpdir(), 'agencia-image-stream-'));
  t.after(() => rm(home, { force: true, recursive: true }));
  const directory = join(home, '.cache', 'agencia', 'images');
  const socketPath = await imageServer(t, home, [
    { agent, pane: { session: '$1', window: '@1', pane: '%1' } },
  ], { XDG_CACHE_HOME: 'relative-cache' });
  const partial = upload(socketPath);
  partial.on('error', () => {});
  t.after(() => { partial.destroy(); });
  partial.write('partial bytes');
  await until(async () => {
    const files = await readdir(directory).catch(() => []);
    return files.length === 1 && (await lstat(join(directory, files[0]))).size > 0;
  }, 'Upload did not reach disk while the request was still in progress.');
  partial.destroy();
  await until(async () => (await readdir(directory)).length === 0, 'The unfinished image remained after disconnect.');

  const large = upload(socketPath);
  const result = responseTo(large);
  // Reuse a 1 MB buffer and honor backpressure, as a browser sending a large file would.
  const megabyte = Buffer.alloc(1_000_000);
  for (let i = 0; i < 100; i++) {
    if (!large.write(megabyte)) await once(large, 'drain');
  }
  large.end('!');
  assert.equal((await result).status, 413);
  assert.deepEqual(await readdir(directory), []);
});

// Use the same browser build as the app so Node can load xterm's browser ESM.
const { outputFiles } = await build({ entryPoints: ['src/web/terminal.ts'], bundle: true, write: false, format: 'esm' });
const page: typeof import('../src/web/terminal.ts') = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`);

function pasteEvent(host: EventTarget, files: File[], text = '') {
  const event = Object.assign(new Event('paste', { cancelable: true }), { clipboardData: {
    files, getData: () => text,
  } });
  return !host.dispatchEvent(event);
}

const images = ['png', 'jpeg', 'gif', 'webp'].map(type => new File([type], `copied.${type}`, { type: `image/${type}` }));
const other = new File(['text'], 'notes.txt', { type: 'text/plain' });

test('the page only takes over file pastes, and keeps the platform paste shortcuts', async t => {
  const host = new EventTarget();
  const messages: string[] = [];
  let uploads: File[] = [];
  const terminal = { id: agent.id, socket: {} as globalThis.WebSocket };
  t.mock.method(globalThis, 'fetch', (_path: string, options: RequestInit) => {
    uploads.push(options.body as File);
    return new Promise<Response>(() => {});
  });
  const paste = page.installImagePaste(host as HTMLElement, () => terminal, () => {}, message => messages.push(message));
  for (const [files, text] of [[[], 'hello'], [[], ''], [images, 'A spreadsheet row'], [[other], 'A document']] as const) {
    assert.equal(pasteEvent(host, [...files], text), false);
    assert.deepEqual(uploads, []);
  }
  for (const file of images) {
    for (const text of ['', file.name, `${file.name}\r\n`]) {
      assert.equal(pasteEvent(host, [file], text), true);
      assert.deepEqual(uploads, [file]);
      paste.sessionChanged();
      uploads = [];
    }
  }
  assert.equal(pasteEvent(host, [other], other.name), true);
  assert.equal(pasteEvent(host, [other]), true);
  assert.match(messages.at(-1)!, /Only PNG, JPEG, GIF and WebP/);
  assert.equal(pasteEvent(host, [other, images[0]], `${images[0].name}\n${other.name}`), true);
  assert.deepEqual(uploads, [images[0]]);
  paste.sessionChanged();
  for (const mac of [false, true]) {
    for (const shiftKey of [false, true]) {
      const shortcut = { key: shiftKey ? 'V' : 'v', ctrlKey: true, shiftKey } as KeyboardEvent;
      assert.equal(page.browserPaste(shortcut, mac), !mac);
      assert.equal(page.browserPaste({ ...shortcut, ctrlKey: false, metaKey: true }, mac), false);
      assert.equal(page.browserPaste({ ...shortcut, altKey: true }, mac), false);
    }
  }
});

test('the page pastes images in order, clears status and discards uploads on a switch or disconnect', async t => {
  const host = new EventTarget();
  const messages: string[] = [];
  const pasted: { text: string; time: number }[] = [];
  let terminal: { id: string; socket: globalThis.WebSocket } | undefined = { id: agent.id, socket: {} as globalThis.WebSocket };
  const requests: { finish: (response: Response) => void; signal: AbortSignal }[] = [];
  t.mock.method(globalThis, 'fetch', (path: string, options: RequestInit) => {
    assert.equal(path, `/sessions/${terminal!.id}/images`);
    assert.equal(options.method, 'POST');
    assert.equal((options.headers as Record<string, string>)['Content-Type'], (options.body as File).type);
    return new Promise<Response>(finish => requests.push({ finish, signal: options.signal! }));
  });
  const paste = page.installImagePaste(host as HTMLElement, () => terminal,
    text => pasted.push({ text, time: performance.now() }), message => messages.push(message));
  const saved = (name: string) => Response.json({ paste: `/fake/${name}` }, { status: 201 });

  pasteEvent(host, [images[0], images[1]]);
  assert.equal(messages.at(-1), 'Pasting image…');
  requests.shift()!.finish(saved('first.png'));
  await setImmediate();
  requests.shift()!.finish(saved('second.jpg'));
  await until(() => pasted.length === 2, 'The second image was not pasted.');
  assert.deepEqual(pasted.map(item => item.text), ['/fake/first.png', '/fake/second.jpg']);
  assert.ok(pasted[1].time - pasted[0].time >= pasteInterval);
  assert.equal(messages.at(-1), '');

  pasteEvent(host, [images[0]]);
  const previous = requests.shift()!;
  terminal = { id: '43-100', socket: {} as globalThis.WebSocket };
  paste.sessionChanged();
  assert.equal(previous.signal.aborted, true);
  previous.finish(saved('old.png'));
  await setImmediate();
  assert.equal(pasted.length, 2);
  assert.match(messages.at(-1)!, /wasn’t pasted/);

  pasteEvent(host, [images[0]]);
  const lost = requests.shift()!;
  terminal = undefined;
  paste.disconnected();
  assert.equal(lost.signal.aborted, true);
  lost.finish(saved('disconnected.png'));
  await setImmediate();
  assert.equal(pasted.length, 2);
  assert.match(messages.at(-1)!, /wasn’t pasted/);

  terminal = { id: '43-100', socket: {} as globalThis.WebSocket };
  pasteEvent(host, [images[0]]);
  requests.shift()!.finish(new Response('Could not save the image.', { status: 500 }));
  await setImmediate();
  assert.equal(messages.at(-1), 'Could not save the image.');
  assert.equal(pasteEvent(host, [], 'regular text'), false);
  assert.equal(messages.at(-1), '');
  assert.equal(pasted.length, 2);
});

test('the uploaded image path reaches a fake agent as a bracketed paste without Enter', async t => {
  const f = await tmuxFixture(t);
  const fake = join(f.bin, 'claude');
  const input = join(f.root, 'input');
  await writeFile(fake, '#!/bin/bash\nstty raw -echo\nprintf "\\033[?2004hready"\ncat > "$HOME/input"\n', { mode: 0o700 });
  await f.verifyAgents('claude');
  await f.command('new-session', '-ds', 'agent', fake);
  const [session, window, pane] = (await f.command('display-message', '-p', '-t', 'agent:',
    '#{session_id} #{window_id} #{pane_id}')).split(' ');
  const socketPath = await imageServer(t, f.root, [{ agent, pane: { session, window, pane } }], f.env);
  const client = new WebSocket(`ws+unix://${socketPath}:/terminal/${agent.id}?cols=70&rows=24`, { headers });
  t.after(() => client.terminate());
  const xterm = createRequire(import.meta.url)('@xterm/xterm') as typeof import('@xterm/xterm');
  const terminal = new xterm.Terminal();
  t.after(() => terminal.dispose());
  // xterm only needs the textarea's value for paste. Use its parser and paste handler without a DOM.
  Object.assign(Reflect.get(terminal, '_core'), { textarea: { value: '' } });
  terminal.onData(data => client.send(JSON.stringify({ type: 'input', data })));
  client.on('message', data => terminal.write(data.toString()));
  await until(() => terminal.modes.bracketedPasteMode, 'The agent did not enable bracketed paste in xterm.');

  const host = new EventTarget();
  const progress: string[] = [];
  let savedPath = '';
  // Bridge browser fetch to the fixture's Unix socket so no network listener is needed.
  t.mock.method(globalThis, 'fetch', async (path: string, options: RequestInit) => {
    const post = request({ socketPath, path, method: options.method,
      headers: { ...headers, 'Content-Type': (options.body as File).type } });
    const reply = responseTo(post);
    post.end(Buffer.from(await (options.body as File).arrayBuffer()));
    const { status, body } = await reply;
    savedPath = JSON.parse(body).paste;
    return new Response(body, { status });
  });
  page.installImagePaste(host as HTMLElement, () => ({ id: agent.id, socket: client as unknown as globalThis.WebSocket }),
    value => terminal.paste(value), message => progress.push(message));
  assert.equal(pasteEvent(host, [images[0]]), true);
  await until(async () => Boolean(savedPath && (await readFile(input, 'utf8')).includes('\x1b[201~')),
    'A bracketed paste did not reach the fake agent.');
  assert.equal(await readFile(input, 'utf8'), `\x1b[200~${savedPath}\x1b[201~`);
  assert.equal(progress.at(-1), '');
});
