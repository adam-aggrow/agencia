import { execFile } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { isIPv4 } from 'node:net';
import { homedir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import WebSocket, { WebSocketServer } from 'ws';
import { canMarkRead, type AgentList } from '../shared/messages.ts';
import { agentList, createAgentScanner, runTmux, type AgentRecord } from './agents.ts';
import { createConversationFinder } from './conversations.ts';
import { createImageStore } from './images.ts';
import { createSessionStarter, listFolders, readHoldRequest, readMoveRequest, readRenameRequest, readStartRequest, SessionError } from './sessions.ts';
import { connectTerminal, validSize } from './terminal.ts';
import { createUnloadedSessions } from './unloaded.ts';

// This port sits beside Workbench's two ports, 8765 and 8766.
const port = 8767;
const loopback = '127.0.0.1';
// Scan once a second so newly started agents show up promptly.
const scanInterval = 1_000;
// Recheck after a slow Tailscale boot, and detect links that have gone away.
const tailnetInterval = 30_000;
// Reap clients that have gone away without closing their WebSocket.
const heartbeatInterval = 30_000;
// Permit large terminal pastes while bounding the memory used by a single incoming frame.
const maxMessageSize = 1024 * 1024;

type Asset = { body: Buffer; type: string };
interface Tailnet {
  address: string;
  names: string[];
}

const contentTypes = {
  js: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8',
  woff: 'font/woff',
  woff2: 'font/woff2',
} as const;

export async function loadAssets(): Promise<Map<string, Asset>> {
  const build = new URL('../../dist/', import.meta.url);
  const assets = new Map<string, Asset>();
  assets.set('/', {
    body: await readFile(new URL('../web/index.html', import.meta.url)),
    type: 'text/html; charset=utf-8',
  });
  for (const name of await readdir(build)) {
    const extension = name.split('.').at(-1) ?? '';
    if (Object.hasOwn(contentTypes, extension)) {
      assets.set(`/${name}`, {
        body: await readFile(new URL(name, build)),
        type: contentTypes[extension as keyof typeof contentTypes],
      });
    }
  }
  return assets;
}

const exec = promisify(execFile);

async function readTailnet(): Promise<Tailnet | undefined> {
  try {
    const { stdout } = await exec('tailscale', ['ip', '-4']);
    const address = stdout.trim();
    if (!isIPv4(address)) return;
    const self = await exec('tailscale', ['status', '--json'])
      .then(({ stdout }) => JSON.parse(stdout).Self).catch(() => undefined);
    const long = typeof self?.DNSName === 'string' ? self.DNSName.replace(/\.$/, '') : '';
    const short = long ? long.split('.')[0] : typeof self?.HostName === 'string' ? self.HostName : '';
    return { address, names: [long, short].filter(Boolean) };
  } catch {
    return undefined;
  }
}

function tailnetAddress(address: string): boolean {
  // Tailscale IPv4 addresses are in 100.64.0.0/10. Reject anything else, including wildcards.
  const [first, second] = address.split('.').map(Number);
  return isIPv4(address) && first === 100 && second >= 64 && second <= 127;
}

function listen(server: Server, host: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen({ port, host }, () => {
      server.off('error', reject);
      resolve();
    });
  });
}

export async function startAgencia({
  scan,
  getTailnet = readTailnet,
  bind = listen,
  attach = connectTerminal,
  sessions,
  assets,
}: {
  scan?: () => Promise<AgentRecord[]>;
  getTailnet?: typeof readTailnet;
  bind?: typeof listen;
  attach?: typeof connectTerminal;
  sessions?: Parameters<typeof createSessionStarter>[1] & Parameters<typeof createUnloadedSessions>[2];
  assets: Map<string, Asset>;
}) {
  const conversations = createConversationFinder(sessions?.home ?? homedir(), sessions?.proc ?? '/proc');
  const scanAgents = scan ?? createAgentScanner({
    home: sessions?.home, proc: sessions?.proc, conversations,
    command: (...args) => runTmux(args, sessions?.env),
  });
  let agents = new Map<string, AgentRecord>();
  let snapshot: AgentList = { agents: [], needsCount: 0 };
  let list = JSON.stringify(snapshot);
  let stopped = false;
  let scans = Promise.resolve();
  let tailnet: Tailnet | undefined;
  let tailnetServer: ReturnType<typeof httpServer> | undefined;
  const ws = new WebSocketServer({ noServer: true, maxPayload: maxMessageSize });
  const viewers = new Map<WebSocket, { sent?: string; sending: boolean }>();
  const terminals = new Map<WebSocket, { id: string; pane: string }>();
  const awaitingPong = new Set<WebSocket>();
  const startSession = createSessionStarter((pane, session) => {
    for (const record of agents.values()) {
      if (record.pane?.pane === pane && record.pane.session === session) return record.agent.id;
    }
  }, sessions);
  const saved = createUnloadedSessions(id => agents.get(id), startSession, sessions, conversations);
  const images = createImageStore(sessions);

  function sendList(socket: WebSocket) {
    const viewer = viewers.get(socket);
    if (!viewer || viewer.sending || viewer.sent === list || socket.readyState !== WebSocket.OPEN) return;
    viewer.sending = true;
    viewer.sent = list;
    socket.send(list, error => {
      viewer.sending = false;
      if (error) socket.terminate();
      else sendList(socket);
    });
  }

  function refreshAgents({ rescan = true, alwaysSend = false } = {}) {
    // Queue requests as they arrive, including when a rename finishes during a scan.
    const next = scans.then(async () => {
      if (stopped) return;
      const records = rescan ? await scanAgents() : [...agents.values()];
      if (stopped) return;
      if (rescan) {
        agents = new Map(records.map(record => [record.agent.id, record]));
        if (scan) conversations.forgetExcept(new Set(agents.keys()));
      }
      const { running, unloaded, placements } = await saved.list(records);
      if (stopped) return;
      snapshot = agentList(running, unloaded, placements);
      list = JSON.stringify(snapshot);
      viewers.forEach((viewer, socket) => {
        if (alwaysSend) viewer.sent = undefined;
        sendList(socket);
      });
      for (const [socket, terminal] of terminals) {
        if (agents.get(terminal.id)?.pane?.pane !== terminal.pane) socket.close();
      }
      if (rescan) void saved.remember(records);
    });
    scans = next.catch(error => {
      console.error('Could not read the agent list.', error);
    });
    return next;
  }

  function allowedHost(host = '') {
    const match = /^([a-z0-9.-]+)(?::[0-9]+)?$/i.exec(host);
    if (!match) return false;
    const name = match[1].toLowerCase();
    return [loopback, 'localhost', tailnet?.address, ...(tailnet?.names ?? [])]
      .some(allowed => allowed?.toLowerCase() === name);
  }

  function sameOrigin(host: string, origin: string | undefined) {
    return origin?.toLowerCase() === `http://${host.toLowerCase()}`;
  }

  function httpServer() {
    const sockets = new Set<WebSocket>();
    const server = createServer(async (request, response) => {
      const host = request.headers.host;
      if (!host || !allowedHost(host)) {
        response.writeHead(403).end();
        return;
      }
      const [path, query] = (request.url ?? '/').split('?', 2);
      const json = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
      if (request.method === 'GET' && path === '/folders') {
        const find = new URLSearchParams(query).get('find') ?? '';
        try {
          const groups = await listFolders(find, sessions?.home, sessions?.env);
          response.writeHead(200, json).end(JSON.stringify(groups));
        } catch (error) {
          const status = error instanceof SessionError ? error.status : 500;
          const message = error instanceof SessionError ? error.message : 'Could not list folders.';
          response.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }).end(message);
        }
        return;
      }
      const action = /^\/sessions\/(\d+-\d+)\/(unload|reload|remove|rename|read|move|hold|images)$/.exec(path);
      if (request.method === 'POST' && (path === '/sessions' || action)) {
        if (stopped || !sameOrigin(host, request.headers.origin)) {
          response.writeHead(403).end();
          return;
        }
        try {
          if (!action) {
            const started = await startSession(await readStartRequest(request));
            response.writeHead(201, json).end(JSON.stringify(started));
          } else {
            const [, id, kind] = action;
            if (kind === 'images') {
              if (!agents.get(id)?.pane) throw new SessionError('That session has no running terminal.', 404);
              const image = await images.save(request);
              response.writeHead(201, json).end(JSON.stringify(image));
            } else if (kind === 'unload') {
              await saved.unload(id);
              response.writeHead(204).end();
            } else if (kind === 'read') {
              const shown = snapshot.agents.find(agent => agent.id === id);
              if (!shown) throw new SessionError('That session could not be found.', 404);
              const record = agents.get(id);
              if (record && canMarkRead(shown.status)) {
                await saved.markRead(record, shown);
                await refreshAgents({ rescan: false });
              }
              response.writeHead(204).end();
            } else if (kind === 'rename') {
              await saved.renameSession(id, await readRenameRequest(request), refreshAgents);
              response.writeHead(204).end();
            } else if (kind === 'move') {
              const move = await readMoveRequest(request);
              await refreshAgents();
              await saved.moveSession(id, move, () => [...agents.values()]);
              await refreshAgents({ rescan: false, alwaysSend: true });
              response.writeHead(204).end();
            } else if (kind === 'hold') {
              const hold = await readHoldRequest(request);
              await refreshAgents();
              await saved.holdSession(id, hold);
              await refreshAgents({ rescan: false, alwaysSend: true });
              response.writeHead(204).end();
            } else {
              const started = await saved.actOnSaved(id, kind === 'reload' ? 'reload' : 'remove');
              if (started) {
                await refreshAgents({ rescan: false });
                response.writeHead(201, json).end(JSON.stringify(started));
              } else response.writeHead(204).end();
            }
          }
        } catch (error) {
          const status = error instanceof SessionError ? error.status : 500;
          const kind = action?.[2] ?? 'start';
          const message = error instanceof SessionError ? error.message :
            kind === 'images' ? 'Could not save the image.' :
              kind === 'read' ? 'Could not mark the session as read.' : `Could not ${kind} the session.`;
          if (status === 413) {
            response.setHeader('Connection', 'close');
            request.resume();
          }
          response.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' }).end(message);
        }
        return;
      }
      const asset = assets.get(path);
      if (!asset || (request.method !== 'GET' && request.method !== 'HEAD')) {
        response.writeHead(404).end();
        return;
      }
      response.writeHead(200, {
        'Content-Type': asset.type,
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-cache',
        'Content-Security-Policy': `default-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self' ws://${host}; frame-ancestors 'none'; base-uri 'none'`,
      }).end(request.method === 'HEAD' ? undefined : asset.body);
    });
    server.on('upgrade', (request, socket, head) => {
      const { host, origin } = request.headers;
      if (stopped || !host || !allowedHost(host) || !sameOrigin(host, origin)) {
        socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
        return;
      }
      const [path, query] = (request.url ?? '/').split('?', 2);
      const parameters = new URLSearchParams(query);
      const id = /^\/terminal\/(\d+-\d+)$/.exec(path)?.[1];
      const pane = id ? agents.get(id)?.pane : undefined;
      const size = { cols: Number(parameters.get('cols')), rows: Number(parameters.get('rows')) };
      if (path !== '/agents' && !(pane && validSize(size))) {
        socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
        return;
      }
      ws.handleUpgrade(request, socket, head, client => {
        sockets.add(client);
        client.on('pong', () => awaitingPong.delete(client));
        client.on('error', () => client.terminate());
        client.on('close', () => {
          sockets.delete(client);
          viewers.delete(client);
          terminals.delete(client);
          awaitingPong.delete(client);
        });

        if (id && pane) {
          try {
            attach(client, pane, size);
            terminals.set(client, { id, pane: pane.pane });
          } catch {
            client.close();
          }
        } else {
          viewers.set(client, { sending: false });
          sendList(client);
        }
      });
    });
    return {
      server,
      close() {
        sockets.forEach(socket => socket.terminate());
        server.close();
      },
    };
  }

  let scanTimer: NodeJS.Timeout;
  function scheduleScan() {
    scanTimer = setTimeout(async () => {
      await refreshAgents().catch(() => undefined);
      if (!stopped) scheduleScan();
    }, scanInterval);
  }

  async function refreshTailnet() {
    const discovered = await getTailnet();
    if (stopped) return;
    const next = discovered && tailnetAddress(discovered.address) ? discovered : undefined;
    if (tailnet?.address !== next?.address) {
      tailnetServer?.close();
      tailnetServer = undefined;
      tailnet = undefined;
      if (next) {
        const server = httpServer();
        tailnetServer = server;
        try {
          await bind(server.server, next.address);
        } catch (error) {
          if (!stopped) console.error('Could not listen on the Tailscale address.', error);
          return;
        }
        if (stopped) {
          server.close();
          return;
        }
      }
    }
    tailnet = next;
  }

  const localServer = httpServer();
  await images.clean();
  await refreshAgents().catch(() => undefined);
  await bind(localServer.server, loopback);
  scheduleScan();

  let tailnetTimer: NodeJS.Timeout;
  async function scheduleTailnet() {
    try {
      await refreshTailnet();
    } catch (error) {
      console.error('Could not check the Tailscale address.', error);
    } finally {
      if (!stopped) tailnetTimer = setTimeout(() => void scheduleTailnet(), tailnetInterval);
    }
  }
  const tailnetReady = scheduleTailnet();

  const heartbeat = setInterval(() => {
    for (const socket of ws.clients) {
      if (awaitingPong.has(socket)) socket.terminate();
      else if (socket.readyState === WebSocket.OPEN) {
        awaitingPong.add(socket);
        socket.ping();
      }
    }
  }, heartbeatInterval);

  return {
    tailnetReady,
    close() {
      stopped = true;
      clearTimeout(scanTimer);
      clearTimeout(tailnetTimer);
      clearInterval(heartbeat);
      for (const socket of ws.clients) socket.terminate();
      ws.close();
      localServer.close();
      tailnetServer?.close();
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const app = await startAgencia({ assets: await loadAssets() });
  process.once('SIGINT', () => app.close());
  process.once('SIGTERM', () => app.close());
}
