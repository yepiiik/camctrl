import { forwardRef, useEffect, useImperativeHandle, useRef } from 'react';
import * as THREE from 'three';
import {
  animateDemoScene,
  buildDemoScene,
  disposeObject3D,
  parseGltfFiles,
  setupStudioEnvironment,
} from '../lib/sceneUtils.ts';
import type { SpatialSample } from '../lib/spatialSensors.ts';
import {
  DEFAULT_FOCAL_LENGTH_MM,
  DEFAULT_SMOOTHING,
  clampFocalLengthMm,
  clampSmoothing,
  computeSmoothingAlpha,
  type HostCameraPacket,
} from '../shared/protocol.ts';

export interface NavigatorViewportHandle {
  loadDemoScene(): void;
  loadGltfFiles(files: File[]): Promise<void>;
  applyHostCamera(packet: HostCameraPacket): void;
  setLocalPreviewInput(
    sample: SpatialSample,
    moveInput: [number, number, number],
    touchLook: [number, number],
    focalLengthMm: number,
    smoothing: number
  ): void;
  recenterLocalPreview(): void;
}

export const NavigatorViewport = forwardRef<NavigatorViewportHandle>(
  function NavigatorViewport(_props, ref) {
    const canvasRef = useRef<HTMLCanvasElement | null>(null);

    const stateRef = useRef<{
      scene: THREE.Scene;
      camera: THREE.PerspectiveCamera;
      activeRoot: THREE.Object3D | null;
      isDemo: boolean;
      // Authoritative Host camera sync state
      lastHostCamTs: number;
      hostTargetPos: THREE.Vector3;
      hostTargetQuat: THREE.Quaternion | null;
      hostNear: number;
      hostFar: number;
      hostFocalMm: number;
      hostSnapPending: boolean;
      // Standalone local preview state (before Host connects)
      localBasePos: THREE.Vector3;
      localMove: THREE.Vector3;
      localSampleQuat: THREE.Quaternion | null;
      localSamplePos: THREE.Vector3 | null;
      localCalibYaw: number | null;
      localCalibPos: THREE.Vector3 | null;
      localTouchYaw: number;
      localTouchPitch: number;
      localFocalMm: number;
      localSmoothing: number;
      localMoveSpeed: number;
      localSnapNext: boolean;
    } | null>(null);

    const replaceRoot = (root: THREE.Object3D, isDemo: boolean) => {
      const s = stateRef.current;
      if (!s) return;

      if (s.activeRoot) {
        s.scene.remove(s.activeRoot);
        disposeObject3D(s.activeRoot);
        s.activeRoot = null;
      }

      s.scene.add(root);
      s.activeRoot = root;
      s.isDemo = isDemo;

      const box = new THREE.Box3().setFromObject(root);
      const size = new THREE.Vector3();
      const center = new THREE.Vector3();
      if (!box.isEmpty()) {
        box.getSize(size);
        box.getCenter(center);
      } else {
        size.set(10, 4, 10);
        center.set(0, 1, 0);
      }
      const radius = Math.max(size.x, size.y, size.z, 1) * 0.5;

      if (isDemo) {
        s.localBasePos.set(0, 2.0, 8.2);
        s.localMoveSpeed = 5.5;
        s.camera.near = 0.05;
        s.camera.far = 400;
      } else {
        const dist = Math.max(radius * 2.1, 1.5);
        s.localBasePos.set(center.x, center.y + size.y * 0.15, center.z + dist);
        s.localMoveSpeed = Math.max(radius * 0.9, 1.2);
        s.camera.near = Math.max(radius / 500, 0.01);
        s.camera.far = Math.max(radius * 40, 200);
      }
      s.camera.setFocalLength(s.hostTargetQuat ? s.hostFocalMm : s.localFocalMm);
      s.localSnapNext = true;
    };

    useImperativeHandle(ref, () => ({
      loadDemoScene(): void {
        replaceRoot(buildDemoScene(), true);
      },

      async loadGltfFiles(files: File[]): Promise<void> {
        const { root } = await parseGltfFiles(files);
        replaceRoot(root, false);
      },

      applyHostCamera(packet: HostCameraPacket): void {
        const s = stateRef.current;
        if (!s) return;

        s.lastHostCamTs = performance.now();
        s.hostTargetPos.set(packet.position[0], packet.position[1], packet.position[2]);
        if (!s.hostTargetQuat) {
          s.hostTargetQuat = new THREE.Quaternion();
          s.hostSnapPending = true;
        }
        s.hostTargetQuat.set(
          packet.quaternion[0],
          packet.quaternion[1],
          packet.quaternion[2],
          packet.quaternion[3]
        );
        s.hostNear = packet.near;
        s.hostFar = packet.far;
        s.hostFocalMm = clampFocalLengthMm(packet.focalLengthMm);
        if (packet.snap) {
          s.hostSnapPending = true;
        }
      },

      setLocalPreviewInput(
        sample: SpatialSample,
        moveInput: [number, number, number],
        touchLook: [number, number],
        focalLengthMm: number,
        smoothing: number
      ): void {
        const s = stateRef.current;
        if (!s) return;

        s.localMove.set(moveInput[0], moveInput[1], moveInput[2]);
        s.localTouchYaw = touchLook[0];
        s.localTouchPitch = touchLook[1];
        s.localFocalMm = clampFocalLengthMm(focalLengthMm);
        s.localSmoothing = clampSmoothing(smoothing);

        if (sample.quaternion) {
          if (!s.localSampleQuat) s.localSampleQuat = new THREE.Quaternion();
          s.localSampleQuat.set(
            sample.quaternion[0],
            sample.quaternion[1],
            sample.quaternion[2],
            sample.quaternion[3]
          );
          if (s.localCalibYaw === null) {
            s.localCalibYaw = new THREE.Euler().setFromQuaternion(s.localSampleQuat, 'YXZ').y;
          }
        } else {
          s.localSampleQuat = null;
        }

        if (sample.position) {
          if (!s.localSamplePos) s.localSamplePos = new THREE.Vector3();
          s.localSamplePos.set(sample.position[0], sample.position[1], sample.position[2]);
          if (s.localCalibPos === null) {
            s.localCalibPos = s.localSamplePos.clone();
          }
        } else {
          s.localSamplePos = null;
        }
      },

      recenterLocalPreview(): void {
        const s = stateRef.current;
        if (!s) return;
        s.localCalibYaw = s.localSampleQuat
          ? new THREE.Euler().setFromQuaternion(s.localSampleQuat, 'YXZ').y
          : null;
        s.localCalibPos = s.localSamplePos ? s.localSamplePos.clone() : null;
        s.localTouchYaw = 0;
        s.localTouchPitch = 0;
      },
    }));

    useEffect(() => {
      const canvas = canvasRef.current;
      if (!canvas) return;

      const renderer = new THREE.WebGLRenderer({
        canvas,
        antialias: true,
        alpha: false,
        powerPreference: 'high-performance',
      });
      renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
      renderer.toneMapping = THREE.ACESFilmicToneMapping;
      renderer.toneMappingExposure = 1.05;

      const scene = new THREE.Scene();
      setupStudioEnvironment(scene);

      const camera = new THREE.PerspectiveCamera(65, 1, 0.05, 400);

      stateRef.current = {
        scene,
        camera,
        activeRoot: null,
        isDemo: true,
        lastHostCamTs: 0,
        hostTargetPos: new THREE.Vector3(0, 2.0, 8.2),
        hostTargetQuat: null,
        hostNear: 0.05,
        hostFar: 400,
        hostFocalMm: DEFAULT_FOCAL_LENGTH_MM,
        hostSnapPending: true,
        localBasePos: new THREE.Vector3(0, 2.0, 8.2),
        localMove: new THREE.Vector3(),
        localSampleQuat: null,
        localSamplePos: null,
        localCalibYaw: null,
        localCalibPos: null,
        localTouchYaw: 0,
        localTouchPitch: 0,
        localFocalMm: DEFAULT_FOCAL_LENGTH_MM,
        localSmoothing: DEFAULT_SMOOTHING,
        localMoveSpeed: 5.5,
        localSnapNext: true,
      };

      replaceRoot(buildDemoScene(), true);

      const updateSize = () => {
        const parent = canvas.parentElement;
        if (!parent) return;
        const w = Math.max(parent.clientWidth, 1);
        const h = Math.max(parent.clientHeight, 1);
        renderer.setSize(w, h, false);
        camera.aspect = w / h;
        const s = stateRef.current;
        const activeFocal =
          s && s.hostTargetQuat && performance.now() - s.lastHostCamTs < 1500
            ? s.hostFocalMm
            : (s?.localFocalMm ?? DEFAULT_FOCAL_LENGTH_MM);
        camera.setFocalLength(activeFocal);
      };
      updateSize();
      const observer = new ResizeObserver(updateSize);
      if (canvas.parentElement) observer.observe(canvas.parentElement);

      const upVec = new THREE.Vector3(0, 1, 0);
      const forwardVec = new THREE.Vector3();
      const rightVec = new THREE.Vector3();
      const moveDelta = new THREE.Vector3();
      const yawQuat = new THREE.Quaternion();
      const pitchQuat = new THREE.Quaternion();
      const xVec = new THREE.Vector3(1, 0, 0);
      const targetQuat = new THREE.Quaternion();
      const targetPos = new THREE.Vector3();
      const offsetPos = new THREE.Vector3();
      const previewEuler = new THREE.Euler(-0.04, 0, 0, 'YXZ');

      let appliedFocal = -1;
      let rafId = 0;
      let prevTime = performance.now();

      const animate = (now: number) => {
        rafId = window.requestAnimationFrame(animate);
        const s = stateRef.current;
        if (!s) return;

        const dt = Math.min((now - prevTime) / 1000, 0.1);
        prevTime = now;

        if (s.isDemo && s.activeRoot) {
          animateDemoScene(s.activeRoot);
        }

        const hostFresh = s.hostTargetQuat !== null && now - s.lastHostCamTs < 1500;

        if (hostFresh && s.hostTargetQuat) {
          // Authoritative Host camera mirror
          let projDirty = false;
          if (Math.abs(camera.near - s.hostNear) > 1e-4) {
            camera.near = s.hostNear;
            projDirty = true;
          }
          if (Math.abs(camera.far - s.hostFar) > 0.5) {
            camera.far = s.hostFar;
            projDirty = true;
          }
          if (appliedFocal !== s.hostFocalMm || projDirty) {
            appliedFocal = s.hostFocalMm;
            camera.setFocalLength(s.hostFocalMm);
          }

          if (s.hostSnapPending) {
            camera.position.copy(s.hostTargetPos);
            camera.quaternion.copy(s.hostTargetQuat);
            s.hostSnapPending = false;
          } else {
            const alpha = Math.min(1, 1 - Math.exp(-dt / 0.022));
            camera.position.lerp(s.hostTargetPos, alpha);
            camera.quaternion.slerp(s.hostTargetQuat, alpha);
          }
        } else {
          // Standalone local preview before Host connects
          if (appliedFocal !== s.localFocalMm) {
            appliedFocal = s.localFocalMm;
            camera.setFocalLength(s.localFocalMm);
          }

          const yawOffset = (s.localCalibYaw !== null ? -s.localCalibYaw : 0) + s.localTouchYaw;
          if (s.localSampleQuat) {
            yawQuat.setFromAxisAngle(upVec, yawOffset);
            targetQuat.copy(yawQuat).multiply(s.localSampleQuat);
            if (s.localTouchPitch !== 0) {
              pitchQuat.setFromAxisAngle(xVec, s.localTouchPitch);
              targetQuat.multiply(pitchQuat);
            }
          } else {
            previewEuler.set(
              THREE.MathUtils.clamp(-0.04 + s.localTouchPitch, -1.45, 1.45),
              s.localTouchYaw,
              0,
              'YXZ'
            );
            targetQuat.setFromEuler(previewEuler);
          }

          if (s.localMove.lengthSq() > 0) {
            forwardVec.set(0, 0, -1).applyQuaternion(targetQuat);
            forwardVec.y = 0;
            if (forwardVec.lengthSq() < 1e-5) {
              forwardVec.set(0, 0, -1);
            } else {
              forwardVec.normalize();
            }
            rightVec.crossVectors(forwardVec, upVec).normalize();
            moveDelta
              .set(0, 0, 0)
              .addScaledVector(rightVec, s.localMove.x)
              .addScaledVector(upVec, s.localMove.y)
              .addScaledVector(forwardVec, s.localMove.z);
            if (moveDelta.lengthSq() > 1) moveDelta.normalize();
            s.localBasePos.addScaledVector(moveDelta, s.localMoveSpeed * dt);
          }

          if (s.localSamplePos && s.localCalibPos) {
            offsetPos.copy(s.localSamplePos).sub(s.localCalibPos).multiplyScalar(2.5);
            yawQuat.setFromAxisAngle(upVec, yawOffset);
            offsetPos.applyQuaternion(yawQuat);
            targetPos.copy(s.localBasePos).add(offsetPos);
          } else {
            targetPos.copy(s.localBasePos);
          }

          if (s.localSnapNext || s.localSmoothing <= 0) {
            camera.position.copy(targetPos);
            camera.quaternion.copy(targetQuat);
            s.localSnapNext = false;
          } else {
            const alpha = computeSmoothingAlpha(s.localSmoothing, dt);
            camera.position.lerp(targetPos, alpha);
            camera.quaternion.slerp(targetQuat, alpha);
          }
        }

        renderer.render(scene, camera);
      };

      rafId = window.requestAnimationFrame(animate);

      return () => {
        window.cancelAnimationFrame(rafId);
        observer.disconnect();
        if (stateRef.current?.activeRoot) {
          disposeObject3D(stateRef.current.activeRoot);
        }
        renderer.dispose();
        stateRef.current = null;
      };
    }, []);

    return <canvas ref={canvasRef} className="nav-three-canvas" />;
  }
);
