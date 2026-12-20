import { forwardRef, useEffect, useImperativeHandle, useRef } from 'react';
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import {
  DEFAULT_FOCAL_LENGTH_MM,
  DEFAULT_SMOOTHING,
  clampFocalLengthMm,
  clampSmoothing,
  computeSmoothingAlpha,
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
}

function disposeObject3D(root: THREE.Object3D): void {
  root.traverse((obj) => {
    if (obj instanceof THREE.Mesh) {
      obj.geometry.dispose();
      if (Array.isArray(obj.material)) {
        for (const mat of obj.material) {
          mat.dispose();
        }
      } else {
        obj.material.dispose();
      }
    }
  });
}

function countMeshes(root: THREE.Object3D): number {
  let count = 0;
  root.traverse((obj) => {
    if (obj instanceof THREE.Mesh) count += 1;
  });
  return count;
}

function buildDemoScene(): THREE.Group {
  const group = new THREE.Group();
  group.name = 'Spatial Demo Studio';

  // Ground plane
  const floorGeo = new THREE.CircleGeometry(28, 64);
  const floorMat = new THREE.MeshStandardMaterial({
    color: 0x151c2c,
    roughness: 0.85,
    metalness: 0.1,
  });
  const floor = new THREE.Mesh(floorGeo, floorMat);
  floor.rotation.x = -Math.PI / 2;
  floor.receiveShadow = true;
  group.add(floor);

  const grid = new THREE.GridHelper(48, 48, 0x3b82f6, 0x25324a);
  grid.position.y = 0.01;
  group.add(grid);

  // Central architectural pedestal + floating torus knot
  const pedestalGeo = new THREE.CylinderGeometry(1.5, 1.85, 0.7, 32);
  const pedestalMat = new THREE.MeshStandardMaterial({
    color: 0x273248,
    roughness: 0.45,
    metalness: 0.35,
  });
  const pedestal = new THREE.Mesh(pedestalGeo, pedestalMat);
  pedestal.position.y = 0.35;
  group.add(pedestal);

  const ringGeo = new THREE.TorusGeometry(1.15, 0.06, 16, 64);
  const ringMat = new THREE.MeshStandardMaterial({
    color: 0x38bdf8,
    emissive: 0x0c4a6e,
    emissiveIntensity: 0.7,
    roughness: 0.2,
    metalness: 0.8,
  });
  const ring = new THREE.Mesh(ringGeo, ringMat);
  ring.position.y = 2.0;
  ring.name = 'hero-ring';
  group.add(ring);

  const knotGeo = new THREE.TorusKnotGeometry(0.62, 0.19, 128, 24);
  const knotMat = new THREE.MeshStandardMaterial({
    color: 0xf4f7fb,
    roughness: 0.22,
    metalness: 0.65,
  });
  const knot = new THREE.Mesh(knotGeo, knotMat);
  knot.position.y = 2.0;
  knot.name = 'hero-knot';
  group.add(knot);

  // Compass landmark pillars (N/E/S/W) for intuitive spatial orientation
  const landmarks: Array<{
    pos: [number, number];
    color: number;
    label: string;
  }> = [
    { pos: [0, -10], color: 0x38bdf8, label: 'north' }, // North (-Z)
    { pos: [10, 0], color: 0xf59e0b, label: 'east' }, // East (+X)
    { pos: [0, 10], color: 0xf43f5e, label: 'south' }, // South (+Z)
    { pos: [-10, 0], color: 0x10b981, label: 'west' }, // West (-X)
  ];

  for (const lm of landmarks) {
    const baseMat = new THREE.MeshStandardMaterial({
      color: 0x1e293b,
      roughness: 0.55,
      metalness: 0.25,
    });
    const accentMat = new THREE.MeshStandardMaterial({
      color: lm.color,
      emissive: lm.color,
      emissiveIntensity: 0.45,
      roughness: 0.25,
      metalness: 0.5,
    });

    const column = new THREE.Mesh(new THREE.BoxGeometry(0.8, 4.2, 0.8), baseMat);
    column.position.set(lm.pos[0], 2.1, lm.pos[1]);
    group.add(column);

    const beacon = new THREE.Mesh(new THREE.OctahedronGeometry(0.55, 0), accentMat);
    beacon.position.set(lm.pos[0], 5.1, lm.pos[1]);
    beacon.name = `beacon-${lm.label}`;
    group.add(beacon);

    // Subtle stepping block for depth parallax
    const block = new THREE.Mesh(new THREE.BoxGeometry(1.6, 0.9, 1.6), baseMat);
    block.position.set(lm.pos[0] * 0.55, 0.45, lm.pos[1] * 0.55);
    group.add(block);
  }

  // Surrounding sculptural arches
  const archMat = new THREE.MeshStandardMaterial({
    color: 0x334155,
    roughness: 0.5,
    metalness: 0.35,
  });
  for (let i = 0; i < 8; i++) {
    const angle = (i / 8) * Math.PI * 2 + Math.PI / 8;
    const radius = 14.5;
    const height = 2.6 + (i % 3) * 1.4;
    const pillar = new THREE.Mesh(new THREE.BoxGeometry(0.6, height, 0.6), archMat);
    pillar.position.set(Math.cos(angle) * radius, height / 2, Math.sin(angle) * radius);
    pillar.rotation.y = -angle;
    group.add(pillar);

    const cap = new THREE.Mesh(
      new THREE.BoxGeometry(1.1, 0.25, 1.1),
      new THREE.MeshStandardMaterial({
        color: i % 2 === 0 ? 0x60a5fa : 0xa78bfa,
        roughness: 0.35,
        metalness: 0.4,
      })
    );
    cap.position.set(Math.cos(angle) * radius, height + 0.125, Math.sin(angle) * radius);
    cap.rotation.y = -angle;
    group.add(cap);
  }

  // Reference scale cubes (1m, 0.5m) near center
  const cubeA = new THREE.Mesh(
    new THREE.BoxGeometry(1, 1, 1),
    new THREE.MeshStandardMaterial({ color: 0xe2e8f0, roughness: 0.4, metalness: 0.2 })
  );
  cubeA.position.set(2.8, 0.5, -2.5);
  group.add(cubeA);

  const cubeB = new THREE.Mesh(
    new THREE.BoxGeometry(0.5, 0.5, 0.5),
    new THREE.MeshStandardMaterial({ color: 0x38bdf8, roughness: 0.3, metalness: 0.5 })
  );
  cubeB.position.set(-2.5, 0.25, -2.1);
  group.add(cubeB);

  return group;
}

export const ThreeViewport = forwardRef<ThreeViewportHandle, ThreeViewportProps>(
  function ThreeViewport({ onSceneReady, onError }, ref) {
    const canvasRef = useRef<HTMLCanvasElement | null>(null);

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
        const list = Array.from(files);
        const mainFile = list.find((f) => /\.(glb|gltf)$/i.test(f.name));
        if (!mainFile) {
          const msg = 'No .glb or .gltf file found in selection.';
          onError?.(msg);
          throw new Error(msg);
        }

        const urlMap = new Map<string, string>();
        const blobUrls: string[] = [];

        for (const file of list) {
          const blobUrl = URL.createObjectURL(file);
          blobUrls.push(blobUrl);
          urlMap.set(file.name, blobUrl);
          urlMap.set(file.name.toLowerCase(), blobUrl);
        }

        const manager = new THREE.LoadingManager();
        manager.setURLModifier((url) => {
          if (url.startsWith('blob:') || url.startsWith('data:')) {
            return url;
          }
          const clean = decodeURIComponent(url.split('?')[0].split('/').pop() ?? url);
          return urlMap.get(clean) ?? urlMap.get(clean.toLowerCase()) ?? url;
        });

        const loader = new GLTFLoader(manager);
        const mainUrl = urlMap.get(mainFile.name)!;

        try {
          const gltf = await loader.loadAsync(mainUrl);
          return loadSceneRoot(gltf.scene, mainFile.name, false);
        } catch (err) {
          const msg = `Failed to load "${mainFile.name}": ${err instanceof Error ? err.message : String(err)}`;
          onError?.(msg);
          throw err;
        } finally {
          window.setTimeout(() => {
            for (const url of blobUrls) {
              URL.revokeObjectURL(url);
            }
          }, 1500);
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
      scene.background = new THREE.Color(0x0b1120);
      scene.fog = new THREE.Fog(0x0b1120, 26, 78);

      const camera = new THREE.PerspectiveCamera(65, 1, 0.05, 400);

      // Studio lighting
      const hemi = new THREE.HemisphereLight(0xcbe0ff, 0x1e293b, 1.15);
      scene.add(hemi);

      const ambient = new THREE.AmbientLight(0xffffff, 0.35);
      scene.add(ambient);

      const keyLight = new THREE.DirectionalLight(0xffffff, 1.7);
      keyLight.position.set(12, 18, 10);
      scene.add(keyLight);

      const rimLight = new THREE.DirectionalLight(0x60a5fa, 0.75);
      rimLight.position.set(-14, 10, -12);
      scene.add(rimLight);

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
      const onBlur = () => {
        stateRef.current?.keys.clear();
      };
      window.addEventListener('keydown', onKeyDown);
      window.addEventListener('keyup', onKeyUp);
      window.addEventListener('blur', onBlur);

      // Mouse drag look + wheel dolly
      let dragging = false;
      let lastX = 0;
      let lastY = 0;

      const onPointerDown = (e: PointerEvent) => {
        dragging = true;
        lastX = e.clientX;
        lastY = e.clientY;
        canvas.setPointerCapture(e.pointerId);
      };
      const onPointerMove = (e: PointerEvent) => {
        if (!dragging || !stateRef.current) return;
        const dx = e.clientX - lastX;
        const dy = e.clientY - lastY;
        lastX = e.clientX;
        lastY = e.clientY;
        const fovScale = THREE.MathUtils.clamp(stateRef.current.camera.fov / 50, 0.15, 1.4);
        stateRef.current.baseYaw -= dx * 0.0045 * fovScale;
        stateRef.current.basePitch = THREE.MathUtils.clamp(
          stateRef.current.basePitch - dy * 0.0045 * fovScale,
          -1.45,
          1.45
        );
      };
      const onPointerUp = (e: PointerEvent) => {
        dragging = false;
        try {
          canvas.releasePointerCapture(e.pointerId);
        } catch {
          // ignore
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
      canvas.addEventListener('wheel', onWheel, { passive: false });

      // Animation loop
      const upVec = new THREE.Vector3(0, 1, 0);
      const forwardVec = new THREE.Vector3();
      const rightVec = new THREE.Vector3();
      const moveDelta = new THREE.Vector3();
      const yawQuat = new THREE.Quaternion();
      const baseEuler = new THREE.Euler(0, 0, 0, 'YXZ');
      const offsetPos = new THREE.Vector3();
      const targetQuat = new THREE.Quaternion();
      const targetPos = new THREE.Vector3();

      let rafId = 0;
      let prevTime = performance.now();

      const animate = (now: number) => {
        rafId = window.requestAnimationFrame(animate);
        const s = stateRef.current;
        if (!s) return;

        const dt = Math.min((now - prevTime) / 1000, 0.1);
        prevTime = now;

        // Subtle demo animation
        if (s.isDemo && s.activeRoot) {
          const t = now * 0.001;
          const knot = s.activeRoot.getObjectByName('hero-knot');
          if (knot) {
            knot.rotation.y = t * 0.45;
            knot.rotation.x = t * 0.25;
            knot.position.y = 2.0 + Math.sin(t * 1.4) * 0.12;
          }
          const ring = s.activeRoot.getObjectByName('hero-ring');
          if (ring) {
            ring.rotation.x = Math.PI / 2 + Math.sin(t * 0.6) * 0.22;
            ring.rotation.z = t * 0.3;
          }
        }

        // Local look rates (from on-screen buttons)
        const fovScale = THREE.MathUtils.clamp(s.camera.fov / 50, 0.15, 1.4);
        s.baseYaw -= s.localLook.yaw * 1.45 * fovScale * dt;
        s.basePitch = THREE.MathUtils.clamp(
          s.basePitch + s.localLook.pitch * 1.2 * fovScale * dt,
          -1.45,
          1.45
        );

        // Compute orientation (remote spatial quaternion composed with baseYaw, or local Euler)
        const remoteFresh = now - s.remoteLastTs < 1200;
        const yawOffset = s.calibYaw !== null ? s.baseYaw - s.calibYaw : s.baseYaw;

        if (remoteFresh && s.remoteQuat) {
          yawQuat.setFromAxisAngle(upVec, yawOffset);
          targetQuat.copy(yawQuat).multiply(s.remoteQuat);
        } else {
          baseEuler.set(s.basePitch, s.baseYaw, 0, 'YXZ');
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
            forwardVec.set(-Math.sin(s.baseYaw), 0, -Math.cos(s.baseYaw));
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
        if (s.snapNextFrame || s.smoothing <= 0) {
          camera.position.copy(targetPos);
          camera.quaternion.copy(targetQuat);
          s.snapNextFrame = false;
        } else {
          const alpha = computeSmoothingAlpha(s.smoothing, dt);
          camera.position.lerp(targetPos, alpha);
          camera.quaternion.slerp(targetQuat, alpha);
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
