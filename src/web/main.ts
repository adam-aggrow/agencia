import type { Agent, AgentList } from '../shared/messages.ts';
import { makeSessionArrangement, placeRow } from './arrange-sessions.ts';
import { makeNewSession } from './new-session.ts';
import { makeRenameSession } from './rename-session.ts';
import { makeSavedSessions } from './saved-sessions.ts';
import { makeSidebar } from './sidebar.ts';
import { makeTerminal, retryDelay, socketUrl } from './terminal.ts';

function element<T extends HTMLElement = HTMLElement>(id: string): T {
  return document.getElementById(id) as T;
}

const app = element('app');
const main = element('main');
const add = element<HTMLButtonElement>('add');
const list = element('list');
const sections = { sessions: element('sessions'), hold: element('hold') };
const groups = { ...sections, other: element('other') };
const holdSplit = element('hold-split');
const split = element('split');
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
const sidebar = makeSidebar(phone);
const rows = new Map<string, HTMLLIElement>();
const statusLabels = {
  needs: 'Needs you', working: 'Working', waiting: 'Waiting', done: 'Done',
  idle: 'Idle', running: 'Running', unloaded: 'Unloaded', hold: 'On hold',
};

function statusLabel(agent: Agent) {
  if (agent.status === 'waiting' && agent.waitingOn) return `Waiting on ${agent.waitingOn}`;
  if (agent.status === 'hold' && agent.unloaded) return 'On hold, unloaded';
  return statusLabels[agent.status];
}

let agents: Agent[] = [];
let loaded = false;
let selected: string | undefined;
let lastSelected: Agent | undefined;
let terminal: ReturnType<typeof makeTerminal> | undefined;
let listSocket: WebSocket | undefined;
let listRetry: number | undefined;
let readyAgent: { from: string; id: string } | undefined;
function focusTerminal() {
  if (phone.matches || frame.hidden || !terminal) return false;
  terminal.focus();
  return true;
}
const showSessionName = makeRenameSession(focusTerminal);
const openNewSession = makeNewSession(phone, id => {
  if (location.hash !== '#new') return;
  readyAgent = { from: 'new', id };
  openStartedAgent();
});
const savedSessions = makeSavedSessions(
  () => select(selected),
  (from, id) => {
    readyAgent = { from, id };
    openStartedAgent();
  },
  id => {
    const index = agents.findIndex(agent => agent.id === id);
    const next = agents[index + 1]?.id ?? agents[index - 1]?.id;
    return () => {
      const other = agents.find(agent => agent.id === next) ?? agents.find(agent => agent.id !== id);
      const destination = phone.matches ? undefined : other?.id;
      history.replaceState(history.state, '', destination ? `#${destination}` : location.pathname + location.search);
      select(destination);
      if (destination && !frame.hidden) terminal?.focus();
      else if (!sidebar.focusShow()) {
        if (other) focusList(other.id);
        else add.focus();
      }
    };
  },
  () => {
    if (focusTerminal()) return;
    const rename = element<HTMLButtonElement>('rename');
    (rename.hidden || rename.disabled ? element('title') : rename).focus();
  },
);
const arrangement = makeSessionArrangement(list, sections, holdSplit, element('move-status'), orderRows,
  connectList, message => {
    text(element('move-error'), selected ? message : '');
    text(element('list-error'), selected ? '' : message);
  });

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
  const creating = id === 'new';
  if (id !== selected) {
    readyAgent = undefined;
    lastSelected = undefined;
    main.setAttribute('aria-label', creating ? 'New session' : 'Agent terminal');
    if (creating) add.setAttribute('aria-current', 'true');
    else add.removeAttribute('aria-current');
  }
  selected = id;
  app.dataset.open = String(Boolean(selected));
  const agent = agents.find(agent => agent.id === id);
  if (agent) lastSelected = agent;
  const held = id && (savedSessions.pending(id) || readyAgent?.from === id) ? lastSelected : undefined;
  const current = agent ?? held;

  for (const [rowId, row] of rows) {
    const current = String(rowId === id);
    const button = row.firstElementChild!;
    if (button.getAttribute('aria-current') !== current) button.setAttribute('aria-current', current);
  }

  const shown = current ?? lastSelected;
  showSessionName(id, agent, creating ? 'New session' : shown?.name ?? 'Agencia');
  text(where, shown ? `${shown.tool} · ${shown.detail}` : '');
  frame.hidden = keys.hidden = !agent?.live;
  listEmpty.hidden = !loaded || agents.length > 0;

  savedSessions.show(id, current, Boolean(id && readyAgent?.from === id));
  note.hidden = creating || !loaded || Boolean(current?.live) || (!id && agents.length > 0);
  outsideTip.hidden = current?.group !== 'other';
  if (!note.hidden) {
    if (current?.unloaded) {
      text(noteTitle, 'This session is unloaded');
      text(noteDetail, current.hasConversation ? 'Reload it to pick up the conversation where it stopped.'
        : 'It had no conversation yet, so reloading starts a new one.');
    } else if (current?.group === 'other') {
      text(noteTitle, 'No live view for this one');
      const label = statusLabel(current);
      const state = current.status === 'needs' ? 'waiting for you' : label[0].toLowerCase() + label.slice(1);
      text(noteDetail, `It’s running in a terminal tab outside tmux, so Agencia can see that it’s ${state} but can’t show its screen.`);
    } else if (id) {
      text(noteTitle, 'This agent has ended.');
      text(noteDetail, '');
    } else {
      text(noteTitle, 'No agents running');
      text(noteDetail, 'Press + to start one, or start one in a terminal.');
    }
    noteDetail.hidden = !noteDetail.textContent;
  }

  if (agent?.live && !terminal) terminal = makeTerminal(element('terminal'), keys, element('ctrl'), banner, phone);
  terminal?.select(agent?.live ? agent.id : undefined);
  openNewSession(creating);
}

function selectFromAddress() {
  if (location.hash === '#new') {
    select('new');
    return;
  }
  const id = /^#(\d+-\d+)$/.exec(location.hash)?.[1];
  if (!phone.matches && !id && agents.length) {
    const first = agents[0].id;
    history.replaceState(null, '', `#${first}`);
    select(first);
  } else {
    select(id);
  }
}

function openStartedAgent() {
  if (!readyAgent) return false;
  const { from, id } = readyAgent;
  if (location.hash !== `#${from}` || !agents.some(agent => agent.id === id && agent.live)) return false;
  history.replaceState(history.state, '', `#${id}`);
  select(id);
  if (!phone.matches) terminal?.focus();
  return true;
}

function orderRows() {
  const previous: Partial<Record<Agent['group'], HTMLElement>> = {};
  for (const { id, group } of agents) {
    const row = rows.get(id)!;
    const parent = groups[group];
    if (group === 'hold') holdSplit.hidden = parent.hidden = false;
    const last = previous[group];
    const before = last ? last.nextElementSibling : parent.firstElementChild;
    if (row !== before) placeRow(parent, row, before);
    previous[group] = row;
  }
}

function updateList(snapshot: AgentList, fresh: boolean) {
  const firstList = !loaded;
  loaded = true;
  agents = snapshot.agents;
  savedSessions.updated(agents);
  document.title = snapshot.needsCount ? `(${snapshot.needsCount}) Agencia` : 'Agencia';
  sidebar.setNeedsCount(snapshot.needsCount);
  const present = new Set(agents.map(agent => agent.id));
  for (const [id, row] of rows) {
    if (present.has(id)) continue;
    row.remove();
    rows.delete(id);
  }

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
    // Leave moves between our sections to orderRows, which also respects a drag in progress.
    if (!row.parentElement || (row.parentElement === groups.other) !== (agent.group === 'other')) {
      placeRow(groups[agent.group], row, null);
    }
    if (agent.group !== 'other' && row.dataset.session !== agent.id) {
      row.dataset.session = agent.id;
      row.firstElementChild!.setAttribute('aria-keyshortcuts', 'Alt+ArrowUp Alt+ArrowDown');
    } else if (agent.group === 'other' && row.dataset.session) {
      delete row.dataset.session;
      row.firstElementChild!.removeAttribute('aria-keyshortcuts');
    }

    const mark = row.querySelector('.mark')!;
    const status = row.querySelector<HTMLElement>('.status')!;
    const backgroundLabel = status.querySelector<HTMLElement>('.background-label')!;
    const stoppedWithBackground = agent.background && ['needs', 'waiting', 'done', 'idle'].includes(agent.status);
    const markClass = `mark ${agent.status === 'running' ? 'idle' : agent.status}${stoppedWithBackground ? ' background' : ''}`;
    if (mark.className !== markClass) mark.className = markClass;
    status.classList.toggle('ask', agent.status === 'needs');
    row.firstElementChild!.classList.toggle('off', agent.unloaded);
    const label = statusLabel(agent);
    text(status.querySelector('.status-label')!, label);
    backgroundLabel.hidden = !stoppedWithBackground;
    if (stoppedWithBackground) status.title = label + backgroundLabel.textContent;
    else if (status.title) status.removeAttribute('title');
    text(row.querySelector('.name')!, agent.name);
    text(row.querySelector('.location')!, ` · ${agent.tool} · ${agent.detail}`);
  }
  split.hidden = groups.other.hidden = !groups.other.childElementCount;
  arrangement.render(fresh);
  updateAges();
  if (openStartedAgent()) return;
  if (firstList || (!selected && !phone.matches)) selectFromAddress();
  else select(selected);
}

function connectList() {
  const socket = new WebSocket(socketUrl('/agents'));
  clearTimeout(listRetry);
  listSocket?.close();
  listSocket = socket;
  let fresh = true;
  socket.onmessage = event => {
    if (socket !== listSocket) return;
    updateList(JSON.parse(event.data), fresh);
    fresh = false;
  };
  socket.onclose = () => {
    if (socket === listSocket) listRetry = window.setTimeout(connectList, retryDelay);
  };
}

add.addEventListener('click', () => {
  if (selected === 'new') return;
  history.pushState({ fromList: !selected }, '', '#new');
  select('new');
});

function focusList(previous: string | undefined) {
  if (previous === 'new') add.focus();
  else if (previous) rows.get(previous)?.querySelector('button')?.focus();
}

element('back').addEventListener('click', () => {
  if (history.state?.fromList) history.back();
  else {
    history.replaceState(null, '', location.pathname + location.search);
    const previous = selected;
    select(undefined);
    focusList(previous);
  }
});
window.addEventListener('hashchange', () => {
  const previous = selected;
  selectFromAddress();
  if (!selected) focusList(previous);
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
