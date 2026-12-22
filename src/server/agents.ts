import { execFile } from 'node:child_process';
import { readdir, readFile, readlink, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import type { Agent, AgentStatus } from '../shared/messages.ts';

const tools = {
  claude: 'Claude Code',
  codex: 'Codex',
  grok: 'Grok Build',
  agy: 'Antigravity',
  opencode: 'OpenCode',
} as const;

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

const claudeStatuses = new Map<string, AgentStatus>([
  ['waiting', 'needs'], ['busy', 'working'], ['shell', 'working'], ['idle', 'idle'],
]);

interface StatusDetails {
  status: AgentStatus;
  name?: string;
  statusSince?: number;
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

async function paneDetails(tool: string, folder: string, pane: Pane, command: typeof tmux): Promise<StatusDetails> {
  const title = (await command('display-message', '-p', '-t', pane.pane, '#{pane_title}')).trim();
  if (tool === 'codex') {
    if (!title) return { status: 'running' };
    const spinner = /^[\u2800-\u28ff]+/u;
    const needs = title.includes('Action Required');
    const parts = title.replace(spinner, '').split('|').map(part => part.trim())
      .filter(part => part && !part.includes('Action Required'));
    if (parts.at(-1) === folder) parts.pop();
    return { name: parts.join(' | '), status: needs ? 'needs' : spinner.test(title) ? 'working' : 'idle' };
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
    '#{m:agencia-*,#{session_name}}\t#{session_id}\t#{window_id}\t#{pane_id}\t#{pane_tty}\t#{session_name}');
  const panes = new Map<number, { pane: Pane; sessionName?: string }>();
  for (const line of output.split('\n')) {
    const [linked, session, window, pane, path, name] = line.split('\t');
    if (linked !== '0' || !/^\$\d+$/.test(session) || !/^@\d+$/.test(window) ||
      !/^%\d+$/.test(pane) || !path?.startsWith('/dev/')) continue;
    const tty = await device(path).catch(() => 0);
    if (tty && !panes.has(tty)) {
      // tmux numbers a session that nobody named.
      panes.set(tty, { pane: { session, window, pane }, sessionName: /^\d+$/.test(name) ? undefined : name });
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
      const line = await readFile(join(proc, entry, 'stat'), 'utf8').catch(() => '');
      const process = parseStat(pid, line);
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
      const cwd = await readlink(join(proc, String(process.pid), 'cwd')).catch(() => '/');
      const folder = basename(cwd) || cwd;
      const { pane, sessionName } = panes.get(process.tty) ?? {};
      const tool = process.name as keyof typeof tools;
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
      }
      const title = details.name || folder;
      const agent: Agent = {
        id, tool: tools[tool], name: sessionName || title, detail: sessionName ? title : folder,
        status: details.status, statusSince: details.statusSince, live: Boolean(pane),
      };
      return { agent, pane };
    }));

    previous = new Map(found.map(({ agent }) => [agent.id, agent]));
    // Within each group the original process start order is preserved.
    return found.sort((a, b) => Number(b.agent.status === 'needs') - Number(a.agent.status === 'needs'));
  };
}
