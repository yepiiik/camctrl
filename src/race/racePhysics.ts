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
  [6]: 0.9,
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
  /** When true, bypasses internal steering ramp so gyro smoothing controls response directly */
  directSteer?: boolean;
}

export interface RacePhysicsSnapshot {
  position: { x: number; y: number; z: number };
  yaw: number;
  /** Visual pitch aligning chassis with road grade (negative = nose up for uphill) */
  roadPitchRad: number;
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
  progressPct: number;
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
  if (rpm < 1500) return 0.62 + 0.2 * ((rpm - IDLE_RPM) / Math.max(1500 - IDLE_RPM, 1));
  if (rpm < 5600) return 0.82 + 0.18 * ((rpm - 1500) / (5600 - 1500));
  if (rpm <= REDLINE_RPM) return 1.0 - 0.14 * ((rpm - 5600) / (REDLINE_RPM - 5600));
  if (rpm <= LIMITER_RPM) return 0.45 * (1 - (rpm - REDLINE_RPM) / (LIMITER_RPM - REDLINE_RPM));
  return 0;
}

interface RivalBodyEntry {
  body: RAPIER.RigidBody;
  colliderHandle: number;
  targetPos: { x: number; y: number; z: number };
  targetVel: { x: number; y: number; z: number };
  targetYaw: number;
  updatedAt: number;
}

export class RacePhysicsWorld {
  private readonly track: RaceTrackData;
  private readonly spawnSlotIndex: number;
  private readonly world: RAPIER.World;
  private readonly eventQueue: RAPIER.EventQueue;
  private readonly carBody: RAPIER.RigidBody;
  private readonly carColliderHandle: number;
  private readonly gateHandleToIndex = new Map<number, number>();
  private readonly barrierHandles = new Set<number>();
  private readonly rivalCars = new Map<number, RivalBodyEntry>();
  private readonly rivalColliderHandles = new Set<number>();

  private accumulator = 0;
  private gear = 1;
  private rpm = IDLE_RPM;
  private lastClutch = 0;
  private grindTimer = 0;
  private impactTrauma = 0;
  private smoothedSteer = 0;
  private chassisRollRad = 0;
  private chassisPitchRad = 0;
  private roadPitchRad = 0;
  private lastForwardSpeedMs = 0;
  private verticalVel = 0;
  private curbIntensity = 0;
  private offTrack = false;
  private onCurb = false;
  private progressPct = 0;

  // Lap timing & checkpoint progression
  private lap = 1;
  private nextCheckpoint = 1;
  private lapTimeMs = 0;
  private bestLapMs: number | null = null;
  private raceStarted = false;
  private raceFinished = false;
  private lastYaw = 0;
  private disposed = false;

  constructor(track: RaceTrackData, spawnSlotIndex = 0) {
    this.track = track;
    this.spawnSlotIndex = Math.max(0, Math.min(3, Math.floor(spawnSlotIndex)));
    // Gravity is handled vertically against the smooth interpolated 3D road spline
    // so the car drives cleanly across the entire 3x3 km rally stage with zero polygon seams.
    this.world = new RAPIER.World({ x: 0, y: 0, z: 0 });
    this.eventQueue = new RAPIER.EventQueue(true);

    // 3D inner & outer barrier colliders with generous vertical height for slopes
    for (const seg of track.barriers) {
      const q = yawToQuat(seg.yaw);
      const bBody = this.world.createRigidBody(
        RAPIER.RigidBodyDesc.fixed()
          .setTranslation(seg.center.x, seg.center.y + 1.1, seg.center.z)
          .setRotation(q)
      );
      const bCollider = RAPIER.ColliderDesc.cuboid(0.4, 2.2, seg.length * 0.5)
        .setFriction(0.05)
        .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Min)
        .setRestitution(0.26)
        .setActiveEvents(RAPIER.ActiveEvents.COLLISION_EVENTS);
      const col = this.world.createCollider(bCollider, bBody);
      this.barrierHandles.add(col.handle);
    }

    // 3D checkpoint & Start/Finish sensor gates
    for (const gate of track.gates) {
      const q = yawToQuat(gate.yaw);
      const gBody = this.world.createRigidBody(
        RAPIER.RigidBodyDesc.fixed()
          .setTranslation(gate.center.x, gate.center.y + 1.8, gate.center.z)
          .setRotation(q)
      );
      const gCollider = RAPIER.ColliderDesc.cuboid(gate.halfWidth, 3.5, 1.2)
        .setSensor(true)
        .setActiveEvents(RAPIER.ActiveEvents.COLLISION_EVENTS);
      const col = this.world.createCollider(gCollider, gBody);
      this.gateHandleToIndex.set(col.handle, gate.index);
    }

    // Dynamic CCD player rally car body placed on staggered 2x2 starting grid
    const spawn = this.computeGridSpawn();
    this.lastYaw = spawn.yaw;
    this.roadPitchRad = -Math.atan(spawn.grade);
    const carDesc = RAPIER.RigidBodyDesc.dynamic()
      .setTranslation(spawn.x, spawn.y, spawn.z)
      .setRotation(yawToQuat(spawn.yaw))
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
      .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Min)
      .setRestitution(0.18)
      .setActiveEvents(RAPIER.ActiveEvents.COLLISION_EVENTS);
    const carCollider = this.world.createCollider(carColliderDesc, this.carBody);
    this.carColliderHandle = carCollider.handle;
  }

  private computeGridSpawn(): { x: number; y: number; z: number; yaw: number; grade: number } {
    const startFrame = this.track.frames[0];
    if (this.spawnSlotIndex === 0) {
      return {
        x: startFrame.position.x,
        y: startFrame.position.y + CAR_SPAWN_Y,
        z: startFrame.position.z,
        yaw: Math.atan2(startFrame.tangent.x, startFrame.tangent.z),
        grade: startFrame.grade,
      };
    }
    // Staggered 2x2 grid back along the loop by 7.5 m per slot and +-2.4 m laterally
    const backMeters = this.spawnSlotIndex * 7.5;
    const frameSpacing = this.track.length / this.track.frames.length;
    const backFrames = Math.round(backMeters / Math.max(frameSpacing, 0.5));
    const idx =
      (this.track.frames.length - (backFrames % this.track.frames.length)) %
      this.track.frames.length;
    const f = this.track.frames[idx];
    const latOffset = this.spawnSlotIndex % 2 === 0 ? -2.4 : 2.4;
    return {
      x: f.position.x + f.right.x * latOffset,
      y: f.position.y + CAR_SPAWN_Y,
      z: f.position.z + f.right.z * latOffset,
      yaw: Math.atan2(f.tangent.x, f.tangent.z),
      grade: f.grade,
    };
  }

  public syncRivalCars(
    poses: ReadonlyArray<{
      carIndex: number;
      position: [number, number, number];
      velocity: [number, number, number];
      yaw: number;
    }>,
    selfCarIndex: number
  ): void {
    const activeIds = new Set<number>();
    const now = performance.now();

    for (const pose of poses) {
      if (pose.carIndex === selfCarIndex) continue;
      activeIds.add(pose.carIndex);
      const existing = this.rivalCars.get(pose.carIndex);
      if (existing) {
        existing.targetPos = { x: pose.position[0], y: pose.position[1], z: pose.position[2] };
        existing.targetVel = { x: pose.velocity[0], y: pose.velocity[1], z: pose.velocity[2] };
        existing.targetYaw = pose.yaw;
        existing.updatedAt = now;
      } else {
        const rBody = this.world.createRigidBody(
          RAPIER.RigidBodyDesc.kinematicPositionBased()
            .setTranslation(pose.position[0], pose.position[1], pose.position[2])
            .setRotation(yawToQuat(pose.yaw))
        );
        const rCol = RAPIER.ColliderDesc.roundCuboid(
          CAR_HALF_WIDTH,
          CAR_HALF_HEIGHT,
          CAR_HALF_LENGTH,
          0.15
        )
          .setFriction(0.05)
          .setRestitution(0.32)
          .setActiveEvents(RAPIER.ActiveEvents.COLLISION_EVENTS);
        const col = this.world.createCollider(rCol, rBody);
        this.rivalColliderHandles.add(col.handle);
        this.rivalCars.set(pose.carIndex, {
          body: rBody,
          colliderHandle: col.handle,
          targetPos: { x: pose.position[0], y: pose.position[1], z: pose.position[2] },
          targetVel: { x: pose.velocity[0], y: pose.velocity[1], z: pose.velocity[2] },
          targetYaw: pose.yaw,
          updatedAt: now,
        });
      }
    }

    for (const [id, entry] of this.rivalCars.entries()) {
      if (!activeIds.has(id)) {
        this.rivalColliderHandles.delete(entry.colliderHandle);
        this.world.removeRigidBody(entry.body);
        this.rivalCars.delete(id);
      }
    }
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
    this.carBody.setTranslation(
      { x: prox.closestPoint.x, y: prox.roadY + CAR_SPAWN_Y, z: prox.closestPoint.z },
      true
    );
    this.carBody.setRotation(yawToQuat(yaw), true);
    this.carBody.setLinvel({ x: 0, y: 0, z: 0 }, true);
    this.carBody.setAngvel({ x: 0, y: 0, z: 0 }, true);
    this.gear = 1;
    this.rpm = IDLE_RPM;
    this.smoothedSteer = 0;
    this.verticalVel = 0;
    this.lastForwardSpeedMs = 0;
    this.chassisRollRad = 0;
    this.chassisPitchRad = 0;
    this.roadPitchRad = -Math.atan(prox.grade);
    this.impactTrauma = 0;
    this.grindTimer = 0;
    this.lastYaw = yaw;
    this.progressPct = prox.progressPct;
  }

  public restartRace(): void {
    const spawn = this.computeGridSpawn();
    this.carBody.setTranslation({ x: spawn.x, y: spawn.y, z: spawn.z }, true);
    this.carBody.setRotation(yawToQuat(spawn.yaw), true);
    this.carBody.setLinvel({ x: 0, y: 0, z: 0 }, true);
    this.carBody.setAngvel({ x: 0, y: 0, z: 0 }, true);
    this.gear = 1;
    this.rpm = IDLE_RPM;
    this.smoothedSteer = 0;
    this.verticalVel = 0;
    this.lap = 1;
    this.nextCheckpoint = 1;
    this.lapTimeMs = 0;
    this.bestLapMs = null;
    this.raceStarted = false;
    this.raceFinished = false;
    this.lastForwardSpeedMs = 0;
    this.chassisRollRad = 0;
    this.chassisPitchRad = 0;
    this.roadPitchRad = -Math.atan(spawn.grade);
    this.impactTrauma = 0;
    this.grindTimer = 0;
    this.lastYaw = spawn.yaw;
    this.progressPct = 0;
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

    // Smooth steering response for keyboard/buttons; bypass when gyro smoother owns the ramp
    if (input.directSteer) {
      this.smoothedSteer = steerInput;
    } else {
      this.smoothedSteer += (steerInput - this.smoothedSteer) * Math.min(1, dt * 11);
    }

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

    // 3D track surface & elevation query
    const prox = this.track.sampleProximity(pos.x, pos.z);
    this.onCurb = prox.onCurb;
    this.offTrack = prox.offTrack;
    this.progressPct = prox.progressPct;
    this.curbIntensity = prox.onCurb && speedKmh > 12 ? Math.min(1, speedKmh / 90) : 0;

    // Align chassis pitch smoothly with road slope (car faces +Z, so negative X rotation tilts nose UP)
    const targetRoadPitch = -Math.atan(prox.grade);
    this.roadPitchRad += (targetRoadPitch - this.roadPitchRad) * Math.min(1, dt * 10);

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
      this.gear === 0 ? freeRpm : wheelRpm * coupling + freeRpm * (1 - coupling);
    const rpmRate = targetRpm > this.rpm ? 9.5 : 5.2;
    this.rpm += (targetRpm - this.rpm) * Math.min(1, dt * rpmRate);
    this.rpm = Math.max(IDLE_RPM, Math.min(LIMITER_RPM, this.rpm));

    // Engine drive force
    let driveForce = 0;
    if (this.gear !== 0 && gearDir !== 0) {
      const torqueMult = GEAR_TORQUE_MULT[this.gear] ?? 0;
      const curve = torqueCurve(this.rpm);
      const bogPenalty =
        this.gear >= 3 && this.rpm < 2200
          ? 0.35 + 0.65 * ((this.rpm - IDLE_RPM) / (2200 - IDLE_RPM))
          : 1;
      const engage = 1 - clutch;

      if (gas > 0.02) {
        const rawForce = Math.min(
          MAX_DRIVE_FORCE,
          4750 * torqueMult * curve * Math.max(0.25, bogPenalty)
        );
        driveForce = gearDir * gas * engage * rawForce;
        if (forwardSpeedMs * gearDir * 3.6 >= gearTopKmh) {
          driveForce = 0;
        }
      } else {
        const engineBrake = ((this.rpm - IDLE_RPM) / REDLINE_RPM) * 1450 * torqueMult * engage;
        driveForce =
          -Math.sign(forwardSpeedMs) * Math.min(Math.abs(forwardSpeedMs) * 1200, engineBrake);
      }
    }

    // Brakes (act opposite current forward velocity)
    let brakeForce = 0;
    if (brake > 0.01 && Math.abs(forwardSpeedMs) > 0.15) {
      brakeForce = -Math.sign(forwardSpeedMs) * brake * 18500;
    }

    // Slope gravity along road grade + aerodynamic drag + rolling resistance + off-track drag
    const slopeForce = -CAR_MASS * 9.81 * prox.grade;
    const aeroDrag = -forwardSpeedMs * Math.abs(forwardSpeedMs) * 0.58;
    const asphaltRoll = -180 * Math.tanh(forwardSpeedMs * 2);
    const offTrackDrag = this.offTrack ? -forwardSpeedMs * 380 : 0;
    const rollRes = asphaltRoll + offTrackDrag;
    const totalFwdForce = driveForce + brakeForce + slopeForce + aeroDrag + rollRes;

    // Rally gravel lateral tire grip (looser and more playful than tarmac)
    const gripFactor = this.offTrack ? 3.8 : 7.8;
    const maxLatForce = CAR_MASS * (this.offTrack ? 11 : 21);
    const rawLatForce = -lateralSpeedMs * CAR_MASS * gripFactor;
    const totalLatForce = Math.max(-maxLatForce, Math.min(maxLatForce, rawLatForce));

    const worldFx = fwdX * totalFwdForce + rightX * totalLatForce;
    const worldFz = fwdZ * totalFwdForce + rightZ * totalLatForce;
    this.carBody.addForce({ x: worldFx, y: 0, z: worldFz }, true);

    // Vertical contact & blind-crest hop over sharp hilltops
    const groundCarY = prox.roadY + CAR_SPAWN_Y;
    const roadFollowVy = forwardSpeedMs * prox.grade;
    this.verticalVel -= 9.81 * dt;
    let nextY = pos.y + this.verticalVel * dt;
    if (nextY <= groundCarY) {
      nextY = groundCarY;
      this.verticalVel = roadFollowVy;
    }
    const targetVy = (nextY - pos.y) / dt;
    this.carBody.setLinvel({ x: vel.x, y: targetVy, z: vel.z }, true);

    // Steering yaw velocity (speed-sensitive; reverses direction when rolling backward)
    const speedFactor = Math.min(1, speedMs / 5.5);
    const highSpeedTaper = 1 / (1 + speedMs * 0.022);
    const dirSign = forwardSpeedMs >= -0.25 ? 1 : -1;
    const targetYawRate = -this.smoothedSteer * 1.68 * speedFactor * highSpeedTaper * dirSign;
    const curAngVel = this.carBody.angvel();
    const nextYawRate = curAngVel.y + (targetYawRate - curAngVel.y) * Math.min(1, dt * 10);
    this.carBody.setAngvel({ x: 0, y: nextYawRate, z: 0 }, true);

    // Advance kinematic rival car colliders for physical car-to-car collisions (4.B)
    const nowPerf = performance.now();
    for (const r of this.rivalCars.values()) {
      const age = Math.min(0.25, Math.max(0, (nowPerf - r.updatedAt) / 1000));
      const tx = r.targetPos.x + r.targetVel.x * age;
      const ty = r.targetPos.y;
      const tz = r.targetPos.z + r.targetVel.z * age;
      const cur = r.body.translation();
      const lerpAmt = Math.min(1, dt * 25);
      r.body.setNextKinematicTranslation({
        x: cur.x + (tx - cur.x) * lerpAmt,
        y: cur.y + (ty - cur.y) * lerpAmt,
        z: cur.z + (tz - cur.z) * lerpAmt,
      });
      r.body.setNextKinematicRotation(yawToQuat(r.targetYaw));
    }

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
      } else if (this.rivalColliderHandles.has(otherHandle)) {
        this.impactTrauma = Math.min(1, this.impactTrauma + 0.45);
      } else if (this.barrierHandles.has(otherHandle)) {
        const hitStrength = Math.min(1, speedKmh / 95);
        if (hitStrength > 0.12) {
          this.impactTrauma = Math.min(1, this.impactTrauma + hitStrength * 0.85);
        }
      }
    });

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
      roadPitchRad: this.roadPitchRad,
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
      progressPct: this.progressPct,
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
