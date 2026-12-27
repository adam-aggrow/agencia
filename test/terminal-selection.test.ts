import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { installSelection } from '../src/web/terminal-selection.ts';

class TestMouseEvent extends Event {
  button: number;
  buttons: number;
  clientX: number;
  clientY: number;
  detail: number;
  shiftKey: boolean;

  constructor(type: string, options: MouseEventInit = {}) {
    super(type, { cancelable: true, bubbles: true });
    this.button = options.button ?? 0;
    this.buttons = options.buttons ?? 0;
    this.clientX = options.clientX ?? 0;
    this.clientY = options.clientY ?? 0;
    this.detail = options.detail ?? 1;
    this.shiftKey = options.shiftKey ?? false;
  }
}

function fixture(t: TestContext, { mac = false, mouse = true, hook = 'used' } = {}) {
  Object.defineProperty(globalThis, 'MouseEvent', { value: TestMouseEvent, configurable: true });
  t.after(() => { Reflect.deleteProperty(globalThis, 'MouseEvent'); });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const input: string[] = [];
  const textarea = { value: '', select() {} };
  const element = Object.assign(new EventTarget(), { contains: () => false });
  const document = Object.assign(new EventTarget(), { execCommand: () => copy() !== undefined });
  let highlighted: string | undefined;
  let text = 'hello world';
  let dragging = false;
  let agentPress = false;
  let onKey: (event: { key: string; domEvent: KeyboardEvent }) => void = () => {};
  let copied: string | undefined;
  const service = { shouldForceSelection: (event: MouseEvent) => !mac && event.shiftKey };
  const terminal = {
    _core: hook === 'missing' ? undefined : { _selectionService: service },
    element: Object.assign(element, { ownerDocument: document }) as unknown as HTMLElement,
    textarea: textarea as HTMLTextAreaElement,
    modes: { mouseTrackingMode: mouse ? 'drag' as const : 'none' as const },
    options: {}, onKey: (listener: typeof onKey) => { onKey = listener; return { dispose() {} }; },
    hasSelection: () => highlighted !== undefined,
    getSelection: () => highlighted ?? '',
    clearSelection: () => { highlighted = undefined; },
  };

  // Stand in for xterm's word/line highlighting and its native copy handler.
  element.addEventListener('copy', raw => {
    const event = raw as ClipboardEvent;
    if (highlighted === undefined) return;
    event.clipboardData!.setData('text/plain', highlighted);
    event.preventDefault();
  });
  const selection = installSelection(terminal, mac);
  element.addEventListener('mousedown', raw => {
    const event = raw as MouseEvent;
    if (mouse && (hook === 'unused' || !service.shouldForceSelection(event))) {
      input.push('press');
      agentPress = true;
      return;
    }
    dragging = true;
    if (event.detail === 2) highlighted = text.split(' ')[0];
    if (event.detail === 3) highlighted = text;
  });
  document.addEventListener('mousemove', () => {
    if (agentPress) input.push('move');
    if (dragging) highlighted = text.split(' ')[0];
  });
  const released = () => {
    if (agentPress) input.push('release');
    agentPress = dragging = false;
  };
  element.addEventListener('mouseup', released);
  document.addEventListener('mouseup', released);
  element.addEventListener('wheel', () => input.push('wheel'));

  const down = (detail = 1, shiftKey = false) =>
    element.dispatchEvent(new TestMouseEvent('mousedown', { detail, buttons: 1, clientX: 1, shiftKey }));
  const up = (detail = 1, clientX = 1) => document.dispatchEvent(new TestMouseEvent('mouseup', { detail, clientX }));
  function click(detail = 1) { down(detail); up(detail); }
  function drag(shift = false) {
    down(1, shift);
    document.dispatchEvent(new TestMouseEvent('mousemove', { clientX: 20, buttons: 1, shiftKey: shift }));
    up(1, 20);
  }
  function copy() {
    copied = undefined;
    const clipboardData = { setData: (type: string, value: string) => {
      assert.equal(type, 'text/plain');
      copied = value;
    } };
    element.dispatchEvent(Object.assign(new Event('copy', { cancelable: true }), { clipboardData }));
    return copied;
  }
  function key(key: string, modifiers: Partial<KeyboardEvent> = {}) {
    const event = { type: 'keydown', key, preventDefault() {}, ...modifiers } as KeyboardEvent;
    if (!selection.allowKey(event)) return false;
    if (key === 'c' && event.ctrlKey && !event.shiftKey && !event.metaKey) {
      onKey({ key, domEvent: event });
      input.push('\x03');
    } else if (!event.ctrlKey && !event.metaKey) {
      onKey({ key, domEvent: event });
      input.push(key);
    }
    return true;
  }
  return { element, document, selection, terminal, input, textarea, click, drag, key, copy,
    clipboard: () => copied, redraw: (value: string) => { text = highlighted = value; } };
}

test('a drag, double click and triple click select locally while a single click and the wheel reach the agent', t => {
  const f = fixture(t);
  f.drag();
  assert.equal(f.terminal.getSelection(), 'hello');
  assert.equal(f.textarea.value, 'hello');
  f.drag(true);
  assert.equal(f.terminal.getSelection(), 'hello');
  f.click();
  f.click(2);
  assert.equal(f.terminal.getSelection(), 'hello');
  f.click(3);
  assert.equal(f.terminal.getSelection(), 'hello world');
  t.mock.timers.tick(1_000);
  assert.deepEqual(f.input, []);
  f.click();
  t.mock.timers.tick(1_000);
  assert.deepEqual(f.input, ['press', 'release']);
  f.element.dispatchEvent(new Event('wheel'));
  assert.deepEqual(f.input, ['press', 'release', 'wheel']);
  f.click();
  f.selection.reset();
  t.mock.timers.tick(1_000);
  assert.deepEqual(f.input, ['press', 'release', 'wheel']);
});

test('Shift drag works with mouse tracking off and the selection hook can be absent', async t => {
  await t.test('mouse tracking off', t => {
    const f = fixture(t, { mac: true, mouse: false });
    f.drag(true);
    assert.equal(f.copy(), 'hello');
    assert.deepEqual(f.input, []);
  });
  await t.test('missing hook', t => {
    const f = fixture(t, { hook: 'missing' });
    f.drag();
    assert.deepEqual(f.input, ['press', 'move', 'release']);
  });
  await t.test('xterm stops calling the hook', t => {
    const f = fixture(t, { hook: 'unused' });
    f.click();
    t.mock.timers.tick(1_000);
    f.drag();
    assert.deepEqual(f.input, ['press', 'release', 'press', 'move', 'release']);
  });
});

test('copy and interrupt use the highlight and the platform shortcuts', async t => {
  await t.test('away from a Mac', t => {
    const f = fixture(t);
    assert.equal(f.key('c', { ctrlKey: true }), true);
    assert.deepEqual(f.input, ['\x03']);
    assert.equal(f.key('c', { metaKey: true }), true);
    f.drag();
    assert.equal(f.key('c', { metaKey: true }), true);
    assert.equal(f.terminal.getSelection(), 'hello');
    assert.equal(f.key('C', { ctrlKey: true, shiftKey: true }), false);
    assert.equal(f.clipboard(), 'hello');
    assert.equal(f.key('c', { ctrlKey: true }), false);
    assert.equal(f.copy(), 'hello');
    assert.equal(f.terminal.hasSelection(), false);
    assert.equal(f.key('c', { ctrlKey: true }), true);
    assert.deepEqual(f.input, ['\x03', '\x03']);
  });
  await t.test('on a Mac', t => {
    const f = fixture(t, { mac: true });
    assert.equal(f.key('c', { metaKey: true }), false);
    assert.equal(f.copy(), undefined);
    assert.equal(f.key('c', { ctrlKey: true }), true);
    f.drag();
    assert.equal(f.key('c', { metaKey: true }), false);
    assert.equal(f.copy(), 'hello');
    assert.equal(f.terminal.getSelection(), 'hello');
    assert.equal(f.key('c', { ctrlKey: true }), true);
    assert.equal(f.terminal.hasSelection(), false);
    assert.deepEqual(f.input, ['\x03', '\x03']);
  });
});

test('copy uses the text at mouseup, and typing, clicking elsewhere or switching clears it', t => {
  const f = fixture(t);
  f.drag();
  f.redraw('different text');
  assert.equal(f.copy(), 'hello');
  assert.equal(f.key('x'), true);
  assert.equal(f.copy(), undefined);
  assert.equal(f.key('c', { ctrlKey: true }), true);

  f.drag();
  f.document.dispatchEvent(Object.assign(new Event('pointerdown'), { pointerType: 'mouse' }));
  assert.equal(f.copy(), undefined);
  assert.equal(f.key('c', { ctrlKey: true }), true);

  f.drag();
  f.selection.reset();
  assert.equal(f.copy(), undefined);
  assert.equal(f.key('c', { ctrlKey: true }), true);
  assert.deepEqual(f.input, ['x', '\x03', '\x03', '\x03']);
});
