import type { IncomingMessage, Server as HttpServer } from 'node:http';
import type { Server as HttpsServer } from 'node:https';
import type { Http2SecureServer } from 'node:http2';
import type { Duplex } from 'node:stream';
import { WebSocketServer, WebSocket } from 'ws';
import type {
  ClientSignalMessage,
  PeerRole,
  ServerSignalMessage,
} from '../src/shared/protocol.ts';
import { getLocalInterfaces } from './network.ts';
import { RaceMultiplayerHub } from './raceMultiplayer.ts';

type SupportedServer = HttpServer | HttpsServer | Http2SecureServer;

interface ClientConn {
  ws: WebSocket;
  role: PeerRole;
  roomId: string;
  remoteIp: string | null;
  localIp: string | null;
}

interface RoomState {
  host?: ClientConn;
  navigator?: ClientConn;
}

function normalizeIpv4(raw: string | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  const v4Mapped = trimmed.startsWith('::ffff:') ? trimmed.slice(7) : trimmed;
  const ipv4Pattern = /^\d{1,3}(\.\d{1,3}){3}$/;
  return ipv4Pattern.test(v4Mapped) ? v4Mapped : null;
}

function isLoopbackIpv4(ip: string | null): boolean {
  return ip === null || ip === '127.0.0.1' || ip.startsWith('127.');
}

function sendJson(ws: WebSocket, message: ServerSignalMessage): void {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(message));
  }
}

function getOppositeRole(role: PeerRole): PeerRole {
  return role === 'host' ? 'navigator' : 'host';
}

function synthesizeMdnsCandidates(
  candidate: RTCIceCandidateInit,
  sender: ClientConn,
  recipient: ClientConn
): RTCIceCandidateInit[] {
  const line = candidate.candidate;
  if (!line || !line.startsWith('candidate:')) return [];

  const tokens = line.split(' ');
  // Standard ICE candidate syntax:
  // candidate:<foundation> <component> <protocol> <priority> <address> <port> typ <type> ...
  if (tokens.length < 8) return [];
  const address = tokens[4];
  const typKeyword = tokens[6];
  const candType = tokens[7];

  if (typKeyword !== 'typ' || candType !== 'host' || !address.toLowerCase().endsWith('.local')) {
    return [];
  }

  const ips: string[] = [];
  if (!isLoopbackIpv4(sender.remoteIp) && sender.remoteIp) {
    ips.push(sender.remoteIp);
  } else {
    // Sender connected via loopback (e.g., Host opened on https://localhost:5173)
    if (!isLoopbackIpv4(recipient.localIp) && recipient.localIp) {
      ips.push(recipient.localIp);
    }
    for (const iface of getLocalInterfaces()) {
      if (!ips.includes(iface.address)) {
        ips.push(iface.address);
      }
    }
  }

  const origFoundation = tokens[0].slice('candidate:'.length);
  const origPriority = Number.parseInt(tokens[3], 10);

  return ips.map((ip, idx) => {
    const nextTokens = [...tokens];
    nextTokens[0] = `candidate:${origFoundation}ip${idx}`;
    if (Number.isFinite(origPriority)) {
      nextTokens[3] = String(Math.max(1, origPriority - 100 - idx));
    }
    nextTokens[4] = ip;
    return {
      ...candidate,
      candidate: nextTokens.join(' '),
    };
  });
}

export function attachSignalingServer(httpServer: SupportedServer): WebSocketServer {
  const wss = new WebSocketServer({ noServer: true });
  const rooms = new Map<string, RoomState>();
  const mpHub = new RaceMultiplayerHub();

  // Keep idle WebSocket connections alive through Nginx Ingress
  const pingInterval = setInterval(() => {
    for (const client of wss.clients) {
      if (client.readyState === WebSocket.OPEN) {
        client.ping();
      }
    }
  }, 25000);
  pingInterval.unref();
  const clearPing = () => {
    clearInterval(pingInterval);
    mpHub.dispose();
  };
  wss.on('close', clearPing);
  httpServer.on('close', clearPing);

  const removeClient = (conn: ClientConn): void => {
    const room = rooms.get(conn.roomId);
    if (!room) return;
    if (room[conn.role] !== conn) return;

    delete room[conn.role];
    const otherRole = getOppositeRole(conn.role);
    const other = room[otherRole];
    if (other) {
      sendJson(other.ws, {
        type: 'peer-left',
        roomId: conn.roomId,
        role: conn.role,
      });
    }
    if (!room.host && !room.navigator) {
      rooms.delete(conn.roomId);
    }
  };

  httpServer.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    let pathname = '/';
    try {
      pathname = new URL(req.url ?? '/', 'https://localhost').pathname;
    } catch {
      return;
    }

    // Leave non-/ws upgrades (such as Vite HMR) completely untouched
    if (pathname !== '/ws') {
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  });

  wss.on('connection', (ws: WebSocket, req: IncomingMessage) => {
    let currentConn: ClientConn | null = null;
    const remoteIp = normalizeIpv4(req.socket.remoteAddress);
    const localIp = normalizeIpv4(req.socket.localAddress);

    ws.on('message', (raw) => {
      let msg: ClientSignalMessage;
      try {
        msg = JSON.parse(raw.toString('utf8')) as ClientSignalMessage;
      } catch {
        sendJson(ws, { type: 'error', message: 'Invalid JSON signaling message.' });
        return;
      }

      if (!msg || typeof msg !== 'object' || !('type' in msg)) {
        sendJson(ws, { type: 'error', message: 'Malformed signaling payload.' });
        return;
      }

      if (typeof msg.type === 'string' && msg.type.startsWith('mp-')) {
        mpHub.handleMessage(ws, msg);
        return;
      }

      if (msg.type === 'join-room') {
        const roomId = String(msg.roomId ?? '').trim().toUpperCase();
        const role: PeerRole = msg.role === 'navigator' ? 'navigator' : 'host';
        if (!roomId) {
          sendJson(ws, { type: 'error', message: 'roomId is required.' });
          return;
        }

        if (currentConn) {
          removeClient(currentConn);
        }

        let room = rooms.get(roomId);
        if (!room) {
          room = {};
          rooms.set(roomId, room);
        }

        const existing = room[role];
        if (existing && existing.ws !== ws) {
          try {
            existing.ws.close(1000, 'Replaced by newer peer with same role');
          } catch {
            // ignore
          }
        }

        currentConn = { ws, role, roomId, remoteIp, localIp };
        room[role] = currentConn;

        const otherRole = getOppositeRole(role);
        const other = room[otherRole];

        sendJson(ws, {
          type: 'room-joined',
          roomId,
          role,
          peerConnected: Boolean(other),
        });

        if (other) {
          sendJson(other.ws, {
            type: 'peer-joined',
            roomId,
            role,
          });
        }
        return;
      }

      if (!currentConn) {
        sendJson(ws, { type: 'error', message: 'Must join a room before signaling.' });
        return;
      }

      const room = rooms.get(currentConn.roomId);
      const other = room?.[getOppositeRole(currentConn.role)];
      if (!other) {
        return;
      }

      if (msg.type === 'webrtc-offer') {
        sendJson(other.ws, { type: 'webrtc-offer', sdp: msg.sdp });
      } else if (msg.type === 'webrtc-answer') {
        sendJson(other.ws, { type: 'webrtc-answer', sdp: msg.sdp });
      } else if (msg.type === 'webrtc-ice') {
        // Always relay original candidate unmodified first
        sendJson(other.ws, { type: 'webrtc-ice', candidate: msg.candidate });

        // For VPN/Tailscale compatibility where multicast mDNS (.local) is dropped,
        // also synthesize direct IPv4 host candidates.
        const extra = synthesizeMdnsCandidates(msg.candidate, currentConn, other);
        for (const synth of extra) {
          sendJson(other.ws, { type: 'webrtc-ice', candidate: synth });
        }
      } else if (msg.type === 'relay-pose') {
        if (other.ws.readyState === WebSocket.OPEN && other.ws.bufferedAmount < 65536) {
          sendJson(other.ws, { type: 'relay-pose', packet: msg.packet });
        }
      } else if (msg.type === 'relay-host-camera') {
        if (other.ws.readyState === WebSocket.OPEN && other.ws.bufferedAmount < 65536) {
          sendJson(other.ws, { type: 'relay-host-camera', packet: msg.packet });
        }
      } else if (msg.type === 'relay-race-input') {
        if (other.ws.readyState === WebSocket.OPEN && other.ws.bufferedAmount < 65536) {
          sendJson(other.ws, { type: 'relay-race-input', packet: msg.packet });
        }
      } else if (msg.type === 'relay-race-telemetry') {
        if (other.ws.readyState === WebSocket.OPEN && other.ws.bufferedAmount < 65536) {
          sendJson(other.ws, { type: 'relay-race-telemetry', packet: msg.packet });
        }
      } else if (msg.type === 'relay-control') {
        sendJson(other.ws, { type: 'relay-control', packet: msg.packet });
      }
    });

    ws.on('close', () => {
      mpHub.removeSocket(ws);
      if (currentConn) {
        removeClient(currentConn);
        currentConn = null;
      }
    });

    ws.on('error', () => {
      mpHub.removeSocket(ws);
      if (currentConn) {
        removeClient(currentConn);
        currentConn = null;
      }
    });
  });

  return wss;
}
