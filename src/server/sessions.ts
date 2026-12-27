import { execFile } from 'node:child_process';
import { readdir, stat } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, sep } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { promisify } from 'node:util';
import { tools, type FolderGroup, type MoveSession, type StartSession, type StartedSession } from '../shared/messages.ts';
import { isViewingSession, runTmux } from './agents.ts';
import { resumeFlags, validConversationId } from './conversations.ts';
import { readStartingFolders } from './settings.ts';

export { resumeFlags, validConversationId } from './conversations.ts';

// Leave room for a Linux path and its JSON escaping, without buffering an arbitrary request.
const maxBody = 32 * 1024;
// A cold start can take several seconds.
const startTimeout = 10_000;
// Check the screen and the latest agent scan promptly without a tight tmux loop.
const pollInterval = 200;
// Keep enough screen lines to identify a startup error.
const errorLines = 6;

const exec = promisify(execFile);
const systemdScope = ['systemd-run', '--user', '--scope', '--quiet', '--collect'];

async function isFolder(path: string) {
  return (await stat(path).catch(() => undefined))?.isDirectory() ?? false;
}

async function startingDirectories(home: string, env: NodeJS.ProcessEnv) {
  const configured = await readStartingFolders(home, env).catch((error: Error) => {
    throw new SessionError(error.message, 500);
  });
  if (configured) return configured.map(path => path.replace(/\/+$/, '') || sep);

  const defaults = [join(home, 'Projects'), join(home, 'Workspaces')];
  const exists = await Promise.all(defaults.map(isFolder));
  const directories = defaults.filter((_, index) => exists[index]);
  return directories.length ? directories : [home];
}

export async function listFolders(find: string, home = homedir(), env = process.env): Promise<FolderGroup[]> {
  if (find === '~') return await isFolder(home) ? [{ heading: '~', folders: [{ name: '~', path: home }] }] : [];

  const pathSearch = find.startsWith('/') || find.startsWith('~/');
  const slash = find.lastIndexOf('/');
  const search = (pathSearch ? find.slice(slash + 1) : find).toLowerCase();
  const directory = find.slice(0, slash) || sep;
  const directories = pathSearch ? [directory] : await startingDirectories(home, env);
  const paths = new Set(directories.map(path => path.startsWith('~') ? home + path.slice(1) : path));

  const groups = await Promise.all(Array.from(paths, async path => {
    const entries = await readdir(path, { withFileTypes: true }).catch(() => []);
    const matches = await Promise.all(entries.map(async entry => {
      const name = entry.name;
      if (name.startsWith('.') && !search.startsWith('.')) return;
      const lower = name.toLowerCase();
      if (!(pathSearch ? lower.startsWith(search) : lower.includes(search))) return;
      // Keep typed components intact so the filesystem resolves links followed by "..".
      const fullPath = path.endsWith(sep) ? path + name : path + sep + name;
      if (entry.isDirectory() || (entry.isSymbolicLink() && await isFolder(fullPath))) {
        return { name, path: fullPath };
      }
    }));
    const heading = path === home ? '~' : path.startsWith(home + sep) ? '~' + path.slice(home.length) : path;
    const folders = matches.filter(folder => folder !== undefined)
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'accent' }));
    return { heading, folders };
  }));
  return groups.filter(group => group.folders.length);
}

export class SessionError extends Error {
  status: number;

  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

async function readSessionRequest(request: IncomingMessage, malformed: string): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxBody) throw new SessionError('The session request is too large.', 413);
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new SessionError(malformed, 400);
  }
}

export async function readStartRequest(request: IncomingMessage): Promise<StartSession> {
  const input = await readSessionRequest(request, 'Send a folder and agent as JSON.') as
    { folder?: unknown; tool?: unknown } | null;
  if (typeof input?.tool !== 'string' || !Object.hasOwn(tools, input.tool)) {
    throw new SessionError('Choose an agent from the list.', 400);
  }
  if (typeof input.folder !== 'string') {
    throw new SessionError('That folder is unavailable. Choose another folder.', 400);
  }
  return { folder: input.folder, tool: input.tool as StartSession['tool'] };
}

function replaceTmuxSeparators(name: string) {
  return name.replace(/[.:]/g, '_');
}

export async function readRenameRequest(request: IncomingMessage) {
  const input = await readSessionRequest(request, 'Send a session name as JSON.') as { name?: unknown } | null;
  if (typeof input?.name !== 'string') throw new SessionError('Enter a session name.', 400);
  const name = replaceTmuxSeparators(input.name.replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, ' ').trim());
  if (!name) throw new SessionError('Enter a session name.', 400);
  if (/^\d+$/.test(name)) {
    throw new SessionError('Use at least one letter. Agencia treats a number as an unnamed session.', 400);
  }
  if (isViewingSession(name)) throw new SessionError('Choose a name Agencia does not use for terminal views.', 400);
  return name;
}

export async function readMoveRequest(request: IncomingMessage): Promise<MoveSession> {
  const message = 'Send the section and the sessions on either side of the new position.';
  const input = await readSessionRequest(request, message) as Partial<Record<keyof MoveSession, unknown>> | null;
  const { section, previous, next } = input ?? {};
  const neighbour = (value: unknown): value is string | null =>
    value === null || (typeof value === 'string' && /^\d+-\d+$/.test(value));
  if ((section !== 'sessions' && section !== 'hold') || !neighbour(previous) || !neighbour(next)) {
    throw new SessionError(message, 400);
  }
  return { section, previous, next };
}

export async function readHoldRequest(request: IncomingMessage) {
  const message = 'Send whether to put the session on hold.';
  const input = await readSessionRequest(request, message) as { hold?: unknown } | null;
  if (typeof input?.hold !== 'boolean') throw new SessionError(message, 400);
  return input.hold;
}

export function duplicateSessionName(name: string) {
  return new SessionError(`Another session is already called ${name}.`, 409);
}

function tmuxArgument(value: string) {
  // tmux expands names and folders as formats and treats a trailing semicolon as a command separator.
  return value.replaceAll('#', '##').replace(/;$/, '\\;');
}

async function tmuxForRename(args: string[], env: NodeJS.ProcessEnv, name?: string) {
  try {
    return (await exec('tmux', ['-u', '-N', ...args], { env })).stdout;
  } catch (error) {
    const detail = (error as { stderr?: string }).stderr?.trim();
    if (detail && /^(?:no server running|error connecting .* \(No such file or directory\)$|can't find session:|no current target$)/.test(detail)) return;
    if (name !== undefined && detail?.startsWith('duplicate session:')) throw duplicateSessionName(name);
    throw new SessionError(detail || 'Could not read or rename the tmux session.', 500);
  }
}

export async function renameTmuxSession(session: string, name: string, env: NodeJS.ProcessEnv) {
  const output = await tmuxForRename(['rename-session', '-t', session, '--', tmuxArgument(name)], env, name);
  if (output === undefined) throw new SessionError('That tmux session has already ended.', 404);
}

export async function checkTmuxName(name: string, env: NodeJS.ProcessEnv) {
  const names = await tmuxForRename(['list-sessions', '-F', '#{session_name}'], env);
  if (names?.split('\n').includes(name)) throw duplicateSessionName(name);
}

export function createSessionStarter(findAgent: (pane: string, session: string) => string | undefined, {
  env = process.env,
  scope = systemdScope,
} = {}) {
  const environment = { ...env };
  delete environment.TMUX;
  delete environment.TMUX_PANE;
  // npm start adds its own settings. If this starts tmux, every later session would inherit them.
  for (const key of Object.keys(environment)) {
    if (key.startsWith('npm_') || key === 'INIT_CWD') delete environment[key];
  }
  environment.PATH = environment.PATH?.split(':').filter(path => !path.includes('/node_modules/')).join(':');

  return async function startSession({ folder, tool, name: savedName, conversation }: StartSession & {
    name?: string;
    conversation?: string;
  }): Promise<StartedSession> {
    if (!isAbsolute(folder) || !await isFolder(folder)) {
      throw new SessionError(savedName === undefined ? 'That folder is unavailable. Choose another folder.'
        : 'The saved folder is unavailable.', 400);
    }
    if (conversation !== undefined && !validConversationId(conversation)) {
      throw new SessionError('The saved conversation id is invalid.', 400);
    }
    const agentArgs = conversation === undefined ? [] : [resumeFlags[tool], conversation];

    const base = replaceTmuxSeparators(savedName ?? (basename(folder) || sep));
    const script = '"$@"; code=$?; case $code in 0 | 130) ;; *) read -rp "Stopped with error $code. Press Enter to close. " ;; esac';
    // Try the unsuffixed name first. tmux makes the duplicate check and creation atomic.
    for (let number = 1; ; number++) {
      const name = number === 1 ? base : `${base}-${number}`;
      const command = [...scope, 'tmux', '-u', 'new-session', '-d', '-P', '-F', '#{pane_id} #{session_id}',
        '-s', tmuxArgument(name), '-c', tmuxArgument(folder), '--', 'bash', '-ic', script, 'agencia', tool, ...agentArgs,
        // Keep the output of even a fast exit until the startup check has read the pane.
        ';', 'set-option', '-p', 'remain-on-exit', 'on'];
      const [program, ...args] = command;
      let output: string;
      try {
        output = (await exec(program, args, { env: environment })).stdout.trim();
      } catch (error) {
        const detail = (error as { stderr?: string }).stderr?.trim();
        if (detail?.startsWith('duplicate session:')) continue;
        throw new SessionError(detail || 'Could not start tmux.', 500);
      }

      const ids = /^(%\d+) (\$\d+)$/.exec(output);
      if (!ids) throw new SessionError('Tmux did not return the new session.', 500);
      const [, pane, session] = ids;
      const deadline = performance.now() + startTimeout;
      do {
        const state = await runTmux(['display-message', '-p', '-t', pane, '#{session_id} #{pane_dead}'], environment);
        if (state.trim() !== `${session} 0`) break;
        const id = findAgent(pane, session);
        if (id) {
          await runTmux(['set-option', '-pu', '-t', pane, 'remain-on-exit'], environment);
          return { id };
        }
        await setTimeout(pollInterval);
      } while (performance.now() < deadline);

      // The dead-pane banner can scroll earlier output above the screen.
      const screen = await runTmux(['capture-pane', '-p', '-J', '-S', `-${errorLines}`, '-t', pane], environment);
      await runTmux(['kill-session', '-t', session], environment);
      const lines = screen.split('\n').map(line => line.trimEnd()).filter(line => line.trim()).slice(-errorLines);
      throw new SessionError(['The agent did not start.', ...lines].join('\n'), 500);
    }
  };
}
