import { forwardRef, useEffect, useImperativeHandle, useRef } from 'react';
import * as THREE from 'three';
import {
  animateDemoScene,
  buildDemoScene,
  countMeshes,
  disposeObject3D,
  parseGltfFiles,
  setupStudioEnvironment,
} from '../lib/sceneUtils.ts';
import {
  DEFAULT_FOCAL_LENGTH_MM,
  DEFAULT_SMOOTHING,
  clampFocalLengthMm,
  clampSmoothing,
  computeSmoothingAlpha,
  type HostCameraPacket,
  type PosePacket,
} from '../shared/protocol.ts';

export interface SceneInfo {
  name: string;
  dimensions: string;
  meshCount: number;
  isDemo: boolean;
}

export interface ThreeViewportHandle {
  loadGltfFiles(files: FileList | File[]): Promise<SceneInfo>;
  loadDemoScene(): SceneInfo;
  applyRemotePose(packet: PosePacket): void;
  recenterRemote(): void;
  resetCamera(): void;
  setLocalMove(right: number, up: number, forward: number): void;
  setLocalLook(yawRate: number, pitchRate: number): void;
  setPositionScale(scale: number): void;
  setFocalLength(focalLengthMm: number): void;
  setSmoothing(smoothing: number): void;
}

interface ThreeViewportProps {
  onSceneReady?: (info: SceneInfo) => void;
  onError?: (message: string) => void;
  onCameraFrame?: (packet: HostCameraPacket) => void;
}

export const ThreeViewport = forwardRef<ThreeViewportHandle, ThreeViewportProps>(
  function ThreeViewport({ onSceneReady, onError, onCameraFrame }, ref) {
    const canvasRef = useRef<HTMLCanvasElement | null>(null);
    const onCameraFrameRef = useRef(onCameraFrame);
    onCameraFrameRef.current = onCameraFrame;

    const stateRef = useRef<{
      scene: THREE.Scene;
      camera: THREE.PerspectiveCamera;
      activeRoot: THREE.Object3D | null;
      isDemo: boolean;
      moveSpeed: number;
      positionScale: number;
      focalLengthMm: number;
      smoothing: number;
      snapNextFrame: boolean;
      basePos: THREE.Vector3;
      defaultBasePos: THREE.Vector3;
      baseYaw: number;
      basePitch: number;
      defaultBaseYaw: number;
      defaultBasePitch: number;
      localMove: THREE.Vector3; // x=right, y=up, z=forward
      localLook: { yaw: number; pitch: number };
      keys: Set<string>;
      // Remote pose state
      remoteMove: THREE.Vector3;
      remoteQuat: THREE.Quaternion | null;
      remotePos: THREE.Vector3 | null;
      remoteTouchYaw: number;
      remoteTouchPitch: number;
      remoteLastTs: number;
      calibYaw: number | null;
      calibPos: THREE.Vector3 | null;
    } | null>(null);

    const loadSceneRoot = (
      root: THREE.Object3D,
      name: string,
      isDemo: boolean
    ): SceneInfo => {
      const s = stateRef.current;
      if (!s) {
        return { name, dimensions: '—', meshCount: 0, isDemo };
      }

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

      const maxDim = Math.max(size.x, size.y, size.z, 1);
      const radius = maxDim * 0.5;

      if (isDemo) {
        s.defaultBasePos.set(0, 2.0, 8.2);
        s.defaultBaseYaw = 0;
        s.defaultBasePitch = -0.04;
        s.moveSpeed = 5.5;
        s.camera.near = 0.05;
        s.camera.far = 400;
      } else {
        const dist = Math.max(radius * 2.1, 1.5);
        s.defaultBasePos.set(center.x, center.y + size.y * 0.15, center.z + dist);
        s.defaultBaseYaw = 0;
        s.defaultBasePitch = -0.08;
        s.moveSpeed = Math.max(radius * 0.9, 1.2);
        s.camera.near = Math.max(radius / 500, 0.01);
        s.camera.far = Math.max(radius * 40, 200);
      }

      s.camera.setFocalLength(s.focalLengthMm);
      s.basePos.copy(s.defaultBasePos);
      s.baseYaw = s.defaultBaseYaw;
      s.basePitch = s.defaultBasePitch;
      s.calibYaw = null;
      s.calibPos = null;
      s.snapNextFrame = true;

      const info: SceneInfo = {
        name,
        dimensions: `${size.x.toFixed(1)} × ${size.y.toFixed(1)} × ${size.z.toFixed(1)} m`,
        meshCount: countMeshes(root),
        isDemo,
      };
      onSceneReady?.(info);
      return info;
    };

    useImperativeHandle(ref, () => ({
      async loadGltfFiles(files: FileList | File[]): Promise<SceneInfo> {
        try {
          const { root, mainName } = await parseGltfFiles(files);
          return loadSceneRoot(root, mainName, false);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          onError?.(msg.includes('No .glb') ? msg : `Failed to load scene: ${msg}`);
          throw err;
        }
      },

      loadDemoScene(): SceneInfo {
        return loadSceneRoot(buildDemoScene(), 'Spatial Demo Studio', true);
      },

      applyRemotePose(packet: PosePacket): void {
        const s = stateRef.current;
        if (!s) return;

        s.remoteLastTs = performance.now();
        s.remoteMove.set(packet.moveInput[0], packet.moveInput[1], packet.moveInput[2]);
        s.remoteTouchYaw = packet.touchLook?.[0] ?? 0;
        s.remoteTouchPitch = packet.touchLook?.[1] ?? 0;

        if (packet.quaternion) {
          if (!s.remoteQuat) s.remoteQuat = new THREE.Quaternion();
          s.remoteQuat.set(
            packet.quaternion[0],
            packet.quaternion[1],
            packet.quaternion[2],
            packet.quaternion[3]
          );
          if (s.calibYaw === null) {
            const tmpEuler = new THREE.Euler().setFromQuaternion(s.remoteQuat, 'YXZ');
            s.calibYaw = tmpEuler.y;
          }
        } else {
          s.remoteQuat = null;
        }

        if (packet.position) {
          if (!s.remotePos) s.remotePos = new THREE.Vector3();
          s.remotePos.set(packet.position[0], packet.position[1], packet.position[2]);
          if (s.calibPos === null) {
            s.calibPos = s.remotePos.clone();
          }
        } else {
          s.remotePos = null;
        }
      },

      recenterRemote(): void {
        const s = stateRef.current;
        if (!s) return;
        if (s.remoteQuat) {
          const tmpEuler = new THREE.Euler().setFromQuaternion(s.remoteQuat, 'YXZ');
          s.calibYaw = tmpEuler.y;
        } else {
          s.calibYaw = null;
        }
        if (s.remotePos) {
          s.calibPos = s.remotePos.clone();
        } else {
          s.calibPos = null;
        }
        s.remoteTouchYaw = 0;
        s.remoteTouchPitch = 0;
      },

      resetCamera(): void {
        const s = stateRef.current;
        if (!s) return;
        s.basePos.copy(s.defaultBasePos);
        s.baseYaw = s.defaultBaseYaw;
        s.basePitch = s.defaultBasePitch;
        if (s.remoteQuat) {
          const tmpEuler = new THREE.Euler().setFromQuaternion(s.remoteQuat, 'YXZ');
          s.calibYaw = tmpEuler.y;
        } else {
          s.calibYaw = null;
        }
        if (s.remotePos) {
          s.calibPos = s.remotePos.clone();
        } else {
          s.calibPos = null;
        }
        s.remoteTouchYaw = 0;
        s.remoteTouchPitch = 0;
        s.snapNextFrame = true;
      },

      setLocalMove(right: number, up: number, forward: number): void {
        stateRef.current?.localMove.set(right, up, forward);
      },

      setLocalLook(yawRate: number, pitchRate: number): void {
        if (!stateRef.current) return;
        stateRef.current.localLook.yaw = yawRate;
        stateRef.current.localLook.pitch = pitchRate;
      },

      setPositionScale(scale: number): void {
        if (!stateRef.current) return;
        stateRef.current.positionScale = scale;
      },

      setFocalLength(focalLengthMm: number): void {
        const s = stateRef.current;
        if (!s) return;
        const clamped = clampFocalLengthMm(focalLengthMm);
        s.focalLengthMm = clamped;
        s.camera.setFocalLength(clamped);
      },

      setSmoothing(smoothing: number): void {
        if (!stateRef.current) return;
        stateRef.current.smoothing = clampSmoothing(smoothing);
      },
    }));

    useEffect(() => {
      const canvas = canvasRef.current;
      if (!canvas) return;

      const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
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
        moveSpeed: 5.5,
        positionScale: 2.5,
        focalLengthMm: DEFAULT_FOCAL_LENGTH_MM,
        smoothing: DEFAULT_SMOOTHING,
        snapNextFrame: true,
        basePos: new THREE.Vector3(0, 2.0, 8.2),
        defaultBasePos: new THREE.Vector3(0, 2.0, 8.2),
        baseYaw: 0,
        basePitch: -0.04,
        defaultBaseYaw: 0,
        defaultBasePitch: -0.04,
        localMove: new THREE.Vector3(),
        localLook: { yaw: 0, pitch: 0 },
        keys: new Set(),
        remoteMove: new THREE.Vector3(),
        remoteQuat: null,
        remotePos: null,
        remoteTouchYaw: 0,
        remoteTouchPitch: 0,
        remoteLastTs: 0,
        calibYaw: null,
        calibPos: null,
      };

      // Initial demo scene
      loadSceneRoot(buildDemoScene(), 'Spatial Demo Studio', true);

      // Resize handling
      const updateSize = () => {
        const parent = canvas.parentElement;
        if (!parent) return;
        const w = Math.max(parent.clientWidth, 1);
        const h = Math.max(parent.clientHeight, 1);
        renderer.setSize(w, h, false);
        camera.aspect = w / h;
        camera.setFocalLength(stateRef.current?.focalLengthMm ?? DEFAULT_FOCAL_LENGTH_MM);
      };
      updateSize();
      const observer = new ResizeObserver(updateSize);
      if (canvas.parentElement) observer.observe(canvas.parentElement);

      // Keyboard controls (ignore while typing in inputs)
      const isTextInput = (el: Element | null) => {
        if (!el) return false;
        const tag = el.tagName;
        return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
      };

      const onKeyDown = (e: KeyboardEvent) => {
        if (isTextInput(document.activeElement)) return;
        stateRef.current?.keys.add(e.code);
      };
      const onKeyUp = (e: KeyboardEvent) => {
        stateRef.current?.keys.delete(e.code);
      };
      // Mouse drag / multi-touch gestures (1-finger look, 2-finger pinch dolly + pan)
      const activePointers = new Map<number, { x: number; y: number }>();
      let prevPinchDist = 0;
      let prevMidX = 0;
      let prevMidY = 0;
      const gestureForward = new THREE.Vector3();
      const gestureRight = new THREE.Vector3();
      const gestureUp = new THREE.Vector3();

      const syncTwoFingerBaseline = () => {
        const pts = Array.from(activePointers.values());
        if (pts.length < 2) return;
        const [p1, p2] = pts;
        prevPinchDist = Math.hypot(p2.x - p1.x, p2.y - p1.y);
        prevMidX = (p1.x + p2.x) * 0.5;
        prevMidY = (p1.y + p2.y) * 0.5;
      };

      const onBlur = () => {
        stateRef.current?.keys.clear();
        activePointers.clear();
      };
      window.addEventListener('keydown', onKeyDown);
      window.addEventListener('keyup', onKeyUp);
      window.addEventListener('blur', onBlur);

      const onPointerDown = (e: PointerEvent) => {
        activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
        try {
          canvas.setPointerCapture(e.pointerId);
        } catch {
          // ignore
        }
        if (activePointers.size >= 2) {
          syncTwoFingerBaseline();
        }
      };
      const onPointerMove = (e: PointerEvent) => {
        const pt = activePointers.get(e.pointerId);
        const s = stateRef.current;
        if (!pt || !s) return;

        if (activePointers.size === 1) {
          const dx = e.clientX - pt.x;
          const dy = e.clientY - pt.y;
          pt.x = e.clientX;
          pt.y = e.clientY;
          const fovScale = THREE.MathUtils.clamp(s.camera.fov / 50, 0.15, 1.4);
          s.baseYaw -= dx * 0.0045 * fovScale;
          s.basePitch = THREE.MathUtils.clamp(
            s.basePitch - dy * 0.0045 * fovScale,
            -1.45,
            1.45
          );
          return;
        }

        pt.x = e.clientX;
        pt.y = e.clientY;
        const entries = Array.from(activePointers.entries());
        const [id1, p1] = entries[0];
        const [id2, p2] = entries[1];
        if (e.pointerId !== id1 && e.pointerId !== id2) return;

        const dist = Math.hypot(p2.x - p1.x, p2.y - p1.y);
        const midX = (p1.x + p2.x) * 0.5;
        const midY = (p1.y + p2.y) * 0.5;

        const deltaDist = dist - prevPinchDist;
        const dMidX = midX - prevMidX;
        const dMidY = midY - prevMidY;

        // 2-finger pinch dolly
        gestureForward.set(0, 0, -1).applyQuaternion(s.camera.quaternion).normalize();
        s.basePos.addScaledVector(gestureForward, deltaDist * s.moveSpeed * 0.005);

        // 2-finger pan (strafe / elevate)
        gestureRight.set(1, 0, 0).applyQuaternion(s.camera.quaternion).normalize();
        gestureUp.set(0, 1, 0).applyQuaternion(s.camera.quaternion).normalize();
        s.basePos.addScaledVector(gestureRight, -dMidX * s.moveSpeed * 0.0025);
        s.basePos.addScaledVector(gestureUp, dMidY * s.moveSpeed * 0.0025);

        prevPinchDist = dist;
        prevMidX = midX;
        prevMidY = midY;
      };
      const onPointerUp = (e: PointerEvent) => {
        activePointers.delete(e.pointerId);
        try {
          canvas.releasePointerCapture(e.pointerId);
        } catch {
          // ignore
        }
        if (activePointers.size >= 2) {
          syncTwoFingerBaseline();
        }
      };

      const wheelForward = new THREE.Vector3();
      const onWheel = (e: WheelEvent) => {
        const s = stateRef.current;
        if (!s) return;
        e.preventDefault();
        wheelForward.set(0, 0, -1).applyQuaternion(s.camera.quaternion).normalize();
        const step = Math.sign(e.deltaY) * s.moveSpeed * 0.14;
        s.basePos.addScaledVector(wheelForward, -step);
      };

      canvas.addEventListener('pointerdown', onPointerDown);
      canvas.addEventListener('pointermove', onPointerMove);
      canvas.addEventListener('pointerup', onPointerUp);
      canvas.addEventListener('pointercancel', onPointerUp);
      canvas.addEventListener('lostpointercapture', onPointerUp);
      canvas.addEventListener('wheel', onWheel, { passive: false });

      // Animation loop
      const upVec = new THREE.Vector3(0, 1, 0);
      const forwardVec = new THREE.Vector3();
      const rightVec = new THREE.Vector3();
      const moveDelta = new THREE.Vector3();
      const yawQuat = new THREE.Quaternion();
      const pitchQuat = new THREE.Quaternion();
      const xVec = new THREE.Vector3(1, 0, 0);
      const baseEuler = new THREE.Euler(0, 0, 0, 'YXZ');
      const offsetPos = new THREE.Vector3();
      const targetQuat = new THREE.Quaternion();
      const targetPos = new THREE.Vector3();

      let rafId = 0;
      let prevTime = performance.now();
      let lastEmitTs = 0;

      const animate = (now: number) => {
        rafId = window.requestAnimationFrame(animate);
        const s = stateRef.current;
        if (!s) return;

        const dt = Math.min((now - prevTime) / 1000, 0.1);
        prevTime = now;

        // Subtle demo animation (wall-clock phase synced with Navigator)
        if (s.isDemo && s.activeRoot) {
          animateDemoScene(s.activeRoot);
        }

        // Local look rates (from on-screen buttons)
        const fovScale = THREE.MathUtils.clamp(s.camera.fov / 50, 0.15, 1.4);
        s.baseYaw -= s.localLook.yaw * 1.45 * fovScale * dt;
        s.basePitch = THREE.MathUtils.clamp(
          s.basePitch + s.localLook.pitch * 1.2 * fovScale * dt,
          -1.45,
          1.45
        );

        // Compute orientation (remote spatial quaternion + touch offset composed with baseYaw/basePitch)
        const remoteFresh = now - s.remoteLastTs < 1200;
        const totalYaw = s.baseYaw + (remoteFresh ? s.remoteTouchYaw : 0);
        const yawOffset = s.calibYaw !== null ? totalYaw - s.calibYaw : totalYaw;

        if (remoteFresh && s.remoteQuat) {
          yawQuat.setFromAxisAngle(upVec, yawOffset);
          targetQuat.copy(yawQuat).multiply(s.remoteQuat);
          if (s.remoteTouchPitch !== 0) {
            pitchQuat.setFromAxisAngle(xVec, s.remoteTouchPitch);
            targetQuat.multiply(pitchQuat);
          }
        } else {
          const totalPitch = THREE.MathUtils.clamp(
            s.basePitch + (remoteFresh ? s.remoteTouchPitch : 0),
            -1.45,
            1.45
          );
          baseEuler.set(totalPitch, totalYaw, 0, 'YXZ');
          targetQuat.setFromEuler(baseEuler);
        }

        // Keyboard + local button + remote touch movement
        let moveRight = s.localMove.x;
        let moveUp = s.localMove.y;
        let moveForward = s.localMove.z;

        if (s.keys.has('KeyD') || s.keys.has('ArrowRight')) moveRight += 1;
        if (s.keys.has('KeyA') || s.keys.has('ArrowLeft')) moveRight -= 1;
        if (s.keys.has('KeyW') || s.keys.has('ArrowUp')) moveForward += 1;
        if (s.keys.has('KeyS') || s.keys.has('ArrowDown')) moveForward -= 1;
        if (s.keys.has('KeyE') || s.keys.has('Space')) moveUp += 1;
        if (s.keys.has('KeyQ') || s.keys.has('KeyC')) moveUp -= 1;

        if (remoteFresh) {
          moveRight += s.remoteMove.x;
          moveUp += s.remoteMove.y;
          moveForward += s.remoteMove.z;
        }

        if (moveRight !== 0 || moveUp !== 0 || moveForward !== 0) {
          forwardVec.set(0, 0, -1).applyQuaternion(targetQuat);
          forwardVec.y = 0;
          if (forwardVec.lengthSq() < 1e-5) {
            forwardVec.set(-Math.sin(totalYaw), 0, -Math.cos(totalYaw));
          } else {
            forwardVec.normalize();
          }
          rightVec.crossVectors(forwardVec, upVec).normalize();

          moveDelta
            .set(0, 0, 0)
            .addScaledVector(rightVec, moveRight)
            .addScaledVector(upVec, moveUp)
            .addScaledVector(forwardVec, moveForward);

          if (moveDelta.lengthSq() > 1) {
            moveDelta.normalize();
          }
          s.basePos.addScaledVector(moveDelta, s.moveSpeed * dt);
        }

        // Compute target position + scaled 6DoF WebXR offset
        if (remoteFresh && s.remotePos && s.calibPos) {
          offsetPos.copy(s.remotePos).sub(s.calibPos).multiplyScalar(s.positionScale);
          yawQuat.setFromAxisAngle(upVec, yawOffset);
          offsetPos.applyQuaternion(yawQuat);
          targetPos.copy(s.basePos).add(offsetPos);
        } else {
          targetPos.copy(s.basePos);
        }

        // Frame-rate-independent exponential damping across position & rotation
        const didSnap = s.snapNextFrame;
        if (didSnap || s.smoothing <= 0) {
          camera.position.copy(targetPos);
          camera.quaternion.copy(targetQuat);
          s.snapNextFrame = false;
        } else {
          const alpha = computeSmoothingAlpha(s.smoothing, dt);
          camera.position.lerp(targetPos, alpha);
          camera.quaternion.slerp(targetQuat, alpha);
        }

        if (onCameraFrameRef.current && (didSnap || now - lastEmitTs >= 24)) {
          lastEmitTs = now;
          onCameraFrameRef.current({
            type: 'host-camera',
            ts: Date.now(),
            position: [camera.position.x, camera.position.y, camera.position.z],
            quaternion: [
              camera.quaternion.x,
              camera.quaternion.y,
              camera.quaternion.z,
              camera.quaternion.w,
            ],
            near: camera.near,
            far: camera.far,
            focalLengthMm: s.focalLengthMm,
            snap: didSnap,
          });
        }

        renderer.render(scene, camera);
      };

      rafId = window.requestAnimationFrame(animate);

      return () => {
        window.cancelAnimationFrame(rafId);
        observer.disconnect();
        window.removeEventListener('keydown', onKeyDown);
        window.removeEventListener('keyup', onKeyUp);
        window.removeEventListener('blur', onBlur);
        canvas.removeEventListener('pointerdown', onPointerDown);
        canvas.removeEventListener('pointermove', onPointerMove);
        canvas.removeEventListener('pointerup', onPointerUp);
        canvas.removeEventListener('pointercancel', onPointerUp);
        canvas.removeEventListener('lostpointercapture', onPointerUp);
        canvas.removeEventListener('wheel', onWheel);
        if (stateRef.current?.activeRoot) {
          disposeObject3D(stateRef.current.activeRoot);
        }
        renderer.dispose();
        stateRef.current = null;
      };
    }, []);

    return <canvas ref={canvasRef} className="three-canvas" />;
  }
);
