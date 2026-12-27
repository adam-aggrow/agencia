import { randomUUID } from 'node:crypto';
import { spawn } from 'node-pty';
import WebSocket from 'ws';
import type { TerminalInput, TerminalSize } from '../shared/messages.ts';
import type { Pane } from './agents.ts';

// A megabyte of queued terminal output is enough to absorb bursts without buffering indefinitely.
const maxQueuedOutput = 1024 * 1024;
// Even a large desktop needs far fewer cells. Bound the grids a client can ask tmux to allocate.
const maxDimension = 1024;
// tmux needs a program in a new session. The window is linked at once, so a second is ample.
const placeholder = 'sleep 1';

export function validSize(size: TerminalSize): boolean {
  return [size.cols, size.rows].every(value => Number.isInteger(value) && value > 0 && value <= maxDimension);
}

export function openTerminal(pane: Pane, size: TerminalSize, environment = process.env) {
  const session = `agencia-${randomUUID()}`;
  const env = { ...environment };
  delete env.TMUX;
  delete env.TMUX_PANE;
  return spawn('tmux', [
    // -u: draw symbols even when the service has no UTF-8 locale.
    // -T hyperlinks: pass OSC 8 links through on this viewing client.
    // Link only the agent's window. A tmux group keeps its first name after a rename, so a new session with
    // the old name would join it, show the wrong terminal and could lose its own window.
    // The placeholder is replaced before attaching. If linking fails, nothing attaches and it ends by itself.
    '-u', '-T', 'hyperlinks', '-N', 'new-session', '-d', '-E', '-s', session, '-x', String(size.cols), '-y', String(size.rows), placeholder,
    ';', 'set-option', '-t', session, 'status', 'off',
    // tmux translates wheel gestures into scrolling within this client.
    ';', 'set-option', '-t', session, 'mouse', 'on',
    ';', 'link-window', '-k', '-s', pane.window, '-t', `${session}:^`,
    ';', 'attach-session', '-E', '-f', 'active-pane', '-t', session,
    ';', 'set-option', '-t', session, 'destroy-unattached', 'on',
    ';', 'select-pane', '-t', `${session}:^.${pane.pane}`,
  ], { ...size, name: 'xterm-256color', env });
}

export function connectTerminal(socket: WebSocket, pane: Pane, size: TerminalSize, environment = process.env) {
  const terminal = openTerminal(pane, size, environment);
  let paused = false;
  let exited = false;

  terminal.onData(data => {
    if (socket.readyState !== WebSocket.OPEN) return;
    socket.send(data, error => {
      if (error) socket.terminate();
      if (paused && !exited && socket.readyState === WebSocket.OPEN && socket.bufferedAmount <= maxQueuedOutput) {
        paused = false;
        terminal.resume();
      }
    });
    if (!paused && socket.bufferedAmount > maxQueuedOutput) {
      paused = true;
      terminal.pause();
    }
  });

  terminal.onExit(() => {
    exited = true;
    socket.close();
  });
  socket.on('close', () => {
    if (!exited) terminal.kill();
  });
  socket.on('message', (data, binary) => {
    if (binary || exited) return;
    let message: TerminalInput;
    try {
      message = JSON.parse(data.toString());
    } catch {
      return;
    }
    if (message?.type === 'input' && typeof message.data === 'string') terminal.write(message.data);
    if (message?.type === 'resize' && validSize(message)) terminal.resize(message.cols, message.rows);
  });
}
