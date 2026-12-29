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

export type ClientSignalMessage =
  | { type: 'join-room'; roomId: string; role: PeerRole }
  | { type: 'webrtc-offer'; roomId: string; sdp: RTCSessionDescriptionInit }
  | { type: 'webrtc-answer'; roomId: string; sdp: RTCSessionDescriptionInit }
  | { type: 'webrtc-ice'; roomId: string; candidate: RTCIceCandidateInit }
  | { type: 'relay-pose'; roomId: string; packet: PosePacket }
  | { type: 'relay-host-camera'; roomId: string; packet: HostCameraPacket }
  | { type: 'relay-control'; roomId: string; packet: ControlPacket }
  | { type: 'relay-race-input'; roomId: string; packet: RaceInputPacket }
  | { type: 'relay-race-telemetry'; roomId: string; packet: RaceTelemetryPacket };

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
}
