import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { imageExtensions, pasteInterval, type SavedImage, type TerminalInput } from '../shared/messages.ts';
import { installLinks } from './terminal-links.ts';
import { installSelection } from './terminal-selection.ts';

// Wait two seconds between retries so a sleeping phone does not flood the server.
export const retryDelay = 2_000;

export function socketUrl(path: string) {
  return new URL(path, location.href.replace(/^http/, 'ws'));
}

export function browserPaste(event: KeyboardEvent, mac: boolean) {
  return !mac && event.ctrlKey && !event.altKey && !event.metaKey && event.key.toLowerCase() === 'v';
}

function clipboardImages(clipboard: DataTransfer) {
  const files = Array.from(clipboard.files);
  if (!files.length) return;
  const text = clipboard.getData('text/plain').replace(/\r\n?/g, '\n');
  const names = files.map(file => file.name).sort();
  const lines = text.replace(/\n+$/, '').split('\n').sort();
  if (text && (lines.length !== names.length || names.some((name, index) => lines[index] !== name))) return;
  return files.filter(file => Object.hasOwn(imageExtensions, file.type));
}

export function installImagePaste(
  host: HTMLElement,
  connection: () => { id: string; socket: WebSocket } | undefined,
  paste: (text: string) => void,
  show: (message: string) => void,
) {
  const interrupted = 'The image wasn’t pasted because the terminal changed or disconnected.';
  let active: AbortController | undefined;
  let queue: File[] = [];
  let lastPaste: { socket: WebSocket; time: number } | undefined;

  function clear() {
    if (!active) return false;
    active.abort();
    active = undefined;
    queue = [];
    show(interrupted);
    return true;
  }

  async function upload(id: string, socket: WebSocket) {
    const upload = new AbortController();
    active = upload;
    show('Pasting image…');
    try {
      for (let file; (file = queue.shift());) {
        const response = await fetch(`/sessions/${id}/images`, {
          method: 'POST', headers: { 'Content-Type': file.type }, body: file, signal: upload.signal,
        });
        if (!response.ok) {
          const message = await response.text();
          if (active === upload) show(message || 'The image wasn’t pasted. Try again.');
          return;
        }
        const image: SavedImage = await response.json();
        while (active === upload && lastPaste?.socket === socket) {
          const delay = pasteInterval - (performance.now() - lastPaste.time);
          if (delay <= 0) break;
          await new Promise(resolve => setTimeout(resolve, Math.ceil(delay)));
        }
        if (active !== upload) return;
        if (connection()?.socket !== socket) {
          show(interrupted);
          return;
        }
        paste(image.paste);
        lastPaste = { socket, time: performance.now() };
      }
      show('');
    } catch {
      if (active === upload) show(connection()?.socket === socket ? 'The image wasn’t pasted. Try again.' : interrupted);
    } finally {
      if (active === upload) {
        active = undefined;
        queue = [];
      }
    }
  }

  host.addEventListener('paste', event => {
    if (!active) show('');
    const files = event.clipboardData && clipboardImages(event.clipboardData);
    if (!files) return;
    event.preventDefault();
    event.stopPropagation();
    if (!files.length) {
      show('Only PNG, JPEG, GIF and WebP images can be pasted.');
      return;
    }
    const client = connection();
    if (!client) {
      show(interrupted);
      return;
    }
    queue.push(...files);
    if (!active) void upload(client.id, client.socket);
  }, { capture: true });

  return { disconnected: clear, sessionChanged: () => { if (!clear()) show(''); } };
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
      selectionBackground: '#425781', selectionInactiveBackground: '#425781', selectionForeground: '#F4F7FF',
      red: '#FF9AA6', brightRed: '#FF9AA6', green: '#7FD39B', brightGreen: '#7FD39B',
      blue: '#9DBBFF', brightBlue: '#9DBBFF', yellow: '#F0A060', brightYellow: '#F0A060',
    },
  });
  const fit = new FitAddon();
  terminal.loadAddon(fit);
  terminal.open(host);
  const mac = /Mac/.test(navigator.platform);
  const links = installLinks(terminal, (event, open) => selection.activateLink(event, open));
  const selection = installSelection(terminal, mac, links.preparePress);
  terminal.attachCustomKeyEventHandler(event => selection.allowKey(event) && !browserPaste(event, mac));
  host.addEventListener('compositionstart', selection.clear, { capture: true });
  host.addEventListener('paste', selection.clear, { capture: true });

  let selected: string | undefined;
  let socket: WebSocket | undefined;
  let retry: number | undefined;
  let ctrlPressed = false;
  let scrolling = false;
  let disconnected = false;
  let pasteMessage = '';

  function showMessage() {
    const message = pasteMessage || (disconnected ? 'Connection lost. Trying again…' : '');
    if (banner.textContent !== message) banner.textContent = message;
  }

  const images = installImagePaste(host, () => selected && socket?.readyState === WebSocket.OPEN
    ? { id: selected, socket } : undefined, text => {
    setCtrl(false);
    terminal.paste(text);
  }, message => {
    pasteMessage = message;
    showMessage();
  });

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
        disconnected = false;
        showMessage();
      }
      terminal.write(event.data);
    };
    client.onclose = () => {
      if (socket !== client) return;
      disconnected = true;
      images.disconnected();
      showMessage();
      retry = window.setTimeout(connect, retryDelay);
    };
  }

  function select(id: string | undefined) {
    if (id === selected) return;
    selection.reset();
    links.hide();
    selected = id;
    clearTimeout(retry);
    socket?.close();
    socket = undefined;
    disconnected = false;
    images.sessionChanged();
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
