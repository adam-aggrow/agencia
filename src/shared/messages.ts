export type AgentStatus = 'needs' | 'working' | 'idle' | 'running';

export interface Agent {
  id: string;
  tool: 'Claude Code' | 'Codex' | 'Grok Build' | 'Antigravity' | 'OpenCode';
  name: string;
  folder: string;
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
