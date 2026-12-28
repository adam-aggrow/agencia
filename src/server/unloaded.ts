import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { promisify } from 'node:util';
import { canMarkRead, pasteInterval, tools, type Agent, type MoveSession, type StartedSession } from '../shared/messages.ts';
import { agentList, displayedSession, movedOrder, paneDetails, readProcess, runTmux, type AgentRecord } from './agents.ts';
import { createConversationFinder } from './conversations.ts';
import {
  checkTmuxName, duplicateSessionName, renameTmuxSession, SessionError, validConversationId,
  type createSessionStarter,
} from './sessions.ts';

export { conversationOnDisk } from './conversations.ts';

type Session = NonNullable<AgentRecord['session']>;
interface SavedSession extends Session {
  id: string;
  savedAt: number;
  conversation?: string;
  boot?: string;
  read?: number;
  place?: number;
  hold?: true;
  stay?: number;
}

const exec = promisify(execFile);
// A slow or unavailable systemd should leave the records alone for the next scan.
const systemStateTimeout = 1_000;
// The measured agents quit in under three seconds. Leave a slow one running after ten.
const stopTimeout = 10_000;
// Let tmux process terminal output between checks without a tight loop.
const pollInterval = 200;
// Allow time for Codex to handle each Ctrl-C before trying the next one.
const interruptInterval = 1_000;
// A quit message can scroll above the last screen, especially on a phone.
const exitHistory = '-12';

function isSavedSession(entry: unknown): entry is SavedSession {
  if (!entry || typeof entry !== 'object') return false;
  const { id, tool, folder, name, title, savedAt, conversation, boot, read, place, hold, stay } = entry as Partial<SavedSession>;
  return typeof id === 'string' && /^\d+-\d+$/.test(id) &&
    typeof tool === 'string' && Object.hasOwn(tools, tool) &&
    typeof folder === 'string' && !folder.includes('\0') && isAbsolute(folder) &&
    typeof name === 'string' && name.length > 0 && !name.includes('\0') &&
    typeof title === 'string' && Number.isFinite(savedAt) &&
    (conversation === undefined || validConversationId(conversation)) &&
    (read === undefined || Number.isFinite(read)) &&
    (place === undefined || (Number.isSafeInteger(place) && place >= 0)) &&
    (hold === undefined || hold === true) &&
    (stay === undefined || Number.isFinite(stay)) &&
    (boot === undefined || (typeof boot === 'string' && boot.length > 0));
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

// A mark holds the time of what the agent was showing. It ends when the agent works again or shows something newer.
function currentMark(agent: Agent | undefined, mark: number | undefined) {
  if ((agent?.status === 'working' && !agent.background) || (mark !== undefined && agent && canMarkRead(agent.status) &&
    agent.statusSince !== undefined && agent.statusSince > mark)) return;
  return mark;
}

export function createUnloadedSessions(
  findAgent: (id: string) => AgentRecord | undefined,
  startSession: ReturnType<typeof createSessionStarter>,
  { home = homedir(), proc = '/proc', env = process.env } = {},
  conversations = createConversationFinder(home, proc),
) {
  const file = join(home, '.local', 'share', 'agencia', 'unloaded.json');
  const environment = { ...env };
  delete environment.TMUX;
  delete environment.TMUX_PANE;
  const command = (...args: string[]) => runTmux(args, environment);
  const bootId = readFile(join(proc, 'sys/kernel/random/boot_id'), 'utf8')
    .then(boot => boot.trim() || undefined, () => undefined);
  const temporaryReads = new Map<string, number>();
  const observedPrompts = new Map<string, number>();
  // An action others should wait for has a promise. The rest refuse a second action.
  const busy = new Map<string, Promise<unknown> | undefined>();
  const unloading = new Map<string, AgentRecord>();
  const reopened = new Map<string, StartedSession>();
  let writes: Promise<unknown> = Promise.resolve();
  let reportedDamage = false;
  let reportedWriteFailure = false;

  function isUnloaded(entry: SavedSession, boot: string | undefined) {
    return entry.boot === undefined || (boot !== undefined && entry.boot !== boot);
  }

  async function sameProcess(id: string, tool?: Session['tool']) {
    const [number, start] = id.split('-');
    const current = await readProcess(proc, Number(number));
    return current !== undefined && current.start.toString() === start && (tool === undefined || current.name === tool);
  }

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

  function changeSaved(change: (entries: SavedSession[]) => SavedSession[] | undefined | Promise<SavedSession[] | undefined>,
    remembering = false,
  ) {
    const write = writes.then(async () => {
      const saved = remembering ? await readSaved() : await checkedSaved();
      if (!saved) return;
      const entries = await change(saved);
      if (!entries) return;
      const temp = `${file}.${randomUUID()}.tmp`;
      try {
        await mkdir(dirname(file), { recursive: true, mode: 0o700 });
        await writeFile(temp, JSON.stringify(entries) + '\n', { mode: 0o600, flag: 'wx' });
        await rename(temp, file);
        reportedWriteFailure = false;
      } catch (error) {
        await rm(temp, { force: true }).catch(() => undefined);
        if (!remembering || !reportedWriteFailure) console.error('Could not save unloaded sessions.', error);
        reportedWriteFailure = true;
        throw new SessionError('Could not save unloaded sessions.', 500);
      }
    });
    writes = write.catch(() => undefined);
    return write;
  }

  function replaceSaved(id: string, entry?: SavedSession) {
    return changeSaved(entries => {
      const remaining = entries.filter(item => item.id !== id);
      const before = entries.find(item => item.id === id);
      if (entry) remaining.push({ ...entry, read: before?.read, place: before?.place, hold: before?.hold, stay: before?.stay });
      return remaining;
    });
  }

  function remember(records: AgentRecord[]) {
    const present = new Set(records.map(({ agent }) => agent.id));
    const idle = ({ agent, pane }: AgentRecord) =>
      Boolean(pane && !busy.has(agent.id) && !busy.has(pane.session));
    const candidates = records.filter(record => record.session && idle(record));
    return changeSaved(async entries => {
      const boot = await bootId;
      if (!boot) return;
      const next = new Map(entries.map(entry => [entry.id, entry]));
      let changed = false;
      for (const record of candidates) {
        const id = record.agent.id;
        const session = record.session!;
        const before = next.get(id);
        // An unload may have finished since this scan. Check the record and the process before adding it.
        if (!idle(record) || (before && before.boot !== boot) ||
          (!before && !await sameProcess(id, session.tool).catch(() => false))) continue;
        const conversation = await conversations.find(record);
        if (!idle(record)) continue;
        const read = currentMark(record.agent, before?.read);
        const stay = currentMark(record.agent, before?.stay);
        changed ||= !before || before.name !== session.name || before.folder !== session.folder ||
          before.conversation !== conversation || before.read !== read || before.stay !== stay;
        next.set(id, { ...before, ...session, id, conversation, boot, read, stay, savedAt: before?.savedAt ?? Date.now() });
      }
      const ended = await Promise.all(entries.filter(entry =>
        entry.boot === boot && !present.has(entry.id) && !busy.has(entry.id),
      ).map(async entry => (await sameProcess(entry.id).catch(() => true)) ? undefined : entry.id));
      if (ended.some(Boolean)) {
        const state = await exec('systemctl', ['is-system-running'], { env: environment, timeout: systemStateTimeout })
          .then(result => result.stdout, (error: { stdout?: string; killed?: boolean }) => error.killed ? '' : error.stdout);
        if (state?.trim() && state.trim() !== 'stopping') {
          for (const id of ended) {
            if (id && !busy.has(id)) changed = next.delete(id) || changed;
          }
        }
      }
      if (changed) return [...next.values()];
    }, true).catch(() => undefined);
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

  async function markRead(record: AgentRecord, shown: Agent) {
    if (!canMarkRead(shown.status) || shown.statusSince === undefined) return;
    const { id, statusSince: read } = shown;
    const boot = await bootId;
    if (!record.pane || !record.session || !boot) {
      temporaryReads.set(id, read);
      return;
    }
    await whileIdle(id, () => changeSaved(async entries => {
      const before = entries.find(entry => entry.id === id);
      const current = findAgent(id);
      if (!current?.session || before?.read === read || (before && before.boot !== boot) ||
        currentMark(current.agent, read) === undefined) return;
      const entry = { ...before, ...current.session, id, boot, read, savedAt: before?.savedAt ?? Date.now(),
        conversation: before?.conversation ?? await conversations.find(current) };
      return [...entries.filter(entry => entry.id !== id), entry];
    }), true);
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
      const boot = await bootId;
      const unloaded = entries.filter(entry => isUnloaded(entry, boot));
      const record = unloaded.find(entry => entry.id === id);
      // Right after unload, the saved record can be newer than the last running scan.
      if (record && findAgent(id)) await refresh();
      const running = findAgent(id);
      const session = running?.pane?.session;
      if (!session && (running || !record)) throw gone();
      if (unloaded.some(entry => entry.id !== id && entry.name === name)) throw duplicateSessionName(name);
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

      const pid = Number(id.split('-')[0]);
      const stillRunning = () => sameProcess(id, session.tool);
      const target = ['-t', pane.pane];
      const capture = () => command('capture-pane', '-p', '-J', '-S', exitHistory, ...target);
      const tool = session.tool;
      const printed = tool === 'codex' || tool === 'opencode';
      const saved: SavedSession = { ...session, id, savedAt: Date.now() };
      const ended = () => new SessionError('That agent has already ended.', 404);

      if (!await stillRunning()) throw ended();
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
        const conversation = await conversations.find(record);
        if (!printed) {
          saved.conversation = conversation;
          await replaceSaved(id, saved);
          wrote = true;
        }

        const deadline = performance.now() + stopTimeout;
        if (tool !== 'codex') {
          if (!await stillRunning()) throw ended();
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
        while (performance.now() < deadline && await stillRunning()) {
          if (tool === 'codex') {
            const { status } = await paneDetails(tool, basename(session.folder), pane, command);
            const key = !escaped && (status === 'needs' || status === 'working') ? 'Escape'
              : status === 'idle' && performance.now() >= interruptAfter ? 'C-c' : undefined;
            // Interrupting a task doesn't stop the commands it started. Codex lists them above its prompt.
            if (key === 'C-c' && !closedCommands &&
              /^\s*\d+ background terminals? running/m.test(await command('capture-pane', '-p', ...target))) {
              await command('send-keys', ...target, 'C-u');
              await command('send-keys', ...target, '-l', '/stop');
              // Codex takes text that arrives together with Enter as a paste. Send Enter separately.
              await setTimeout(pasteInterval);
              await command('send-keys', ...target, 'Enter');
              closedCommands = true;
              interruptAfter = performance.now() + interruptInterval;
            } else if (key && await stillRunning()) {
              await command('send-keys', ...target, key);
              requested = true;
              if (key === 'Escape') escaped = true;
              else interruptAfter = performance.now() + interruptInterval;
            }
          }
          await setTimeout(pollInterval);
        }
        timedOut = await stillRunning();
        if (timedOut) throw new SessionError('The agent did not quit within 10 seconds.', 409);
        if (!requested) throw ended();
        stopped = true;

        if (printed) {
          // The process can vanish just before tmux has read its final output.
          await setTimeout(pollInterval);
          saved.conversation = printedConversation(tool, await capture(), before) ?? conversation;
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
          if (wrote && (!requested || timedOut)) {
            const boot = await bootId;
            await replaceSaved(id, boot && (timedOut || await stillRunning()) ? { ...saved, boot } : undefined);
          }
        } finally {
          unloading.delete(id);
        }
      }
    });
  }

  async function actOnSaved(id: string, action: 'reload' | 'remove') {
    return whileIdle(id, async () => {
      const runningBoot = await bootId;
      const record = (await checkedSaved()).find(entry => entry.id === id);
      if (!record || !isUnloaded(record, runningBoot) || findAgent(id)) {
        throw new SessionError('That session is no longer unloaded.', 404);
      }
      let started: StartedSession | undefined;
      if (action === 'reload') {
        // If forgetting the record failed, retry that write while the first agent is still running.
        const previous = reopened.get(id);
        started = previous && findAgent(previous.id) ? previous : await startSession(record);
        reopened.set(id, started);
      }
      await changeSaved(entries => {
        const remaining = entries.filter(entry => entry.id !== id);
        const next = started && findAgent(started.id);
        const saved = entries.find(entry => entry.id === id);
        if (next && saved && (saved.read !== undefined || saved.place !== undefined || saved.hold)) {
          const before = remaining.find(entry => entry.id === next.agent.id);
          const read = currentMark(next.agent, saved.read);
          const stay = currentMark(next.agent, saved.stay);
          if (before) {
            before.read ??= read;
            before.place ??= saved.place;
            before.hold ??= saved.hold;
            before.stay ??= stay;
          } else if (runningBoot) remaining.push({ ...saved, ...next.session, id: next.agent.id, boot: runningBoot,
            savedAt: Date.now(), read, stay });
        }
        return remaining;
      });
      reopened.delete(id);
      return started;
    });
  }

  async function list(records: AgentRecord[], savedEntries?: SavedSession[]) {
    const saved = savedEntries ?? await readSaved() ?? [];
    const boot = await bootId;
    const present = new Set(records.map(({ agent }) => agent.id));
    const shown = [...records, ...Array.from(unloading.values()).filter(({ agent }) => !present.has(agent.id))];
    const byId = new Map(saved.map(entry => [entry.id, entry]));
    const running = shown.map(record => {
      let { agent } = record;
      const { id } = agent;
      const read = currentMark(agent, temporaryReads.get(id) ?? byId.get(id)?.read);
      if (read === undefined) temporaryReads.delete(id);
      if (agent.status === 'needs' && agent.midTask && agent.statusSince === undefined) {
        // A pane can report an open prompt without a time. Restore its age from a saved mark on restart.
        const statusSince = read ?? observedPrompts.get(id) ?? currentMark(agent, byId.get(id)?.stay) ?? Date.now();
        observedPrompts.set(id, statusSince);
        agent = { ...agent, statusSince };
      } else {
        observedPrompts.delete(id);
      }
      if (read !== undefined && read === agent.statusSince && canMarkRead(agent.status)) {
        agent = { ...agent, status: agent.background ? 'working' : 'idle' };
        delete agent.waitingOn;
      }
      return agent === record.agent ? record : { ...record, agent };
    });
    for (const cache of [temporaryReads, observedPrompts]) {
      for (const id of cache.keys()) if (!present.has(id)) cache.delete(id);
    }
    const unloaded: Agent[] = saved.filter(entry => isUnloaded(entry, boot) && !present.has(entry.id) && !unloading.has(entry.id))
      .reverse().sort((a, b) => b.savedAt - a.savedAt).map(entry => ({
        id: entry.id, tool: tools[entry.tool], ...displayedSession(entry.name, entry.title, basename(entry.folder) || '/'),
        status: 'unloaded', live: false, background: false, unloaded: true, group: 'sessions',
        hasConversation: Boolean(entry.conversation),
      }));
    return { running, unloaded, placements: byId };
  }

  function holdSession(id: string, hold: boolean) {
    return whileIdle(id, () => changeSaved(async entries => {
      const entry = entries.find(entry => entry.id === id);
      const running = findAgent(id);
      if (running ? !running.pane : !entry || !isUnloaded(entry, await bootId)) {
        throw new SessionError('That session could not be found.', 404);
      }
      if (!entry) throw new SessionError('Could not save the session yet. Try again.', 409);
      if (Boolean(entry.hold) === hold) return;
      return entries.map(item => item === entry ? { ...entry, hold: hold ? true : undefined } : item);
    }), true);
  }

  function moveSession(id: string, move: MoveSession, records: () => AgentRecord[]) {
    return whileIdle(id, () => changeSaved(async entries => {
      const { running, unloaded, placements } = await list(records(), entries);
      const { agents } = agentList(running, unloaded, placements);
      const moved = running.find(({ agent }) => agent.id === id && agent.group === 'sessions')?.agent ??
        unloaded.find(agent => agent.id === id);
      if (!moved) throw new SessionError('That session could not be found.', 404);
      const order = movedOrder(agents, moved, move, placements);
      if (!order) throw new SessionError('The sessions beside that position have gone. Try moving the session again.', 409);
      // Another session may not have a record yet. It stays unplaced instead of blocking every move.
      if (!entries.some(entry => entry.id === id)) {
        throw new SessionError('Could not save the order yet. Try moving the session again.', 409);
      }
      const hold = move.section === 'hold' ? true : undefined;
      return entries.map(entry => order.places.has(entry.id)
        ? { ...entry, place: order.places.get(entry.id), ...(entry.id === id && { hold, stay: order.stay }) }
        : entry);
    }), true);
  }

  return { list, remember, unload, actOnSaved, renameSession, markRead, holdSession, moveSession };
}
