import * as THREE from 'three';
import {
  BARRIER_OFFSET,
  CURB_WIDTH,
  TRACK_FRAME_COUNT,
  TRACK_HALF_WIDTH,
  type RaceTrackData,
} from './raceTrack.ts';

export interface PovCarRig {
  /** Root positioned at car world (x, y, z) and rotated by chassis yaw */
  root: THREE.Group;
  /** Suspension group for animated roll & pitch */
  chassis: THREE.Group;
  /** Driver head mount positioned at eye level inside the cockpit */
  headMount: THREE.Group;
  /** Steering wheel mesh group (rotate around local Z for steering) */
  steeringWheel: THREE.Group;
  /** 8 shift-light LED meshes (green -> amber -> red) */
  shiftLeds: THREE.Mesh[];
  updateShiftLights: (rpmRatio: number, grinding: boolean) => void;
  dispose: () => void;
}

export interface RaceEnvironmentHandle {
  dispose: () => void;
}

function createAsphaltTexture(): THREE.CanvasTexture {
  const size = 512;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.fillStyle = '#2c3036';
    ctx.fillRect(0, 0, size, size);

    // Subtle aggregate grain
    let seed = 1337;
    const rand = () => {
      seed = (seed * 16807) % 2147483647;
      return (seed - 1) / 2147483646;
    };
    for (let i = 0; i < 6500; i++) {
      const x = rand() * size;
      const y = rand() * size;
      const v = Math.floor(32 + rand() * 34);
      ctx.fillStyle = `rgb(${v},${v + 1},${v + 3})`;
      ctx.fillRect(x, y, 2, 2);
    }

    // Subtle rubbered racing groove near center
    const grad = ctx.createLinearGradient(0, 0, size, 0);
    grad.addColorStop(0, 'rgba(0,0,0,0.0)');
    grad.addColorStop(0.28, 'rgba(12,14,18,0.22)');
    grad.addColorStop(0.5, 'rgba(12,14,18,0.08)');
    grad.addColorStop(0.72, 'rgba(12,14,18,0.22)');
    grad.addColorStop(1, 'rgba(0,0,0,0.0)');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, size, size);

    // Crisp white edge lines
    ctx.fillStyle = '#e5e7eb';
    ctx.fillRect(14, 0, 10, size);
    ctx.fillRect(size - 24, 0, 10, size);

    // Dashed centerline
    ctx.fillStyle = 'rgba(229,231,235,0.48)';
    for (let y = 0; y < size; y += 128) {
      ctx.fillRect(size * 0.5 - 3, y + 18, 6, 64);
    }
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 8;
  return tex;
}

function createCheckeredTexture(): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 64;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    const cell = 16;
    for (let y = 0; y < canvas.height; y += cell) {
      for (let x = 0; x < canvas.width; x += cell) {
        const even = ((x / cell) + (y / cell)) % 2 === 0;
        ctx.fillStyle = even ? '#f8fafc' : '#0f172a';
        ctx.fillRect(x, y, cell, cell);
      }
    }
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function createGrassTexture(): THREE.CanvasTexture {
  const size = 256;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.fillStyle = '#3f5a36';
    ctx.fillRect(0, 0, size, size);
    let seed = 4201;
    const rand = () => {
      seed = (seed * 16807) % 2147483647;
      return (seed - 1) / 2147483646;
    };
    for (let i = 0; i < 3200; i++) {
      const x = rand() * size;
      const y = rand() * size;
      const g = Math.floor(74 + rand() * 38);
      ctx.fillStyle = `rgb(${Math.floor(g * 0.68)},${g},${Math.floor(g * 0.56)})`;
      ctx.fillRect(x, y, 3, 3);
    }
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(60, 60);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function createChevronTexture(): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 128;
  canvas.height = 128;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.fillStyle = '#111827';
    ctx.fillRect(0, 0, 128, 128);
    ctx.fillStyle = '#facc15';
    ctx.beginPath();
    ctx.moveTo(24, 16);
    ctx.lineTo(68, 16);
    ctx.lineTo(106, 64);
    ctx.lineTo(68, 112);
    ctx.lineTo(24, 112);
    ctx.lineTo(62, 64);
    ctx.closePath();
    ctx.fill();
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function buildTrackRibbonGeometry(
  track: RaceTrackData,
  innerOffset: number,
  outerOffset: number,
  yOffset: number,
  uRepeatScale: number
): THREE.BufferGeometry {
  const n = TRACK_FRAME_COUNT;
  const positions = new Float32Array((n + 1) * 2 * 3);
  const normals = new Float32Array((n + 1) * 2 * 3);
  const uvs = new Float32Array((n + 1) * 2 * 2);
  const indices: number[] = [];

  for (let i = 0; i <= n; i++) {
    const f = track.frames[i % n];
    const vCoord = ((i / n) * track.length) / uRepeatScale;

    const lx = f.position.x + f.right.x * innerOffset;
    const lz = f.position.z + f.right.z * innerOffset;
    const rx = f.position.x + f.right.x * outerOffset;
    const rz = f.position.z + f.right.z * outerOffset;

    const baseP = i * 6;
    positions[baseP] = lx;
    positions[baseP + 1] = yOffset;
    positions[baseP + 2] = lz;
    positions[baseP + 3] = rx;
    positions[baseP + 4] = yOffset;
    positions[baseP + 5] = rz;

    normals[baseP] = 0;
    normals[baseP + 1] = 1;
    normals[baseP + 2] = 0;
    normals[baseP + 3] = 0;
    normals[baseP + 4] = 1;
    normals[baseP + 5] = 0;

    const baseU = i * 4;
    uvs[baseU] = 0;
    uvs[baseU + 1] = vCoord;
    uvs[baseU + 2] = 1;
    uvs[baseU + 3] = vCoord;

    if (i < n) {
      const a = i * 2;
      const b = a + 1;
      const c = a + 2;
      const d = a + 3;
      indices.push(a, c, b, b, c, d);
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  geo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  geo.setIndex(indices);
  return geo;
}

function createCurbStripeTexture(): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 64;
  canvas.height = 128;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.fillStyle = '#dc2626';
    ctx.fillRect(0, 0, 64, 64);
    ctx.fillStyle = '#f8fafc';
    ctx.fillRect(0, 64, 64, 64);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function createBrakeBoardTexture(label: string): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 128;
  canvas.height = 128;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.fillStyle = '#f8fafc';
    ctx.fillRect(0, 0, 128, 128);
    ctx.strokeStyle = '#0f172a';
    ctx.lineWidth = 10;
    ctx.strokeRect(5, 5, 118, 118);
    ctx.fillStyle = '#0f172a';
    ctx.font = 'bold 54px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(label, 64, 68);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

export function buildRaceEnvironment(
  scene: THREE.Scene,
  track: RaceTrackData
): RaceEnvironmentHandle {
  const group = new THREE.Group();
  scene.add(group);

  // Golden-hour motorsport atmosphere
  scene.background = new THREE.Color('#c8d9eb');
  scene.fog = new THREE.FogExp2('#c8d8e6', 0.0022);

  const hemi = new THREE.HemisphereLight('#dceeff', '#4e6344', 0.85);
  group.add(hemi);

  const sun = new THREE.DirectionalLight('#fff0d1', 2.4);
  sun.position.set(140, 110, 90);
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  sun.shadow.camera.near = 20;
  sun.shadow.camera.far = 520;
  sun.shadow.camera.left = -220;
  sun.shadow.camera.right = 220;
  sun.shadow.camera.top = 220;
  sun.shadow.camera.bottom = -220;
  sun.shadow.bias = -0.0005;
  group.add(sun);

  // Sun disk glow sprite high in the distance
  const sunSphere = new THREE.Mesh(
    new THREE.SphereGeometry(24, 16, 12),
    new THREE.MeshBasicMaterial({ color: '#ffe8b8', fog: false })
  );
  sunSphere.position.set(420, 190, 260);
  group.add(sunSphere);

  // Grass terrain ground plane
  const grassTex = createGrassTexture();
  const groundMat = new THREE.MeshStandardMaterial({
    map: grassTex,
    roughness: 0.96,
    metalness: 0.0,
  });
  const ground = new THREE.Mesh(new THREE.PlaneGeometry(1100, 1100), groundMat);
  ground.rotation.x = -Math.PI * 0.5;
  ground.position.y = -0.03;
  ground.receiveShadow = true;
  group.add(ground);

  // Gravel runoff band slightly wider than track
  const gravelMat = new THREE.MeshStandardMaterial({
    color: '#9e9582',
    roughness: 0.95,
    metalness: 0.0,
  });
  const gravelMesh = new THREE.Mesh(
    buildTrackRibbonGeometry(track, -BARRIER_OFFSET - 0.5, BARRIER_OFFSET + 0.5, 0.002, 10),
    gravelMat
  );
  gravelMesh.receiveShadow = true;
  group.add(gravelMesh);

  // Main asphalt road ribbon
  const asphaltTex = createAsphaltTexture();
  const asphaltMat = new THREE.MeshStandardMaterial({
    map: asphaltTex,
    roughness: 0.84,
    metalness: 0.04,
  });
  const roadMesh = new THREE.Mesh(
    buildTrackRibbonGeometry(track, -TRACK_HALF_WIDTH, TRACK_HALF_WIDTH, 0.02, 16),
    asphaltMat
  );
  roadMesh.receiveShadow = true;
  group.add(roadMesh);

  // Red/white apex & edge curbs on both sides
  const curbTex = createCurbStripeTexture();
  const curbMat = new THREE.MeshStandardMaterial({
    map: curbTex,
    roughness: 0.72,
    metalness: 0.02,
  });
  const leftCurb = new THREE.Mesh(
    buildTrackRibbonGeometry(
      track,
      -TRACK_HALF_WIDTH - CURB_WIDTH,
      -TRACK_HALF_WIDTH + 0.1,
      0.032,
      3.5
    ),
    curbMat
  );
  const rightCurb = new THREE.Mesh(
    buildTrackRibbonGeometry(
      track,
      TRACK_HALF_WIDTH - 0.1,
      TRACK_HALF_WIDTH + CURB_WIDTH,
      0.032,
      3.5
    ),
    curbMat
  );
  group.add(leftCurb, rightCurb);

  // Start/Finish checkered line across the asphalt
  const checkerTex = createCheckeredTexture();
  const startFrame = track.frames[0];
  const startYaw = Math.atan2(startFrame.tangent.x, startFrame.tangent.z);
  const checkerLine = new THREE.Mesh(
    new THREE.PlaneGeometry(TRACK_HALF_WIDTH * 2, 2.8),
    new THREE.MeshStandardMaterial({ map: checkerTex, roughness: 0.75 })
  );
  checkerLine.rotation.x = -Math.PI * 0.5;
  checkerLine.rotation.z = -startYaw;
  checkerLine.position.set(startFrame.position.x, 0.04, startFrame.position.z);
  group.add(checkerLine);

  // Start/Finish overhead gantry arch
  const gantry = new THREE.Group();
  gantry.position.copy(startFrame.position);
  gantry.rotation.y = startYaw;
  const pillarMat = new THREE.MeshStandardMaterial({
    color: '#1f2937',
    metalness: 0.55,
    roughness: 0.4,
  });
  const bannerMat = new THREE.MeshStandardMaterial({
    color: '#0f172a',
    metalness: 0.25,
    roughness: 0.5,
  });
  const accentMat = new THREE.MeshStandardMaterial({
    color: '#e11d48',
    emissive: '#7f1d1d',
    emissiveIntensity: 0.35,
    roughness: 0.35,
  });
  const leftPillar = new THREE.Mesh(new THREE.BoxGeometry(0.9, 7.6, 0.9), pillarMat);
  leftPillar.position.set(-BARRIER_OFFSET, 3.8, 0);
  const rightPillar = new THREE.Mesh(new THREE.BoxGeometry(0.9, 7.6, 0.9), pillarMat);
  rightPillar.position.set(BARRIER_OFFSET, 3.8, 0);
  const bridge = new THREE.Mesh(
    new THREE.BoxGeometry(BARRIER_OFFSET * 2 + 1.2, 2.1, 1.4),
    bannerMat
  );
  bridge.position.set(0, 7.2, 0);
  const stripeTop = new THREE.Mesh(
    new THREE.BoxGeometry(BARRIER_OFFSET * 2 + 1.4, 0.35, 1.5),
    accentMat
  );
  stripeTop.position.set(0, 8.2, 0);
  gantry.add(leftPillar, rightPillar, bridge, stripeTop);

  // Starting light pods
  const lightMat = new THREE.MeshBasicMaterial({ color: '#10b981' });
  for (let i = -2; i <= 2; i++) {
    const lamp = new THREE.Mesh(new THREE.CircleGeometry(0.26, 12), lightMat);
    lamp.position.set(i * 1.1, 6.45, -0.72);
    lamp.rotation.y = Math.PI;
    gantry.add(lamp);
  }
  group.add(gantry);

  // Instanced metallic guardrails matching Rapier barrier colliders
  const railGeo = new THREE.BoxGeometry(0.32, 0.88, 1);
  const railMat = new THREE.MeshStandardMaterial({
    color: '#cbd5e1',
    metalness: 0.65,
    roughness: 0.36,
  });
  const postGeo = new THREE.BoxGeometry(0.18, 1.15, 0.18);
  const postMat = new THREE.MeshStandardMaterial({
    color: '#475569',
    metalness: 0.5,
    roughness: 0.55,
  });
  const rails = new THREE.InstancedMesh(railGeo, railMat, track.barriers.length);
  const posts = new THREE.InstancedMesh(postGeo, postMat, track.barriers.length);
  const dummy = new THREE.Object3D();
  track.barriers.forEach((seg, idx) => {
    dummy.position.set(seg.center.x, 0.62, seg.center.z);
    dummy.rotation.set(0, seg.yaw, 0);
    dummy.scale.set(1, 1, seg.length);
    dummy.updateMatrix();
    rails.setMatrixAt(idx, dummy.matrix);

    dummy.position.set(seg.center.x, 0.45, seg.center.z);
    dummy.scale.set(1, 1, 1);
    dummy.updateMatrix();
    posts.setMatrixAt(idx, dummy.matrix);
  });
  rails.instanceMatrix.needsUpdate = true;
  posts.instanceMatrix.needsUpdate = true;
  group.add(rails, posts);

  // Outer-corner chevron boards for instant visual anticipation
  const chevronTex = createChevronTexture();
  const chevronMat = new THREE.MeshStandardMaterial({
    map: chevronTex,
    roughness: 0.55,
    metalness: 0.05,
    side: THREE.DoubleSide,
  });
  const chevronGeo = new THREE.PlaneGeometry(1.7, 1.7);
  for (let i = 0; i < TRACK_FRAME_COUNT; i += 3) {
    const f = track.frames[i];
    if (Math.abs(f.curvature) < 0.011) continue;
    const outerSign = f.curvature > 0 ? -1 : 1;
    const board = new THREE.Mesh(chevronGeo, chevronMat);
    board.position
      .copy(f.position)
      .addScaledVector(f.right, outerSign * (BARRIER_OFFSET + 0.65));
    board.position.y = 1.65;
    board.rotation.y = Math.atan2(-f.tangent.x, -f.tangent.z);
    group.add(board);
  }

  // Brake distance boards ("100", "50") approaching major corners
  const b100Mat = new THREE.MeshStandardMaterial({
    map: createBrakeBoardTexture('100'),
    roughness: 0.6,
    side: THREE.DoubleSide,
  });
  const b50Mat = new THREE.MeshStandardMaterial({
    map: createBrakeBoardTexture('50'),
    roughness: 0.6,
    side: THREE.DoubleSide,
  });
  const brakeSpots = [28, 72, 134, 188];
  for (const idx of brakeSpots) {
    const f100 = track.frames[(idx - 10 + TRACK_FRAME_COUNT) % TRACK_FRAME_COUNT];
    const f50 = track.frames[(idx - 5 + TRACK_FRAME_COUNT) % TRACK_FRAME_COUNT];
    const m100 = new THREE.Mesh(new THREE.PlaneGeometry(1.6, 1.6), b100Mat);
    m100.position.copy(f100.position).addScaledVector(f100.right, -BARRIER_OFFSET - 0.7);
    m100.position.y = 1.9;
    m100.rotation.y = Math.atan2(-f100.tangent.x, -f100.tangent.z);
    group.add(m100);

    const m50 = new THREE.Mesh(new THREE.PlaneGeometry(1.6, 1.6), b50Mat);
    m50.position.copy(f50.position).addScaledVector(f50.right, -BARRIER_OFFSET - 0.7);
    m50.position.y = 1.9;
    m50.rotation.y = Math.atan2(-f50.tangent.x, -f50.tangent.z);
    group.add(m50);
  }

  // Main straight grandstand
  const standGroup = new THREE.Group();
  standGroup.position.copy(startFrame.position).addScaledVector(startFrame.right, 22);
  standGroup.rotation.y = startYaw;
  const standMat = new THREE.MeshStandardMaterial({ color: '#334155', roughness: 0.8 });
  const roofMat = new THREE.MeshStandardMaterial({ color: '#e2e8f0', roughness: 0.55 });
  const standBase = new THREE.Mesh(new THREE.BoxGeometry(10, 6.5, 58), standMat);
  standBase.position.y = 3.25;
  const standRoof = new THREE.Mesh(new THREE.BoxGeometry(13, 0.8, 60), roofMat);
  standRoof.position.set(-1.5, 8.2, 0);
  standGroup.add(standBase, standRoof);
  group.add(standGroup);

  // Instanced cypress/pine trees safely outside track corridor
  const treePositions: THREE.Vector3[] = [];
  let tSeed = 9001;
  const trand = () => {
    tSeed = (tSeed * 16807) % 2147483647;
    return (tSeed - 1) / 2147483646;
  };
  for (let i = 0; i < 420 && treePositions.length < 180; i++) {
    const x = (trand() - 0.5) * 520;
    const z = (trand() - 0.5) * 460;
    const prox = track.sampleProximity(x, z);
    if (prox.absLateral > BARRIER_OFFSET + 11) {
      treePositions.push(new THREE.Vector3(x, 0, z));
    }
  }
  const trunkGeo = new THREE.CylinderGeometry(0.32, 0.45, 3.2, 6);
  const trunkMat = new THREE.MeshStandardMaterial({ color: '#5c4033', roughness: 0.9 });
  const canopyGeo = new THREE.ConeGeometry(2.6, 8.5, 7);
  const canopyMat = new THREE.MeshStandardMaterial({ color: '#2f5233', roughness: 0.88 });
  const trunks = new THREE.InstancedMesh(trunkGeo, trunkMat, treePositions.length);
  const canopies = new THREE.InstancedMesh(canopyGeo, canopyMat, treePositions.length);
  treePositions.forEach((p, idx) => {
    const s = 0.8 + trand() * 0.65;
    dummy.position.set(p.x, 1.6 * s, p.z);
    dummy.rotation.set(0, trand() * Math.PI * 2, 0);
    dummy.scale.set(s, s, s);
    dummy.updateMatrix();
    trunks.setMatrixAt(idx, dummy.matrix);

    dummy.position.set(p.x, 6.2 * s, p.z);
    dummy.updateMatrix();
    canopies.setMatrixAt(idx, dummy.matrix);
  });
  trunks.instanceMatrix.needsUpdate = true;
  canopies.instanceMatrix.needsUpdate = true;
  group.add(trunks, canopies);

  // Rolling horizon hills ring
  const hillMat = new THREE.MeshStandardMaterial({
    color: '#5a7054',
    roughness: 0.96,
    metalness: 0,
  });
  for (let i = 0; i < 18; i++) {
    const angle = (i / 18) * Math.PI * 2;
    const dist = 340 + (i % 3) * 45;
    const radius = 58 + (i % 4) * 18;
    const hill = new THREE.Mesh(
      new THREE.SphereGeometry(radius, 12, 8, 0, Math.PI * 2, 0, Math.PI * 0.5),
      hillMat
    );
    hill.position.set(Math.cos(angle) * dist, -6, Math.sin(angle) * dist);
    hill.scale.set(1.5, 0.45 + (i % 3) * 0.14, 1.2);
    group.add(hill);
  }

  return {
    dispose: () => {
      scene.remove(group);
      grassTex.dispose();
      asphaltTex.dispose();
      checkerTex.dispose();
      curbTex.dispose();
      chevronTex.dispose();
      b100Mat.map?.dispose();
      b50Mat.map?.dispose();
      group.traverse((obj) => {
        if (obj instanceof THREE.Mesh) {
          obj.geometry.dispose();
          if (Array.isArray(obj.material)) {
            obj.material.forEach((m) => m.dispose());
          } else {
            obj.material.dispose();
          }
        }
      });
    },
  };
}

export function buildPovCarRig(): PovCarRig {
  const root = new THREE.Group();
  const chassis = new THREE.Group();
  root.add(chassis);

  // Driver head mount inside cockpit facing car local +Z (forward)
  const headMount = new THREE.Group();
  headMount.position.set(0.0, 0.62, -0.15);
  chassis.add(headMount);

  const paintMat = new THREE.MeshStandardMaterial({
    color: '#c81e3b',
    metalness: 0.55,
    roughness: 0.24,
  });
  const stripeMat = new THREE.MeshStandardMaterial({
    color: '#f8fafc',
    metalness: 0.25,
    roughness: 0.3,
  });
  const dashMat = new THREE.MeshStandardMaterial({
    color: '#111827',
    roughness: 0.88,
    metalness: 0.08,
  });
  const trimMat = new THREE.MeshStandardMaterial({
    color: '#334155',
    roughness: 0.45,
    metalness: 0.55,
  });
  const leatherMat = new THREE.MeshStandardMaterial({
    color: '#0f172a',
    roughness: 0.72,
    metalness: 0.08,
  });
  const redMarkerMat = new THREE.MeshStandardMaterial({
    color: '#ef4444',
    emissive: '#7f1d1d',
    emissiveIntensity: 0.45,
    roughness: 0.4,
  });

  // Visible sculpted hood ahead (+Z)
  const hood = new THREE.Mesh(new THREE.BoxGeometry(1.56, 0.24, 1.55), paintMat);
  hood.position.set(0, 0.19, 1.38);
  hood.rotation.x = 0.085;
  chassis.add(hood);

  // Dual center racing stripes
  const stripeL = new THREE.Mesh(new THREE.BoxGeometry(0.11, 0.015, 1.56), stripeMat);
  stripeL.position.set(-0.1, 0.315, 1.38);
  stripeL.rotation.x = 0.085;
  const stripeR = new THREE.Mesh(new THREE.BoxGeometry(0.11, 0.015, 1.56), stripeMat);
  stripeR.position.set(0.1, 0.315, 1.38);
  stripeR.rotation.x = 0.085;
  chassis.add(stripeL, stripeR);

  // Front fender arches framing the hood
  const fenderGeo = new THREE.BoxGeometry(0.24, 0.18, 1.15);
  const fenderL = new THREE.Mesh(fenderGeo, paintMat);
  fenderL.position.set(0.84, 0.27, 1.28);
  fenderL.rotation.x = 0.06;
  const fenderR = new THREE.Mesh(fenderGeo, paintMat);
  fenderR.position.set(-0.84, 0.27, 1.28);
  fenderR.rotation.x = 0.06;
  chassis.add(fenderL, fenderR);

  // Dashboard cowl & upper brow
  const dashBody = new THREE.Mesh(new THREE.BoxGeometry(1.78, 0.34, 0.62), dashMat);
  dashBody.position.set(0, 0.22, 0.56);
  chassis.add(dashBody);

  const dashBrow = new THREE.Mesh(new THREE.BoxGeometry(0.56, 0.08, 0.28), dashMat);
  dashBrow.position.set(0, 0.42, 0.48);
  chassis.add(dashBrow);

  // A-pillars & roof brow framing the windshield
  const pillarGeo = new THREE.BoxGeometry(0.085, 0.88, 0.09);
  const pillarL = new THREE.Mesh(pillarGeo, dashMat);
  pillarL.position.set(0.82, 0.67, 0.48);
  pillarL.rotation.set(-0.56, 0, -0.14);
  const pillarR = new THREE.Mesh(pillarGeo, dashMat);
  pillarR.position.set(-0.82, 0.67, 0.48);
  pillarR.rotation.set(-0.56, 0, 0.14);
  const roofBrow = new THREE.Mesh(new THREE.BoxGeometry(1.68, 0.08, 0.22), dashMat);
  roofBrow.position.set(0, 1.04, 0.22);
  chassis.add(pillarL, pillarR, roofBrow);

  // Rear-view mirror bar
  const mirrorStem = new THREE.Mesh(new THREE.BoxGeometry(0.03, 0.1, 0.03), trimMat);
  mirrorStem.position.set(0, 0.96, 0.34);
  const mirrorCase = new THREE.Mesh(new THREE.BoxGeometry(0.32, 0.075, 0.045), dashMat);
  mirrorCase.position.set(0, 0.9, 0.36);
  chassis.add(mirrorStem, mirrorCase);

  // Integrated 8-LED shift light strip on top of dash brow
  const shiftLeds: THREE.Mesh[] = [];
  const ledGeo = new THREE.BoxGeometry(0.034, 0.018, 0.016);
  for (let i = 0; i < 8; i++) {
    const ledMat = new THREE.MeshBasicMaterial({ color: '#1e293b' });
    const led = new THREE.Mesh(ledGeo, ledMat);
    led.position.set((i - 3.5) * 0.046, 0.405, 0.34);
    chassis.add(led);
    shiftLeds.push(led);
  }

  // Tilted steering wheel column & rotating wheel
  const wheelTilt = new THREE.Group();
  wheelTilt.position.set(0, 0.31, 0.26);
  // Tilted slightly backward toward driver (facing -Z)
  wheelTilt.rotation.x = -0.32;
  chassis.add(wheelTilt);

  const steeringWheel = new THREE.Group();
  wheelTilt.add(steeringWheel);

  const rim = new THREE.Mesh(new THREE.TorusGeometry(0.165, 0.02, 12, 36), leatherMat);
  steeringWheel.add(rim);

  // Red 12-o'clock top centering stripe
  const marker = new THREE.Mesh(new THREE.TorusGeometry(0.165, 0.0225, 10, 8, 0.22), redMarkerMat);
  marker.rotation.z = Math.PI * 0.5 - 0.11;
  steeringWheel.add(marker);

  // Center hub & 3 sporty metallic spokes
  const hub = new THREE.Mesh(new THREE.CylinderGeometry(0.052, 0.056, 0.04, 16), dashMat);
  hub.rotation.x = Math.PI * 0.5;
  steeringWheel.add(hub);

  const spokeGeoL = new THREE.BoxGeometry(0.115, 0.032, 0.02);
  const spokeL = new THREE.Mesh(spokeGeoL, trimMat);
  spokeL.position.set(-0.088, 0, 0);
  const spokeR = new THREE.Mesh(spokeGeoL, trimMat);
  spokeR.position.set(0.088, 0, 0);
  const spokeB = new THREE.Mesh(new THREE.BoxGeometry(0.034, 0.12, 0.02), trimMat);
  spokeB.position.set(0, -0.09, 0);
  steeringWheel.add(spokeL, spokeR, spokeB);

  const updateShiftLights = (rpmRatio: number, grinding: boolean) => {
    const flashOn = Math.floor(performance.now() / 70) % 2 === 0;
    for (let i = 0; i < shiftLeds.length; i++) {
      const mat = shiftLeds[i].material as THREE.MeshBasicMaterial;
      if (grinding) {
        mat.color.set(flashOn ? '#f43f5e' : '#450a0a');
        continue;
      }
      const threshold = 0.45 + (i / shiftLeds.length) * 0.5;
      if (rpmRatio >= 0.96 && flashOn) {
        mat.color.set('#38bdf8');
      } else if (rpmRatio >= threshold) {
        if (i < 3) mat.color.set('#10b981');
        else if (i < 6) mat.color.set('#f59e0b');
        else mat.color.set('#ef4444');
      } else {
        mat.color.set('#1e293b');
      }
    }
  };

  return {
    root,
    chassis,
    headMount,
    steeringWheel,
    shiftLeds,
    updateShiftLights,
    dispose: () => {
      root.traverse((obj) => {
        if (obj instanceof THREE.Mesh) {
          obj.geometry.dispose();
          if (Array.isArray(obj.material)) {
            obj.material.forEach((m) => m.dispose());
          } else {
            obj.material.dispose();
          }
        }
      });
    },
  };
}
