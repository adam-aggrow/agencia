import type { Agent, AgentList } from '../shared/messages.ts';
import { makeTerminal, retryDelay, socketUrl } from './terminal.ts';

function element<T extends HTMLElement = HTMLElement>(id: string): T {
  return document.getElementById(id) as T;
}

const app = element('app');
const list = element('list');
const head = element('head');
const title = element('title');
const where = element('where');
const frame = element('term');
const keys = element('keys');
const banner = element('connection');
const note = element('note');
const noteTitle = element('note-title');
const noteDetail = element('note-detail');
const outsideTip = element('outside-tip');
const listEmpty = element('list-empty');
const rowTemplate = element<HTMLTemplateElement>('row');
// Use the same phone breakpoint as the mockup and stylesheet.
const phone = matchMedia('(max-width: 719px)');
const rows = new Map<string, HTMLLIElement>();
const statusLabels = { needs: 'Needs you', working: 'Working', idle: 'Idle', running: 'Running' };
let agents: Agent[] = [];
let loaded = false;
let selected: string | undefined;
let lastSelected: Agent | undefined;
let terminal: ReturnType<typeof makeTerminal> | undefined;
let listSocket: WebSocket | undefined;
let listRetry: number | undefined;

function text(node: Element, value: string) {
  if (node.textContent !== value) node.textContent = value;
}

function age(since?: number) {
  if (since === undefined) return '';
  // Show elapsed time in the largest whole unit, using the mockup's compact labels.
  const seconds = Math.max(0, Math.floor((Date.now() - since) / 1_000));
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3_600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3_600)}h`;
  return `${Math.floor(seconds / 86_400)}d`;
}

function updateAges() {
  for (const agent of agents) text(rows.get(agent.id)!.querySelector('.age')!, age(agent.statusSince));
}

function select(id: string | undefined) {
  if (id !== selected) lastSelected = undefined;
  selected = id;
  app.dataset.open = String(Boolean(selected));
  const agent = agents.find(agent => agent.id === id);
  if (agent) lastSelected = agent;

  for (const [rowId, row] of rows) {
    const current = String(rowId === id);
    const button = row.firstElementChild!;
    if (button.getAttribute('aria-current') !== current) button.setAttribute('aria-current', current);
  }

  const shown = agent ?? lastSelected;
  head.hidden = !id;
  text(title, shown?.name ?? 'Agencia');
  text(where, shown ? `${shown.tool} in ${shown.folder}` : '');
  frame.hidden = keys.hidden = !agent?.live;
  listEmpty.hidden = !loaded || agents.length > 0;

  note.hidden = !loaded || Boolean(agent?.live) || (!id && agents.length > 0);
  outsideTip.hidden = !agent || agent.live;
  if (!note.hidden) {
    if (agent) {
      text(noteTitle, 'No live view for this one');
      const state = { needs: 'waiting for you', working: 'working', idle: 'idle', running: 'running' }[agent.status];
      text(noteDetail, `It’s running in a terminal tab outside tmux, so Agencia can see that it’s ${state} but can’t show its screen.`);
    } else if (id) {
      text(noteTitle, 'This agent has ended.');
      text(noteDetail, '');
    } else {
      text(noteTitle, 'No agents running');
      text(noteDetail, 'Start one in a terminal and it will appear here.');
    }
    noteDetail.hidden = !noteDetail.textContent;
  }

  if (agent?.live && !terminal) terminal = makeTerminal(element('terminal'), keys, element('ctrl'), banner, phone);
  terminal?.select(agent?.live ? agent.id : undefined);
}

function selectFromAddress() {
  const id = /^#(\d+-\d+)$/.exec(location.hash)?.[1];
  if (!phone.matches && !id && agents.length) {
    const first = agents[0].id;
    history.replaceState(null, '', `#${first}`);
    select(first);
  } else {
    select(id);
  }
}

function updateList(snapshot: AgentList) {
  const firstList = !loaded;
  loaded = true;
  agents = snapshot.agents;
  document.title = snapshot.needsCount ? `(${snapshot.needsCount}) Agencia` : 'Agencia';
  const active = document.activeElement;
  const present = new Set(agents.map(agent => agent.id));
  for (const [id, row] of rows) {
    if (present.has(id)) continue;
    row.remove();
    rows.delete(id);
  }

  let position = list.firstElementChild;
  for (const agent of agents) {
    let row = rows.get(agent.id);
    if (!row) {
      row = rowTemplate.content.firstElementChild!.cloneNode(true) as HTMLLIElement;
      const button = row.firstElementChild as HTMLButtonElement;
      button.addEventListener('click', () => {
        if (selected !== agent.id) history.pushState({ fromList: !selected }, '', `#${agent.id}`);
        select(agent.id);
        if (!phone.matches && !frame.hidden) terminal?.focus();
      });
      rows.set(agent.id, row);
    }
    if (row !== position) {
      if (row.parentElement === list && typeof list.moveBefore === 'function') list.moveBefore(row, position);
      else list.insertBefore(row, position);
    }
    position = row.nextElementSibling;

    const mark = row.querySelector('.mark')!;
    const status = row.querySelector('.status')!;
    const markClass = `mark ${agent.status === 'running' ? 'idle' : agent.status}`;
    if (mark.className !== markClass) mark.className = markClass;
    status.classList.toggle('ask', agent.status === 'needs');
    text(status, statusLabels[agent.status]);
    text(row.querySelector('.name')!, agent.name);
    text(row.querySelector('.location')!, ` · ${agent.tool} · ${agent.folder}`);
  }
  if (active instanceof HTMLElement && list.contains(active) && document.activeElement !== active) {
    active.focus({ preventScroll: true });
  }
  updateAges();
  if (firstList || (!selected && !phone.matches)) selectFromAddress();
  else select(selected);
}

function connectList() {
  const socket = new WebSocket(socketUrl('/agents'));
  listSocket = socket;
  socket.onmessage = event => {
    if (socket === listSocket) updateList(JSON.parse(event.data));
  };
  socket.onclose = () => {
    if (socket === listSocket) listRetry = window.setTimeout(connectList, retryDelay);
  };
}

element('back').addEventListener('click', () => {
  if (history.state?.fromList) history.back();
  else {
    history.replaceState(null, '', location.pathname + location.search);
    const previous = selected;
    select(undefined);
    if (previous) rows.get(previous)?.querySelector('button')?.focus();
  }
});
window.addEventListener('hashchange', () => {
  const previous = selected;
  selectFromAddress();
  if (phone.matches && previous && !selected) rows.get(previous)?.querySelector('button')?.focus();
});
phone.addEventListener('change', selectFromAddress);

function fitViewport() {
  if (window.visualViewport) {
    app.style.setProperty('--viewport-height', `${window.visualViewport.height}px`);
  }
}
window.visualViewport?.addEventListener('resize', fitViewport);
fitViewport();

// Update visible ages once a second without asking the server to resend unchanged rows.
setInterval(updateAges, 1_000);

window.addEventListener('pagehide', () => {
  clearTimeout(listRetry);
  listSocket?.close();
  listSocket = undefined;
  terminal?.select(undefined);
});
window.addEventListener('pageshow', event => {
  if (!event.persisted) return;
  connectList();
  selectFromAddress();
});
selectFromAddress();
connectList();
