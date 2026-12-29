import * as THREE from 'three';

export const TRACK_HALF_WIDTH = 7.5;
export const CURB_WIDTH = 1.1;
export const BARRIER_OFFSET = 10.2;
export const TRACK_FRAME_COUNT = 240;
export const CHECKPOINT_COUNT = 8;

export interface TrackFrame {
  index: number;
  t: number;
  s: number;
  position: THREE.Vector3;
  tangent: THREE.Vector3;
  right: THREE.Vector3;
  curvature: number;
}

export interface BarrierSegment {
  center: THREE.Vector3;
  yaw: number;
  length: number;
  side: 'inner' | 'outer';
}

export interface GateTransform {
  index: number;
  center: THREE.Vector3;
  tangent: THREE.Vector3;
  right: THREE.Vector3;
  yaw: number;
  halfWidth: number;
}

export interface TrackProximitySample {
  frameIndex: number;
  closestPoint: THREE.Vector3;
  tangent: THREE.Vector3;
  right: THREE.Vector3;
  /** Signed distance from centerline along right vector (+ = right of track, - = left) */
  lateralOffset: number;
  absLateral: number;
  onCurb: boolean;
  offTrack: boolean;
  curvature: number;
}

export interface RaceTrackData {
  curve: THREE.CatmullRomCurve3;
  length: number;
  frames: TrackFrame[];
  gates: GateTransform[];
  barriers: BarrierSegment[];
  sampleProximity: (x: number, z: number) => TrackProximitySample;
}

const WORLD_UP = new THREE.Vector3(0, 1, 0);

// Flowing closed Grand Prix-style circuit (~1,150 m) with a main straight,
// sweeping high-speed ess curves, a technical hairpin, and a fast final corner.
const CONTROL_POINTS: ReadonlyArray<[number, number]> = [
  [0, 130],
  [90, 130],
  [165, 112],
  [192, 42],
  [145, -12],
  [84, -8],
  [68, -68],
  [118, -124],
  [48, -152],
  [-48, -138],
  [-118, -98],
  [-168, -32],
  [-150, 56],
  [-92, 112],
];

export function buildRaceTrack(): RaceTrackData {
  const points = CONTROL_POINTS.map(([x, z]) => new THREE.Vector3(x, 0, z));
  const curve = new THREE.CatmullRomCurve3(points, true, 'catmullrom', 0.45);
  const totalLength = curve.getLength();

  const frames: TrackFrame[] = [];
  for (let i = 0; i < TRACK_FRAME_COUNT; i++) {
    const t = i / TRACK_FRAME_COUNT;
    const position = curve.getPointAt(t);
    const tangent = curve.getTangentAt(t).setY(0).normalize();
    const right = new THREE.Vector3().crossVectors(tangent, WORLD_UP).normalize();
    frames.push({
      index: i,
      t,
      s: t * totalLength,
      position,
      tangent,
      right,
      curvature: 0,
    });
  }

  // Signed curvature from adjacent tangents (positive = curving right)
  for (let i = 0; i < TRACK_FRAME_COUNT; i++) {
    const prev = frames[(i - 2 + TRACK_FRAME_COUNT) % TRACK_FRAME_COUNT];
    const next = frames[(i + 2) % TRACK_FRAME_COUNT];
    const ds = (4 / TRACK_FRAME_COUNT) * totalLength;
    const dt = new THREE.Vector3().subVectors(next.tangent, prev.tangent);
    frames[i].curvature = dt.dot(frames[i].right) / Math.max(ds, 1e-3);
  }

  // Build 8 evenly spaced checkpoint gates (index 0 = Start/Finish)
  const gates: GateTransform[] = [];
  for (let i = 0; i < CHECKPOINT_COUNT; i++) {
    const frameIdx = Math.floor((i * TRACK_FRAME_COUNT) / CHECKPOINT_COUNT);
    const f = frames[frameIdx];
    const yaw = Math.atan2(f.tangent.x, f.tangent.z);
    gates.push({
      index: i,
      center: f.position.clone(),
      tangent: f.tangent.clone(),
      right: f.right.clone(),
      yaw,
      halfWidth: BARRIER_OFFSET - 0.25,
    });
  }

  // Build continuous inner (left = -right) and outer (right = +right) barrier segments
  // Use 120 segments per side (every 2 frames) for smooth curved guardrails and low body count.
  const barriers: BarrierSegment[] = [];
  const step = 2;
  for (let i = 0; i < TRACK_FRAME_COUNT; i += step) {
    const a = frames[i];
    const b = frames[(i + step) % TRACK_FRAME_COUNT];

    for (const side of ['inner', 'outer'] as const) {
      const sign = side === 'outer' ? 1 : -1;
      const pA = a.position.clone().addScaledVector(a.right, sign * BARRIER_OFFSET);
      const pB = b.position.clone().addScaledVector(b.right, sign * BARRIER_OFFSET);
      const center = pA.clone().add(pB).multiplyScalar(0.5);
      const segVec = pB.sub(pA);
      // Small overlap so the car can never snag a seam
      const length = segVec.length() + 0.65;
      const yaw = Math.atan2(segVec.x, segVec.z);
      barriers.push({ center, yaw, length, side });
    }
  }

  const sampleProximity = (x: number, z: number): TrackProximitySample => {
    let bestIdx = 0;
    let bestDistSq = Number.POSITIVE_INFINITY;
    for (let i = 0; i < TRACK_FRAME_COUNT; i++) {
      const p = frames[i].position;
      const dx = x - p.x;
      const dz = z - p.z;
      const dSq = dx * dx + dz * dz;
      if (dSq < bestDistSq) {
        bestDistSq = dSq;
        bestIdx = i;
      }
    }

    const f = frames[bestIdx];
    const dx = x - f.position.x;
    const dz = z - f.position.z;
    const lateralOffset = dx * f.right.x + dz * f.right.z;
    const absLateral = Math.abs(lateralOffset);

    return {
      frameIndex: bestIdx,
      closestPoint: f.position,
      tangent: f.tangent,
      right: f.right,
      lateralOffset,
      absLateral,
      onCurb: absLateral >= TRACK_HALF_WIDTH - 0.5 && absLateral <= TRACK_HALF_WIDTH + CURB_WIDTH,
      offTrack: absLateral > TRACK_HALF_WIDTH + CURB_WIDTH * 0.6,
      curvature: f.curvature,
    };
  };

  return {
    curve,
    length: totalLength,
    frames,
    gates,
    barriers,
    sampleProximity,
  };
}
