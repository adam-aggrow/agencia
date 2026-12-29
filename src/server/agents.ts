import { execFile } from 'node:child_process';
import { readdir, readFile, readlink, stat } from 'node:fs/promises';
import { homedir, hostname } from 'node:os';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import { tools, type Agent, type AgentList, type MoveSession, type RunningStatus, type Tool } from '../shared/messages.ts';
import { createConversationFinder, validConversationId } from './conversations.ts';
import { createReplyReader } from './replies.ts';

interface Process {
  pid: number;
  name: string;
  parent: number;
  tty: number;
  start: bigint;
}

export interface Pane {
  session: string;
  window: string;
  pane: string;
}

export interface AgentRecord {
  agent: Agent;
  pane?: Pane;
  session?: { tool: Tool; folder: string; name: string; title: string };
  conversationTitle?: string;
  claudeId?: string | null;
  started?: Pick<Process, 'pid' | 'start'>;
}

const exec = promisify(execFile);

export async function runTmux(args: string[], env = process.env): Promise<string> {
  // -u: without a UTF-8 locale, as in a service started early, tmux turns tabs and symbols into underscores.
  return (await exec('tmux', ['-u', '-N', ...args], { env }).catch(() => undefined))?.stdout ?? '';
}

const tmux = (...args: string[]) => runTmux(args);

function parseStat(pid: number, line: string): Process | undefined {
  // Linux puts comm in parentheses. It can itself contain spaces and closing parentheses.
  const end = line.lastIndexOf(')');
  const name = line.slice(line.indexOf('(') + 1, end);
  // After comm (field 2), state, ppid, tty_nr and starttime are at offsets 0, 1, 4 and 19.
  const [state, parent, , , tty, ...rest] = line.slice(end + 2).trim().split(/\s+/);
  const start = rest[14];
  if (!start || !/^\d+$/.test(start) || state === 'Z' || state === 'X') return;
  // Linux stores tty_nr in a signed 32-bit field. Device numbers from stat are unsigned.
  return { pid, name, parent: Number(parent), tty: Number(tty) >>> 0, start: BigInt(start) };
}

export async function readProcess(proc: string, pid: number) {
  const line = await readFile(join(proc, String(pid), 'stat'), 'utf8').catch(error => {
    if (error.code === 'ENOENT' || error.code === 'ESRCH') return '';
    throw error;
  });
  return parseStat(pid, line);
}

export function displayedSession(name: string | undefined, title: string, folder: string) {
  // tmux numbers a session that nobody named.
  return name && !/^\d+$/.test(name) ? { name, detail: title } : { name: title, detail: folder };
}

export function isViewingSession(name: string) {
  return /^agencia-[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(name);
}

/** What a drag saves. `stay` is the time of the question a session was asking when it was dropped. */
interface Placement {
  place?: number;
  hold?: true;
  stay?: number;
}
type Placements = ReadonlyMap<string, Placement>;

function sessionPart(agent: Agent, stay: number | undefined, group = agent.group) {
  // Sort active sessions from top to bottom: Needs you, other running sessions, unloaded sessions.
  // A session dropped somewhere while it asks stays there. Its next question brings it to the top again.
  if (group === 'hold') return 0;
  if (agent.status === 'needs' && (stay === undefined || agent.statusSince !== stay)) return 0;
  return agent.unloaded ? 2 : 1;
}

function byPlace(a: Agent, b: Agent, placements: Placements) {
  const first = placements.get(a.id)?.place;
  const second = placements.get(b.id)?.place;
  if (first === undefined || second === undefined) return Number(second !== undefined) - Number(first !== undefined);
  return first - second;
}

export function movedOrder(agents: Agent[], moved: Agent, move: MoveSession, placements: Placements) {
  const order = agents.filter(agent => agent.group !== 'other' && agent.id !== moved.id)
    .sort((a, b) => byPlace(a, b, placements));
  const destination = order.filter(agent => agent.group === move.section);
  const next = destination.find(agent => agent.id === move.next);
  const previous = destination.find(agent => agent.id === move.previous);
  const partOf = (agent: Agent) => sessionPart(agent, placements.get(agent.id)?.stay);
  // Above a session that's at the top because it asks, a session that asks is still at the top itself.
  const stay = move.section === 'sessions' && moved.status === 'needs' && !(next && partOf(next) === 0)
    ? moved.statusSince : undefined;
  const part = sessionPart(moved, stay, move.section);
  const anchor = [next, previous].find(agent => agent && partOf(agent) === part) ?? next ?? previous;
  if (anchor) {
    order.splice(order.indexOf(anchor) + Number(anchor === previous && anchor !== next), 0, moved);
  } else if (move.previous === null && move.next === null) {
    // An empty destination has no neighbour. Another drop there may have been saved first.
    order.push(moved);
  } else {
    return;
  }
  return { places: new Map(order.map(({ id }, place) => [id, place])), stay };
}

export function agentList(running: AgentRecord[], unloaded: Agent[], placements: Placements = new Map()): AgentList {
  const records = [...running, ...unloaded.map((agent): AgentRecord => ({ agent }))].map(record => {
    const { agent } = record;
    if (agent.group !== 'sessions' || !placements.get(agent.id)?.hold) return record;
    const held: Agent = { ...agent, group: 'hold', status: 'hold' };
    delete held.waitingOn;
    return { ...record, agent: held };
  });
  function group(name: Agent['group']) {
    return records.filter(({ agent }) => agent.group === name).sort((a, b) => {
      const [first, second] = [a, b].map(({ agent }) => sessionPart(agent, placements.get(agent.id)?.stay));
      const priority = first - second;
      const place = name !== 'other' ? byPlace(a.agent, b.agent, placements) : 0;
      return priority || place || (a.started && b.started ? oldestFirst(a.started, b.started) : 0);
    }).map(({ agent }) => agent);
  }
  return {
    agents: [...group('sessions'), ...group('hold'), ...group('other')],
    needsCount: records.filter(({ agent }) => agent.status === 'needs').length,
  };
}

function oldestFirst(a: Pick<Process, 'pid' | 'start'>, b: Pick<Process, 'pid' | 'start'>): number {
  return a.start === b.start ? a.pid - b.pid : a.start < b.start ? -1 : 1;
}

function hasAgentParent(process: Process, parents: Map<number, Process>, candidates: Map<number, Process>) {
  let parent = parents.get(process.parent);
  while (parent && parent.pid !== process.pid && parent.start <= process.start) {
    if (candidates.get(parent.pid)?.tty === process.tty) return true;
    if (parent.pid === parent.parent) break;
    parent = parents.get(parent.parent);
  }
  return false;
}

const claudeStatuses = new Map<string, RunningStatus>([
  ['waiting', 'needs'], ['busy', 'working'], ['shell', 'working'], ['idle', 'idle'],
]);

interface StatusDetails {
  status: RunningStatus;
  name?: string;
  statusSince?: number;
  conversationTitle?: string;
}

async function claudeDetails(file: string): Promise<StatusDetails & { background?: boolean; claudeId: string | null }> {
  try {
    const record = JSON.parse(await readFile(file, 'utf8'));
    const status = claudeStatuses.get(record?.status) ?? 'running';
    const updated = record?.statusUpdatedAt;
    const timestamp = typeof updated === 'string' ? Date.parse(updated) : updated;
    return {
      name: typeof record?.name === 'string' ? record.name.trim() : undefined,
      status,
      background: record?.status === 'shell',
      claudeId: validConversationId(record?.sessionId) ? record.sessionId : null,
      statusSince: status !== 'running' && Number.isFinite(timestamp) ? timestamp : undefined,
    };
  } catch {
    return { status: 'running', claudeId: null };
  }
}

export async function paneDetails(tool: 'codex' | 'agy', folder: string, pane: Pane, command = tmux): Promise<StatusDetails> {
  const title = (await command('display-message', '-p', '-t', pane.pane, '#{pane_title}')).trim();
  if (tool === 'codex') {
    if (!title) return { status: 'running' };
    const spinner = /^[\u2800-\u28ff]+/u;
    const needs = title.includes('Action Required');
    const text = title.replace(spinner, '').trim();
    const conversation = text.replace(/^\[[^\]]*\] Action Required\s*\|\s*/, '');
    // Codex shortens a long project name and uses the repository's name in a subfolder. Take the last part, whatever it says.
    const project = conversation.lastIndexOf(' | ');
    // Before Codex sets a title, tmux shows the computer's name. That says nothing about the conversation.
    const conversationTitle = project > 0 ? conversation.slice(0, project) :
      needs || conversation === hostname() ? undefined : '';
    const parts = text.split('|').map(part => part.trim())
      .filter(part => part && !part.includes('Action Required') && part !== hostname());
    if (parts.length > 1 || parts[0] === folder) parts.pop();
    return { name: parts.join(' | '), conversationTitle, status: needs ? 'needs' : spinner.test(title) ? 'working' : 'idle' };
  }

  const name = title.match(/Antigravity CLI ·\s*(.*)/u)?.[1];
  if (title.includes('needs you')) return { name, status: 'needs' };
  const screen = await command('capture-pane', '-p', '-t', pane.pane);
  const lastLine = screen.trimEnd().split('\n').at(-1)?.trimStart();
  if (lastLine?.startsWith('esc to cancel')) return { name, status: 'working' };
  if (lastLine?.startsWith('? for shortcuts')) return { name, status: 'idle' };
  return { name, status: 'running' };
}

async function findPanes(command: typeof tmux, device: (path: string) => Promise<number>) {
  const output = await command('list-panes', '-a', '-F',
    '#{session_id}\t#{window_id}\t#{pane_id}\t#{pane_tty}\t#{session_name}');
  const panes = new Map<number, { pane: Pane; sessionName: string }>();
  for (const line of output.split('\n')) {
    const [session, window, pane, path, ...nameParts] = line.split('\t');
    const name = nameParts.join('\t');
    if (isViewingSession(name) ||
      !/^\$\d+$/.test(session) || !/^@\d+$/.test(window) ||
      !/^%\d+$/.test(pane) || !path?.startsWith('/dev/')) continue;
    const tty = await device(path).catch(() => 0);
    if (tty && !panes.has(tty)) {
      panes.set(tty, { pane: { session, window, pane }, sessionName: name });
    }
  }
  return panes;
}

export function createAgentScanner({
  proc = '/proc',
  home = homedir(),
  command = tmux,
  device = async (path: string) => (await stat(path)).rdev,
  now = Date.now,
  conversations = createConversationFinder(home, proc),
} = {}) {
  const replies = createReplyReader();
  let previous = new Map<string, StatusDetails>();

  return async (): Promise<AgentRecord[]> => {
    const [entries, panes] = await Promise.all([readdir(proc), findPanes(command, device)]);
    const processes = new Map<number, Process>();
    const candidates = new Map<number, Process>();
    await Promise.all(entries.filter(entry => /^\d+$/.test(entry)).map(async entry => {
      const pid = Number(entry);
      const process = await readProcess(proc, pid).catch(() => undefined);
      if (!process) return;
      processes.set(pid, process);
      if (!process.tty || !Object.hasOwn(tools, process.name)) return;
      if (process.name === 'codex') {
        const args = await readFile(join(proc, entry, 'cmdline'), 'utf8').catch(() => '');
        if (['app-server', 'exec', 'e'].includes(args.split('\0')[1])) return;
      }
      candidates.set(pid, process);
    }));

    const byTerminal = new Map<number, Process>();
    for (const process of [...candidates.values()].sort(oldestFirst)) {
      if (!byTerminal.has(process.tty) && !hasAgentParent(process, processes, candidates)) {
        byTerminal.set(process.tty, process);
      }
    }
    const observedAt = now();
    const found = await Promise.all(Array.from(byTerminal.values(), async process => {
      const cwd = await readlink(join(proc, String(process.pid), 'cwd')).catch(() => undefined);
      const folder = basename(cwd ?? '/') || '/';
      const { pane, sessionName } = panes.get(process.tty) ?? {};
      const tool = process.name as Tool;
      const id = `${process.pid}-${process.start}`;
      let background = false;
      let claudeId: string | null | undefined;
      let details: StatusDetails = { status: 'running' };
      if (tool === 'claude') {
        const claude = await claudeDetails(join(home, '.claude', 'sessions', `${process.pid}.json`));
        ({ claudeId, background = false } = claude);
        details = claude;
      } else if (pane && (tool === 'codex' || tool === 'agy')) {
        details = await paneDetails(tool, folder, pane, command);
      } else if (pane && tool === 'opencode') {
        const title = await command('display-message', '-p', '-t', pane.pane, '#{pane_title}');
        if (title.trim() === 'OpenCode') details.conversationTitle = '';
        else details.conversationTitle = /^OC \| (.*)\n?$/.exec(title)?.[1];
      }
      const before = previous.get(id);
      const ownStatus = details.status;
      if (details.statusSince === undefined && (ownStatus === 'needs' ||
        (ownStatus !== 'running' && (tool === 'codex' || tool === 'agy')))) {
        if (before?.status === ownStatus) details.statusSince = before.statusSince;
        else if (before && (ownStatus !== 'needs' || before.status !== 'running')) details.statusSince = observedAt;
      }
      const title = details.name || folder;
      const agent: Agent = {
        id, tool: tools[tool], ...displayedSession(sessionName, title, folder),
        status: ownStatus, statusSince: details.statusSince, live: Boolean(pane), group: pane ? 'sessions' : 'other',
        background, unloaded: false,
        midTask: ownStatus === 'running' ? undefined : ownStatus !== 'idle',
      };
      if ((tool === 'claude' && (ownStatus === 'idle' || background)) ||
        (tool === 'codex' && ownStatus === 'idle') || (tool === 'opencode' && ownStatus === 'running')) {
        const conversation = await conversations.locate({ id, tool, folder: cwd,
          title: details.conversationTitle, claudeId: claudeId ?? undefined });
        const reply = conversation && await replies.read(id, tool, conversation);
        if (reply) {
          agent.statusSince = reply.time;
          if (reply.asks) agent.status = 'needs';
          else if (reply.waitingOn) {
            agent.status = 'waiting';
            agent.waitingOn = reply.waitingOn;
          } else if (reply.stated || !background) {
            // Take the agent's word over a command still running: a web server can outlast the work by hours.
            agent.status = 'done';
          }
          agent.midTask = background;
        }
      }
      const session = cwd && sessionName ? { tool, folder: cwd, name: sessionName, title } : undefined;
      return {
        record: { agent, pane, session, conversationTitle: details.conversationTitle, claudeId, started: process },
        details, sessionName,
      };
    }));

    for (const current of found) {
      const { agent } = current.record;
      if (!agent.waitingOn) continue;
      const name = agent.waitingOn.toLowerCase();
      const matches = found.filter(other => other !== current && (
        (other.details.name || other.details.conversationTitle)?.toLowerCase() === name ||
        other.sessionName?.toLowerCase() === name
      ));
      if (matches.length === 1) agent.waitingOn = matches[0].record.agent.name;
    }

    previous = new Map(found.map(({ record, details }) => [record.agent.id, details]));
    const ids = new Set(previous.keys());
    conversations.forgetExcept(ids);
    replies.forgetExcept(ids);
    // Within each group the original process start order is preserved.
    return found.map(({ record }) => record)
      .sort((a, b) => Number(b.agent.status === 'needs') - Number(a.agent.status === 'needs'));
  };
}
