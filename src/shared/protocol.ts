export interface NetworkInterfaceInfo {
  name: string;
  address: string;
  category: 'vpn' | 'lan' | 'other';
}

export interface NetworkInfoResponse {
  port: number;
  protocol: 'http' | 'https';
  publicMode: boolean;
  interfaces: NetworkInterfaceInfo[];
}

export type PeerRole = 'host' | 'navigator';

export const MAX_LOBBY_CARS = 4;
export type CrewRole = 'driver' | 'support';
export type LobbyPhase = 'staging' | 'countdown' | 'racing';

export interface MpPlayerInfo {
  id: string;
  nickname: string;
  carIndex: number | null;
  role: CrewRole | null;
  ready: boolean;
}

export interface MpLobbySummary {
  lobbyId: string;
  name: string;
  seed: string;
  phase: LobbyPhase;
  playerCount: number;
  maxPlayers: number;
  hostNickname: string;
}

export interface MpChatMessage {
  id: string;
  ts: number;
  senderId: string;
  nickname: string;
  text: string;
  system?: boolean;
}

export interface MpMapPin {
  id: string;
  label: string;
  position: [number, number, number];
  createdAt: number;
}

export interface MpCarPose {
  carIndex: number;
  ts: number;
  position: [number, number, number];
  velocity: [number, number, number];
  yaw: number;
  roadPitchRad: number;
  chassisRollRad: number;
  chassisPitchRad: number;
  steerAngle: number;
  forwardSpeedMs: number;
  speedKmh: number;
  gear: number;
  rpm: number;
  braking: boolean;
  progressPct: number;
  finished: boolean;
  finishTimeMs: number | null;
}

export interface MpLobbyState {
  lobbyId: string;
  name: string;
  seed: string;
  phase: LobbyPhase;
  hostPlayerId: string;
  countdownEndsAt: number | null;
  raceStartedAt: number | null;
  players: MpPlayerInfo[];
  chat: MpChatMessage[];
}

export type ClientSignalMessage =
  | { type: 'join-room'; roomId: string; role: PeerRole }
  | { type: 'webrtc-offer'; roomId: string; sdp: RTCSessionDescriptionInit }
  | { type: 'webrtc-answer'; roomId: string; sdp: RTCSessionDescriptionInit }
  | { type: 'webrtc-ice'; roomId: string; candidate: RTCIceCandidateInit }
  | { type: 'relay-pose'; roomId: string; packet: PosePacket }
  | { type: 'relay-host-camera'; roomId: string; packet: HostCameraPacket }
  | { type: 'relay-control'; roomId: string; packet: ControlPacket }
  | { type: 'relay-race-input'; roomId: string; packet: RaceInputPacket }
  | { type: 'relay-race-telemetry'; roomId: string; packet: RaceTelemetryPacket }
  | { type: 'mp-hello'; nickname: string }
  | { type: 'mp-list-lobbies' }
  | { type: 'mp-create-lobby'; name: string; seed: string }
  | { type: 'mp-join-lobby'; lobbyId: string }
  | { type: 'mp-leave-lobby' }
  | { type: 'mp-select-slot'; carIndex: number; role: CrewRole }
  | { type: 'mp-random-slot' }
  | { type: 'mp-set-ready'; ready: boolean }
  | { type: 'mp-force-start' }
  | { type: 'mp-set-seed'; seed: string }
  | { type: 'mp-return-to-lobby' }
  | { type: 'mp-chat'; text: string }
  | { type: 'mp-car-pose'; pose: MpCarPose }
  | { type: 'mp-pin-add'; position: [number, number, number] }
  | { type: 'mp-pin-remove'; pinId: string }
  | { type: 'mp-pin-clear' };

export type ServerSignalMessage =
  | { type: 'room-joined'; roomId: string; role: PeerRole; peerConnected: boolean }
  | { type: 'peer-joined'; roomId: string; role: PeerRole }
  | { type: 'peer-left'; roomId: string; role: PeerRole }
  | { type: 'webrtc-offer'; sdp: RTCSessionDescriptionInit }
  | { type: 'webrtc-answer'; sdp: RTCSessionDescriptionInit }
  | { type: 'webrtc-ice'; candidate: RTCIceCandidateInit }
  | { type: 'relay-pose'; packet: PosePacket }
  | { type: 'relay-host-camera'; packet: HostCameraPacket }
  | { type: 'relay-control'; packet: ControlPacket }
  | { type: 'relay-race-input'; packet: RaceInputPacket }
  | { type: 'relay-race-telemetry'; packet: RaceTelemetryPacket }
  | { type: 'mp-welcome'; playerId: string; nickname: string }
  | { type: 'mp-lobbies-list'; lobbies: MpLobbySummary[] }
  | { type: 'mp-lobby-state'; lobby: MpLobbyState | null }
  | { type: 'mp-chat-message'; message: MpChatMessage }
  | { type: 'mp-car-poses'; poses: MpCarPose[] }
  | { type: 'mp-pins-state'; carIndex: number; pins: MpMapPin[] }
  | { type: 'mp-notice'; message: string }
  | { type: 'error'; message: string };

export type TrackingMode =
  | 'webxr-6dof'
  | 'device-orientation-3dof'
  | 'sensor-quaternion-3dof'
  | 'touch-only'
  | 'idle';

export type CapabilityStatus =
  | 'active'
  | 'available'
  | 'permission-required'
  | 'denied'
  | 'unsupported'
  | 'insecure-context'
  | 'no-hardware-data'
  | 'error';

export type CapabilityId =
  | 'secure-context'
  | 'webxr-ar'
  | 'device-orientation'
  | 'device-motion'
  | 'absolute-orientation-sensor';

export interface ApiCapabilityEntry {
  id: CapabilityId;
  name: string;
  dof: string;
  status: CapabilityStatus;
  detail: string;
}

export interface PosePacket {
  type: 'pose';
  seq: number;
  ts: number;
  mode: TrackingMode;
  quaternion: [number, number, number, number] | null;
  position: [number, number, number] | null;
  moveInput: [number, number, number];
  touchLook?: [number, number];
}

export const MIN_FOCAL_LENGTH_MM = 12;
export const MAX_FOCAL_LENGTH_MM = 200;
export const DEFAULT_FOCAL_LENGTH_MM = 24;
export const LENS_PRESETS_MM = [14, 24, 35, 50, 85, 135] as const;

export function clampFocalLengthMm(mm: number): number {
  return Math.round(
    Math.min(
      MAX_FOCAL_LENGTH_MM,
      Math.max(MIN_FOCAL_LENGTH_MM, Number.isFinite(mm) ? mm : DEFAULT_FOCAL_LENGTH_MM)
    )
  );
}

export function focalLengthToHorizontalFovDeg(mm: number): number {
  return (2 * Math.atan(35 / (2 * clampFocalLengthMm(mm))) * 180) / Math.PI;
}

export const MIN_SMOOTHING = 0;
export const MAX_SMOOTHING = 100;
export const DEFAULT_SMOOTHING = 40;
export const SMOOTHING_PRESETS = [0, 20, 40, 70, 95] as const;

export function clampSmoothing(value: number): number {
  return Math.round(
    Math.min(
      MAX_SMOOTHING,
      Math.max(MIN_SMOOTHING, Number.isFinite(value) ? value : DEFAULT_SMOOTHING)
    )
  );
}

export function smoothingToTimeConstantSec(smoothingPct: number): number {
  const clamped = clampSmoothing(smoothingPct);
  if (clamped <= 0) return 0;
  return 0.015 * Math.pow(55, clamped / 100);
}

export function computeSmoothingAlpha(smoothingPct: number, dtSec: number): number {
  const tau = smoothingToTimeConstantSec(smoothingPct);
  if (tau <= 0 || dtSec <= 0) return 1;
  return Math.min(1, Math.max(0, 1 - Math.exp(-dtSec / tau)));
}

export const SCENE_CHUNK_BYTES = 36864;

export interface HostCameraPacket {
  type: 'host-camera';
  ts: number;
  position: [number, number, number];
  quaternion: [number, number, number, number];
  near: number;
  far: number;
  focalLengthMm: number;
  snap: boolean;
}

export interface SceneFileMeta {
  name: string;
  mime: string;
  size: number;
}

export type ControlPacket =
  | {
      type: 'capabilities';
      activeMode: TrackingMode;
      summary: string;
      entries: ApiCapabilityEntry[];
      userAgent: string;
    }
  | { type: 'set-focal-length'; focalLengthMm: number }
  | { type: 'set-smoothing'; smoothing: number }
  | { type: 'request-scene'; currentSceneId: string | null }
  | { type: 'scene-demo'; sceneId: string }
  | {
      type: 'scene-start';
      sceneId: string;
      transferId: string;
      sceneName: string;
      files: SceneFileMeta[];
      totalChunks: number;
    }
  | {
      type: 'scene-chunk';
      transferId: string;
      fileIndex: number;
      chunkIndex: number;
      dataBase64: string;
    }
  | {
      type: 'scene-complete';
      sceneId: string;
      transferId: string;
      sceneName: string;
    }
  | { type: 'recenter' }
  | { type: 'race-shift'; delta: 1 | -1; clutch?: number }
  | { type: 'race-reset-car' }
  | { type: 'set-race-seed'; seed: string }
  | { type: 'ping'; ts: number }
  | { type: 'pong'; ts: number };

export interface RaceInputPacket {
  type: 'race-input';
  seq: number;
  ts: number;
  gyroActive: boolean;
  /** Normalized steering input: -1 (full left) to +1 (full right) */
  steer: number;
  /** Driver head-look yaw offset in radians (positive = look left) */
  headYaw: number;
  /** Driver head-look pitch offset in radians (positive = look up) */
  headPitch: number;
  /** Normalized pedal positions: 0 to 1 */
  gas: number;
  brake: number;
  clutch: number;
}

export interface RaceTelemetryPacket {
  type: 'race-telemetry';
  ts: number;
  speedKmh: number;
  rpm: number;
  gear: number;
  clutch: number;
  grinding: boolean;
  offTrack: boolean;
  lap: number;
  totalLaps: number;
  lapTimeMs: number;
  bestLapMs: number | null;
  progressPct?: number;
  seed?: string;
}
