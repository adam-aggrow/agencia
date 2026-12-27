export type RunningStatus = 'needs' | 'waiting' | 'done' | 'working' | 'idle' | 'running';
export type AgentStatus = RunningStatus | 'unloaded' | 'hold';

export function canMarkRead(status: AgentStatus | undefined) {
  return status === 'needs' || status === 'waiting' || status === 'done';
}

export const tools = {
  claude: 'Claude Code',
  codex: 'Codex',
  grok: 'Grok Build',
  agy: 'Antigravity',
  opencode: 'OpenCode',
} as const;

export type Tool = keyof typeof tools;
export type SessionSection = 'sessions' | 'hold';

export interface Agent {
  id: string;
  tool: typeof tools[Tool];
  /** The tmux session's name, or the agent's own title when the session has none. */
  name: string;
  /** The agent's own title when name is the session's, otherwise its folder. */
  detail: string;
  status: AgentStatus;
  statusSince?: number;
  waitingOn?: string;
  midTask?: boolean;
  background: boolean;
  unloaded: boolean;
  live: boolean;
  group: SessionSection | 'other';
  hasConversation?: boolean;
}

export interface AgentList {
  agents: Agent[];
  needsCount: number;
}

export interface FolderGroup {
  heading: string;
  folders: { name: string; path: string }[];
}

export interface StartSession {
  folder: string;
  tool: Tool;
}

export interface StartedSession {
  id: string;
}

export interface MoveSession {
  section: SessionSection;
  previous: string | null;
  next: string | null;
}

export interface TerminalSize {
  cols: number;
  rows: number;
}

export type TerminalInput =
  | { type: 'input'; data: string }
  | ({ type: 'resize' } & TerminalSize);
