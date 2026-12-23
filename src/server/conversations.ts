import { open, readdir, readFile, readlink, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Tool } from '../shared/messages.ts';
import type { AgentRecord } from './agents.ts';
import { resumeFlags, validConversationId } from './sessions.ts';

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

export async function conversationOnDisk(tool: Tool, home: string, proc: string, pid: number, start: string,
  context?: { folder: string; title?: string; claudeId?: string },
) {
  if (tool === 'claude') {
    const id = context?.claudeId ?? await claudeConversationId(home, pid);
    if (!id) return;
    const projects = join(home, '.claude', 'projects');
    const folders = await readdir(projects, { withFileTypes: true }).catch(() => []);
    for (const folder of folders) {
      if (!folder.isDirectory()) continue;
      const log = await stat(join(projects, folder.name, `${id}.jsonl`)).catch(() => undefined);
      if (log?.isFile()) return id;
    }
  } else if (tool === 'codex') {
    if (context?.title) return codexConversation(home, context.folder, context.title);
  } else if (tool === 'opencode') {
    if (context?.title) return openCodeConversation(home, context.folder, context.title);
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

  async function* rollouts(directory: string, dateParts: RegExp[]): AsyncGenerator<[string, string]> {
    const [date, ...remaining] = dateParts;
    for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
      const path = join(directory, entry.name);
      if (date) {
        if (entry.isDirectory() && date.test(entry.name)) yield* rollouts(path, remaining);
      } else if (entry.isFile()) {
        const id = /^rollout-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-(.+)\.jsonl$/.exec(entry.name)?.[1];
        if (id && matches.has(id)) yield [id, path];
      }
    }
  }

  const inFolder = new Set<string>();
  // Rollouts are filed under year, month and day.
  for await (const [id, path] of rollouts(join(directory, 'sessions'), [/^\d{4}$/, /^\d\d$/, /^\d\d$/])) {
    try {
      const file = await open(path);
      try {
        for await (const line of file.readLines({ autoClose: false })) {
          const { payload } = JSON.parse(line);
          // A chat says "cli" or, through Codex's shared server, "vscode". Subagents have an object here.
          if (payload?.cwd === folder && typeof payload.source === 'string' && payload.source !== 'exec') inFolder.add(id);
          break;
        }
      } finally {
        await file.close();
      }
    } catch {
      // A missing or incomplete rollout cannot confirm the folder.
    }
  }
  return [...matches].reverse().sort((a, b) => b[1].updated - a[1].updated)
    .find(([id]) => inFolder.has(id))?.[0];
}

function openCodeConversation(home: string, folder: string, title: string) {
  try {
    const db = new DatabaseSync(join(home, '.local/share/opencode/opencode.db'), { readOnly: true });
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
        if (displayed === title && validConversationId(id)) return id;
      }
    } finally {
      db.close();
    }
  } catch {
    // Missing, busy and incompatible databases are all treated as a missing conversation.
  }
}

export function createConversationFinder(home: string, proc: string) {
  const known = new Map<string, { folder: string; title: string; conversation: string }>();
  const ownConversation = new Set<string>();
  const reopened = new Map<string, string | undefined>();

  async function find({ agent: { id }, session, conversationTitle }: AgentRecord) {
    if (!session) return;
    const { tool, folder } = session;
    const [number, start] = id.split('-');
    const pid = Number(number);
    const titled = tool === 'codex' || tool === 'opencode';
    const claudeId = tool === 'claude' ? await claudeConversationId(home, pid) : undefined;
    const title = titled ? conversationTitle : claudeId;
    const cached = known.get(id);
    if (cached && cached.folder === folder && (cached.title === title || (titled && title === undefined))) {
      return cached.conversation;
    }
    known.delete(id);
    if (titled && title) ownConversation.add(id);
    const conversation = tool === 'claude' && !claudeId ? undefined :
      await conversationOnDisk(tool, home, proc, pid, start, { folder, title, claudeId });
    if (conversation) {
      if (title) known.set(id, { folder, title, conversation });
      return conversation;
    }
    if (ownConversation.has(id)) return;
    if (!reopened.has(id)) reopened.set(id, await reopenedConversation(tool, proc, pid));
    return reopened.get(id);
  }

  function forgetExcept(ids: Set<string>) {
    for (const cache of [known, ownConversation, reopened]) {
      for (const id of cache.keys()) if (!ids.has(id)) cache.delete(id);
    }
  }

  return { find, forgetExcept };
}
