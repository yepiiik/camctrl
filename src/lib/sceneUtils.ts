import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';

export function disposeObject3D(root: THREE.Object3D): void {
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

export function countMeshes(root: THREE.Object3D): number {
  let count = 0;
  root.traverse((obj) => {
    if (obj instanceof THREE.Mesh) count += 1;
  });
  return count;
}

export function setupStudioEnvironment(scene: THREE.Scene): void {
  scene.background = new THREE.Color(0x0b1120);
  scene.fog = new THREE.Fog(0x0b1120, 26, 78);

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
}

export function buildDemoScene(): THREE.Group {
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

export function animateDemoScene(root: THREE.Object3D): void {
  const t = (Date.now() % 86400000) * 0.001;
  const knot = root.getObjectByName('hero-knot');
  if (knot) {
    knot.rotation.y = t * 0.45;
    knot.rotation.x = t * 0.25;
    knot.position.y = 2.0 + Math.sin(t * 1.4) * 0.12;
  }
  const ring = root.getObjectByName('hero-ring');
  if (ring) {
    ring.rotation.x = Math.PI / 2 + Math.sin(t * 0.6) * 0.22;
    ring.rotation.z = t * 0.3;
  }
}

export async function parseGltfFiles(
  files: FileList | File[]
): Promise<{ root: THREE.Object3D; mainName: string }> {
  const list = Array.from(files);
  const mainFile = list.find((f) => /\.(glb|gltf)$/i.test(f.name));
  if (!mainFile) {
    throw new Error('No .glb or .gltf file found in selection.');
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
    return { root: gltf.scene, mainName: mainFile.name };
  } finally {
    window.setTimeout(() => {
      for (const url of blobUrls) {
        URL.revokeObjectURL(url);
      }
    }, 1500);
  }
}

export function uint8ToBase64(bytes: Uint8Array): string {
  if (typeof btoa === 'function') {
    const CHUNK = 8192;
    let binary = '';
    for (let i = 0; i < bytes.length; i += CHUNK) {
      const sub = bytes.subarray(i, i + CHUNK);
      binary += String.fromCharCode(...sub);
    }
    return btoa(binary);
  }
  return Buffer.from(bytes).toString('base64');
}

export function base64ToUint8Array(b64: string): Uint8Array<ArrayBuffer> {
  if (typeof atob === 'function') {
    const binary = atob(b64);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      out[i] = binary.charCodeAt(i);
    }
    return out;
  }
  const buf = Buffer.from(b64, 'base64');
  const out = new Uint8Array(buf.byteLength);
  out.set(buf);
  return out;
}
