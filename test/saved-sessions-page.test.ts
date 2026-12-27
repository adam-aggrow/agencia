import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import type { Agent } from '../src/shared/messages.ts';
import { makeSavedSessions } from '../src/web/saved-sessions.ts';

class Control extends EventTarget {
  hidden = false;
  disabled = false;
  open = false;
  textContent = '';

  showModal() { this.open = true; }
  close() { this.open = false; }
  click() {
    if (!this.disabled && !this.hidden) this.dispatchEvent(new Event('click'));
  }
}

test('the header marks read, reports errors, and confirms unload using midTask', async t => {
  const controls = new Map<string, Control>();
  function control(id: string) {
    if (!controls.has(id)) controls.set(id, new Control());
    return controls.get(id)!;
  }
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { querySelector: control } });
  t.after(() => Reflect.deleteProperty(globalThis, 'document'));
  const sent: string[] = [];
  const requests: Array<(response: Response) => void> = [];
  t.mock.method(globalThis, 'fetch', (path: string, options: RequestInit) => {
    assert.deepEqual(options, { method: 'POST' });
    sent.push(path);
    return new Promise(resolve => requests.push(resolve));
  });

  let focused = 0;
  let agent: Agent = { id: '42-8', tool: 'Claude Code', name: 'Session', detail: 'Task',
    status: 'needs', statusSince: 10_000, midTask: false, group: 'sessions', live: true };
  const draw = () => sessions.show(agent.id, agent, false);
  const sessions = makeSavedSessions(draw, () => {}, () => () => {}, () => focused++);
  const read = control('#read');
  const unload = control('#unload');
  const ask = control('#ask');
  draw();
  assert.deepEqual(sent, [], 'Showing a session does not mark it as read.');

  read.click();
  assert.equal(focused, 1);
  assert.equal(read.disabled, true);
  read.click();
  assert.deepEqual(sent, ['/sessions/42-8/read']);
  requests.shift()!(new Response('Failed to save.', { status: 500 }));
  await setImmediate();
  assert.equal(read.disabled, false);
  assert.equal(control('#unload-error').textContent, 'Failed to save.');

  agent = { ...agent, status: 'idle', midTask: true };
  draw();
  assert.equal(read.hidden, true);
  unload.click();
  assert.equal(ask.open, true);
  assert.match(control('#ask-detail').textContent, /^It’s in the middle/);
  control('#cancel-unload').click();

  agent = { ...agent, status: 'running', midTask: undefined };
  draw();
  unload.click();
  assert.equal(ask.open, true);
  assert.match(control('#ask-detail').textContent, /^It may be in the middle/);
  control('#cancel-unload').click();

  agent = { ...agent, status: 'needs', midTask: false };
  draw();
  unload.click();
  assert.equal(ask.open, false);
  assert.equal(sent.at(-1), '/sessions/42-8/unload');
  requests.shift()!(new Response(null, { status: 204 }));
  await setImmediate();
  agent = { ...agent, status: 'unloaded', live: false };
  sessions.updated([agent]);
  draw();

  agent = { ...agent, status: 'done', group: 'other', live: false };
  draw();
  assert.equal(read.hidden, false);
  assert.equal(unload.hidden, true);
  read.click();
  requests.shift()!(new Response(null, { status: 204 }));
  await setImmediate();
  assert.equal(focused, 2);
});
