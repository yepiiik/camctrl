import * as THREE from 'three';
import { DEFAULT_RACE_SEED } from './raceConstants.ts';

export const TRACK_HALF_WIDTH = 7.0;
export const CURB_WIDTH = 1.1;
export const BARRIER_OFFSET = 8.6;
export const EMBANKMENT_OUTER_OFFSET = 15.5;
export const TRACK_FRAME_COUNT = 1600;
export const CHECKPOINT_COUNT = 16;

export type TrackSectorStyle = 'launch' | 'hairpins' | 'chicanes' | 'sweepers' | 'ridge';

export interface TrackSector {
  index: number;
  name: string;
  style: TrackSectorStyle;
  startT: number;
  endT: number;
}

export interface TrackFrame {
  index: number;
  t: number;
  s: number;
  position: THREE.Vector3;
  tangent: THREE.Vector3;
  right: THREE.Vector3;
  curvature: number;
  /** Road longitudinal slope dy/ds (positive = uphill) */
  grade: number;
  /** Height of earth/rock embankment crest on left side (+right? note: left = -right) */
  bermLeftHeight: number;
  /** Height of earth/rock embankment crest on right side (+right) */
  bermRightHeight: number;
}

export interface BarrierSegment {
  center: THREE.Vector3;
  yaw: number;
  pitch: number;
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
  roadY: number;
  grade: number;
  progressPct: number;
}

export interface RaceTrackData {
  seed: string;
  curve: THREE.CatmullRomCurve3;
  length: number;
  minElevation: number;
  maxElevation: number;
  sectors: TrackSector[];
  frames: TrackFrame[];
  gates: GateTransform[];
  barriers: BarrierSegment[];
  progressPctAtFrame: (frameIndex: number) => number;
  sampleProximity: (x: number, z: number) => TrackProximitySample;
}

const WORLD_UP = new THREE.Vector3(0, 1, 0);
const CELL_SIZE = 45;
const N_CTRL = 120;
const SECTOR_COUNT = 8;
const STATIONS_PER_SECTOR = N_CTRL / SECTOR_COUNT;

const SECTOR_NAMES: Readonly<Record<TrackSectorStyle, readonly string[]>> = {
  launch: ['Start Straight'],
  hairpins: ['Switchback Gorge', 'Hairpin Climb', 'Pine Cutbacks'],
  chicanes: ['Timber S-Bends', 'Boulder Chicanes', 'Hollow Esses'],
  sweepers: ['Valley Sweepers', 'Highland Flow', 'Canyon Arcs'],
  ridge: ['Crest Ridge', 'Summit Run', 'Blind Plateau'],
};

export function normalizeRaceSeed(raw?: string | null): string {
  const cleaned = String(raw ?? '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_-]/g, '')
    .slice(0, 24);
  return cleaned.length > 0 ? cleaned : DEFAULT_RACE_SEED;
}

export function generateRandomRaceSeed(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let suffix = '';
  for (let i = 0; i < 4; i++) {
    suffix += chars[Math.floor(Math.random() * chars.length)];
  }
  return `STAGE-${suffix}`;
}

export function hashSeedToUint32(seed: string): number {
  let h = 1779033703 ^ seed.length;
  for (let i = 0; i < seed.length; i++) {
    h = Math.imul(h ^ seed.charCodeAt(i), 3432918353);
    h = (h << 13) | (h >>> 19);
  }
  h = Math.imul(h ^ (h >>> 16), 2246822507);
  h = Math.imul(h ^ (h >>> 13), 3266489909);
  return (h ^ (h >>> 16)) >>> 0;
}

export function createSeededRng(seed: string): () => number {
  let a = hashSeedToUint32(seed);
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function cellKey(cx: number, cz: number): string {
  return `${cx},${cz}`;
}

export function buildRaceTrack(rawSeed?: string | null): RaceTrackData {
  const seed = normalizeRaceSeed(rawSeed);
  const rng = createSeededRng(seed);

  // Assign 8 sectors around the closed loop; sector 0 is always 'launch'
  const nonLaunchPool: TrackSectorStyle[] = [
    'hairpins',
    'chicanes',
    'sweepers',
    'ridge',
    'hairpins',
    'chicanes',
    'sweepers',
  ];
  for (let i = nonLaunchPool.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [nonLaunchPool[i], nonLaunchPool[j]] = [nonLaunchPool[j], nonLaunchPool[i]];
  }
  const sectorStyles: TrackSectorStyle[] = ['launch', ...nonLaunchPool];
  const sectors: TrackSector[] = sectorStyles.map((style, index) => {
    const names = SECTOR_NAMES[style];
    return {
      index,
      name: names[Math.floor(rng() * names.length)],
      style,
      startT: index / SECTOR_COUNT,
      endT: (index + 1) / SECTOR_COUNT,
    };
  });

  // Base macro ellipse/lobe harmonics in polar coords (guarantees zero self-intersection)
  const a2 = 60 + rng() * 80;
  const a3 = 50 + rng() * 70;
  const a4 = 30 + rng() * 50;
  const p2 = rng() * Math.PI * 2;
  const p3 = rng() * Math.PI * 2;
  const p4 = rng() * Math.PI * 2;

  const sectorPhases = sectorStyles.map(() => rng() * Math.PI * 2);
  const radii = new Float64Array(N_CTRL);
  for (let i = 0; i < N_CTRL; i++) {
    const theta = (i / N_CTRL) * Math.PI * 2;
    const sectorIdx = Math.floor(i / STATIONS_PER_SECTOR);
    const localIdx = i % STATIONS_PER_SECTOR;
    const style = sectorStyles[sectorIdx];
    const phase = sectorPhases[sectorIdx];

    const rMacro =
      1080 +
      a2 * Math.cos(2 * theta + p2) +
      a3 * Math.cos(3 * theta + p3) +
      a4 * Math.cos(4 * theta + p4);

    // Taper meanders smoothly at sector boundaries to prevent sharp spikes
    const edgeEnv = Math.sin((localIdx / STATIONS_PER_SECTOR) * Math.PI);
    let meander = 0;
    if (style === 'launch') {
      meander = (rng() - 0.5) * 14 * edgeEnv;
    } else if (style === 'ridge') {
      meander = Math.sin(localIdx * 0.55 + phase) * (24 + rng() * 14) * edgeEnv;
    } else if (style === 'sweepers') {
      meander = Math.sin(localIdx * 0.85 + phase) * (58 + rng() * 22) * edgeEnv;
    } else if (style === 'chicanes') {
      meander = Math.sin(localIdx * 1.35 + phase) * (72 + rng() * 24) * edgeEnv;
    } else if (style === 'hairpins') {
      meander = Math.sin(localIdx * 1.65 + phase) * (128 + rng() * 32) * edgeEnv;
    }

    radii[i] = THREE.MathUtils.clamp(rMacro + meander, 720, 1520);
  }

  // Smooth radii with a circular 3-tap filter [0.2, 0.6, 0.2] so bends stay rounded
  const smoothed = new Float64Array(N_CTRL);
  for (let i = 0; i < N_CTRL; i++) {
    const prev = radii[(i - 1 + N_CTRL) % N_CTRL];
    const curr = radii[i];
    const next = radii[(i + 1) % N_CTRL];
    smoothed[i] = prev * 0.2 + curr * 0.6 + next * 0.2;
  }
  radii.set(smoothed);

  // Smooth the first few stations around start/finish (i = 0) so the launch straight is clean
  const startRadius = radii[0];
  for (let k = -3; k <= 3; k++) {
    const idx = (k + N_CTRL) % N_CTRL;
    const blend = Math.abs(k) / 4;
    radii[idx] = startRadius * (1 - blend) + radii[idx] * blend;
  }

  const ctrlPoints: THREE.Vector3[] = [];
  for (let i = 0; i < N_CTRL; i++) {
    const theta = (i / N_CTRL) * Math.PI * 2;
    ctrlPoints.push(new THREE.Vector3(Math.cos(theta) * radii[i], 0, Math.sin(theta) * radii[i]));
  }

  // Build horizontal curve first and scale (x, z) into 10.0–10.8 km range
  const targetLen = 10000 + rng() * 800;
  const horizCurve = new THREE.CatmullRomCurve3(ctrlPoints, true, 'catmullrom', 0.42);
  const rawLen = horizCurve.getLength();
  const scaleXZ = targetLen / Math.max(rawLen, 1);

  for (const pt of ctrlPoints) {
    pt.x *= scaleXZ;
    pt.z *= scaleXZ;
  }

  // Add periodic 3D rally elevation (blind crests & dips, level at Start/Finish)
  const elevHarmonics: ReadonlyArray<{ m: number; amp: number }> = [
    { m: 2, amp: 13 },
    { m: 3, amp: 10 },
    { m: 5, amp: 7.5 },
    { m: 8, amp: 5.5 },
    { m: 13, amp: 4.2 },
    { m: 21, amp: 3.2 },
    { m: 32, amp: 2.2 },
  ];
  const elevPhases = elevHarmonics.map(() => rng() * Math.PI * 2);
  for (let i = 0; i < N_CTRL; i++) {
    const frac = i / N_CTRL;
    const u = frac * Math.PI * 2;
    let h = 0;
    for (let k = 0; k < elevHarmonics.length; k++) {
      h += elevHarmonics[k].amp * Math.sin(elevHarmonics[k].m * u + elevPhases[k]);
    }
    const env = 1 - Math.exp(-Math.pow(Math.sin(Math.PI * frac) / 0.08, 2));
    ctrlPoints[i].y = h * env;
  }

  const curve = new THREE.CatmullRomCurve3(ctrlPoints, true, 'catmullrom', 0.42);
  const totalLength = curve.getLength();

  const frames: TrackFrame[] = [];
  let minElevation = Number.POSITIVE_INFINITY;
  let maxElevation = Number.NEGATIVE_INFINITY;

  for (let i = 0; i < TRACK_FRAME_COUNT; i++) {
    const t = i / TRACK_FRAME_COUNT;
    const position = curve.getPointAt(t);
    if (position.y < minElevation) minElevation = position.y;
    if (position.y > maxElevation) maxElevation = position.y;

    const tangent3D = curve.getTangentAt(t).normalize();
    const grade = THREE.MathUtils.clamp(tangent3D.y, -0.18, 0.18);
    const tangent = new THREE.Vector3(tangent3D.x, 0, tangent3D.z);
    if (tangent.lengthSq() < 1e-6) {
      tangent.set(1, 0, 0);
    } else {
      tangent.normalize();
    }
    const right = new THREE.Vector3().crossVectors(tangent, WORLD_UP).normalize();

    frames.push({
      index: i,
      t,
      s: t * totalLength,
      position,
      tangent,
      right,
      curvature: 0,
      grade,
      bermLeftHeight: 3.4 + rng() * 1.8,
      bermRightHeight: 3.4 + rng() * 1.8,
    });
  }

  // Signed horizontal curvature + boosted inner-corner earth berm heights (sightline blockers)
  const dsCurv = (4 / TRACK_FRAME_COUNT) * totalLength;
  for (let i = 0; i < TRACK_FRAME_COUNT; i++) {
    const prev = frames[(i - 2 + TRACK_FRAME_COUNT) % TRACK_FRAME_COUNT];
    const next = frames[(i + 2) % TRACK_FRAME_COUNT];
    const dt = new THREE.Vector3().subVectors(next.tangent, prev.tangent);
    const curv = dt.dot(frames[i].right) / Math.max(dsCurv, 1e-3);
    frames[i].curvature = curv;

    // Boost inside embankment on sharp bends so corners are naturally blind without fog
    if (curv > 0.008) {
      frames[i].bermRightHeight = Math.min(7.5, frames[i].bermRightHeight + 2.3);
    } else if (curv < -0.008) {
      frames[i].bermLeftHeight = Math.min(7.5, frames[i].bermLeftHeight + 2.3);
    }
  }

  // Smooth berm heights slightly along the loop for organic hillside cuts
  const rawL = frames.map((f) => f.bermLeftHeight);
  const rawR = frames.map((f) => f.bermRightHeight);
  for (let i = 0; i < TRACK_FRAME_COUNT; i++) {
    let sumL = 0;
    let sumR = 0;
    for (let k = -2; k <= 2; k++) {
      const idx = (i + k + TRACK_FRAME_COUNT) % TRACK_FRAME_COUNT;
      sumL += rawL[idx];
      sumR += rawR[idx];
    }
    frames[i].bermLeftHeight = sumL / 5;
    frames[i].bermRightHeight = sumR / 5;
  }

  // Build 16 evenly spaced 3D checkpoint gates (index 0 = Start/Finish)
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

  // Build 3D guardrail barrier segments along both sides (step = 2 => 800 per side)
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
      const horizLen = Math.hypot(segVec.x, segVec.z);
      const length = segVec.length() + 0.85;
      const yaw = Math.atan2(segVec.x, segVec.z);
      const pitch = -Math.atan2(segVec.y, Math.max(horizLen, 1e-4));
      barriers.push({ center, yaw, pitch, length, side });
    }
  }

  // Build 2D spatial hash grid for O(1) track proximity queries across 1,600 frames
  const grid = new Map<string, number[]>();
  for (let i = 0; i < TRACK_FRAME_COUNT; i++) {
    const p = frames[i].position;
    const key = cellKey(Math.floor(p.x / CELL_SIZE), Math.floor(p.z / CELL_SIZE));
    const bucket = grid.get(key);
    if (bucket) {
      bucket.push(i);
    } else {
      grid.set(key, [i]);
    }
  }

  const progressPctAtFrame = (frameIndex: number): number =>
    ((frameIndex % TRACK_FRAME_COUNT) / TRACK_FRAME_COUNT) * 100;

  const sampleProximity = (x: number, z: number): TrackProximitySample => {
    const cx = Math.floor(x / CELL_SIZE);
    const cz = Math.floor(z / CELL_SIZE);

    let bestIdx = 0;
    let bestDistSq = Number.POSITIVE_INFINITY;
    let foundCandidate = false;

    for (let dxCell = -1; dxCell <= 1; dxCell++) {
      for (let dzCell = -1; dzCell <= 1; dzCell++) {
        const bucket = grid.get(cellKey(cx + dxCell, cz + dzCell));
        if (!bucket) continue;
        for (let b = 0; b < bucket.length; b++) {
          const i = bucket[b];
          const p = frames[i].position;
          const dx = x - p.x;
          const dz = z - p.z;
          const dSq = dx * dx + dz * dz;
          if (dSq < bestDistSq) {
            bestDistSq = dSq;
            bestIdx = i;
            foundCandidate = true;
          }
        }
      }
    }

    if (!foundCandidate) {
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
    }

    const f = frames[bestIdx];
    const dx = x - f.position.x;
    const dz = z - f.position.z;
    const lateralOffset = dx * f.right.x + dz * f.right.z;
    const absLateral = Math.abs(lateralOffset);
    const along = dx * f.tangent.x + dz * f.tangent.z;

    // Interpolate smooth roadY & grade onto the adjacent segment
    const neighborIdx =
      along >= 0
        ? (bestIdx + 1) % TRACK_FRAME_COUNT
        : (bestIdx - 1 + TRACK_FRAME_COUNT) % TRACK_FRAME_COUNT;
    const fn = frames[neighborIdx];
    const segDx = fn.position.x - f.position.x;
    const segDz = fn.position.z - f.position.z;
    const segLenSq = segDx * segDx + segDz * segDz;
    let alpha = 0;
    if (segLenSq > 1e-4) {
      alpha = THREE.MathUtils.clamp((dx * segDx + dz * segDz) / segLenSq, 0, 1);
    }
    const roadY = f.position.y + (fn.position.y - f.position.y) * alpha;
    const grade = f.grade + (fn.grade - f.grade) * alpha;

    return {
      frameIndex: bestIdx,
      closestPoint: f.position,
      tangent: f.tangent,
      right: f.right,
      lateralOffset,
      absLateral,
      onCurb: absLateral >= TRACK_HALF_WIDTH - 0.45 && absLateral <= TRACK_HALF_WIDTH + CURB_WIDTH,
      offTrack: absLateral > TRACK_HALF_WIDTH + CURB_WIDTH * 0.5,
      curvature: f.curvature,
      roadY,
      grade,
      progressPct: progressPctAtFrame(bestIdx),
    };
  };

  return {
    seed,
    curve,
    length: totalLength,
    minElevation,
    maxElevation,
    sectors,
    frames,
    gates,
    barriers,
    progressPctAtFrame,
    sampleProximity,
  };
}
