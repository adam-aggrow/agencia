import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import type { TerminalInput } from '../shared/messages.ts';

// Wait two seconds between retries so a sleeping phone does not flood the server.
export const retryDelay = 2_000;

export function socketUrl(path: string) {
  return new URL(path, location.href.replace(/^http/, 'ws'));
}

export function makeTerminal(host: HTMLElement, keys: HTMLElement, ctrl: HTMLElement, banner: HTMLElement, phone: MediaQueryList) {
  const terminal = new Terminal({
    fontFamily: '"IBM Plex Mono", "DejaVu Sans Mono", monospace',
    // Match the mockup's terminal type at both widths.
    fontSize: phone.matches ? 12 : 13,
    // 1 is the font's own spacing, so lines and block graphics join up.
    lineHeight: 1,
    screenReaderMode: true,
    theme: {
      background: '#141517', foreground: '#D9DBDE', cursor: '#D9DBDE',
      cursorAccent: '#141517', brightBlack: '#9298A1', brightWhite: '#FFFFFF',
      red: '#FF9AA6', brightRed: '#FF9AA6', green: '#7FD39B', brightGreen: '#7FD39B',
      blue: '#9DBBFF', brightBlue: '#9DBBFF', yellow: '#F0A060', brightYellow: '#F0A060',
    },
  });
  const fit = new FitAddon();
  terminal.loadAddon(fit);
  terminal.open(host);

  let selected: string | undefined;
  let socket: WebSocket | undefined;
  let retry: number | undefined;
  let ctrlPressed = false;
  let scrolling = false;

  function setCtrl(pressed: boolean) {
    ctrlPressed = pressed;
    ctrl.setAttribute('aria-pressed', String(pressed));
  }

  function send(message: TerminalInput) {
    if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
  }

  function connect() {
    if (!selected) return;
    fit.fit();
    const query = new URLSearchParams({ cols: String(terminal.cols), rows: String(terminal.rows) });
    const client = new WebSocket(socketUrl(`/terminal/${selected}?${query}`));
    socket = client;
    let firstOutput = true;
    client.onopen = () => {
      if (socket === client) send({ type: 'resize', cols: terminal.cols, rows: terminal.rows });
    };
    client.onmessage = event => {
      if (socket !== client) return;
      if (firstOutput) {
        firstOutput = false;
        // A new tmux client paints the whole screen. Keep the old one until that paint arrives.
        terminal.write('\x1bc');
        banner.hidden = true;
      }
      terminal.write(event.data);
    };
    client.onclose = () => {
      if (socket !== client) return;
      banner.hidden = false;
      retry = window.setTimeout(connect, retryDelay);
    };
  }

  function select(id: string | undefined) {
    if (id === selected) return;
    selected = id;
    clearTimeout(retry);
    socket?.close();
    socket = undefined;
    banner.hidden = true;
    setCtrl(false);
    terminal.write('\x1bc');
    connect();
  }

  const keyCodes = new Map([['escape', '\x1b'], ['tab', '\t'], ['enter', '\r']]);

  function input(data: string) {
    if (ctrlPressed && !scrolling) {
      setCtrl(false);
      const code = data[0]?.toUpperCase().charCodeAt(0);
      // ASCII Ctrl+@ through Ctrl+_ clear the high bits. Ctrl+? sends DEL.
      if (code === 0x3f) data = '\x7f' + data.slice(1);
      else if (code >= 0x40 && code <= 0x5f) data = String.fromCharCode(code - 0x40) + data.slice(1);
      else if (code === 0x20) data = '\0' + data.slice(1);
    }
    send({ type: 'input', data });
  }

  terminal.onData(input);
  terminal.onResize(({ cols, rows }) => send({ type: 'resize', cols, rows }));
  keys.addEventListener('pointerdown', event => event.preventDefault());
  keys.addEventListener('click', event => {
    if (!(event.target instanceof HTMLButtonElement)) return;
    if (event.target === ctrl) setCtrl(!ctrlPressed);
    else {
      const key = event.target.dataset.key ?? '';
      const cursorPrefix = ctrlPressed ? '\x1b[1;5' : terminal.modes.applicationCursorKeysMode ? '\x1bO' : '\x1b[';
      const data = key === 'up' ? cursorPrefix + 'A' : key === 'down' ? cursorPrefix + 'B' : keyCodes.get(key);
      if (data) input(data);
    }
    terminal.focus();
  });

  let dragY: number | undefined;
  host.addEventListener('touchstart', event => {
    dragY = event.touches.length === 1 ? event.touches[0].clientY : undefined;
  }, { passive: true });
  host.addEventListener('touchmove', event => {
    if (dragY === undefined || event.touches.length !== 1 || !(event.target instanceof Element)) return;
    const { clientX, clientY } = event.touches[0];
    const deltaY = dragY - clientY;
    if (deltaY === 0) return;
    dragY = clientY;
    if (event.cancelable) event.preventDefault();
    scrolling = true;
    event.target.dispatchEvent(new WheelEvent('wheel', { clientX, clientY, deltaY, bubbles: true, cancelable: true }));
    scrolling = false;
  }, { passive: false });

  new ResizeObserver(() => fit.fit()).observe(host);
  phone.addEventListener('change', () => {
    terminal.options.fontSize = phone.matches ? 12 : 13;
    fit.fit();
  });
  void document.fonts.load('13px "IBM Plex Mono"').then(() => fit.fit());

  return { select, focus: () => terminal.focus() };
}
