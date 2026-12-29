import * as THREE from 'three';

export interface GyroCalibration {
  yaw: number;
  pitch: number;
  roll: number;
}

export interface WheelHeadSample {
  /** Normalized steering wheel value: -1 (full left) to +1 (full right) */
  steer: number;
  /** Raw steering wheel roll delta in radians (positive = counter-clockwise / left) */
  rollDelta: number;
  /** Driver head-look yaw offset in radians (positive = look left, clamped [-1.25, 1.25]) */
  headYaw: number;
  /** Driver head-look pitch offset in radians (positive = look up, clamped [-0.85, 0.70]) */
  headPitch: number;
}

const HEAD_DEADZONE_RAD = 0.03;
const HEAD_MAX_YAW_RAD = 1.25;
const HEAD_PITCH_DEADZONE_RAD = 0.03;
const HEAD_MIN_PITCH_RAD = -0.85;
const HEAD_MAX_PITCH_RAD = 0.7;
const STEER_DEADZONE_RAD = 0.025;
const STEER_FULL_LOCK_RAD = 0.82;

const _q = new THREE.Quaternion();
const _fwd = new THREE.Vector3();
const _up = new THREE.Vector3();
const _right = new THREE.Vector3();

function wrapAngleRad(angle: number): number {
  let a = angle;
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
}

function applyDeadzone(value: number, deadzone: number): number {
  if (Math.abs(value) <= deadzone) return 0;
  return value > 0 ? value - deadzone : value + deadzone;
}

function extractRawAngles(quat: [number, number, number, number]): {
  yaw: number;
  pitch: number;
  roll: number;
  yawValid: boolean;
  pitchValid: boolean;
  rollValid: boolean;
} {
  _q.set(quat[0], quat[1], quat[2], quat[3]);
  _fwd.set(0, 0, -1).applyQuaternion(_q);
  _up.set(0, 1, 0).applyQuaternion(_q);
  _right.set(1, 0, 0).applyQuaternion(_q);

  const horizLen = Math.hypot(_fwd.x, _fwd.z);
  const yawValid = horizLen >= 0.15;
  // Positive yaw turns left around world +Y (matches Three.js camera.rotation.y)
  const yaw = yawValid ? Math.atan2(-_fwd.x, -_fwd.z) : 0;

  // Elevation angle: positive when looking up (+Y), negative when looking down (-Y)
  const pitch = Math.atan2(_fwd.y, Math.max(horizLen, 1e-6));
  const pitchValid = true;

  const vertProjLen = Math.hypot(_right.y, _up.y);
  const rollValid = vertProjLen >= 0.15;
  // Positive roll = phone turned counter-clockwise (left edge down, right edge up)
  const roll = rollValid ? Math.atan2(_right.y, _up.y) : 0;

  return { yaw, pitch, roll, yawValid, pitchValid, rollValid };
}

export function calibrateGyroQuaternion(
  quat: [number, number, number, number]
): GyroCalibration {
  const { yaw, pitch, roll } = extractRawAngles(quat);
  return { yaw, pitch, roll };
}

export function extractWheelAndHeadFromQuaternion(
  quat: [number, number, number, number],
  calib: GyroCalibration
): WheelHeadSample {
  const { yaw, pitch, roll, yawValid, pitchValid, rollValid } = extractRawAngles(quat);

  const rawHeadDelta = yawValid ? wrapAngleRad(yaw - calib.yaw) : 0;
  const deadzonedHead = applyDeadzone(rawHeadDelta, HEAD_DEADZONE_RAD);
  const headYaw =
    deadzonedHead === 0
      ? 0
      : THREE.MathUtils.clamp(deadzonedHead, -HEAD_MAX_YAW_RAD, HEAD_MAX_YAW_RAD);

  const rawPitchDelta = pitchValid ? wrapAngleRad(pitch - calib.pitch) : 0;
  const deadzonedPitch = applyDeadzone(rawPitchDelta, HEAD_PITCH_DEADZONE_RAD);
  const headPitch =
    deadzonedPitch === 0
      ? 0
      : THREE.MathUtils.clamp(deadzonedPitch, HEAD_MIN_PITCH_RAD, HEAD_MAX_PITCH_RAD);

  const rollDelta = rollValid ? wrapAngleRad(roll - calib.roll) : 0;
  const deadzonedRoll = applyDeadzone(rollDelta, STEER_DEADZONE_RAD);
  // Turning wheel clockwise (right edge down) yields negative rollDelta -> positive steer (+right)
  const steer =
    deadzonedRoll === 0
      ? 0
      : THREE.MathUtils.clamp(
          -deadzonedRoll / (STEER_FULL_LOCK_RAD - STEER_DEADZONE_RAD),
          -1,
          1
        );

  return { steer, rollDelta, headYaw, headPitch };
}
