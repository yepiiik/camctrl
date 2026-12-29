import type {
  ClientSignalMessage,
  MpCarPose,
  MpChatMessage,
  MpLobbyState,
  MpLobbySummary,
  MpMapPin,
  ServerSignalMessage,
} from '../shared/protocol.ts';

export interface RaceMpCallbacks {
  onConnection?: (connected: boolean) => void;
  onWelcome?: (playerId: string, nickname: string) => void;
  onLobbiesList?: (lobbies: MpLobbySummary[]) => void;
  onLobbyState?: (lobby: MpLobbyState | null) => void;
  onChatMessage?: (message: MpChatMessage) => void;
  onCarPoses?: (poses: MpCarPose[]) => void;
  onPinsState?: (carIndex: number, pins: MpMapPin[]) => void;
  onNotice?: (message: string) => void;
}

export class RaceMpClient {
  private ws: WebSocket | null = null;
  private reconnectTimer: number | null = null;
  private disposed = false;
  private lastNickname = '';
  private readonly callbacks: RaceMpCallbacks;

  constructor(callbacks: RaceMpCallbacks) {
    this.callbacks = callbacks;
    this.connect();
  }

  public send(msg: ClientSignalMessage): boolean {
    if (msg.type === 'mp-hello') {
      this.lastNickname = msg.nickname;
    }
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
      return true;
    }
    return false;
  }

  public dispose(): void {
    this.disposed = true;
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.close(1000, 'MP client disposed');
      } catch {
        // ignore
      }
      this.ws = null;
    }
  }

  private connect(): void {
    if (this.disposed) return;
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${protocol}//${window.location.host}/ws`);
    this.ws = ws;

    ws.addEventListener('open', () => {
      if (this.disposed || this.ws !== ws) return;
      this.callbacks.onConnection?.(true);
      if (this.lastNickname) {
        this.send({ type: 'mp-hello', nickname: this.lastNickname });
      }
    });

    ws.addEventListener('message', (event) => {
      if (this.disposed || this.ws !== ws) return;
      let msg: ServerSignalMessage;
      try {
        msg = JSON.parse(String(event.data)) as ServerSignalMessage;
      } catch {
        return;
      }
      switch (msg.type) {
        case 'mp-welcome':
          this.callbacks.onWelcome?.(msg.playerId, msg.nickname);
          break;
        case 'mp-lobbies-list':
          this.callbacks.onLobbiesList?.(msg.lobbies);
          break;
        case 'mp-lobby-state':
          this.callbacks.onLobbyState?.(msg.lobby);
          break;
        case 'mp-chat-message':
          this.callbacks.onChatMessage?.(msg.message);
          break;
        case 'mp-car-poses':
          this.callbacks.onCarPoses?.(msg.poses);
          break;
        case 'mp-pins-state':
          this.callbacks.onPinsState?.(msg.carIndex, msg.pins);
          break;
        case 'mp-notice':
          this.callbacks.onNotice?.(msg.message);
          break;
      }
    });

    ws.addEventListener('close', () => {
      if (this.disposed || this.ws !== ws) return;
      this.callbacks.onConnection?.(false);
      this.reconnectTimer = window.setTimeout(() => {
        this.connect();
      }, 2000);
    });
  }
}
