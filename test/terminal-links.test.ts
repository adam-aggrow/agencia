import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test, type TestContext } from 'node:test';
import type { ILink, ILinkProvider } from '@xterm/xterm';
import { installLinks } from '../src/web/terminal-links.ts';
import { installSelection } from '../src/web/terminal-selection.ts';

const { Terminal } = createRequire(import.meta.url)('@xterm/xterm') as typeof import('@xterm/xterm');
const labelled = (label: string, address: string) => `\x1b]8;;${address}\x1b\\${label}\x1b]8;;\x1b\\`;

class TestMouseEvent extends Event {
  button: number;
  buttons: number;
  clientX: number;
  clientY: number;
  detail: number;

  constructor(type: string, options: MouseEventInit = {}) {
    super(type, { cancelable: true, bubbles: options.bubbles });
    this.button = options.button ?? 0;
    this.buttons = options.buttons ?? 0;
    this.clientX = options.clientX ?? 0;
    this.clientY = options.clientY ?? 0;
    this.detail = options.detail ?? 0;
  }
}

function fixture(t: TestContext, cols = 96) {
  const terminal = new Terminal({ cols, rows: 8 });
  t.after(() => terminal.dispose());
  Object.defineProperty(globalThis, 'MouseEvent', { value: TestMouseEvent, configurable: true });
  t.after(() => { Reflect.deleteProperty(globalThis, 'MouseEvent'); });
  const opened: string[][] = [];
  const input: string[] = [];
  const tooltip = { hidden: true, textContent: '', style: {}, offsetWidth: 20, offsetHeight: 10, setAttribute() {} };
  const document = Object.assign(new EventTarget(), {
    defaultView: { innerWidth: 120, innerHeight: 90, open: (...args: string[]) => opened.push(args) },
    createElement: () => tooltip, body: { append() {} },
  });
  const classes = new Set<string>();
  const capture = new EventTarget();
  const bubble = new EventTarget();
  const element = Object.assign(new EventTarget(), {
    ownerDocument: document, querySelector: () => screen,
    contains: (node: unknown) => node === element || node === screen, classList: { contains: () => false },
    addEventListener(type: string, listener: EventListener, options?: { capture?: boolean }) {
      (options?.capture ? capture : bubble).addEventListener(type, listener);
    },
  });
  const inner = new EventTarget();
  // xterm keeps links on the screen inside its element. Node has no DOM tree, so pass events through both.
  const screen = Object.assign(new EventTarget(), {
    getBoundingClientRect: () => ({ left: 0, right: cols, top: 0, bottom: 80, height: 80 }),
    classList: { contains: classes.has.bind(classes) },
    addEventListener: inner.addEventListener.bind(inner),
    dispatchEvent(event: Event) {
      let stopped = false;
      Object.defineProperty(event, 'target', { value: screen, configurable: true });
      event.stopImmediatePropagation = () => { stopped = true; };
      for (const stage of event.bubbles ? [capture, inner, bubble] : [capture, inner]) if (!stopped) stage.dispatchEvent(event);
      return !event.defaultPrevented;
    },
  });
  const service = {
    shouldForceSelection: (_event: MouseEvent) => false, hasSelection: false, selectionText: '',
    clearSelection() { this.hasSelection = false; this.selectionText = ''; },
  };
  const core = Reflect.get(terminal, '_core');
  Object.assign(core, { element, textarea: { value: '', select() {} }, _selectionService: service });
  // Use xterm's actual OSC 8 parser and link provider alongside the page's plain provider.
  const providers: ILinkProvider[] = Reflect.get(core, '_linkProviderService').linkProviders;
  const links = installLinks(terminal, (event, open) => selection.activateLink(event, open));
  const selection = installSelection(terminal, false, links.preparePress);

  function linksOn(y: number) {
    const result: ILink[] = [];
    for (const provider of providers) provider.provideLinks(y, links => result.push(...links ?? []));
    return result;
  }

  let current: ILink | undefined;
  let pressed: ILink | undefined;
  let dragging = false;
  let agentPress = false;
  // Relay the DOM events in the same order as xterm's Linkifier and its selection and mouse listeners.
  screen.addEventListener('mousemove', raw => {
    const event = raw as MouseEvent;
    const x = Math.floor(event.clientX) + 1;
    const y = Math.floor(event.clientY / 10) + 1;
    current?.leave?.(event, current.text);
    current = linksOn(y).find(({ range }) => (range.start.y < y || range.start.x <= x)
      && (range.end.y > y || x <= range.end.x));
    if (current) {
      classes.add('xterm-cursor-pointer');
      current.hover?.(event, current.text);
    } else classes.delete('xterm-cursor-pointer');
  });
  function highlight() {
    service.hasSelection = true;
    service.selectionText = 'label';
  }
  screen.addEventListener('mousedown', () => { pressed = current; });
  element.addEventListener('mousedown', raw => {
    const event = raw as MouseEvent;
    if (terminal.modes.mouseTrackingMode !== 'none' && !service.shouldForceSelection(event)) {
      input.push('press');
      agentPress = true;
    } else {
      dragging = true;
      if (event.detail === 2) highlight();
    }
  });
  document.addEventListener('mousemove', () => { if (dragging) highlight(); });
  screen.addEventListener('mouseup', event => {
    if (current && current === pressed) current.activate(event as MouseEvent, current.text);
  });
  element.addEventListener('mouseup', () => {
    if (agentPress) input.push('release');
    agentPress = dragging = false;
  });

  function click(x: number, y: number, { detail = 1, move = x, pointerType = 'mouse' } = {}) {
    const target = { clientX: x, clientY: y, detail };
    const pointer = Object.assign(new Event('pointerdown'), { pointerType });
    Object.defineProperty(pointer, 'target', { value: screen });
    document.dispatchEvent(pointer);
    screen.dispatchEvent(new MouseEvent('mousedown', { ...target, bubbles: true, buttons: 1 }));
    if (move !== x) document.dispatchEvent(new MouseEvent('mousemove', { ...target, clientX: move, buttons: 1 }));
    const release = new MouseEvent('mouseup', { ...target, bubbles: true, clientX: move });
    document.dispatchEvent(release);
    screen.dispatchEvent(release);
  }

  return { terminal, tooltip, opened, input, linksOn, click,
    write: (text: string) => new Promise<void>(resolve => terminal.write(text, resolve)) };
}

test('xterm exposes labelled and plain web links on the same row, trimming only surrounding punctuation', async t => {
  const f = fixture(t);
  const address = 'https://example.test/?title=<b>';
  const plain = 'http://example.test/a(b)[c]';
  await f.write(`界 ${labelled('label', address)} ("${plain}").\r\n`
    + `${labelled('file', 'file:///tmp/local')} ${labelled('script', 'javascript:alert(1)')} `
    + 'ftp://example.test file:///tmp/local https://[invalid]');
  assert.deepEqual(f.linksOn(1).map(link => link.text), [address, plain]);
  assert.deepEqual(f.linksOn(2), []);
  assert.deepEqual(f.linksOn(1)[1].range.start, { x: 12, y: 1 });

  t.mock.timers.enable({ apis: ['setTimeout'] });
  f.click(4, 5);
  assert.equal(f.tooltip.textContent, address);
  assert.equal(Reflect.get(f.tooltip.style, 'top'), '10px');
  assert.deepEqual(f.opened, []);
  t.mock.timers.tick(500);
  f.click(12, 5, { pointerType: 'touch' });
  t.mock.timers.tick(500);
  assert.deepEqual(f.opened, [
    [new URL(address).href, '_blank', 'noopener,noreferrer'],
    [plain, '_blank', 'noopener,noreferrer'],
  ]);
});

test('plain URLs span tmux-style rows without wrap markers, and stop at prose after an exact fit', async t => {
  const cols = 20;
  const f = fixture(t, cols);
  const two = 'https://example.test/abc';
  const three = 'https://example.test/a/0123456789/abcdefghijk/path';
  const exact = 'https://example.test';
  const rows = (address: string) => address.match(new RegExp(`.{1,${cols}}`, 'g'))!.join('\r\n');
  await f.write([rows(two), rows(three), rows(exact), 'ordinary text'].join('\r\n'));
  const addresses = [two, two, three, three, three, exact];
  for (const [index, address] of addresses.entries()) {
    const y = index + 1;
    assert.equal(f.terminal.buffer.active.getLine(index)?.isWrapped, false);
    assert.deepEqual(f.linksOn(y).map(link => link.text), [address]);
  }
  assert.deepEqual(f.linksOn(7), []);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const [index] of addresses.entries()) {
    f.click(1, index * 10 + 5);
    t.mock.timers.tick(500);
  }
  assert.deepEqual(f.opened.map(([url]) => url), addresses.map(address => new URL(address).href));
});

test('opening a link consumes the delayed click, while clicks beside it and selection keep working', async t => {
  const f = fixture(t);
  const address = 'https://example.test/page';
  await f.write(`\x1b[?1002h${labelled('label', address)} next`);
  assert.equal(f.terminal.modes.mouseTrackingMode, 'drag');
  t.mock.timers.enable({ apis: ['setTimeout'] });

  f.click(1, 5);
  t.mock.timers.tick(500);
  assert.deepEqual(f.opened, [[address, '_blank', 'noopener,noreferrer']]);
  assert.deepEqual(f.input, []);
  f.click(1, 5, { pointerType: 'touch' });
  t.mock.timers.tick(500);
  assert.equal(f.opened.length, 2);
  assert.deepEqual(f.input, []);

  f.click(8, 5);
  assert.deepEqual(f.input, []);
  t.mock.timers.tick(500);
  assert.deepEqual(f.input, ['press', 'release']);

  f.click(1, 5, { move: 3 });
  assert.equal(f.terminal.getSelection(), 'label');
  f.click(1, 5);
  f.click(1, 5, { detail: 2 });
  assert.equal(f.terminal.getSelection(), 'label');
  t.mock.timers.tick(500);
  assert.deepEqual(f.input, ['press', 'release']);
  assert.equal(f.opened.length, 2);
});
