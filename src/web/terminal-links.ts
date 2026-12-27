import type { IBuffer, IBufferLine, ILink, ILinkHandler, Terminal } from '@xterm/xterm';

function webAddress(text: string) {
  try {
    const url = new URL(text);
    if (url.protocol === 'http:' || url.protocol === 'https:') return url;
  } catch {
    // A terminal can display incomplete or malformed addresses.
  }
}

const closing = new Map([
  [')', '('], [']', '['], ['}', '{'], ['>', '<'],
  ['”', '“'], ['’', '‘'], ['"', '"'], ["'", "'"], ['`', '`'],
]);
const opening = new Set(closing.values());

function trimAddress(text: string) {
  const unpaired = new Set<number>();
  const depth = new Map<string, number>();
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    const opener = closing.get(char);
    const count = opener ? depth.get(opener) : undefined;
    if (opener && count) {
      depth.set(opener, count - 1);
    } else {
      if (opener) unpaired.add(index);
      if (opening.has(char)) depth.set(char, (depth.get(char) ?? 0) + 1);
    }
  }
  let end = text.length;
  while (end && (unpaired.has(end - 1) || /[.,;:!?…]/.test(text[end - 1]))) end--;
  return text.slice(0, end);
}

function continues(previous: string, next: string, wrapped: boolean) {
  if (!/\S$/.test(previous) || !/^\S/.test(next) || /^[a-z][\w+.-]*:\/\//i.test(next)) return false;
  // tmux can repaint a wrapped URL as separate rows. With no wrap marker, a
  // new line starting with a word followed by more prose is ambiguous.
  return wrapped || !/^[\p{L}\p{N}]+\s+\S/u.test(next);
}

function columnAt(line: IBufferLine, offset: number, end: boolean) {
  for (let column = 0; column < line.length; column++) {
    const cell = line.getCell(column)!;
    const width = cell.getWidth();
    if (!width) continue;
    offset -= cell.getChars().length || 1; // An empty cell translates to a single space.
    if (offset < 0) return column + (end ? width : 1); // xterm link columns are one-based and inclusive.
  }
  return line.length;
}

function plainLinks(buffer: IBuffer, cols: number, y: number) {
  function read(y: number) {
    const line = buffer.getLine(y - 1); // xterm's provider uses one-based row numbers.
    return line && { y, line, text: line.translateToString(false, 0, cols) };
  }

  let first = read(y);
  if (!first) return [];
  for (let previous = read(first.y - 1); previous && continues(previous.text, first.text, first.line.isWrapped);
    previous = read(first.y - 1)) {
    first = previous;
  }

  const rows = [{ ...first, offset: 0 }];
  let text = first.text;
  for (let next = read(first.y + 1); next && continues(rows.at(-1)!.text, next.text, next.line.isWrapped);
    next = read(next.y + 1)) {
    rows.push({ ...next, offset: text.length });
    text += next.text;
  }

  const links: Pick<ILink, 'range' | 'text'>[] = [];
  for (const match of text.matchAll(/(?:^|[\s(\[{"'<`“‘])(https?:\/\/\S+)/gi)) {
    const address = trimAddress(match[1]);
    if (!webAddress(address)) continue;
    const start = match.index + match[0].length - match[1].length;
    const end = start + address.length - 1;
    const startRow = rows.findLast(row => row.offset <= start)!;
    const endRow = rows.findLast(row => row.offset <= end)!;
    if (y < startRow.y || y > endRow.y) continue;
    links.push({
      text: address,
      range: {
        start: { x: columnAt(startRow.line, start - startRow.offset, false), y: startRow.y },
        end: { x: columnAt(endRow.line, end - endRow.offset, true), y: endRow.y },
      },
    });
  }
  return links;
}

export function installLinks(terminal: Pick<Terminal, 'buffer' | 'cols' | 'rows' | 'element' | 'options' | 'registerLinkProvider'>,
  activateClick: (event: MouseEvent, open: () => void) => void) {
  const element = terminal.element!;
  const document = element.ownerDocument;
  const window = document.defaultView!;
  const screen = element.querySelector('.xterm-screen')!;
  const tooltip = document.createElement('div');
  tooltip.className = 'terminal-link-tooltip';
  tooltip.setAttribute('role', 'tooltip');
  tooltip.hidden = true;
  document.body.append(tooltip);

  function hide() {
    tooltip.hidden = true;
    tooltip.textContent = '';
  }

  function activate(event: MouseEvent, text: string) {
    const url = webAddress(text);
    if (url) activateClick(event, () => {
      hide();
      window.open(url.href, '_blank', 'noopener,noreferrer');
    });
  }

  const handler: ILinkHandler = {
    activate,
    hover(event, text, range) {
      if (!webAddress(text)) return;
      tooltip.textContent = text;
      tooltip.hidden = false;
      const rect = screen.getBoundingClientRect();
      const rowHeight = rect.height / terminal.rows;
      const firstRow = range.start.y - terminal.buffer.active.viewportY - 1;
      const lastRow = range.end.y - terminal.buffer.active.viewportY;
      const below = rect.top + lastRow * rowHeight;
      const above = rect.top + firstRow * rowHeight - tooltip.offsetHeight;
      tooltip.style.top = `${below + tooltip.offsetHeight <= window.innerHeight ? below : above}px`;
      tooltip.style.left = `${Math.max(0, Math.min(event.clientX, window.innerWidth - tooltip.offsetWidth))}px`;
    },
    leave: hide,
  };
  terminal.options.linkHandler = handler;
  terminal.registerLinkProvider({
    provideLinks(y, callback) {
      callback(plainLinks(terminal.buffer.active, terminal.cols, y).map(link => ({
        ...link, activate, hover: (event, text) => handler.hover!(event, text, link.range), leave: hide,
      })));
    },
  });

  function preparePress(event: MouseEvent) {
    const { clientX, clientY } = event;
    const { left, right, top, bottom } = screen.getBoundingClientRect();
    if (clientX < left || clientX >= right || clientY < top || clientY >= bottom) return false;
    // A tap can arrive without a prior hover. xterm ignores held-button moves for mouse reporting.
    // xterm listens for links, and marks them, on its screen rather than its main element.
    screen.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX, clientY, buttons: 1 }));
    return screen.classList.contains('xterm-cursor-pointer');
  }

  return { hide, preparePress };
}
