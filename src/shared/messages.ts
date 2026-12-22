export type AgentStatus = 'needs' | 'working' | 'idle' | 'running';

export interface Agent {
  id: string;
  tool: 'Claude Code' | 'Codex' | 'Grok Build' | 'Antigravity' | 'OpenCode';
  /** The tmux session's name, or the agent's own title when the session has none. */
  name: string;
  /** The agent's own title when name is the session's, otherwise its folder. */
  detail: string;
  status: AgentStatus;
  statusSince?: number;
  live: boolean;
}

export interface AgentList {
  agents: Agent[];
  needsCount: number;
}

export interface TerminalSize {
  cols: number;
  rows: number;
}

export type TerminalInput =
  | { type: 'input'; data: string }
  | ({ type: 'resize' } & TerminalSize);
