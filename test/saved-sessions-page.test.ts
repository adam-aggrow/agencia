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
  attributes = new Map<string, string>();
  label = { textContent: '' };

  querySelector() { return this.label; }
  setAttribute(key: string, value: string) { this.attributes.set(key, value); }
  showModal() { this.open = true; }
  close() { this.open = false; }
  click() {
    if (!this.disabled && !this.hidden) this.dispatchEvent(new Event('click'));
  }
}

test('the header marks read, holds and releases sessions, reports errors, and confirms unload using midTask', async t => {
  const controls = new Map<string, Control>();
  function control(id: string) {
    if (!controls.has(id)) controls.set(id, new Control());
    return controls.get(id)!;
  }
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { querySelector: control } });
  t.after(() => Reflect.deleteProperty(globalThis, 'document'));
  const sent: string[] = [];
  const bodies: unknown[] = [];
  const requests: Array<(response: Response) => void> = [];
  t.mock.method(globalThis, 'fetch', (path: string, options: RequestInit) => {
    assert.equal(options.method, 'POST');
    bodies.push(options.body && JSON.parse(String(options.body)));
    sent.push(path);
    return new Promise(resolve => requests.push(resolve));
  });

  let focused = 0;
  let agent: Agent = { id: '42-8', tool: 'Claude Code', name: 'Session', detail: 'Task',
    status: 'needs', statusSince: 10_000, midTask: false, group: 'sessions', live: true, unloaded: false, background: false };
  const draw = () => sessions.show(agent.id, agent, false);
  const sessions = makeSavedSessions(draw, () => {}, () => () => {}, () => focused++);
  const read = control('#read');
  const hold = control('#hold-session');
  const unload = control('#unload');
  const ask = control('#ask');
  agent = { ...agent, status: 'waiting', waitingOn: 'build' };
  draw();
  assert.equal(read.hidden, false);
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

  assert.equal(hold.label.textContent, 'Hold');
  assert.equal(hold.attributes.get('aria-pressed'), 'false');
  hold.click();
  assert.equal(hold.disabled, true);
  assert.equal(focused, 2);
  assert.equal(sent.at(-1), '/sessions/42-8/hold');
  assert.deepEqual(bodies.at(-1), { hold: true });
  requests.shift()!(new Response(null, { status: 204 }));
  agent = { ...agent, group: 'hold', status: 'hold', midTask: true };
  await setImmediate();
  draw();
  assert.equal(hold.attributes.get('aria-label'), 'Take off hold');
  assert.equal(hold.attributes.get('aria-pressed'), 'true');
  assert.equal(read.hidden, true);
  unload.click();
  assert.equal(ask.open, true);
  assert.match(control('#ask-detail').textContent, /^It’s in the middle/);
  control('#cancel-unload').click();

  agent = { ...agent, group: 'sessions', status: 'running', midTask: undefined };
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
  agent = { ...agent, status: 'hold', group: 'hold', live: false, unloaded: true };
  sessions.updated([agent]);
  draw();
  assert.equal(unload.hidden, true);
  assert.equal(control('#saved-choices').hidden, false);
  hold.click();
  assert.deepEqual(bodies.at(-1), { hold: false });
  requests.shift()!(new Response('Could not save hold.', { status: 500 }));
  await setImmediate();
  assert.equal(hold.disabled, false);
  assert.equal(control('#unload-error').textContent, 'Could not save hold.');

  agent = { ...agent, status: 'done', group: 'other', unloaded: false };
  draw();
  assert.equal(read.hidden, false);
  assert.equal(unload.hidden, true);
  assert.equal(hold.hidden, true);
  read.click();
  requests.shift()!(new Response(null, { status: 204 }));
  await setImmediate();
  assert.equal(focused, 4);
});
