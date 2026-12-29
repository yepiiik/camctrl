import RAPIER from '@dimforge/rapier3d-compat';
import {
  CLUTCH_SHIFT_THRESHOLD,
  GEAR_TOP_SPEED_KMH,
  IDLE_RPM,
  LIMITER_RPM,
  REDLINE_RPM,
  TOTAL_LAPS,
} from './raceConstants.ts';
import { CHECKPOINT_COUNT, type RaceTrackData } from './raceTrack.ts';

export {
  CLUTCH_SHIFT_THRESHOLD,
  GEAR_TOP_SPEED_KMH,
  IDLE_RPM,
  LIMITER_RPM,
  REDLINE_RPM,
  TOTAL_LAPS,
};

export const FIXED_DT = 1 / 60;

// Wheel force multipliers per gear (Road Sports Car ratios)
const GEAR_TORQUE_MULT: Readonly<Record<number, number>> = {
  [-1]: 2.35,
  [0]: 0,
  [1]: 2.65,
  [2]: 1.95,
  [3]: 1.44,
  [4]: 1.14,
  [5]: 0.98,
  [6]: 0.90,
};

const MAX_DRIVE_FORCE = 9800;

const CAR_MASS = 1250;
const CAR_HALF_WIDTH = 0.92;
const CAR_HALF_HEIGHT = 0.45;
const CAR_HALF_LENGTH = 2.05;
const CAR_SPAWN_Y = CAR_HALF_HEIGHT + 0.08;

let rapierInitPromise: Promise<void> | null = null;

export function ensureRapierInit(): Promise<void> {
  if (!rapierInitPromise) {
    rapierInitPromise = RAPIER.init();
  }
  return rapierInitPromise;
}

export interface CarInputState {
  steer: number;
  gas: number;
  brake: number;
  clutch: number;
}

export interface RacePhysicsSnapshot {
  position: { x: number; y: number; z: number };
  yaw: number;
  speedMs: number;
  speedKmh: number;
  forwardSpeedMs: number;
  lateralSpeedMs: number;
  rpm: number;
  gear: number;
  clutch: number;
  grinding: boolean;
  grindMessage: string | null;
  offTrack: boolean;
  onCurb: boolean;
  curbIntensity: number;
  impactTrauma: number;
  chassisRollRad: number;
  chassisPitchRad: number;
  steerAngle: number;
  lap: number;
  totalLaps: number;
  lapTimeMs: number;
  bestLapMs: number | null;
  raceFinished: boolean;
  nextCheckpoint: number;
}

function yawToQuat(yaw: number): { x: number; y: number; z: number; w: number } {
  const half = yaw * 0.5;
  return { x: 0, y: Math.sin(half), z: 0, w: Math.cos(half) };
}

function quatToYaw(q: { x: number; y: number; z: number; w: number }): number {
  return Math.atan2(2 * (q.w * q.y + q.x * q.z), 1 - 2 * (q.y * q.y + q.z * q.z));
}

function torqueCurve(rpm: number): number {
  // Smooth sporty naturally-aspirated curve peaking around 5,600 RPM
  if (rpm < 1500) return 0.62 + 0.2 * ((rpm - IDLE_RPM) / Math.max(1500 - IDLE_RPM, 1));
  if (rpm < 5600) return 0.82 + 0.18 * ((rpm - 1500) / (5600 - 1500));
  if (rpm <= REDLINE_RPM) return 1.0 - 0.14 * ((rpm - 5600) / (REDLINE_RPM - 5600));
  if (rpm <= LIMITER_RPM) return 0.45 * (1 - (rpm - REDLINE_RPM) / (LIMITER_RPM - REDLINE_RPM));
  return 0;
}

export class RacePhysicsWorld {
  private readonly track: RaceTrackData;
  private readonly world: RAPIER.World;
  private readonly eventQueue: RAPIER.EventQueue;
  private readonly carBody: RAPIER.RigidBody;
  private readonly carColliderHandle: number;
  private readonly gateHandleToIndex = new Map<number, number>();
  private readonly barrierHandles = new Set<number>();

  private accumulator = 0;
  private gear = 1;
  private rpm = IDLE_RPM;
  private lastClutch = 0;
  private grindTimer = 0;
  private impactTrauma = 0;
  private smoothedSteer = 0;
  private chassisRollRad = 0;
  private chassisPitchRad = 0;
  private lastForwardSpeedMs = 0;
  private curbIntensity = 0;
  private offTrack = false;
  private onCurb = false;

  // Lap timing & checkpoint progression
  private lap = 1;
  private nextCheckpoint = 1;
  private lapTimeMs = 0;
  private bestLapMs: number | null = null;
  private raceStarted = false;
  private raceFinished = false;
  private lastYaw = 0;
  private disposed = false;

  constructor(track: RaceTrackData) {
    this.track = track;
    this.world = new RAPIER.World({ x: 0, y: -9.81, z: 0 });
    this.eventQueue = new RAPIER.EventQueue(true);

    // Infinite-like flat ground slab
    const groundBody = this.world.createRigidBody(RAPIER.RigidBodyDesc.fixed());
    const groundCollider = RAPIER.ColliderDesc.cuboid(420, 0.5, 420)
      .setTranslation(0, -0.5, 0)
      .setFriction(0.0)
      .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Min)
      .setRestitution(0.0);
    this.world.createCollider(groundCollider, groundBody);

    // Inner & outer guardrail barrier colliders
    for (const seg of track.barriers) {
      const q = yawToQuat(seg.yaw);
      const bBody = this.world.createRigidBody(
        RAPIER.RigidBodyDesc.fixed()
          .setTranslation(seg.center.x, 1.0, seg.center.z)
          .setRotation(q)
      );
      const bCollider = RAPIER.ColliderDesc.cuboid(0.35, 1.25, seg.length * 0.5)
        .setFriction(0.08)
        .setRestitution(0.28)
        .setActiveEvents(RAPIER.ActiveEvents.COLLISION_EVENTS);
      const col = this.world.createCollider(bCollider, bBody);
      this.barrierHandles.add(col.handle);
    }

    // Checkpoint & Start/Finish sensor gates
    for (const gate of track.gates) {
      const q = yawToQuat(gate.yaw);
      const gBody = this.world.createRigidBody(
        RAPIER.RigidBodyDesc.fixed()
          .setTranslation(gate.center.x, 1.5, gate.center.z)
          .setRotation(q)
      );
      const gCollider = RAPIER.ColliderDesc.cuboid(gate.halfWidth, 2.5, 0.9)
        .setSensor(true)
        .setActiveEvents(RAPIER.ActiveEvents.COLLISION_EVENTS);
      const col = this.world.createCollider(gCollider, gBody);
      this.gateHandleToIndex.set(col.handle, gate.index);
    }

    // Dynamic CCD player car body (yaw rotation only; roll/pitch are visually animated)
    const startFrame = track.frames[0];
    const startYaw = Math.atan2(startFrame.tangent.x, startFrame.tangent.z);
    this.lastYaw = startYaw;
    const carDesc = RAPIER.RigidBodyDesc.dynamic()
      .setTranslation(startFrame.position.x, CAR_SPAWN_Y, startFrame.position.z)
      .setRotation(yawToQuat(startYaw))
      .setCcdEnabled(true)
      .enabledRotations(false, true, false)
      .enabledTranslations(true, true, true)
      .setLinearDamping(0.0)
      .setAngularDamping(4.2);
    this.carBody = this.world.createRigidBody(carDesc);

    const carColliderDesc = RAPIER.ColliderDesc.roundCuboid(
      CAR_HALF_WIDTH,
      CAR_HALF_HEIGHT,
      CAR_HALF_LENGTH,
      0.15
    )
      .setMass(CAR_MASS)
      .setFriction(0.0)
      .setRestitution(0.18)
      .setActiveEvents(RAPIER.ActiveEvents.COLLISION_EVENTS);
    const carCollider = this.world.createCollider(carColliderDesc, this.carBody);
    this.carColliderHandle = carCollider.handle;
  }

  public getGear(): number {
    return this.gear;
  }

  public shiftGear(delta: 1 | -1, clutchOverride?: number): boolean {
    const target = Math.max(-1, Math.min(6, this.gear + delta));
    if (target === this.gear) return false;

    if (typeof clutchOverride === 'number' && Number.isFinite(clutchOverride)) {
      this.lastClutch = Math.max(this.lastClutch, Math.max(0, Math.min(1, clutchOverride)));
    }

    // Shifting INTO Neutral is always allowed; shifting into R or 1–6 requires clutch
    if (target !== 0 && this.lastClutch < CLUTCH_SHIFT_THRESHOLD) {
      this.grindTimer = 0.6;
      return false;
    }

    this.gear = target;
    return true;
  }

  public setClutchForTest(value: number): void {
    this.lastClutch = Math.max(0, Math.min(1, value));
  }

  public resetCarToTrack(): void {
    const p = this.carBody.translation();
    const prox = this.track.sampleProximity(p.x, p.z);
    const yaw = Math.atan2(prox.tangent.x, prox.tangent.z);
    this.carBody.setTranslation({ x: prox.closestPoint.x, y: CAR_SPAWN_Y, z: prox.closestPoint.z }, true);
    this.carBody.setRotation(yawToQuat(yaw), true);
    this.carBody.setLinvel({ x: 0, y: 0, z: 0 }, true);
    this.carBody.setAngvel({ x: 0, y: 0, z: 0 }, true);
    this.gear = 1;
    this.rpm = IDLE_RPM;
    this.lastForwardSpeedMs = 0;
    this.chassisRollRad = 0;
    this.chassisPitchRad = 0;
    this.impactTrauma = 0;
    this.grindTimer = 0;
    this.lastYaw = yaw;
  }

  public restartRace(): void {
    const startFrame = this.track.frames[0];
    const startYaw = Math.atan2(startFrame.tangent.x, startFrame.tangent.z);
    this.carBody.setTranslation(
      { x: startFrame.position.x, y: CAR_SPAWN_Y, z: startFrame.position.z },
      true
    );
    this.carBody.setRotation(yawToQuat(startYaw), true);
    this.carBody.setLinvel({ x: 0, y: 0, z: 0 }, true);
    this.carBody.setAngvel({ x: 0, y: 0, z: 0 }, true);
    this.gear = 1;
    this.rpm = IDLE_RPM;
    this.lap = 1;
    this.nextCheckpoint = 1;
    this.lapTimeMs = 0;
    this.bestLapMs = null;
    this.raceStarted = false;
    this.raceFinished = false;
    this.lastForwardSpeedMs = 0;
    this.chassisRollRad = 0;
    this.chassisPitchRad = 0;
    this.impactTrauma = 0;
    this.grindTimer = 0;
    this.lastYaw = startYaw;
  }

  public step(deltaSeconds: number, input: CarInputState): RacePhysicsSnapshot {
    if (this.disposed) {
      return this.getSnapshot();
    }
    const clampedDt = Math.min(Math.max(deltaSeconds, 0), 0.1);
    this.accumulator += clampedDt;

    while (this.accumulator >= FIXED_DT) {
      this.fixedUpdate(FIXED_DT, input);
      this.accumulator -= FIXED_DT;
    }

    return this.getSnapshot();
  }

  private fixedUpdate(dt: number, input: CarInputState): void {
    const steerInput = Math.max(-1, Math.min(1, Number.isFinite(input.steer) ? input.steer : 0));
    const gas = Math.max(0, Math.min(1, Number.isFinite(input.gas) ? input.gas : 0));
    const brake = Math.max(0, Math.min(1, Number.isFinite(input.brake) ? input.brake : 0));
    const clutch = Math.max(0, Math.min(1, Number.isFinite(input.clutch) ? input.clutch : 0));
    this.lastClutch = clutch;

    if (this.grindTimer > 0) {
      this.grindTimer = Math.max(0, this.grindTimer - dt);
    }
    if (this.impactTrauma > 0) {
      this.impactTrauma = Math.max(0, this.impactTrauma - dt * 2.2);
    }

    // Smooth steering response so keyboard and gyro both feel weighty
    this.smoothedSteer += (steerInput - this.smoothedSteer) * Math.min(1, dt * 11);

    const pos = this.carBody.translation();
    const rot = this.carBody.rotation();
    const yaw = quatToYaw(rot);
    this.lastYaw = yaw;

    // Car local forward (+Z) & right (-X) in world XZ coordinates
    const fwdX = Math.sin(yaw);
    const fwdZ = Math.cos(yaw);
    const rightX = -Math.cos(yaw);
    const rightZ = Math.sin(yaw);

    const vel = this.carBody.linvel();
    const forwardSpeedMs = vel.x * fwdX + vel.z * fwdZ;
    const lateralSpeedMs = vel.x * rightX + vel.z * rightZ;
    const speedMs = Math.hypot(vel.x, vel.z);
    const speedKmh = speedMs * 3.6;

    if (!this.raceStarted && (gas > 0.1 || speedKmh > 2)) {
      this.raceStarted = true;
    }
    if (this.raceStarted && !this.raceFinished) {
      this.lapTimeMs += dt * 1000;
    }

    // Track surface query
    const prox = this.track.sampleProximity(pos.x, pos.z);
    this.onCurb = prox.onCurb;
    this.offTrack = prox.offTrack;
    this.curbIntensity = prox.onCurb && speedKmh > 12 ? Math.min(1, speedKmh / 90) : 0;

    // Drivetrain: clutch engagement & RPM coupling
    const gearTopKmh = GEAR_TOP_SPEED_KMH[this.gear] ?? 0;
    const gearDir = this.gear === -1 ? -1 : this.gear === 0 ? 0 : 1;

    // Effective clutch slip: automatic anti-stall slip below 10 km/h in 1st or Reverse
    let coupling = 1 - clutch;
    if ((this.gear === 1 || this.gear === -1) && speedKmh < 10 && gas > 0.05) {
      const antiStall = Math.max(0.25, speedKmh / 10);
      coupling = Math.min(coupling, antiStall);
    }

    const wheelRpm =
      this.gear !== 0 && gearTopKmh > 0
        ? Math.max(
            IDLE_RPM,
            (Math.max(0, forwardSpeedMs * gearDir) * 3.6) / gearTopKmh * REDLINE_RPM
          )
        : IDLE_RPM;

    const freeRpm = IDLE_RPM + gas * (LIMITER_RPM - IDLE_RPM);
    const targetRpm =
      this.gear === 0
        ? freeRpm
        : wheelRpm * coupling + freeRpm * (1 - coupling);
    const rpmRate = targetRpm > this.rpm ? 9.5 : 5.2;
    this.rpm += (targetRpm - this.rpm) * Math.min(1, dt * rpmRate);
    this.rpm = Math.max(IDLE_RPM, Math.min(LIMITER_RPM, this.rpm));

    // Engine drive force
    let driveForce = 0;
    if (this.gear !== 0 && gearDir !== 0) {
      const torqueMult = GEAR_TORQUE_MULT[this.gear] ?? 0;
      const curve = torqueCurve(this.rpm);
      // Bogging penalty: high gear at very low RPM delivers sluggish torque
      const bogPenalty =
        this.gear >= 3 && this.rpm < 2200 ? 0.35 + 0.65 * ((this.rpm - IDLE_RPM) / (2200 - IDLE_RPM)) : 1;
      const engage = 1 - clutch;

      if (gas > 0.02) {
        const rawForce = Math.min(
          MAX_DRIVE_FORCE,
          4750 * torqueMult * curve * Math.max(0.25, bogPenalty)
        );
        driveForce = gearDir * gas * engage * rawForce;
        // Hard speed limiter at gear top speed
        if (forwardSpeedMs * gearDir * 3.6 >= gearTopKmh) {
          driveForce = 0;
        }
      } else {
        // Engine braking proportional to RPM and engagement
        const engineBrake = ((this.rpm - IDLE_RPM) / REDLINE_RPM) * 1450 * torqueMult * engage;
        driveForce = -Math.sign(forwardSpeedMs) * Math.min(Math.abs(forwardSpeedMs) * 1200, engineBrake);
      }
    }

    // Brakes (act opposite current forward velocity)
    let brakeForce = 0;
    if (brake > 0.01 && Math.abs(forwardSpeedMs) > 0.15) {
      brakeForce = -Math.sign(forwardSpeedMs) * brake * 18500;
    }

    // Aerodynamic drag + realistic rolling resistance + off-track gravel drag
    const aeroDrag = -forwardSpeedMs * Math.abs(forwardSpeedMs) * 0.58;
    const asphaltRoll = -180 * Math.tanh(forwardSpeedMs * 2);
    const offTrackDrag = this.offTrack ? -forwardSpeedMs * 380 : 0;
    const rollRes = asphaltRoll + offTrackDrag;
    const totalFwdForce = driveForce + brakeForce + aeroDrag + rollRes;

    // Lateral tire grip (lower off-track & slightly reduced at high speed for fun slip)
    const gripFactor = this.offTrack ? 4.2 : 9.8;
    const maxLatForce = CAR_MASS * (this.offTrack ? 12 : 24);
    const rawLatForce = -lateralSpeedMs * CAR_MASS * gripFactor;
    const totalLatForce = Math.max(-maxLatForce, Math.min(maxLatForce, rawLatForce));

    const worldFx = fwdX * totalFwdForce + rightX * totalLatForce;
    const worldFz = fwdZ * totalFwdForce + rightZ * totalLatForce;
    this.carBody.addForce({ x: worldFx, y: 0, z: worldFz }, true);

    // Steering yaw velocity (speed-sensitive; reverses direction when rolling backward)
    const speedFactor = Math.min(1, speedMs / 5.5);
    const highSpeedTaper = 1 / (1 + speedMs * 0.022);
    const dirSign = forwardSpeedMs >= -0.25 ? 1 : -1;
    // Positive steer (+1 right) -> negative yaw around +Y (since yaw = atan2(fwdX, fwdZ))
    const targetYawRate = -this.smoothedSteer * 1.68 * speedFactor * highSpeedTaper * dirSign;
    const curAngVel = this.carBody.angvel();
    const nextYawRate = curAngVel.y + (targetYawRate - curAngVel.y) * Math.min(1, dt * 10);
    this.carBody.setAngvel({ x: 0, y: nextYawRate, z: 0 }, true);

    // Step Rapier world & process sensor/collision events
    this.world.step(this.eventQueue);

    this.eventQueue.drainCollisionEvents((handle1, handle2, started) => {
      if (!started) return;
      const otherHandle =
        handle1 === this.carColliderHandle
          ? handle2
          : handle2 === this.carColliderHandle
            ? handle1
            : null;
      if (otherHandle === null) return;

      const gateIdx = this.gateHandleToIndex.get(otherHandle);
      if (gateIdx !== undefined) {
        this.handleCheckpointHit(gateIdx);
      } else if (this.barrierHandles.has(otherHandle)) {
        const hitStrength = Math.min(1, speedKmh / 95);
        if (hitStrength > 0.12) {
          this.impactTrauma = Math.min(1, this.impactTrauma + hitStrength * 0.85);
        }
      }
    });

    // Clear accumulated forces for next fixed step
    this.carBody.resetForces(true);

    // Visual chassis roll & pitch springs
    const accelMs2 = (forwardSpeedMs - this.lastForwardSpeedMs) / dt;
    this.lastForwardSpeedMs = forwardSpeedMs;
    const targetPitch = Math.max(-0.045, Math.min(0.055, -accelMs2 * 0.0042));
    const latAccel = lateralSpeedMs * 1.2 + nextYawRate * forwardSpeedMs;
    const targetRoll = Math.max(-0.075, Math.min(0.075, latAccel * 0.0048));
    this.chassisPitchRad += (targetPitch - this.chassisPitchRad) * Math.min(1, dt * 9);
    this.chassisRollRad += (targetRoll - this.chassisRollRad) * Math.min(1, dt * 9);
  }

  private handleCheckpointHit(gateIdx: number): void {
    if (this.raceFinished) return;
    if (gateIdx === this.nextCheckpoint) {
      if (gateIdx === 0) {
        // Completed a lap!
        if (this.lapTimeMs > 2000) {
          if (this.bestLapMs === null || this.lapTimeMs < this.bestLapMs) {
            this.bestLapMs = this.lapTimeMs;
          }
        }
        if (this.lap >= TOTAL_LAPS) {
          this.raceFinished = true;
        } else {
          this.lap += 1;
          this.lapTimeMs = 0;
        }
      }
      this.nextCheckpoint = (gateIdx + 1) % CHECKPOINT_COUNT;
    }
  }

  public getSnapshot(): RacePhysicsSnapshot {
    const pos = this.carBody.translation();
    const vel = this.carBody.linvel();
    const yaw = this.lastYaw;
    const fwdX = Math.sin(yaw);
    const fwdZ = Math.cos(yaw);
    const rightX = -Math.cos(yaw);
    const rightZ = Math.sin(yaw);
    const forwardSpeedMs = vel.x * fwdX + vel.z * fwdZ;
    const lateralSpeedMs = vel.x * rightX + vel.z * rightZ;
    const speedMs = Math.hypot(vel.x, vel.z);

    return {
      position: { x: pos.x, y: pos.y, z: pos.z },
      yaw,
      speedMs,
      speedKmh: speedMs * 3.6,
      forwardSpeedMs,
      lateralSpeedMs,
      rpm: this.rpm,
      gear: this.gear,
      clutch: this.lastClutch,
      grinding: this.grindTimer > 0,
      grindMessage: this.grindTimer > 0 ? 'PRESS CLUTCH TO SHIFT!' : null,
      offTrack: this.offTrack,
      onCurb: this.onCurb,
      curbIntensity: this.curbIntensity,
      impactTrauma: this.impactTrauma,
      chassisRollRad: this.chassisRollRad,
      chassisPitchRad: this.chassisPitchRad,
      steerAngle: this.smoothedSteer,
      lap: this.lap,
      totalLaps: TOTAL_LAPS,
      lapTimeMs: this.lapTimeMs,
      bestLapMs: this.bestLapMs,
      raceFinished: this.raceFinished,
      nextCheckpoint: this.nextCheckpoint,
    };
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.eventQueue.free();
    this.world.free();
  }
}
