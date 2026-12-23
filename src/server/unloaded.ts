import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, readlink, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { tools, type Agent, type StartedSession } from '../shared/messages.ts';
import { displayedSession, paneDetails, readProcess, runTmux, type AgentRecord } from './agents.ts';
import {
  checkTmuxName, duplicateSessionName, renameTmuxSession, resumeFlags, SessionError, validConversationId,
  type createSessionStarter,
} from './sessions.ts';

type Session = NonNullable<AgentRecord['session']>;
interface SavedSession extends Session {
  id: string;
  savedAt: number;
  conversation?: string;
}

// The measured agents quit in under three seconds. Leave a slow one running after ten.
const stopTimeout = 10_000;
// Let tmux process terminal output between checks without a tight loop.
const pollInterval = 200;
// Allow time for Codex to handle each Ctrl-C before trying the next one.
const interruptInterval = 1_000;
// Codex takes text that arrives together with Enter as a paste. Send Enter separately.
const pasteInterval = 500;
// A quit message can scroll above the last screen, especially on a phone.
const exitHistory = '-12';

function isSavedSession(entry: unknown): entry is SavedSession {
  if (!entry || typeof entry !== 'object') return false;
  const { id, tool, folder, name, title, savedAt, conversation } = entry as Partial<SavedSession>;
  return typeof id === 'string' && /^\d+-\d+$/.test(id) &&
    typeof tool === 'string' && Object.hasOwn(tools, tool) &&
    typeof folder === 'string' && !folder.includes('\0') && isAbsolute(folder) &&
    typeof name === 'string' && name.length > 0 && !name.includes('\0') &&
    typeof title === 'string' && Number.isFinite(savedAt) &&
    (conversation === undefined || validConversationId(conversation));
}

async function readAgentJson(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch {
    return undefined;
  }
}

export async function conversationOnDisk(tool: Session['tool'], home: string, proc: string, pid: number, start: string) {
  if (tool === 'claude') {
    const session = await readAgentJson(join(home, '.claude', 'sessions', `${pid}.json`));
    const id = session && typeof session === 'object' && 'sessionId' in session ? session.sessionId : undefined;
    if (!validConversationId(id)) return;
    const projects = join(home, '.claude', 'projects');
    const folders = await readdir(projects, { withFileTypes: true }).catch(() => []);
    for (const folder of folders) {
      if (!folder.isDirectory()) continue;
      const log = await stat(join(projects, folder.name, `${id}.jsonl`)).catch(() => undefined);
      if (log?.isFile()) return id;
    }
  } else if (tool === 'grok') {
    const file = await readAgentJson(join(home, '.grok', 'active_sessions.json'));
    const sessions = file && typeof file === 'object' && 'sessions' in file ? file.sessions : file;
    if (!sessions || typeof sessions !== 'object') return;
    for (const entry of Object.values(sessions)) {
      if (!entry || typeof entry !== 'object') continue;
      const session = entry as { pid?: unknown; pid_start?: unknown; session_id?: unknown };
      const tick = session?.pid_start;
      if ((session.pid === pid || session.pid === String(pid)) &&
        (tick === start || (Number.isSafeInteger(tick) && String(tick) === start)) &&
        validConversationId(session.session_id)) return session.session_id;
    }
  } else if (tool === 'agy') {
    const fd = join(proc, String(pid), 'fd');
    const directory = join(home, '.gemini', 'antigravity-cli', 'conversations');
    for (const name of await readdir(fd).catch(() => [])) {
      const target = await readlink(join(fd, name)).catch(() => '');
      if (dirname(target) !== directory || !target.endsWith('.db')) continue;
      const id = basename(target, '.db');
      if (validConversationId(id)) return id;
    }
  }
}

async function reopenedConversation(tool: Session['tool'], proc: string, pid: number) {
  const args = (await readFile(join(proc, String(pid), 'cmdline'), 'utf8').catch(() => '')).split('\0');
  const flag = args.indexOf(resumeFlags[tool]);
  const id = flag < 0 ? undefined : args[flag + 1];
  if (validConversationId(id)) return id;
}

export function printedConversation(tool: 'codex' | 'opencode', screen: string, before: string[]) {
  const command = tool === 'codex' ? /^(?:Continue:?\s+)?codex resume\s+(\S+)$/ :
    /^(?:Continue:?\s+)?opencode -s\s+(\S+)$/;
  const lines = screen.trimEnd().split('\n').map(line => line.trim());
  const last = lines.findLast(line => command.test(line));
  // A full-screen agent can restore the underlying screen on exit. Check both earlier screens.
  if (!last) return;
  const occurrences = (lines: string[]) => lines.filter(line => line.trim() === last).length;
  if (before.some(screen => occurrences(screen.split('\n')) >= occurrences(lines))) return;
  const id = command.exec(last)?.[1];
  if (validConversationId(id)) return id;
}

export function createUnloadedSessions(
  findAgent: (id: string) => AgentRecord | undefined,
  startSession: ReturnType<typeof createSessionStarter>,
  { home = homedir(), proc = '/proc', env = process.env } = {},
) {
  const file = join(home, '.local', 'share', 'agencia', 'unloaded.json');
  const environment = { ...env };
  delete environment.TMUX;
  delete environment.TMUX_PANE;
  const command = (...args: string[]) => runTmux(args, environment);
  // An action others should wait for has a promise. The rest refuse a second action.
  const busy = new Map<string, Promise<unknown> | undefined>();
  const unloading = new Map<string, AgentRecord>();
  const reopened = new Map<string, StartedSession>();
  let writes: Promise<unknown> = Promise.resolve();
  let reportedDamage = false;

  async function readSaved(): Promise<SavedSession[] | undefined> {
    try {
      const details = await lstat(file).catch(error => {
        if (error.code === 'ENOENT') return undefined;
        throw error;
      });
      if (details && !details.isFile()) throw new Error('Expected a regular unloaded sessions file.');
      const entries: unknown = details ? JSON.parse(await readFile(file, 'utf8')) : [];
      if (!Array.isArray(entries) || !entries.every(isSavedSession) ||
        new Set(entries.map(entry => entry.id)).size !== entries.length) {
        throw new Error('Invalid saved sessions.');
      }
      reportedDamage = false;
      return entries;
    } catch (error) {
      if (!reportedDamage) console.error('Could not read unloaded sessions.', error);
      reportedDamage = true;
    }
  }

  async function checkedSaved() {
    const entries = await readSaved();
    if (!entries) throw new SessionError('The unloaded sessions file could not be read.', 500);
    return entries;
  }

  function changeSaved(change: (entries: SavedSession[]) => SavedSession[] | undefined | Promise<SavedSession[] | undefined>) {
    const write = writes.then(async () => {
      const entries = await change(await checkedSaved());
      if (!entries) return;
      const temp = `${file}.${randomUUID()}.tmp`;
      try {
        await mkdir(dirname(file), { recursive: true, mode: 0o700 });
        await writeFile(temp, JSON.stringify(entries) + '\n', { mode: 0o600, flag: 'wx' });
        await rename(temp, file);
      } catch (error) {
        await rm(temp, { force: true }).catch(() => undefined);
        console.error('Could not save unloaded sessions.', error);
        throw new SessionError('Could not save unloaded sessions.', 500);
      }
    });
    writes = write.catch(() => undefined);
    return write;
  }

  function replaceSaved(id: string, entry?: SavedSession) {
    return changeSaved(entries => {
      const remaining = entries.filter(item => item.id !== id);
      if (entry) remaining.push(entry);
      return remaining;
    });
  }

  async function whileIdle<T>(id: string, act: () => Promise<T>, brief = false) {
    // Rows in the same tmux session share its name, including while one is being unloaded.
    const session = findAgent(id)?.pane?.session;
    const keys = session ? [id, session] : [id];
    // Pressing Unload while typing a name saves the name first. Let that brief action finish instead of refusing.
    for (let action; (action = keys.map(key => busy.get(key)).find(Boolean));) await action;
    if (keys.some(key => busy.has(key))) throw new SessionError('A session action is already in progress.', 409);
    const action = act();
    for (const key of keys) busy.set(key, brief ? action.catch(() => undefined) : undefined);
    try {
      return await action;
    } finally {
      for (const key of keys) busy.delete(key);
    }
  }

  function renameSession(id: string, name: string, refresh: () => Promise<void>) {
    return whileIdle(id, () => applyName(id, name, refresh), true);
  }

  async function applyName(id: string, name: string, refresh: () => Promise<void>) {
    const gone = () => new SessionError('That session could not be found.', 404);
    const initial = findAgent(id);
    if (initial && !initial.pane) throw gone();
    // Check both kinds of names in the same queue that writes the saved records.
    await changeSaved(async entries => {
      const record = entries.find(entry => entry.id === id);
      // Right after unload, the saved record can be newer than the last running scan.
      if (record && findAgent(id)) await refresh();
      const running = findAgent(id);
      const session = running?.pane?.session;
      if (!session && (running || !record)) throw gone();
      if (entries.some(entry => entry.id !== id && entry.name === name)) throw duplicateSessionName(name);
      if (session) {
        await renameTmuxSession(session, name, environment);
        return;
      }
      await checkTmuxName(name, environment);
      return entries.map(entry => entry.id === id ? { ...entry, name } : entry);
    });
    await refresh();
  }

  async function unload(id: string) {
    return whileIdle(id, async () => {
      const record = findAgent(id);
      const pane = record?.pane;
      if (!pane) throw new SessionError('That agent has no running tmux session.', 404);
      const session = record.session;
      if (!session) throw new SessionError('Could not read the session folder.', 400);
      await checkedSaved();

      const [number, start] = id.split('-');
      const pid = Number(number);
      const sameProcess = async () => {
        const current = await readProcess(proc, pid);
        return current?.name === session.tool && current.start.toString() === start;
      };
      const target = ['-t', pane.pane];
      const capture = () => command('capture-pane', '-p', '-J', '-S', exitHistory, ...target);
      const tool = session.tool;
      const printed = tool === 'codex' || tool === 'opencode';
      const saved: SavedSession = { ...session, id, savedAt: Date.now() };
      const ended = () => new SessionError('That agent has already ended.', 404);

      if (!await sameProcess()) throw ended();
      const previous = (await command('show-options', '-pqv', ...target, 'remain-on-exit')).trim();
      const kept = await command('set-option', '-p', ...target, 'remain-on-exit', 'on',
        ';', 'show-options', '-pqv', ...target, 'remain-on-exit');
      if (kept.trim() !== 'on') throw ended();

      unloading.set(id, record);
      let wrote = false;
      let stopped = false;
      let requested = false;
      let timedOut = false;
      try {
        const before = printed ? await Promise.all([capture(), command('capture-pane', '-apqJ', ...target)]) : [];
        // An agent still asking whether to trust the folder doesn't report the conversation it was given.
        const given = await reopenedConversation(tool, proc, pid);
        if (!printed) {
          saved.conversation = await conversationOnDisk(tool, home, proc, pid, start) ?? given;
          await replaceSaved(id, saved);
          wrote = true;
        }

        const deadline = performance.now() + stopTimeout;
        if (tool !== 'codex') {
          if (!await sameProcess()) throw ended();
          try {
            process.kill(pid, 'SIGTERM');
            requested = true;
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ESRCH') throw ended();
            throw error;
          }
        }
        let escaped = false;
        let interruptAfter = 0;
        let closedCommands = false;
        while (performance.now() < deadline && await sameProcess()) {
          if (tool === 'codex') {
            const { status } = await paneDetails(tool, basename(session.folder), pane, command);
            const key = !escaped && (status === 'needs' || status === 'working') ? 'Escape'
              : status === 'idle' && performance.now() >= interruptAfter ? 'C-c' : undefined;
            // Interrupting a task doesn't stop the commands it started. Codex lists them above its prompt.
            if (key === 'C-c' && !closedCommands &&
              /^\s*\d+ background terminals? running/m.test(await command('capture-pane', '-p', ...target))) {
              await command('send-keys', ...target, 'C-u');
              await command('send-keys', ...target, '-l', '/stop');
              await setTimeout(pasteInterval);
              await command('send-keys', ...target, 'Enter');
              closedCommands = true;
              interruptAfter = performance.now() + interruptInterval;
            } else if (key && await sameProcess()) {
              await command('send-keys', ...target, key);
              requested = true;
              if (key === 'Escape') escaped = true;
              else interruptAfter = performance.now() + interruptInterval;
            }
          }
          await setTimeout(pollInterval);
        }
        timedOut = await sameProcess();
        if (timedOut) throw new SessionError('The agent did not quit within 10 seconds.', 409);
        if (!requested) throw ended();
        stopped = true;

        if (printed) {
          // The process can vanish just before tmux has read its final output.
          await setTimeout(pollInterval);
          saved.conversation = printedConversation(tool, await capture(), before) ?? given;
          await replaceSaved(id, saved);
          wrote = true;
        }
        await command('kill-pane', ...target);
      } finally {
        try {
          if (!stopped || !wrote) {
            if (previous) await command('set-option', '-p', ...target, 'remain-on-exit', previous);
            else await command('set-option', '-pu', ...target, 'remain-on-exit');
          }
          if (wrote && (!requested || timedOut)) await replaceSaved(id);
        } finally {
          unloading.delete(id);
        }
      }
    });
  }

  async function actOnSaved(id: string, action: 'reload' | 'remove') {
    return whileIdle(id, async () => {
      const record = (await checkedSaved()).find(entry => entry.id === id);
      if (!record || findAgent(id)) throw new SessionError('That session is no longer unloaded.', 404);
      let started: StartedSession | undefined;
      if (action === 'reload') {
        // If forgetting the record failed, retry that write while the first agent is still running.
        const previous = reopened.get(id);
        started = previous && findAgent(previous.id) ? previous : await startSession(record);
        reopened.set(id, started);
      }
      await replaceSaved(id);
      reopened.delete(id);
      return started;
    });
  }

  async function list(records: AgentRecord[]) {
    const saved = await readSaved() ?? [];
    const present = new Set(records.map(({ agent }) => agent.id));
    const running = [...records, ...Array.from(unloading.values()).filter(({ agent }) => !present.has(agent.id))];
    const unloaded: Agent[] = saved.filter(entry => !present.has(entry.id) && !unloading.has(entry.id))
      .reverse().sort((a, b) => b.savedAt - a.savedAt).map(entry => ({
        id: entry.id, tool: tools[entry.tool], ...displayedSession(entry.name, entry.title, basename(entry.folder) || '/'),
        status: 'unloaded', live: false, group: 'sessions', hasConversation: Boolean(entry.conversation),
      }));
    return { running, unloaded };
  }

  return { list, unload, actOnSaved, renameSession };
}
