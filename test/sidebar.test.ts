import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { makeSidebar, restoreSidebar } from '../src/web/sidebar.ts';

function page(t: TestContext, storage: () => Pick<Storage, 'getItem' | 'setItem'>) {
  let focused = '';
  class Control extends EventTarget {
    readonly name: string;
    attributes = new Map<string, string>();
    hidden = true;
    textContent = '';

    constructor(name: string) {
      super();
      this.name = name;
    }
    focus() { focused = this.name; }
    click() { this.dispatchEvent(new Event('click')); }
    getAttribute(name: string) { return this.attributes.get(name) ?? null; }
    setAttribute(name: string, value: string) { this.attributes.set(name, value); }
    hasAttribute(name: string) { return this.attributes.has(name); }
    toggleAttribute(name: string, on: boolean) {
      if (on) this.setAttribute(name, '');
      else this.attributes.delete(name);
    }
  }

  const root = new Control('root');
  const hide = new Control('hide');
  const count = new Control('count');
  const show = Object.assign(new Control('show'), { querySelector: () => count });
  const controls = { '#hide-sidebar': hide, '#show-sidebar': show };
  const phone = { matches: false };
  const document = { documentElement: root, querySelector: (selector: keyof typeof controls) => controls[selector] };
  for (const [name, descriptor] of Object.entries({ document: { value: document }, localStorage: { get: storage } })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { ...descriptor, configurable: true });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, name, previous);
      else Reflect.deleteProperty(globalThis, name);
    });
  }

  return {
    sidebar: makeSidebar(phone), phone, hide, show, count,
    hidden: () => root.hasAttribute('data-sidebar-hidden'),
    focused: () => focused,
    reload: () => { root.attributes.clear(); restoreSidebar(); },
  };
}

test('the sidebar saves its choice, hands off focus, and labels the needs count', t => {
  const saved = new Map<string, string>();
  const view = page(t, () => ({ getItem: key => saved.get(key) ?? null, setItem: (key, value) => saved.set(key, value) }));
  restoreSidebar();
  assert.equal(view.hidden(), false);

  view.hide.click();
  assert.equal(view.hidden(), true);
  assert.equal(view.focused(), 'show');
  view.reload();
  assert.equal(view.hidden(), true);
  view.phone.matches = true;
  assert.equal(view.sidebar.focusShow(), false);
  assert.equal(view.hidden(), true);
  view.phone.matches = false;
  assert.equal(view.sidebar.focusShow(), true);

  for (const [needs, label] of [[2, 'Show sidebar, 2 need you'], [1, 'Show sidebar, 1 needs you'], [0, 'Show sidebar']] as const) {
    view.sidebar.setNeedsCount(needs);
    assert.equal(view.show.getAttribute('aria-label'), label);
    assert.equal(view.count.textContent, needs ? String(needs) : '');
    assert.equal(view.count.hidden, needs === 0);
  }

  view.show.click();
  assert.equal(view.hidden(), false);
  assert.equal(view.focused(), 'hide');
  view.reload();
  assert.equal(view.hidden(), false);
});

test('the sidebar can be toggled when storage is unavailable', t => {
  const view = page(t, () => { throw new Error('Storage unavailable'); });
  restoreSidebar();
  assert.equal(view.hidden(), false);
  view.hide.click();
  assert.equal(view.hidden(), true);
  assert.equal(view.focused(), 'show');
  view.show.click();
  assert.equal(view.hidden(), false);
  assert.equal(view.focused(), 'hide');
});
