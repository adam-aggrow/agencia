import { execFile } from 'node:child_process';
import { readdir, readFile, readlink, stat } from 'node:fs/promises';
import { homedir, hostname } from 'node:os';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import { tools, type Agent, type AgentList, type RunningStatus, type Tool } from '../shared/messages.ts';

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

export function agentList(running: AgentRecord[], unloaded: Agent[]): AgentList {
  const agents = running.map(({ agent }) => agent);
  const needsFirst = (a: Agent, b: Agent) => Number(b.status === 'needs') - Number(a.status === 'needs');
  return {
    agents: [
      ...agents.filter(agent => agent.group === 'sessions').sort(needsFirst),
      ...unloaded,
      ...agents.filter(agent => agent.group === 'other').sort(needsFirst),
    ],
    needsCount: agents.filter(agent => agent.status === 'needs').length,
  };
}

function oldestFirst(a: Process, b: Process): number {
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

async function claudeDetails(file: string): Promise<StatusDetails> {
  try {
    const record = JSON.parse(await readFile(file, 'utf8'));
    const status = claudeStatuses.get(record?.status) ?? 'running';
    const updated = record?.statusUpdatedAt;
    const timestamp = typeof updated === 'string' ? Date.parse(updated) : updated;
    return {
      name: typeof record?.name === 'string' ? record.name.trim() : undefined,
      status,
      statusSince: status !== 'running' && Number.isFinite(timestamp) ? timestamp : undefined,
    };
  } catch {
    return { status: 'running' };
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
} = {}) {
  let previous = new Map<string, Agent>();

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
      let details: StatusDetails = { status: 'running' };
      if (tool === 'claude') {
        details = await claudeDetails(join(home, '.claude', 'sessions', `${process.pid}.json`));
      } else if (pane && (tool === 'codex' || tool === 'agy')) {
        details = await paneDetails(tool, folder, pane, command);
        const before = previous.get(id);
        if (before && details.status !== 'running') {
          details.statusSince = before.status === details.status ? before.statusSince : observedAt;
        }
      } else if (pane && tool === 'opencode') {
        const title = await command('display-message', '-p', '-t', pane.pane, '#{pane_title}');
        if (title.trim() === 'OpenCode') details.conversationTitle = '';
        else details.conversationTitle = /^OC \| (.*)\n?$/.exec(title)?.[1];
      }
      const title = details.name || folder;
      const agent: Agent = {
        id, tool: tools[tool], ...displayedSession(sessionName, title, folder),
        status: details.status, statusSince: details.statusSince, live: Boolean(pane), group: pane ? 'sessions' : 'other',
      };
      const session = cwd && sessionName ? { tool, folder: cwd, name: sessionName, title } : undefined;
      return { agent, pane, session, conversationTitle: details.conversationTitle };
    }));

    previous = new Map(found.map(({ agent }) => [agent.id, agent]));
    // Within each group the original process start order is preserved.
    return found.sort((a, b) => Number(b.agent.status === 'needs') - Number(a.agent.status === 'needs'));
  };
}
