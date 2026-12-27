import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import { makeNewSession } from '../src/web/new-session.ts';

class Element extends EventTarget {
  children: Element[] = [];
  textContent = '';
  value = '';

  append(...children: Element[]) { this.children.push(...children); }
  replaceChildren(...children: Element[]) { this.children = children; }
}

test('the New session page announces empty results and settings errors in the folder list', async t => {
  const controls = new Map<string, Element>();
  function control(selector: string) {
    if (!controls.has(selector)) controls.set(selector, new Element());
    return controls.get(selector)!;
  }
  const form = Object.assign(new Element(), { querySelector: control });
  Object.defineProperty(globalThis, 'document', { configurable: true, value: {
    querySelector: () => form,
    createElement: () => new Element(),
    createDocumentFragment: () => new Element(),
  } });
  t.after(() => Reflect.deleteProperty(globalThis, 'document'));
  const find = control('#find');
  const message = control('#folder-message');
  let response = Response.json([]);
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    assert.equal(url, `/folders?${new URLSearchParams({ find: find.value })}`);
    return response;
  });
  async function filter(value: string, result: Response) {
    response = result;
    find.value = value;
    find.dispatchEvent(new Event('input'));
    await setImmediate();
  }

  const html = await readFile(new URL('../src/web/index.html', import.meta.url), 'utf8');
  assert.match(html, /id="folder-message" role="alert"/);
  makeNewSession({ matches: true } as MediaQueryList, () => {})(true);
  await setImmediate();
  assert.equal(message.textContent, 'Type a path to choose a folder.');
  await filter('search', Response.json([]));
  assert.equal(message.textContent, 'No folder matches.');

  const file = '/tmp/config/agencia/config.json';
  for (const error of [
    `Could not read ${file}.`,
    `${file} is not valid JSON.`,
    `In ${file}, folders must be a list of full paths, ~, or paths starting with ~/.`,
  ]) {
    await filter('', new Response(error, { status: 500 }));
    assert.equal(message.textContent, error);
    assert.equal(control('#start-error').textContent, '');

    await filter('~/Pro', Response.json([{ heading: '~', folders: [{ name: 'Projects', path: '/tmp/home/Projects' }] }]));
    assert.equal(message.textContent, '');
    const [heading, radio] = control('#folders').children[0].children;
    assert.equal(heading.textContent, '~');
    assert.equal(radio.children[0].value, '/tmp/home/Projects');
  }
});
