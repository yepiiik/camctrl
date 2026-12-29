import type {
  ClientSignalMessage,
  ControlPacket,
  HostCameraPacket,
  PeerRole,
  PosePacket,
  RaceInputPacket,
  RaceTelemetryPacket,
  ServerSignalMessage,
} from '../shared/protocol.ts';

export type SignalingStatus = 'connecting' | 'connected' | 'disconnected';
export type TransportMode = 'webrtc-p2p' | 'wss-relay' | 'offline';

export interface PeerSessionStatus {
  signalingState: SignalingStatus;
  peerInRoom: boolean;
  rtcState: RTCPeerConnectionState | 'new';
  iceState: RTCIceConnectionState | 'new';
  poseChannelOpen: boolean;
  controlChannelOpen: boolean;
  transportMode: TransportMode;
  dataReady: boolean;
  controlReady: boolean;
  lastError: string | null;
}

export interface PeerSessionCallbacks {
  onStatus?: (status: PeerSessionStatus) => void;
  onPose?: (packet: PosePacket) => void;
  onHostCamera?: (packet: HostCameraPacket) => void;
  onControl?: (packet: ControlPacket) => void;
  onRaceInput?: (packet: RaceInputPacket) => void;
  onRaceTelemetry?: (packet: RaceTelemetryPacket) => void;
}

function buildIceServers(): RTCIceServer[] {
  const stunUrl = import.meta.env.VITE_STUN_URL as string | undefined;
  if (stunUrl && stunUrl.trim().length > 0) {
    return [{ urls: stunUrl.trim() }];
  }
  return [];
}

export class PeerSession {
  private readonly roomId: string;
  private readonly role: PeerRole;
  private readonly callbacks: PeerSessionCallbacks;

  private ws: WebSocket | null = null;
  private pc: RTCPeerConnection | null = null;
  private poseChannel: RTCDataChannel | null = null;
  private controlChannel: RTCDataChannel | null = null;
  private pendingIce: RTCIceCandidateInit[] = [];
  private reconnectTimer: number | null = null;
  private disposed = false;

  private status: PeerSessionStatus = {
    signalingState: 'connecting',
    peerInRoom: false,
    rtcState: 'new',
    iceState: 'new',
    poseChannelOpen: false,
    controlChannelOpen: false,
    transportMode: 'offline',
    dataReady: false,
    controlReady: false,
    lastError: null,
  };

  constructor(roomId: string, role: PeerRole, callbacks: PeerSessionCallbacks = {}) {
    this.roomId = roomId.trim().toUpperCase();
    this.role = role;
    this.callbacks = callbacks;
    this.connectSignaling();
  }

  public getStatus(): PeerSessionStatus {
    return { ...this.status };
  }

  public sendPose(packet: PosePacket): boolean {
    if (this.poseChannel && this.poseChannel.readyState === 'open') {
      try {
        this.poseChannel.send(JSON.stringify(packet));
        return true;
      } catch {
        return false;
      }
    }
    if (
      this.status.peerInRoom &&
      this.ws &&
      this.ws.readyState === WebSocket.OPEN &&
      this.ws.bufferedAmount < 65536
    ) {
      try {
        this.sendSignal({
          type: 'relay-pose',
          roomId: this.roomId,
          packet,
        });
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }

  public getControlBufferedAmount(): number {
    if (this.controlChannel && this.controlChannel.readyState === 'open') {
      return this.controlChannel.bufferedAmount;
    }
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      return this.ws.bufferedAmount;
    }
    return 0;
  }

  public sendHostCamera(packet: HostCameraPacket): boolean {
    if (this.poseChannel && this.poseChannel.readyState === 'open') {
      try {
        this.poseChannel.send(JSON.stringify(packet));
        return true;
      } catch {
        return false;
      }
    }
    if (
      this.status.peerInRoom &&
      this.ws &&
      this.ws.readyState === WebSocket.OPEN &&
      this.ws.bufferedAmount < 65536
    ) {
      try {
        this.sendSignal({
          type: 'relay-host-camera',
          roomId: this.roomId,
          packet,
        });
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }

  public sendRaceInput(packet: RaceInputPacket): boolean {
    if (this.poseChannel && this.poseChannel.readyState === 'open') {
      try {
        this.poseChannel.send(JSON.stringify(packet));
        return true;
      } catch {
        return false;
      }
    }
    if (
      this.status.peerInRoom &&
      this.ws &&
      this.ws.readyState === WebSocket.OPEN &&
      this.ws.bufferedAmount < 65536
    ) {
      try {
        this.sendSignal({
          type: 'relay-race-input',
          roomId: this.roomId,
          packet,
        });
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }

  public sendRaceTelemetry(packet: RaceTelemetryPacket): boolean {
    if (this.poseChannel && this.poseChannel.readyState === 'open') {
      try {
        this.poseChannel.send(JSON.stringify(packet));
        return true;
      } catch {
        return false;
      }
    }
    if (
      this.status.peerInRoom &&
      this.ws &&
      this.ws.readyState === WebSocket.OPEN &&
      this.ws.bufferedAmount < 65536
    ) {
      try {
        this.sendSignal({
          type: 'relay-race-telemetry',
          roomId: this.roomId,
          packet,
        });
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }

  public sendControl(packet: ControlPacket): boolean {
    if (this.controlChannel && this.controlChannel.readyState === 'open') {
      try {
        this.controlChannel.send(JSON.stringify(packet));
        return true;
      } catch {
        return false;
      }
    }
    if (
      this.status.peerInRoom &&
      this.ws &&
      this.ws.readyState === WebSocket.OPEN
    ) {
      try {
        this.sendSignal({
          type: 'relay-control',
          roomId: this.roomId,
          packet,
        });
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }

  public reconnectRtc(): void {
    if (this.role === 'host' && this.status.peerInRoom) {
      void this.initiateHostOffer();
    }
  }

  public dispose(): void {
    this.disposed = true;
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.teardownPeerConnection();
    if (this.ws) {
      try {
        this.ws.close(1000, 'Client disposed');
      } catch {
        // ignore
      }
      this.ws = null;
    }
  }

  private updateStatus(partial: Partial<PeerSessionStatus>): void {
    const next: PeerSessionStatus = { ...this.status, ...partial };
    const wsRelayReady = next.signalingState === 'connected' && next.peerInRoom;
    next.transportMode = next.poseChannelOpen
      ? 'webrtc-p2p'
      : wsRelayReady
        ? 'wss-relay'
        : 'offline';
    next.dataReady = next.poseChannelOpen || wsRelayReady;
    next.controlReady = next.controlChannelOpen || wsRelayReady;
    this.status = next;
    this.callbacks.onStatus?.({ ...this.status });
  }

  private sendSignal(msg: ClientSignalMessage): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
    }
  }

  private connectSignaling(): void {
    if (this.disposed) return;

    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${protocol}//${window.location.host}/ws`;
    this.updateStatus({ signalingState: 'connecting' });

    const ws = new WebSocket(wsUrl);
    this.ws = ws;

    ws.addEventListener('open', () => {
      if (this.disposed || this.ws !== ws) return;
      this.updateStatus({ signalingState: 'connected', lastError: null });
      this.sendSignal({
        type: 'join-room',
        roomId: this.roomId,
        role: this.role,
      });
    });

    ws.addEventListener('message', (event) => {
      if (this.disposed || this.ws !== ws) return;
      let msg: ServerSignalMessage;
      try {
        msg = JSON.parse(String(event.data)) as ServerSignalMessage;
      } catch {
        return;
      }
      void this.handleSignal(msg);
    });

    ws.addEventListener('close', () => {
      if (this.disposed || this.ws !== ws) return;
      this.updateStatus({ signalingState: 'disconnected' });
      this.reconnectTimer = window.setTimeout(() => {
        this.connectSignaling();
      }, 2000);
    });

    ws.addEventListener('error', () => {
      if (this.disposed || this.ws !== ws) return;
      this.updateStatus({ lastError: 'Signaling WebSocket error' });
    });
  }

  private async handleSignal(msg: ServerSignalMessage): Promise<void> {
    switch (msg.type) {
      case 'room-joined': {
        this.updateStatus({ peerInRoom: msg.peerConnected });
        if (this.role === 'host' && msg.peerConnected) {
          await this.initiateHostOffer();
        }
        break;
      }
      case 'peer-joined': {
        this.updateStatus({ peerInRoom: true });
        if (this.role === 'host') {
          await this.initiateHostOffer();
        }
        break;
      }
      case 'peer-left': {
        this.updateStatus({ peerInRoom: false });
        this.teardownPeerConnection();
        break;
      }
      case 'webrtc-offer': {
        if (this.role !== 'navigator') return;
        await this.handleIncomingOffer(msg.sdp);
        break;
      }
      case 'webrtc-answer': {
        if (this.role !== 'host' || !this.pc) return;
        try {
          await this.pc.setRemoteDescription(msg.sdp);
          await this.flushPendingIce();
        } catch (err) {
          this.updateStatus({
            lastError: `Failed to apply WebRTC answer: ${err instanceof Error ? err.message : String(err)}`,
          });
        }
        break;
      }
      case 'webrtc-ice': {
        if (!this.pc || !this.pc.remoteDescription) {
          this.pendingIce.push(msg.candidate);
          return;
        }
        try {
          await this.pc.addIceCandidate(msg.candidate);
        } catch {
          // Ignore unsupported/duplicate candidates (e.g. .local on VPN)
        }
        break;
      }
      case 'relay-pose': {
        if (!this.status.poseChannelOpen) {
          this.callbacks.onPose?.(msg.packet);
        }
        break;
      }
      case 'relay-host-camera': {
        if (!this.status.poseChannelOpen) {
          this.callbacks.onHostCamera?.(msg.packet);
        }
        break;
      }
      case 'relay-race-input': {
        if (!this.status.poseChannelOpen) {
          this.callbacks.onRaceInput?.(msg.packet);
        }
        break;
      }
      case 'relay-race-telemetry': {
        if (!this.status.poseChannelOpen) {
          this.callbacks.onRaceTelemetry?.(msg.packet);
        }
        break;
      }
      case 'relay-control': {
        this.callbacks.onControl?.(msg.packet);
        break;
      }
      case 'error': {
        this.updateStatus({ lastError: msg.message });
        break;
      }
    }
  }

  private createPeerConnection(): RTCPeerConnection {
    this.teardownPeerConnection();

    const pc = new RTCPeerConnection({ iceServers: buildIceServers() });
    this.pc = pc;
    this.pendingIce = [];

    pc.onicecandidate = (event) => {
      if (event.candidate) {
        this.sendSignal({
          type: 'webrtc-ice',
          roomId: this.roomId,
          candidate: event.candidate.toJSON(),
        });
      }
    };

    pc.onconnectionstatechange = () => {
      if (this.pc !== pc) return;
      this.updateStatus({ rtcState: pc.connectionState });
    };

    pc.oniceconnectionstatechange = () => {
      if (this.pc !== pc) return;
      this.updateStatus({ iceState: pc.iceConnectionState });
    };

    if (this.role === 'navigator') {
      pc.ondatachannel = (event) => {
        if (this.pc !== pc) return;
        this.bindDataChannel(event.channel);
      };
    }

    this.updateStatus({
      rtcState: pc.connectionState,
      iceState: pc.iceConnectionState,
      poseChannelOpen: false,
      controlChannelOpen: false,
    });

    return pc;
  }

  private bindDataChannel(channel: RTCDataChannel): void {
    if (channel.label === 'pose') {
      this.poseChannel = channel;
      channel.onopen = () => {
        if (this.poseChannel === channel) {
          this.updateStatus({ poseChannelOpen: true });
        }
      };
      channel.onclose = () => {
        if (this.poseChannel === channel) {
          this.updateStatus({ poseChannelOpen: false });
        }
      };
      channel.onmessage = (event) => {
        try {
          const packet = JSON.parse(String(event.data)) as
            | PosePacket
            | HostCameraPacket
            | RaceInputPacket
            | RaceTelemetryPacket;
          if (!packet) return;
          if (packet.type === 'pose') {
            this.callbacks.onPose?.(packet);
          } else if (packet.type === 'host-camera') {
            this.callbacks.onHostCamera?.(packet);
          } else if (packet.type === 'race-input') {
            this.callbacks.onRaceInput?.(packet);
          } else if (packet.type === 'race-telemetry') {
            this.callbacks.onRaceTelemetry?.(packet);
          }
        } catch {
          // ignore malformed pose/camera frame
        }
      };
    } else if (channel.label === 'control') {
      this.controlChannel = channel;
      channel.onopen = () => {
        if (this.controlChannel === channel) {
          this.updateStatus({ controlChannelOpen: true });
        }
      };
      channel.onclose = () => {
        if (this.controlChannel === channel) {
          this.updateStatus({ controlChannelOpen: false });
        }
      };
      channel.onmessage = (event) => {
        try {
          const packet = JSON.parse(String(event.data)) as ControlPacket;
          if (packet && typeof packet.type === 'string') {
            this.callbacks.onControl?.(packet);
          }
        } catch {
          // ignore malformed control packet
        }
      };
    }
  }

  private async initiateHostOffer(): Promise<void> {
    if (typeof RTCPeerConnection === 'undefined') {
      return;
    }
    try {
      const pc = this.createPeerConnection();
      const poseCh = pc.createDataChannel('pose', {
        ordered: false,
        maxRetransmits: 0,
      });
      const controlCh = pc.createDataChannel('control', {
        ordered: true,
      });
      this.bindDataChannel(poseCh);
      this.bindDataChannel(controlCh);

      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      this.sendSignal({
        type: 'webrtc-offer',
        roomId: this.roomId,
        sdp: pc.localDescription ?? offer,
      });
    } catch (err) {
      this.updateStatus({
        lastError: `Failed to create WebRTC offer: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  private async handleIncomingOffer(sdp: RTCSessionDescriptionInit): Promise<void> {
    if (typeof RTCPeerConnection === 'undefined') {
      return;
    }
    try {
      const pc = this.createPeerConnection();
      await pc.setRemoteDescription(sdp);
      await this.flushPendingIce();
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      this.sendSignal({
        type: 'webrtc-answer',
        roomId: this.roomId,
        sdp: pc.localDescription ?? answer,
      });
    } catch (err) {
      this.updateStatus({
        lastError: `Failed to answer WebRTC offer: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  private async flushPendingIce(): Promise<void> {
    if (!this.pc || !this.pc.remoteDescription) return;
    const queued = this.pendingIce;
    this.pendingIce = [];
    for (const candidate of queued) {
      try {
        await this.pc.addIceCandidate(candidate);
      } catch {
        // Ignore unsupported candidate
      }
    }
  }

  private teardownPeerConnection(): void {
    if (this.poseChannel) {
      this.poseChannel.close();
      this.poseChannel = null;
    }
    if (this.controlChannel) {
      this.controlChannel.close();
      this.controlChannel = null;
    }
    if (this.pc) {
      this.pc.close();
      this.pc = null;
    }
    this.pendingIce = [];
    this.updateStatus({
      rtcState: 'new',
      iceState: 'new',
      poseChannelOpen: false,
      controlChannelOpen: false,
    });
  }
}
