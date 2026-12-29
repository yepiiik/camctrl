import { forwardRef, useEffect, useImperativeHandle, useRef } from 'react';
import * as THREE from 'three';
import type { RaceInputPacket, RaceTelemetryPacket } from '../shared/protocol.ts';
import {
  calibrateGyroQuaternion,
  extractWheelAndHeadFromQuaternion,
  type GyroCalibration,
} from './raceGyro.ts';
import {
  ensureRapierInit,
  RacePhysicsWorld,
  type RacePhysicsSnapshot,
} from './racePhysics.ts';
import { buildPovCarRig, buildRaceEnvironment } from './raceScene.ts';
import { buildRaceTrack } from './raceTrack.ts';

export interface RaceTouchInput {
  steer: number;
  gas: number;
  brake: number;
  clutch: number;
}

export interface RaceViewportHandle {
  shiftGear: (delta: 1 | -1, remoteClutch?: number) => void;
  resetCar: () => void;
  restartRace: () => void;
  recenterHeadAndWheel: () => void;
  applyRemoteInput: (packet: RaceInputPacket) => void;
  setLocalGyroSample: (quat: [number, number, number, number] | null) => void;
  setTouchInput: (partial: Partial<RaceTouchInput>) => void;
  setAutoGas: (enabled: boolean) => void;
}

interface RaceViewportProps {
  onReady?: () => void;
  onError?: (message: string) => void;
  onTelemetry?: (snapshot: RacePhysicsSnapshot, remoteActive: boolean, headYaw: number) => void;
  onNetworkTelemetry?: (packet: RaceTelemetryPacket) => void;
}

const BASE_FOV = 64;
const MAX_SPEED_FOV_BOOST = 7.5;
const STEER_WHEEL_MAX_RAD = 2.35;

export const RaceViewport = forwardRef<RaceViewportHandle, RaceViewportProps>(
  function RaceViewport({ onReady, onError, onTelemetry, onNetworkTelemetry }, ref) {
    const containerRef = useRef<HTMLDivElement | null>(null);
    const physicsRef = useRef<RacePhysicsWorld | null>(null);

    const onReadyRef = useRef(onReady);
    const onErrorRef = useRef(onError);
    const onTelemetryRef = useRef(onTelemetry);
    const onNetworkTelemetryRef = useRef(onNetworkTelemetry);
    onReadyRef.current = onReady;
    onErrorRef.current = onError;
    onTelemetryRef.current = onTelemetry;
    onNetworkTelemetryRef.current = onNetworkTelemetry;

    // Input state refs (mutated at 60+ Hz without triggering React re-renders)
    const keysRef = useRef<Record<string, boolean>>({});
    const touchRef = useRef<RaceTouchInput>({ steer: 0, gas: 0, brake: 0, clutch: 0 });
    const autoGasRef = useRef(false);
    const remoteRef = useRef<{ packet: RaceInputPacket | null; receivedAt: number }>({
      packet: null,
      receivedAt: 0,
    });
    const localGyroRef = useRef<{
      quat: [number, number, number, number] | null;
      calib: GyroCalibration | null;
    }>({ quat: null, calib: null });

    const mouseHeadYawRef = useRef(0);
    const mouseHeadPitchRef = useRef(0);
    const smoothHeadYawRef = useRef(0);
    const smoothHeadPitchRef = useRef(0);

    useImperativeHandle(ref, () => ({
      shiftGear: (delta, remoteClutch) => {
        const k = keysRef.current;
        const remoteFresh =
          remoteRef.current.packet !== null &&
          performance.now() - remoteRef.current.receivedAt < 1500;
        const liveClutch = Math.max(
          k.ShiftLeft || k.ShiftRight || k.Space ? 1 : 0,
          touchRef.current.clutch,
          remoteFresh && remoteRef.current.packet ? remoteRef.current.packet.clutch : 0,
          typeof remoteClutch === 'number' && Number.isFinite(remoteClutch) ? remoteClutch : 0
        );
        physicsRef.current?.shiftGear(delta, liveClutch);
      },
      resetCar: () => {
        physicsRef.current?.resetCarToTrack();
      },
      restartRace: () => {
        physicsRef.current?.restartRace();
      },
      recenterHeadAndWheel: () => {
        mouseHeadYawRef.current = 0;
        mouseHeadPitchRef.current = 0;
        const q = localGyroRef.current.quat;
        if (q) {
          localGyroRef.current.calib = calibrateGyroQuaternion(q);
        }
      },
      applyRemoteInput: (packet) => {
        remoteRef.current.packet = packet;
        remoteRef.current.receivedAt = performance.now();
      },
      setLocalGyroSample: (quat) => {
        localGyroRef.current.quat = quat;
        if (quat && !localGyroRef.current.calib) {
          localGyroRef.current.calib = calibrateGyroQuaternion(quat);
        }
        if (!quat) {
          localGyroRef.current.calib = null;
        }
      },
      setTouchInput: (partial) => {
        touchRef.current = { ...touchRef.current, ...partial };
      },
      setAutoGas: (enabled) => {
        autoGasRef.current = enabled;
      },
    }));

    useEffect(() => {
      const container = containerRef.current;
      if (!container) return;

      let cancelled = false;
      let rafId = 0;
      let renderer: THREE.WebGLRenderer | null = null;
      let envHandle: ReturnType<typeof buildRaceEnvironment> | null = null;
      let carRig: ReturnType<typeof buildPovCarRig> | null = null;
      let physics: RacePhysicsWorld | null = null;

      // Keyboard controls
      const onKeyDown = (e: KeyboardEvent) => {
        if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
        const code = e.code;
        if (
          code === 'ArrowUp' ||
          code === 'ArrowDown' ||
          code === 'ArrowLeft' ||
          code === 'ArrowRight' ||
          code === 'Space'
        ) {
          e.preventDefault();
        }
        const alreadyDown = Boolean(keysRef.current[code]);
        keysRef.current[code] = true;

        if (!alreadyDown) {
          const liveKeyClutch =
            keysRef.current.ShiftLeft || keysRef.current.ShiftRight || keysRef.current.Space
              ? 1
              : touchRef.current.clutch;
          if (code === 'KeyE') physicsRef.current?.shiftGear(1, liveKeyClutch);
          else if (code === 'KeyQ') physicsRef.current?.shiftGear(-1, liveKeyClutch);
          else if (code === 'KeyR') physicsRef.current?.resetCarToTrack();
          else if (code === 'KeyC') {
            mouseHeadYawRef.current = 0;
            mouseHeadPitchRef.current = 0;
            const q = localGyroRef.current.quat;
            if (q) localGyroRef.current.calib = calibrateGyroQuaternion(q);
          }
        }
      };

      const onKeyUp = (e: KeyboardEvent) => {
        keysRef.current[e.code] = false;
      };

      const onWindowBlur = () => {
        keysRef.current = {};
      };

      // Mouse/touch drag inside viewport rotates driver's head (yaw + pitch)
      let dragging = false;
      let lastPointerX = 0;
      let lastPointerY = 0;
      const onPointerDown = (e: PointerEvent) => {
        dragging = true;
        lastPointerX = e.clientX;
        lastPointerY = e.clientY;
      };
      const onPointerMove = (e: PointerEvent) => {
        if (!dragging) return;
        const dx = e.clientX - lastPointerX;
        const dy = e.clientY - lastPointerY;
        lastPointerX = e.clientX;
        lastPointerY = e.clientY;
        mouseHeadYawRef.current = THREE.MathUtils.clamp(
          mouseHeadYawRef.current - dx * 0.0055,
          -1.25,
          1.25
        );
        mouseHeadPitchRef.current = THREE.MathUtils.clamp(
          mouseHeadPitchRef.current - dy * 0.0045,
          -0.85,
          0.7
        );
      };
      const onPointerUp = () => {
        dragging = false;
      };

      window.addEventListener('keydown', onKeyDown);
      window.addEventListener('keyup', onKeyUp);
      window.addEventListener('blur', onWindowBlur);
      container.addEventListener('pointerdown', onPointerDown);
      window.addEventListener('pointermove', onPointerMove);
      window.addEventListener('pointerup', onPointerUp);
      window.addEventListener('pointercancel', onPointerUp);

      const handleResize = () => {
        if (!renderer || !container) return;
        const w = Math.max(1, container.clientWidth);
        const h = Math.max(1, container.clientHeight);
        renderer.setSize(w, h, false);
      };
      const resizeObserver = new ResizeObserver(handleResize);
      resizeObserver.observe(container);

      void (async () => {
        try {
          await ensureRapierInit();
          if (cancelled || !container) return;

          const track = buildRaceTrack();
          physics = new RacePhysicsWorld(track);
          physicsRef.current = physics;

          const scene = new THREE.Scene();
          envHandle = buildRaceEnvironment(scene, track);
          carRig = buildPovCarRig();
          scene.add(carRig.root);

          const w = Math.max(1, container.clientWidth);
          const h = Math.max(1, container.clientHeight);
          const camera = new THREE.PerspectiveCamera(BASE_FOV, w / h, 0.08, 950);
          // Car rig forward is +Z; Three.js camera looks down -Z
          camera.rotation.y = Math.PI;
          carRig.headMount.add(camera);

          renderer = new THREE.WebGLRenderer({
            antialias: true,
            powerPreference: 'high-performance',
            alpha: false,
          });
          renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
          renderer.setSize(w, h, false);
          renderer.toneMapping = THREE.ACESFilmicToneMapping;
          renderer.toneMappingExposure = 1.02;
          renderer.shadowMap.enabled = true;
          renderer.shadowMap.type = THREE.PCFSoftShadowMap;
          renderer.domElement.className = 'race-three-canvas';
          container.innerHTML = '';
          container.appendChild(renderer.domElement);

          onReadyRef.current?.();

          let prevTime = performance.now();
          let lastUiEmit = 0;

          const loop = (now: number) => {
            if (cancelled || !physics || !renderer || !carRig) return;
            const dt = Math.min((now - prevTime) / 1000, 0.08);
            prevTime = now;

            // Update camera aspect if container changed
            const cw = Math.max(1, container.clientWidth);
            const ch = Math.max(1, container.clientHeight);
            const aspect = cw / ch;
            if (Math.abs(camera.aspect - aspect) > 0.005) {
              camera.aspect = aspect;
              camera.updateProjectionMatrix();
            }

            // Combine keyboard, touch, local gyro, and paired phone controller inputs
            const k = keysRef.current;
            const t = touchRef.current;
            const remoteActive =
              remoteRef.current.packet !== null && now - remoteRef.current.receivedAt < 1500;
            const r = remoteActive ? remoteRef.current.packet : null;

            const keySteer =
              (k.KeyD || k.ArrowRight ? 1 : 0) - (k.KeyA || k.ArrowLeft ? 1 : 0);
            const keyGas = k.KeyW || k.ArrowUp ? 1 : 0;
            const keyBrake = k.KeyS || k.ArrowDown ? 1 : 0;
            const keyClutch =
              k.ShiftLeft || k.ShiftRight || k.Space ? 1 : 0;

            let localGyroSteer = 0;
            let localGyroHeadYaw = 0;
            let localGyroHeadPitch = 0;
            let localGyroActive = false;
            if (localGyroRef.current.quat && localGyroRef.current.calib) {
              const sample = extractWheelAndHeadFromQuaternion(
                localGyroRef.current.quat,
                localGyroRef.current.calib
              );
              localGyroSteer = sample.steer;
              localGyroHeadYaw = sample.headYaw;
              localGyroHeadPitch = sample.headPitch;
              localGyroActive = true;
            }

            const steer = Math.abs(keySteer) > 0.01
              ? keySteer
              : Math.abs(t.steer) > 0.01
                ? t.steer
                : r
                  ? r.steer
                  : localGyroActive
                    ? localGyroSteer
                    : 0;

            const gas = Math.max(
              keyGas,
              t.gas,
              r ? r.gas : 0,
              autoGasRef.current ? 1 : 0
            );
            const brake = Math.max(keyBrake, t.brake, r ? r.brake : 0);
            const clutch = Math.max(keyClutch, t.clutch, r ? r.clutch : 0);

            const snap = physics.step(dt, { steer, gas, brake, clutch });

            // Animate car rig transform
            carRig.root.position.set(snap.position.x, snap.position.y - 0.14, snap.position.z);
            carRig.root.rotation.set(0, snap.yaw, 0);
            carRig.chassis.rotation.set(snap.chassisPitchRad, 0, snap.chassisRollRad);

            // Steering wheel visual rotation (clockwise/right = -Z in local frame looking +Z)
            carRig.steeringWheel.rotation.z = snap.steerAngle * STEER_WHEEL_MAX_RAD;
            carRig.updateShiftLights(snap.rpm / 8000, snap.grinding);

            // Driver head-look yaw + pitch (remote phone takes priority if gyro active)
            const targetHeadYaw =
              r && r.gyroActive
                ? r.headYaw + mouseHeadYawRef.current
                : localGyroActive
                  ? localGyroHeadYaw + mouseHeadYawRef.current
                  : mouseHeadYawRef.current;
            const targetHeadPitch = THREE.MathUtils.clamp(
              (r && r.gyroActive
                ? r.headPitch
                : localGyroActive
                  ? localGyroHeadPitch
                  : 0) + mouseHeadPitchRef.current,
              -0.85,
              0.7
            );
            smoothHeadYawRef.current +=
              (targetHeadYaw - smoothHeadYawRef.current) * Math.min(1, dt * 12);
            smoothHeadPitchRef.current +=
              (targetHeadPitch - smoothHeadPitchRef.current) * Math.min(1, dt * 12);
            // camera inside headMount has rotation.y = Math.PI facing +Z, so negative X rotation looks UP
            carRig.headMount.rotation.order = 'YXZ';
            carRig.headMount.rotation.set(
              -smoothHeadPitchRef.current,
              smoothHeadYawRef.current,
              0
            );

            // Subtle curb rumble, gear-grind buzz & wall-impact trauma shake
            const traumaSq = snap.impactTrauma * snap.impactTrauma;
            const shakeMag =
              traumaSq * 0.075 +
              snap.curbIntensity * 0.014 +
              (snap.grinding ? 0.01 : 0);
            const shakeX = shakeMag > 0 ? Math.sin(now * 0.095) * shakeMag : 0;
            const shakeY = shakeMag > 0 ? Math.cos(now * 0.13) * shakeMag * 0.7 : 0;
            camera.position.set(shakeX, shakeY, 0);

            // Dynamic speed FOV punch
            const targetFov =
              BASE_FOV + Math.min(1, snap.speedKmh / 240) * MAX_SPEED_FOV_BOOST;
            if (Math.abs(camera.fov - targetFov) > 0.05) {
              camera.fov += (targetFov - camera.fov) * Math.min(1, dt * 8);
              camera.updateProjectionMatrix();
            }

            renderer.render(scene, camera);

            // Emit React HUD & network telemetry at ~20 Hz
            if (now - lastUiEmit >= 50) {
              lastUiEmit = now;
              onTelemetryRef.current?.(snap, remoteActive, smoothHeadYawRef.current);
              onNetworkTelemetryRef.current?.({
                type: 'race-telemetry',
                ts: Date.now(),
                speedKmh: Math.round(snap.speedKmh),
                rpm: Math.round(snap.rpm),
                gear: snap.gear,
                clutch: snap.clutch,
                grinding: snap.grinding,
                offTrack: snap.offTrack,
                lap: snap.lap,
                totalLaps: snap.totalLaps,
                lapTimeMs: Math.round(snap.lapTimeMs),
                bestLapMs: snap.bestLapMs !== null ? Math.round(snap.bestLapMs) : null,
              });
            }

            rafId = window.requestAnimationFrame(loop);
          };

          rafId = window.requestAnimationFrame(loop);
        } catch (err) {
          if (!cancelled) {
            onErrorRef.current?.(
              `Failed to initialize racing engine: ${err instanceof Error ? err.message : String(err)}`
            );
          }
        }
      })();

      return () => {
        cancelled = true;
        window.cancelAnimationFrame(rafId);
        resizeObserver.disconnect();
        window.removeEventListener('keydown', onKeyDown);
        window.removeEventListener('keyup', onKeyUp);
        window.removeEventListener('blur', onWindowBlur);
        container.removeEventListener('pointerdown', onPointerDown);
        window.removeEventListener('pointermove', onPointerMove);
        window.removeEventListener('pointerup', onPointerUp);
        window.removeEventListener('pointercancel', onPointerUp);
        envHandle?.dispose();
        carRig?.dispose();
        physics?.dispose();
        physicsRef.current = null;
        renderer?.dispose();
        renderer = null;
      };
    }, []);

    return <div ref={containerRef} className="race-viewport" />;
  }
);
