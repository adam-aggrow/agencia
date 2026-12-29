import { lstat, open, stat } from 'node:fs/promises';
import { openCodeDatabase } from './conversations.ts';

// 128 KiB covers 99% of measured Claude replies. 8 MiB is over 16 times the longest observed.
const firstTail = 128 * 1024;
const maxTail = 8 * 1024 * 1024;

interface Reply {
  asks: boolean;
  /** The agent's own closing line says so, so nothing was guessed from its text. */
  stated?: true;
  time: number;
  waitingOn?: string;
}

export function replyStatus(text: string): Omit<Reply, 'time'> {
  const trimmed = text.trimEnd();
  const lastLine = trimmed.slice(trimmed.lastIndexOf('\n') + 1).trimStart()
    .replace(/^(?:[>*_~`]\s*|(?:[-+]|\d+[.)])\s+)*/u, '');
  if (/^not waiting on you(?![\p{L}\p{N}])/iu.test(lastLine)) return { asks: false, stated: true };
  const waiting = /^waiting on(?=\s|:|[*_~`]|$)(.*)$/isu.exec(lastLine);
  if (waiting) {
    const target = waiting[1].replace(/\p{Cc}/gu, ' ').trimEnd();
    const separator = target.search(/:(?=[*_~`]*(?: |$))/u);
    const rawName = separator === -1 ? target.replace(/\.(?=[\s*_~`]*$)/u, '') : target.slice(0, separator);
    const name = rawName.replace(/^[\s*_~`"'“”‘’]+|(?<![\s*_~`"'“”‘’])[\s*_~`"'“”‘’]+$/gu, '');
    if (/^you(?![\p{L}\p{M}\p{N}\p{Pc}])/iu.test(name)) return { asks: true, stated: true };
    // 80 characters exceed what a row can show and bound the text sent in each snapshot.
    const waitingOn = /^.{1,80}/su.exec(name)?.[0];
    if (waitingOn) return { asks: false, stated: true, waitingOn };
  }
  return { asks: asksInLastParagraph(text) };
}

function asksInLastParagraph(text: string) {
  const paragraphs: string[] = [];
  let block = '';
  type Block = 'prose' | 'list' | 'code';
  let kind: Block = 'prose';
  let fence: string | undefined;
  let previousKind: Block = kind;

  function finish() {
    if (!block) return;
    paragraphs.push(block);
    previousKind = kind;
    block = '';
  }

  for (const line of text.split(/\r?\n/)) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker && marker[1].startsWith(fence) && !marker[2].trim()) fence = undefined;
    } else if (marker) {
      finish();
      kind = 'code';
      block = '\n';
      fence = marker[1];
    } else if (!line.trim()) {
      if (kind === 'prose') finish();
    } else {
      const nextKind: Block = /^ {0,3}(?:[-+*]|\d+[.)])\s/.test(line) ||
        (kind === 'list' && /^\s/.test(line)) ? 'list' : 'prose';
      if (kind !== nextKind) finish();
      kind = nextKind;
      block = block ? block + '\n' + line : line;
    }
  }
  finish();
  const last = previousKind === 'prose' ? paragraphs.at(-1) : paragraphs.slice(-2).join('\n\n');
  return /[?？]/u.test((last ?? '')
    .replace(/(?<!`)(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/g, '')
    .replace(/(?:\b[a-z][a-z\d+.-]*:\/\/|\bwww\.)(?:[^\s<>()\[\]？]|\([^()\s]*\))+/giu, ''));
}

type Inspect = (record: unknown) => boolean;

async function scanTail(file: Awaited<ReturnType<typeof open>>, size: number, inspect: Inspect) {
  let position = size;
  let fragment = Buffer.alloc(0);
  let atEnd = true;
  for (let window = firstTail; ; window = Math.min(window * 2, maxTail)) {
    const start = Math.max(0, size - window);
    const chunk = Buffer.alloc(position - start);
    const { bytesRead } = await file.read(chunk, 0, chunk.length, start);
    if (bytesRead !== chunk.length) return false;
    const buffer = fragment.length ? Buffer.concat([chunk, fragment]) : chunk;
    let end = buffer.length;
    for (let i = end - 1; i >= 0; i--) {
      if (buffer[i] !== 10) continue; // JSONL uses an ASCII line feed.
      if (inspectLine(buffer.toString('utf8', i + 1, end))) return true;
      end = i;
    }
    position = start;
    if (start === 0) {
      inspectLine(buffer.toString('utf8', 0, end));
      return true;
    }
    if (window === maxTail) return false;
    fragment = buffer.subarray(0, end);
  }

  function inspectLine(line: string) {
    const last = atEnd;
    atEnd = false;
    if (!line.trim()) return false;
    let record: unknown;
    try {
      record = JSON.parse(line);
    } catch {
      // The writer may still be appending this line. Wait for its next change.
      return last;
    }
    return inspect(record);
  }
}

const textParts = (content: unknown): string[] => {
  if (typeof content === 'string') return [content];
  if (!Array.isArray(content)) return [];
  return content.filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text);
};

async function claudeReply(file: Awaited<ReturnType<typeof open>>, size: number): Promise<Reply | undefined> {
  let messageId: string | undefined;
  let time: number | undefined;
  const text: string[][] = [];
  const covered = await scanTail(file, size, record => {
    const entry = record as { type?: string; isSidechain?: boolean; timestamp?: string; message?: {
      id?: string; stop_reason?: string; content?: unknown;
    } } | null;
    if (!entry || entry.isSidechain) return false;
    if (entry.type === 'user' && time === undefined && textParts(entry.message?.content).some(part =>
      part.startsWith('[Request interrupted') || part === '/clear' || part.includes('<command-name>/clear</command-name>'))) {
      return true;
    }
    if (entry.type !== 'assistant') return false;
    if (time === undefined) {
      if (entry.message?.stop_reason !== 'end_turn' || typeof entry.timestamp !== 'string') return true;
      time = Date.parse(entry.timestamp);
      if (!Number.isFinite(time)) return true;
      messageId = entry.message.id;
    } else if (entry.message?.id !== messageId) {
      return true;
    }
    text.push(textParts(entry.message?.content));
    return !messageId;
  });
  if (covered && time !== undefined && Number.isFinite(time) && text.some(parts => parts.length)) {
    return { time, ...replyStatus(text.reverse().flat().join('\n\n')) };
  }
}

async function codexReply(file: Awaited<ReturnType<typeof open>>, size: number) {
  let reply: Reply | undefined;
  await scanTail(file, size, record => {
    const entry = record as { type?: string; payload?: {
      type?: string; last_agent_message?: unknown; completed_at?: unknown;
    } } | null;
    if (entry?.type !== 'event_msg') return false;
    const { type, last_agent_message: text, completed_at: time } = entry.payload ?? {};
    if (type === 'task_complete' && typeof text === 'string' && typeof time === 'number' && Number.isFinite(time)) {
      reply = { time: time * 1_000, ...replyStatus(text) }; // Codex uses seconds. The list uses milliseconds.
    }
    return type === 'task_started' || type === 'task_complete' || type === 'turn_aborted';
  });
  return reply;
}

function openCodeReply(path: string, session: string): Reply | undefined {
  const db = openCodeDatabase(path);
  try {
    const row = db.prepare(`
      SELECT id, data FROM message WHERE session_id = ? ORDER BY time_created DESC, id DESC LIMIT 1
    `).get(session);
    if (typeof row?.data !== 'string') return;
    const message = JSON.parse(row.data);
    const time = message?.time?.completed;
    if (message?.role !== 'assistant' || message.finish !== 'stop' || message.error || !Number.isFinite(time)) return;
    const parts = db.prepare('SELECT data FROM part WHERE message_id = ? ORDER BY id').all(row.id);
    const text = textParts(parts.map(part => typeof part.data === 'string' ? JSON.parse(part.data) : null));
    if (text.length) return { time, ...replyStatus(text.join('\n\n')) };
  } finally {
    db.close();
  }
}

export function createReplyReader(openTail = open) {
  const cached = new Map<string, { key: string; stamp: string; reply?: Reply }>();

  async function read(agent: string, tool: 'claude' | 'codex' | 'opencode', { path, id }: { path?: string; id: string }) {
    if (!path) return;
    try {
      const info = await lstat(path);
      if (!info.isFile()) return;
      const key = tool + ':' + path + ':' + id;
      let stamp = `${info.ino}:${info.size}:${info.mtimeMs}`;
      if (tool === 'opencode') {
        const wal = await stat(path + '-wal').catch(error => {
          if (error.code !== 'ENOENT') throw error;
        });
        if (wal) stamp += `:${wal.ino}:${wal.size}:${wal.mtimeMs}`;
      }
      const previous = cached.get(agent);
      if (previous?.key === key && previous.stamp === stamp) return previous.reply;
      let reply: Reply | undefined;
      if (tool === 'opencode') {
        reply = openCodeReply(path, id);
      } else {
        const file = await openTail(path, 'r');
        try {
          reply = await (tool === 'claude' ? claudeReply : codexReply)(file, info.size);
        } finally {
          await file.close();
        }
      }
      cached.set(agent, { key, stamp, reply });
      return reply;
    } catch {
      // A disappearing file, a busy database or an unfamiliar format leaves the agent's own status.
    }
  }

  function forgetExcept(ids: Set<string>) {
    for (const id of cached.keys()) if (!ids.has(id)) cached.delete(id);
  }

  return { read, forgetExcept };
}
