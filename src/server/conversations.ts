import { statSync } from 'node:fs';
import { lstat, open, readdir, readFile, readlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import type { Tool } from '../shared/messages.ts';
import type { AgentRecord } from './agents.ts';

export const resumeFlags = { claude: '--resume', codex: 'resume', grok: '--resume', agy: '--conversation', opencode: '-s' };

export function validConversationId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z\d_][a-z\d_-]*$/i.test(value);
}

interface Conversation {
  id: string;
  path?: string;
}

interface Lookup {
  id: string;
  tool: Tool;
  folder?: string;
  title?: string;
  claudeId?: string;
}

async function readAgentJson(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch {
    return undefined;
  }
}

async function claudeConversationId(home: string, pid: number) {
  const session = await readAgentJson(join(home, '.claude', 'sessions', `${pid}.json`));
  const id = session && typeof session === 'object' && 'sessionId' in session ? session.sessionId : undefined;
  if (validConversationId(id)) return id;
}

export async function conversationOnDisk(tool: Tool, home: string, proc: string, pid: number, start: string) {
  return (await locateOnDisk(tool, home, proc, pid, start))?.id;
}

async function locateOnDisk(tool: Tool, home: string, proc: string, pid: number, start: string,
  context?: Omit<Lookup, 'id' | 'tool'>,
): Promise<Conversation | undefined> {
  if (tool === 'claude') {
    const id = context ? context.claudeId : await claudeConversationId(home, pid);
    if (!id) return;
    const projects = join(home, '.claude', 'projects');
    const folders = await readdir(projects, { withFileTypes: true }).catch(() => []);
    for (const folder of folders) {
      if (!folder.isDirectory()) continue;
      const path = join(projects, folder.name, `${id}.jsonl`);
      const log = await lstat(path).catch(() => undefined);
      if (log?.isFile()) return { id, path };
    }
  } else if (tool === 'codex') {
    if (context?.title && context.folder) return codexConversation(home, context.folder, context.title);
  } else if (tool === 'opencode') {
    if (context?.title && context.folder) return openCodeConversation(home, context.folder, context.title);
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
        validConversationId(session.session_id)) return { id: session.session_id };
    }
  } else if (tool === 'agy') {
    const fd = join(proc, String(pid), 'fd');
    const directory = join(home, '.gemini', 'antigravity-cli', 'conversations');
    for (const name of await readdir(fd).catch(() => [])) {
      const target = await readlink(join(fd, name)).catch(() => '');
      if (dirname(target) !== directory || !target.endsWith('.db')) continue;
      const id = basename(target, '.db');
      if (validConversationId(id)) return { id };
    }
  }
}

async function reopenedConversation(tool: Tool, proc: string, pid: number) {
  const args = (await readFile(join(proc, String(pid), 'cmdline'), 'utf8').catch(() => '')).split('\0');
  const flag = args.indexOf(resumeFlags[tool]);
  const id = flag < 0 ? undefined : args[flag + 1];
  if (validConversationId(id)) return id;
}

async function codexConversation(home: string, folder: string, title: string) {
  const directory = join(home, '.codex');
  const index = await readFile(join(directory, 'session_index.jsonl'), 'utf8').catch(() => '');
  const latest = new Map<string, { name: string; updated: number }>();
  for (const line of index.split('\n')) {
    try {
      const entry = JSON.parse(line);
      if (validConversationId(entry?.id) && typeof entry.thread_name === 'string') {
        // Reinsert so a tie also follows the order of the index.
        latest.delete(entry.id);
        latest.set(entry.id, { name: entry.thread_name, updated: Date.parse(entry.updated_at) || 0 });
      }
    } catch {
      // The index may contain an incomplete line.
    }
  }
  // Codex ends a long name with three dots in the title.
  const start = title.endsWith('...') ? title.slice(0, -3) : undefined;
  const matches = new Map([...latest].filter(([, { name }]) =>
    name === title || (start && name.length > title.length && name.startsWith(start))));
  if (!matches.size) return;

  const inFolder = new Map<string, Conversation>();
  for await (const { id, path } of rollouts(home, id => matches.has(id))) {
    try {
      const file = await open(path);
      try {
        for await (const line of file.readLines({ autoClose: false })) {
          const { payload } = JSON.parse(line);
          // A chat says "cli" or, through Codex's shared server, "vscode". Subagents have an object here.
          if (payload?.cwd === folder && typeof payload.source === 'string' && payload.source !== 'exec') inFolder.set(id, { id, path });
          break;
        }
      } finally {
        await file.close();
      }
    } catch {
      // A missing or incomplete rollout cannot confirm the folder.
    }
  }
  const match = [...matches].reverse().sort((a, b) => b[1].updated - a[1].updated)
    .find(([id]) => inFolder.has(id));
  if (match) return inFolder.get(match[0]);
}

function rollouts(home: string, matches: (id: string) => boolean) {
  // Rollouts are filed under year, month and day.
  async function* walk(directory: string, dateParts: RegExp[]): AsyncGenerator<{ id: string; path: string }> {
    const [date, ...remaining] = dateParts;
    for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
      const path = join(directory, entry.name);
      if (date) {
        if (entry.isDirectory() && date.test(entry.name)) yield* walk(path, remaining);
      } else if (entry.isFile()) {
        const id = /^rollout-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-(.+)\.jsonl$/.exec(entry.name)?.[1];
        if (id && matches(id)) yield { id, path };
      }
    }
  }
  return walk(join(home, '.codex', 'sessions'), [/^\d{4}$/, /^\d\d$/, /^\d\d$/]);
}

function openCodePath(home: string) {
  return join(home, '.local/share/opencode/opencode.db');
}

export function openCodeDatabase(path: string) {
  // SQLite can create sidecars when opening a closed WAL database, even in read-only mode.
  const url = pathToFileURL(path);
  if (!statSync(path + '-wal', { throwIfNoEntry: false })?.size) {
    url.searchParams.set('immutable', '1');
  } else {
    if (!statSync(path + '-shm', { throwIfNoEntry: false })?.isFile()) {
      throw new Error('OpenCode’s WAL index is unavailable.');
    }
    // Read a live WAL through OpenCode's existing shared-memory index without updating it.
    url.searchParams.set('readonly_shm', '1');
  }
  return new DatabaseSync(url.href, { readOnly: true });
}

function openCodeConversation(home: string, folder: string, title: string) {
  try {
    const path = openCodePath(home);
    const db = openCodeDatabase(path);
    if (!db) return;
    try {
      const rows = db.prepare(`
        SELECT id, title FROM session
        WHERE parent_id IS NULL AND directory = ?
        ORDER BY time_updated DESC
      `).iterate(folder);
      for (const { id, title: stored } of rows) {
        if (typeof stored !== 'string') continue;
        // OpenCode shows up to 40 characters, shortening longer titles to 37 plus three dots.
        const displayed = stored.length > 40 ? stored.slice(0, 37) + '...' : stored;
        if (displayed === title && validConversationId(id)) return { id, path };
      }
    } finally {
      db.close();
    }
  } catch {
    // Missing, busy and incompatible databases are all treated as a missing conversation.
  }
}

export function createConversationFinder(home: string, proc: string) {
  const known = new Map<string, { folder?: string; title?: string; conversation: Conversation }>();
  const ownConversation = new Set<string>();
  const reopened = new Map<string, string | undefined>();

  async function locate({ id, tool, folder, title, claudeId }: Lookup) {
    const [number, start] = id.split('-');
    const pid = Number(number);
    const titled = tool === 'codex' || tool === 'opencode';
    const key = titled ? title : claudeId;
    const cached = known.get(id);
    if (cached && cached.folder === folder && (cached.title === key || (titled && key === undefined))) {
      return cached.conversation;
    }
    known.delete(id);
    if (titled && title) ownConversation.add(id);
    const conversation = await locateOnDisk(tool, home, proc, pid, start, { folder, title, claudeId });
    if (conversation) {
      if (key) known.set(id, { folder, title: key, conversation });
      return conversation;
    }
    if (!reopened.has(id)) reopened.set(id, await reopenedConversation(tool, proc, pid));
    const resumed = reopened.get(id);
    if (!resumed) return;
    // A new title supersedes the resume flag. For a matching rollout, verify its title in the index above.
    if (ownConversation.has(id)) return;
    if (tool === 'opencode') return { id: resumed, path: openCodePath(home) };
    if (tool === 'codex') {
      for await (const match of rollouts(home, id => id === resumed)) {
        known.set(id, { folder, title: key, conversation: match });
        return match;
      }
    }
    return { id: resumed };
  }

  async function find({ agent: { id }, session, conversationTitle, claudeId }: AgentRecord) {
    if (!session) return;
    const { tool, folder } = session;
    const sessionId = tool === 'claude' && claudeId === undefined
      ? await claudeConversationId(home, Number(id.split('-')[0])) : claudeId ?? undefined;
    return (await locate({ id, tool, folder, title: conversationTitle, claudeId: sessionId }))?.id;
  }

  function forgetExcept(ids: Set<string>) {
    for (const cache of [known, ownConversation, reopened]) {
      for (const id of cache.keys()) if (!ids.has(id)) cache.delete(id);
    }
  }

  return { find, locate, forgetExcept };
}
