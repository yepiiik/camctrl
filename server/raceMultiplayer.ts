import { WebSocket } from 'ws';
import {
  MAX_LOBBY_CARS,
  type ClientSignalMessage,
  type CrewRole,
  type LobbyPhase,
  type MpCarPose,
  type MpChatMessage,
  type MpLobbyState,
  type MpLobbySummary,
  type MpMapPin,
  type MpPlayerInfo,
  type ServerSignalMessage,
} from '../src/shared/protocol.ts';

interface MpClientConn {
  ws: WebSocket;
  id: string;
  nickname: string;
  lobbyId: string | null;
  carIndex: number | null;
  role: CrewRole | null;
  ready: boolean;
}

interface LobbyRecord {
  lobbyId: string;
  name: string;
  seed: string;
  phase: LobbyPhase;
  hostPlayerId: string;
  countdownEndsAt: number | null;
  countdownTimer: ReturnType<typeof setTimeout> | null;
  raceStartedAt: number | null;
  players: Map<string, MpClientConn>;
  chat: MpChatMessage[];
  posesByCar: Map<number, MpCarPose>;
  pinsByCar: Map<number, MpMapPin[]>;
  pinSeqByCar: Map<number, number>;
}

const MAX_CHAT_HISTORY = 60;
const COUNTDOWN_MS = 5000;

function sendMsg(ws: WebSocket, msg: ServerSignalMessage): void {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(msg));
  }
}

function sanitizeNickname(raw: unknown): string {
  const cleaned = String(raw ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 18);
  return cleaned.length >= 2 ? cleaned : 'Racer';
}

function sanitizeLobbyName(raw: unknown): string {
  const cleaned = String(raw ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 28);
  return cleaned.length >= 2 ? cleaned : 'Rally Stage';
}

function sanitizeSeed(raw: unknown): string {
  const cleaned = String(raw ?? '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_-]/g, '')
    .slice(0, 24);
  return cleaned.length > 0 ? cleaned : 'RALLY-01';
}

function sanitizeChatText(raw: unknown): string {
  return String(raw ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
}

function makeShortId(prefix: string): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let out = '';
  for (let i = 0; i < 6; i++) {
    out += chars[Math.floor(Math.random() * chars.length)];
  }
  return prefix ? `${prefix}-${out}` : out;
}

export class RaceMultiplayerHub {
  private readonly clients = new Map<WebSocket, MpClientConn>();
  private readonly lobbies = new Map<string, LobbyRecord>();
  private playerCounter = 1;
  private chatCounter = 1;
  private pinCounter = 1;

  public handleMessage(ws: WebSocket, msg: ClientSignalMessage): void {
    switch (msg.type) {
      case 'mp-hello': {
        let client = this.clients.get(ws);
        const nickname = sanitizeNickname(msg.nickname);
        if (!client) {
          client = {
            ws,
            id: `P${this.playerCounter++}-${Math.floor(Math.random() * 900 + 100)}`,
            nickname,
            lobbyId: null,
            carIndex: null,
            role: null,
            ready: false,
          };
          this.clients.set(ws, client);
        } else {
          client.nickname = nickname;
          if (client.lobbyId) {
            const lobby = this.lobbies.get(client.lobbyId);
            if (lobby) this.broadcastLobbyState(lobby);
          }
        }
        sendMsg(ws, {
          type: 'mp-welcome',
          playerId: client.id,
          nickname: client.nickname,
        });
        sendMsg(ws, {
          type: 'mp-lobbies-list',
          lobbies: this.buildLobbiesSummary(),
        });
        break;
      }

      case 'mp-list-lobbies': {
        sendMsg(ws, {
          type: 'mp-lobbies-list',
          lobbies: this.buildLobbiesSummary(),
        });
        break;
      }

      case 'mp-create-lobby': {
        const client = this.ensureClient(ws);
        this.leaveCurrentLobby(client);

        let lobbyId = makeShortId('');
        while (this.lobbies.has(lobbyId)) {
          lobbyId = makeShortId('');
        }
        const lobby: LobbyRecord = {
          lobbyId,
          name: sanitizeLobbyName(msg.name),
          seed: sanitizeSeed(msg.seed),
          phase: 'staging',
          hostPlayerId: client.id,
          countdownEndsAt: null,
          countdownTimer: null,
          raceStartedAt: null,
          players: new Map(),
          chat: [],
          posesByCar: new Map(),
          pinsByCar: new Map(),
          pinSeqByCar: new Map(),
        };
        this.lobbies.set(lobbyId, lobby);
        this.attachClientToLobby(client, lobby);
        this.addSystemChat(lobby, `${client.nickname} created the lobby (Seed: ${lobby.seed}).`);
        this.broadcastLobbyState(lobby);
        this.broadcastLobbiesListToBrowsers();
        break;
      }

      case 'mp-join-lobby': {
        const client = this.ensureClient(ws);
        const lobbyId = String(msg.lobbyId ?? '').trim().toUpperCase();
        const lobby = this.lobbies.get(lobbyId);
        if (!lobby) {
          sendMsg(ws, { type: 'mp-notice', message: `Lobby ${lobbyId} not found.` });
          return;
        }
        if (lobby.players.size >= MAX_LOBBY_CARS * 2) {
          sendMsg(ws, { type: 'mp-notice', message: 'Lobby is full (8/8 players).' });
          return;
        }
        this.leaveCurrentLobby(client);
        this.attachClientToLobby(client, lobby);
        this.addSystemChat(lobby, `${client.nickname} joined the lobby.`);
        this.broadcastLobbyState(lobby);
        this.broadcastLobbiesListToBrowsers();
        break;
      }

      case 'mp-leave-lobby': {
        const client = this.clients.get(ws);
        if (!client) return;
        this.leaveCurrentLobby(client);
        sendMsg(ws, { type: 'mp-lobby-state', lobby: null });
        sendMsg(ws, {
          type: 'mp-lobbies-list',
          lobbies: this.buildLobbiesSummary(),
        });
        break;
      }

      case 'mp-select-slot': {
        const client = this.clients.get(ws);
        if (!client || !client.lobbyId) return;
        const lobby = this.lobbies.get(client.lobbyId);
        if (!lobby || lobby.phase === 'racing') return;

        const carIndex = Math.floor(Number(msg.carIndex));
        const role: CrewRole = msg.role === 'support' ? 'support' : 'driver';
        if (carIndex < 0 || carIndex >= MAX_LOBBY_CARS) return;

        if (this.isSlotTaken(lobby, carIndex, role, client.id)) {
          sendMsg(ws, { type: 'mp-notice', message: 'That seat is already taken.' });
          return;
        }

        client.carIndex = carIndex;
        client.role = role;
        client.ready = false;
        this.cancelCountdown(lobby);
        this.broadcastLobbyState(lobby);
        break;
      }

      case 'mp-random-slot': {
        const client = this.clients.get(ws);
        if (!client || !client.lobbyId) return;
        const lobby = this.lobbies.get(client.lobbyId);
        if (!lobby || lobby.phase === 'racing') return;

        // Crew-pairing random (2.A): prefer cars that already have 1 player waiting
        const partialSlots: Array<{ carIndex: number; role: CrewRole }> = [];
        const allOpenSlots: Array<{ carIndex: number; role: CrewRole }> = [];

        for (let carIndex = 0; carIndex < MAX_LOBBY_CARS; carIndex++) {
          const hasDriver = this.isSlotTaken(lobby, carIndex, 'driver', client.id);
          const hasSupport = this.isSlotTaken(lobby, carIndex, 'support', client.id);
          const count = (hasDriver ? 1 : 0) + (hasSupport ? 1 : 0);

          for (const role of ['driver', 'support'] as const) {
            if (this.isSlotTaken(lobby, carIndex, role, client.id)) continue;
            if (client.carIndex === carIndex && client.role === role) continue;
            const slot = { carIndex, role };
            allOpenSlots.push(slot);
            if (count === 1) {
              partialSlots.push(slot);
            }
          }
        }

        const pool = partialSlots.length > 0 ? partialSlots : allOpenSlots;
        if (pool.length === 0) {
          sendMsg(ws, { type: 'mp-notice', message: 'No other open seats available.' });
          return;
        }

        const pick = pool[Math.floor(Math.random() * pool.length)];
        client.carIndex = pick.carIndex;
        client.role = pick.role;
        client.ready = false;
        this.cancelCountdown(lobby);
        this.addSystemChat(
          lobby,
          `${client.nickname} rolled Car #${pick.carIndex + 1} (${pick.role.toUpperCase()}).`
        );
        this.broadcastLobbyState(lobby);
        break;
      }

      case 'mp-set-ready': {
        const client = this.clients.get(ws);
        if (!client || !client.lobbyId) return;
        const lobby = this.lobbies.get(client.lobbyId);
        if (!lobby || lobby.phase === 'racing') return;

        if (client.carIndex === null || client.role === null) {
          sendMsg(ws, {
            type: 'mp-notice',
            message: 'Select a car & role (or press Random) before readying up.',
          });
          return;
        }

        if (msg.ready && client.role === 'support') {
          const carHasDriver = this.isSlotTaken(lobby, client.carIndex, 'driver', null);
          if (!carHasDriver) {
            sendMsg(ws, {
              type: 'mp-notice',
              message: 'Car needs a Driver before readying up — invite a Driver or take the wheel!',
            });
            return;
          }
        }

        client.ready = Boolean(msg.ready);
        if (!client.ready) {
          this.cancelCountdown(lobby);
        } else {
          this.evaluateAutoCountdown(lobby);
        }
        this.broadcastLobbyState(lobby);
        break;
      }

      case 'mp-force-start': {
        const client = this.clients.get(ws);
        if (!client || !client.lobbyId) return;
        const lobby = this.lobbies.get(client.lobbyId);
        if (!lobby || lobby.phase === 'racing') return;
        if (lobby.hostPlayerId !== client.id) {
          sendMsg(ws, { type: 'mp-notice', message: 'Only the lobby host can force-start.' });
          return;
        }
        const hasDriver = Array.from(lobby.players.values()).some(
          (p) => p.carIndex !== null && p.role === 'driver'
        );
        if (!hasDriver) {
          sendMsg(ws, { type: 'mp-notice', message: 'At least 1 Driver is required to start.' });
          return;
        }
        this.startRace(lobby);
        break;
      }

      case 'mp-set-seed': {
        const client = this.clients.get(ws);
        if (!client || !client.lobbyId) return;
        const lobby = this.lobbies.get(client.lobbyId);
        if (!lobby || lobby.phase === 'racing') return;
        if (lobby.hostPlayerId !== client.id) {
          sendMsg(ws, { type: 'mp-notice', message: 'Only the lobby host can change the seed.' });
          return;
        }
        lobby.seed = sanitizeSeed(msg.seed);
        this.addSystemChat(lobby, `Stage seed changed to ${lobby.seed}.`);
        this.broadcastLobbyState(lobby);
        this.broadcastLobbiesListToBrowsers();
        break;
      }

      case 'mp-return-to-lobby': {
        const client = this.clients.get(ws);
        if (!client || !client.lobbyId) return;
        const lobby = this.lobbies.get(client.lobbyId);
        if (!lobby) return;
        if (lobby.hostPlayerId !== client.id) {
          sendMsg(ws, { type: 'mp-notice', message: 'Only the host can return all crews to staging.' });
          return;
        }
        this.cancelCountdown(lobby);
        lobby.phase = 'staging';
        lobby.raceStartedAt = null;
        lobby.posesByCar.clear();
        lobby.pinsByCar.clear();
        lobby.pinSeqByCar.clear();
        for (const p of lobby.players.values()) {
          p.ready = false;
        }
        this.addSystemChat(lobby, `${client.nickname} returned the lobby to staging.`);
        this.broadcastLobbyState(lobby);
        this.broadcastLobbiesListToBrowsers();
        break;
      }

      case 'mp-chat': {
        const client = this.clients.get(ws);
        if (!client || !client.lobbyId) return;
        const lobby = this.lobbies.get(client.lobbyId);
        if (!lobby) return;
        const text = sanitizeChatText(msg.text);
        if (!text) return;
        const chatMsg: MpChatMessage = {
          id: `C${this.chatCounter++}`,
          ts: Date.now(),
          senderId: client.id,
          nickname: client.nickname,
          text,
        };
        lobby.chat.push(chatMsg);
        if (lobby.chat.length > MAX_CHAT_HISTORY) {
          lobby.chat.shift();
        }
        for (const p of lobby.players.values()) {
          sendMsg(p.ws, { type: 'mp-chat-message', message: chatMsg });
        }
        break;
      }

      case 'mp-car-pose': {
        const client = this.clients.get(ws);
        if (!client || !client.lobbyId) return;
        const lobby = this.lobbies.get(client.lobbyId);
        if (!lobby || lobby.phase !== 'racing') return;
        if (client.role !== 'driver' || client.carIndex === null) return;
        if (msg.pose.carIndex !== client.carIndex) return;

        lobby.posesByCar.set(client.carIndex, msg.pose);
        const poses = Array.from(lobby.posesByCar.values());
        // Deliver poses to all players in the racing lobby so Co-Drivers sit inside the live
        // moving rally car next to their Driver (their handheld clipboard still has NO live GPS).
        for (const p of lobby.players.values()) {
          if (p.ws.readyState === WebSocket.OPEN && p.ws.bufferedAmount < 65536) {
            sendMsg(p.ws, { type: 'mp-car-poses', poses });
          }
        }
        break;
      }

      case 'mp-pin-add': {
        const client = this.clients.get(ws);
        if (!client || !client.lobbyId || client.carIndex === null) return;
        const lobby = this.lobbies.get(client.lobbyId);
        if (!lobby) return;
        const carIndex = client.carIndex;
        const list = lobby.pinsByCar.get(carIndex) ?? [];
        const seq = (lobby.pinSeqByCar.get(carIndex) ?? 0) + 1;
        lobby.pinSeqByCar.set(carIndex, seq);
        const pin: MpMapPin = {
          id: `PIN-${this.pinCounter++}`,
          label: `#${seq}`,
          position: [
            Number(msg.position[0]) || 0,
            Number(msg.position[1]) || 0,
            Number(msg.position[2]) || 0,
          ],
          createdAt: Date.now(),
        };
        list.push(pin);
        if (list.length > 48) list.shift();
        lobby.pinsByCar.set(carIndex, list);
        this.broadcastPinsForCar(lobby, carIndex);
        break;
      }

      case 'mp-pin-remove': {
        const client = this.clients.get(ws);
        if (!client || !client.lobbyId || client.carIndex === null) return;
        const lobby = this.lobbies.get(client.lobbyId);
        if (!lobby) return;
        const carIndex = client.carIndex;
        const list = lobby.pinsByCar.get(carIndex);
        if (!list) return;
        const next = list.filter((p) => p.id !== msg.pinId);
        lobby.pinsByCar.set(carIndex, next);
        this.broadcastPinsForCar(lobby, carIndex);
        break;
      }

      case 'mp-pin-clear': {
        const client = this.clients.get(ws);
        if (!client || !client.lobbyId || client.carIndex === null) return;
        const lobby = this.lobbies.get(client.lobbyId);
        if (!lobby) return;
        const carIndex = client.carIndex;
        lobby.pinsByCar.set(carIndex, []);
        this.broadcastPinsForCar(lobby, carIndex);
        break;
      }
    }
  }

  public removeSocket(ws: WebSocket): void {
    const client = this.clients.get(ws);
    if (!client) return;
    this.leaveCurrentLobby(client);
    this.clients.delete(ws);
  }

  public dispose(): void {
    for (const lobby of this.lobbies.values()) {
      this.cancelCountdown(lobby);
    }
    this.lobbies.clear();
    this.clients.clear();
  }

  private ensureClient(ws: WebSocket): MpClientConn {
    let client = this.clients.get(ws);
    if (!client) {
      client = {
        ws,
        id: `P${this.playerCounter++}-${Math.floor(Math.random() * 900 + 100)}`,
        nickname: 'Racer',
        lobbyId: null,
        carIndex: null,
        role: null,
        ready: false,
      };
      this.clients.set(ws, client);
      sendMsg(ws, { type: 'mp-welcome', playerId: client.id, nickname: client.nickname });
    }
    return client;
  }

  private attachClientToLobby(client: MpClientConn, lobby: LobbyRecord): void {
    client.lobbyId = lobby.lobbyId;
    client.carIndex = null;
    client.role = null;
    client.ready = false;
    lobby.players.set(client.id, client);
  }

  private leaveCurrentLobby(client: MpClientConn): void {
    if (!client.lobbyId) return;
    const lobby = this.lobbies.get(client.lobbyId);
    const leftCar = client.carIndex;
    client.lobbyId = null;
    client.carIndex = null;
    client.role = null;
    client.ready = false;
    if (!lobby) return;

    lobby.players.delete(client.id);
    if (leftCar !== null) {
      const stillHasDriver = this.isSlotTaken(lobby, leftCar, 'driver', null);
      if (!stillHasDriver) {
        lobby.posesByCar.delete(leftCar);
      }
    }

    if (lobby.players.size === 0) {
      this.cancelCountdown(lobby);
      this.lobbies.delete(lobby.lobbyId);
      this.broadcastLobbiesListToBrowsers();
      return;
    }

    if (lobby.hostPlayerId === client.id) {
      const nextHost = lobby.players.values().next().value;
      if (nextHost) {
        lobby.hostPlayerId = nextHost.id;
        this.addSystemChat(lobby, `${nextHost.nickname} is now the lobby host.`);
      }
    }

    this.cancelCountdown(lobby);
    this.addSystemChat(lobby, `${client.nickname} left the lobby.`);
    this.broadcastLobbyState(lobby);
    this.broadcastLobbiesListToBrowsers();
  }

  private isSlotTaken(
    lobby: LobbyRecord,
    carIndex: number,
    role: CrewRole,
    ignorePlayerId: string | null
  ): boolean {
    for (const p of lobby.players.values()) {
      if (ignorePlayerId !== null && p.id === ignorePlayerId) continue;
      if (p.carIndex === carIndex && p.role === role) return true;
    }
    return false;
  }

  private evaluateAutoCountdown(lobby: LobbyRecord): void {
    if (lobby.phase !== 'staging') return;
    const seated = Array.from(lobby.players.values()).filter(
      (p) => p.carIndex !== null && p.role !== null
    );
    if (seated.length === 0) return;

    const hasDriver = seated.some((p) => p.role === 'driver');
    if (!hasDriver) return;

    // Every occupied car must have a driver, and every seated player must be ready
    for (const p of seated) {
      if (!p.ready) return;
      if (p.carIndex !== null && !this.isSlotTaken(lobby, p.carIndex, 'driver', null)) {
        return;
      }
    }

    lobby.phase = 'countdown';
    lobby.countdownEndsAt = Date.now() + COUNTDOWN_MS;
    lobby.countdownTimer = setTimeout(() => {
      lobby.countdownTimer = null;
      if (lobby.phase === 'countdown') {
        this.startRace(lobby);
      }
    }, COUNTDOWN_MS);
    lobby.countdownTimer.unref();
    this.addSystemChat(lobby, 'All crews ready! Launching in 5 seconds…');
  }

  private cancelCountdown(lobby: LobbyRecord): void {
    if (lobby.countdownTimer !== null) {
      clearTimeout(lobby.countdownTimer);
      lobby.countdownTimer = null;
    }
    if (lobby.phase === 'countdown') {
      lobby.phase = 'staging';
      lobby.countdownEndsAt = null;
    }
  }

  private startRace(lobby: LobbyRecord): void {
    this.cancelCountdown(lobby);
    lobby.phase = 'racing';
    lobby.countdownEndsAt = null;
    lobby.raceStartedAt = Date.now();
    lobby.posesByCar.clear();
    lobby.pinsByCar.clear();
    lobby.pinSeqByCar.clear();
    this.addSystemChat(lobby, `Stage ${lobby.seed} GO!`);
    this.broadcastLobbyState(lobby);
    for (let c = 0; c < MAX_LOBBY_CARS; c++) {
      this.broadcastPinsForCar(lobby, c);
    }
    this.broadcastLobbiesListToBrowsers();
  }

  private addSystemChat(lobby: LobbyRecord, text: string): void {
    const chatMsg: MpChatMessage = {
      id: `SYS-${this.chatCounter++}`,
      ts: Date.now(),
      senderId: 'system',
      nickname: 'STAGE CONTROL',
      text,
      system: true,
    };
    lobby.chat.push(chatMsg);
    if (lobby.chat.length > MAX_CHAT_HISTORY) {
      lobby.chat.shift();
    }
    for (const p of lobby.players.values()) {
      sendMsg(p.ws, { type: 'mp-chat-message', message: chatMsg });
    }
  }

  private broadcastPinsForCar(lobby: LobbyRecord, carIndex: number): void {
    const pins = lobby.pinsByCar.get(carIndex) ?? [];
    for (const p of lobby.players.values()) {
      if (p.carIndex === carIndex) {
        sendMsg(p.ws, { type: 'mp-pins-state', carIndex, pins });
      }
    }
  }

  private buildLobbyState(lobby: LobbyRecord): MpLobbyState {
    const players: MpPlayerInfo[] = Array.from(lobby.players.values()).map((p) => ({
      id: p.id,
      nickname: p.nickname,
      carIndex: p.carIndex,
      role: p.role,
      ready: p.ready,
    }));
    return {
      lobbyId: lobby.lobbyId,
      name: lobby.name,
      seed: lobby.seed,
      phase: lobby.phase,
      hostPlayerId: lobby.hostPlayerId,
      countdownEndsAt: lobby.countdownEndsAt,
      raceStartedAt: lobby.raceStartedAt,
      players,
      chat: lobby.chat,
    };
  }

  private broadcastLobbyState(lobby: LobbyRecord): void {
    const state = this.buildLobbyState(lobby);
    for (const p of lobby.players.values()) {
      sendMsg(p.ws, { type: 'mp-lobby-state', lobby: state });
    }
  }

  private buildLobbiesSummary(): MpLobbySummary[] {
    const out: MpLobbySummary[] = [];
    for (const lobby of this.lobbies.values()) {
      const host = lobby.players.get(lobby.hostPlayerId);
      out.push({
        lobbyId: lobby.lobbyId,
        name: lobby.name,
        seed: lobby.seed,
        phase: lobby.phase,
        playerCount: lobby.players.size,
        maxPlayers: MAX_LOBBY_CARS * 2,
        hostNickname: host?.nickname ?? 'Host',
      });
    }
    return out;
  }

  private broadcastLobbiesListToBrowsers(): void {
    const lobbies = this.buildLobbiesSummary();
    for (const c of this.clients.values()) {
      if (!c.lobbyId) {
        sendMsg(c.ws, { type: 'mp-lobbies-list', lobbies });
      }
    }
  }
}
