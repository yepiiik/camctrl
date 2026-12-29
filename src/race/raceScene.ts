import * as THREE from 'three';
import {
  BARRIER_OFFSET,
  EMBANKMENT_OUTER_OFFSET,
  TRACK_FRAME_COUNT,
  TRACK_HALF_WIDTH,
  createSeededRng,
  type RaceTrackData,
} from './raceTrack.ts';

export interface PovCarRig {
  /** Root positioned at car world (x, y, z) and rotated by (roadPitch, yaw, 0) */
  root: THREE.Group;
  /** Suspension group for animated roll & pitch */
  chassis: THREE.Group;
  /** Driver head mount positioned at LHD eye level inside the cockpit */
  headMount: THREE.Group;
  /** Co-Driver head mount positioned at RHD passenger eye level inside the cockpit */
  codriverHeadMount: THREE.Group;
  /** Steering wheel mesh group (rotate around local Z for steering) */
  steeringWheel: THREE.Group;
  /** 8 shift-light LED meshes (green -> amber -> red) */
  shiftLeds: THREE.Mesh[];
  updateShiftLights: (rpmRatio: number, grinding: boolean) => void;
  updateWheels: (steerAngle: number, forwardSpeedMs: number, dt: number) => void;
  updateBrakeLights: (braking: boolean) => void;
  dispose: () => void;
}

export interface RaceEnvironmentHandle {
  updateSunTarget: (x: number, y: number, z: number) => void;
  dispose: () => void;
}

function createGravelRoadTexture(): THREE.CanvasTexture {
  const size = 512;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    // Base packed brown-grey mountain gravel
    ctx.fillStyle = '#6c5c49';
    ctx.fillRect(0, 0, size, size);

    // Subtle darker twin tire-rut grooves
    const rutGrad = ctx.createLinearGradient(0, 0, size, 0);
    rutGrad.addColorStop(0.0, 'rgba(62,48,34,0.45)');
    rutGrad.addColorStop(0.14, 'rgba(92,76,58,0.12)');
    rutGrad.addColorStop(0.28, 'rgba(46,38,29,0.36)');
    rutGrad.addColorStop(0.42, 'rgba(130,112,88,0.20)');
    rutGrad.addColorStop(0.5, 'rgba(138,120,95,0.28)');
    rutGrad.addColorStop(0.58, 'rgba(130,112,88,0.20)');
    rutGrad.addColorStop(0.72, 'rgba(46,38,29,0.36)');
    rutGrad.addColorStop(0.86, 'rgba(92,76,58,0.12)');
    rutGrad.addColorStop(1.0, 'rgba(62,48,34,0.45)');
    ctx.fillStyle = rutGrad;
    ctx.fillRect(0, 0, size, size);

    // Gravel aggregate speckles & small stones
    let seed = 7331;
    const rand = () => {
      seed = (seed * 16807) % 2147483647;
      return (seed - 1) / 2147483646;
    };
    for (let i = 0; i < 11000; i++) {
      const x = rand() * size;
      const y = rand() * size;
      const v = Math.floor(60 + rand() * 88);
      const r = v + 10;
      const g = Math.floor(v * 0.92);
      const b = Math.floor(v * 0.72);
      const sz = rand() > 0.92 ? 3 : 2;
      ctx.fillStyle = `rgb(${r},${g},${b})`;
      ctx.fillRect(x, y, sz, sz);
    }

    // Loose darker dirt edge shoulders
    ctx.fillStyle = 'rgba(54,44,31,0.55)';
    ctx.fillRect(0, 0, 22, size);
    ctx.fillRect(size - 22, 0, 22, size);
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
        const even = (x / cell + y / cell) % 2 === 0;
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

function createChevronTexture(): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 128;
  canvas.height = 128;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.fillStyle = '#0f172a';
    ctx.fillRect(0, 0, 128, 128);
    ctx.fillStyle = '#facc15';
    ctx.beginPath();
    ctx.moveTo(22, 16);
    ctx.lineTo(66, 16);
    ctx.lineTo(106, 64);
    ctx.lineTo(66, 112);
    ctx.lineTo(22, 112);
    ctx.lineTo(62, 64);
    ctx.closePath();
    ctx.fill();
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function createKmBoardTexture(label: string): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 192;
  canvas.height = 96;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.fillStyle = '#fef08a';
    ctx.fillRect(0, 0, 192, 96);
    ctx.strokeStyle = '#0f172a';
    ctx.lineWidth = 8;
    ctx.strokeRect(4, 4, 184, 88);
    ctx.fillStyle = '#0f172a';
    ctx.font = 'bold 46px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(label, 96, 50);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function createStageBannerTexture(seedLabel: string): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 128;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.fillStyle = '#0f172a';
    ctx.fillRect(0, 0, 512, 128);
    ctx.fillStyle = '#facc15';
    ctx.fillRect(0, 0, 512, 16);
    ctx.fillRect(0, 112, 512, 16);
    ctx.fillStyle = '#f8fafc';
    ctx.font = 'bold 44px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(`RALLY STAGE · ${seedLabel}`, 256, 66);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function build3DRoadRibbonGeometry(
  track: RaceTrackData,
  innerOffset: number,
  outerOffset: number,
  yOffset: number,
  vRepeatScale: number
): THREE.BufferGeometry {
  const n = TRACK_FRAME_COUNT;
  const positions = new Float32Array((n + 1) * 2 * 3);
  const uvs = new Float32Array((n + 1) * 2 * 2);
  const indices: number[] = [];

  for (let i = 0; i <= n; i++) {
    const f = track.frames[i % n];
    const vCoord = ((i / n) * track.length) / vRepeatScale;

    const lx = f.position.x + f.right.x * innerOffset;
    const lz = f.position.z + f.right.z * innerOffset;
    const rx = f.position.x + f.right.x * outerOffset;
    const rz = f.position.z + f.right.z * outerOffset;

    const baseP = i * 6;
    positions[baseP] = lx;
    positions[baseP + 1] = f.position.y + yOffset;
    positions[baseP + 2] = lz;
    positions[baseP + 3] = rx;
    positions[baseP + 4] = f.position.y + yOffset;
    positions[baseP + 5] = rz;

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
  geo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  return geo;
}

/**
 * Single indexed vertex-colored 3D mesh creating a sunken rally corridor flanked by
 * steep rock/earth cuttings and mossy hillside slopes — blocks forward sightlines
 * naturally around every corner and blind crest without fog.
 */
function buildRallyEmbankmentGeometry(track: RaceTrackData): THREE.BufferGeometry {
  const n = TRACK_FRAME_COUNT;
  const cols = 9;
  const positions = new Float32Array((n + 1) * cols * 3);
  const colors = new Float32Array((n + 1) * cols * 3);
  const indices: number[] = [];

  // Cross-section colors (linear sRGB approximations)
  const rockColor = new THREE.Color('#5a5347');
  const dirtColor = new THREE.Color('#4d3e2d');
  const mossColor = new THREE.Color('#2f442a');
  const farHillColor = new THREE.Color('#394c31');

  for (let i = 0; i <= n; i++) {
    const f = track.frames[i % n];
    const bL = f.bermLeftHeight;
    const bR = f.bermRightHeight;

    // Offsets strictly within [-EMBANKMENT_OUTER_OFFSET, +EMBANKMENT_OUTER_OFFSET]
    // so inner-corner ribbons never cross curvature centers and fold over the road.
    const profile: ReadonlyArray<{ lat: number; dy: number; col: THREE.Color }> = [
      { lat: -EMBANKMENT_OUTER_OFFSET, dy: -30, col: farHillColor },
      { lat: -13.8, dy: bL * 0.72, col: mossColor },
      { lat: -11.4, dy: bL, col: rockColor },
      { lat: -TRACK_HALF_WIDTH - 0.3, dy: -0.06, col: dirtColor },
      { lat: 0, dy: -0.22, col: dirtColor },
      { lat: TRACK_HALF_WIDTH + 0.3, dy: -0.06, col: dirtColor },
      { lat: 11.4, dy: bR, col: rockColor },
      { lat: 13.8, dy: bR * 0.72, col: mossColor },
      { lat: EMBANKMENT_OUTER_OFFSET, dy: -30, col: farHillColor },
    ];

    for (let c = 0; c < cols; c++) {
      const p = profile[c];
      const vx = f.position.x + f.right.x * p.lat;
      const vz = f.position.z + f.right.z * p.lat;
      let vy = f.position.y + p.dy;

      // Safety clamp: outer embankment vertices can never rise above any road surface
      if (c !== 3 && c !== 4 && c !== 5) {
        const check = track.sampleProximity(vx, vz);
        if (check.absLateral < TRACK_HALF_WIDTH + 1.2) {
          vy = Math.min(vy, check.roadY - 0.35);
        }
      }

      const vIdx = (i * cols + c) * 3;
      positions[vIdx] = vx;
      positions[vIdx + 1] = vy;
      positions[vIdx + 2] = vz;

      colors[vIdx] = p.col.r;
      colors[vIdx + 1] = p.col.g;
      colors[vIdx + 2] = p.col.b;
    }

    if (i < n) {
      for (let c = 0; c < cols - 1; c++) {
        const a = i * cols + c;
        const b = a + 1;
        const d = (i + 1) * cols + c;
        const e = d + 1;
        indices.push(a, d, b, b, d, e);
      }
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  return geo;
}

export function buildRaceEnvironment(
  scene: THREE.Scene,
  track: RaceTrackData
): RaceEnvironmentHandle {
  const group = new THREE.Group();
  scene.add(group);
  const rng = createSeededRng(`${track.seed}_ENV`);

  // Strictly NO FOG — low visibility comes from 3D crests, sunken cuttings, and forest walls
  scene.fog = null;
  scene.background = new THREE.Color('#8fa6bd');

  const hemi = new THREE.HemisphereLight('#cfe0f2', '#3c4a32', 0.92);
  group.add(hemi);

  // Car-following directional sun keeps shadows sharp across the entire 3x3 km stage
  const sunOffset = new THREE.Vector3(120, 145, 85);
  const sun = new THREE.DirectionalLight('#fff2da', 2.25);
  sun.position.copy(track.frames[0].position).add(sunOffset);
  sun.target.position.copy(track.frames[0].position);
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  sun.shadow.camera.near = 20;
  sun.shadow.camera.far = 420;
  sun.shadow.camera.left = -95;
  sun.shadow.camera.right = 95;
  sun.shadow.camera.top = 95;
  sun.shadow.camera.bottom = -95;
  sun.shadow.bias = -0.0005;
  group.add(sun);
  group.add(sun.target);

  // Far basin floor below lowest elevation so no void ever shows beneath the hills
  const basinFloor = new THREE.Mesh(
    new THREE.PlaneGeometry(5200, 5200),
    new THREE.MeshStandardMaterial({ color: '#33462c', roughness: 0.98, metalness: 0 })
  );
  basinFloor.rotation.x = -Math.PI * 0.5;
  basinFloor.position.y = track.minElevation - 29;
  group.add(basinFloor);

  // Continuous 3D sunken rally canyon & high earth/rock embankments
  const bermGeo = buildRallyEmbankmentGeometry(track);
  const bermMat = new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.96,
    metalness: 0.0,
    side: THREE.DoubleSide,
  });
  const bermMesh = new THREE.Mesh(bermGeo, bermMat);
  bermMesh.receiveShadow = true;
  group.add(bermMesh);

  // 3D packed-gravel road ribbon
  const gravelTex = createGravelRoadTexture();
  const roadMat = new THREE.MeshStandardMaterial({
    map: gravelTex,
    roughness: 0.9,
    metalness: 0.02,
  });
  const roadMesh = new THREE.Mesh(
    build3DRoadRibbonGeometry(track, -TRACK_HALF_WIDTH, TRACK_HALF_WIDTH, 0.02, 14),
    roadMat
  );
  roadMesh.receiveShadow = true;
  group.add(roadMesh);

  // Start/Finish checkered line across the gravel
  const checkerTex = createCheckeredTexture();
  const startFrame = track.frames[0];
  const startYaw = Math.atan2(startFrame.tangent.x, startFrame.tangent.z);
  const checkerLine = new THREE.Mesh(
    new THREE.PlaneGeometry(TRACK_HALF_WIDTH * 2, 2.2),
    new THREE.MeshStandardMaterial({ map: checkerTex, roughness: 0.85 })
  );
  checkerLine.rotation.x = -Math.PI * 0.5;
  checkerLine.rotation.z = -startYaw;
  checkerLine.position.set(startFrame.position.x, startFrame.position.y + 0.045, startFrame.position.z);
  group.add(checkerLine);

  // Rally Start/Finish gantry arch displaying stage seed
  const stageBannerTex = createStageBannerTexture(track.seed);
  const gantry = new THREE.Group();
  gantry.position.copy(startFrame.position);
  gantry.rotation.y = startYaw;
  const pillarMat = new THREE.MeshStandardMaterial({
    color: '#1e293b',
    metalness: 0.5,
    roughness: 0.45,
  });
  const bannerMat = new THREE.MeshStandardMaterial({
    map: stageBannerTex,
    roughness: 0.45,
  });
  const leftPillar = new THREE.Mesh(new THREE.BoxGeometry(0.75, 7.0, 0.75), pillarMat);
  leftPillar.position.set(-BARRIER_OFFSET, 3.5, 0);
  const rightPillar = new THREE.Mesh(new THREE.BoxGeometry(0.75, 7.0, 0.75), pillarMat);
  rightPillar.position.set(BARRIER_OFFSET, 3.5, 0);
  const bridge = new THREE.Mesh(
    new THREE.BoxGeometry(BARRIER_OFFSET * 2 + 1.0, 1.9, 0.6),
    bannerMat
  );
  bridge.position.set(0, 6.4, 0);
  gantry.add(leftPillar, rightPillar, bridge);
  group.add(gantry);

  // Steel rally guardrails on steep outer corners (visual subset matching collider positions)
  const railSegs = track.barriers.filter((_, idx) => idx % 2 === 1);
  const railGeo = new THREE.BoxGeometry(0.28, 0.62, 1);
  const railMat = new THREE.MeshStandardMaterial({
    color: '#94a3b8',
    metalness: 0.55,
    roughness: 0.45,
  });
  const postGeo = new THREE.BoxGeometry(0.18, 1.05, 0.18);
  const postMat = new THREE.MeshStandardMaterial({ color: '#475569', roughness: 0.7 });
  const rails = new THREE.InstancedMesh(railGeo, railMat, railSegs.length);
  const posts = new THREE.InstancedMesh(postGeo, postMat, railSegs.length);
  const dummy = new THREE.Object3D();
  railSegs.forEach((seg, idx) => {
    dummy.position.set(seg.center.x, seg.center.y + 0.52, seg.center.z);
    dummy.rotation.order = 'YXZ';
    dummy.rotation.set(seg.pitch, seg.yaw, 0);
    dummy.scale.set(1, 1, seg.length);
    dummy.updateMatrix();
    rails.setMatrixAt(idx, dummy.matrix);

    dummy.position.set(seg.center.x, seg.center.y + 0.35, seg.center.z);
    dummy.rotation.set(0, seg.yaw, 0);
    dummy.scale.set(1, 1, 1);
    dummy.updateMatrix();
    posts.setMatrixAt(idx, dummy.matrix);
  });
  rails.instanceMatrix.needsUpdate = true;
  posts.instanceMatrix.needsUpdate = true;
  group.add(rails, posts);

  // Rally corner chevrons on sharp bends (placed at 3D road height)
  const chevronTex = createChevronTexture();
  const chevronMat = new THREE.MeshStandardMaterial({
    map: chevronTex,
    roughness: 0.55,
    side: THREE.DoubleSide,
  });
  const chevronGeo = new THREE.PlaneGeometry(1.4, 1.4);
  const chevronMatrices: THREE.Matrix4[] = [];
  for (let i = 0; i < TRACK_FRAME_COUNT; i += 4) {
    const f = track.frames[i];
    if (Math.abs(f.curvature) < 0.011) continue;
    const outerSign = f.curvature > 0 ? -1 : 1;
    dummy.position
      .copy(f.position)
      .addScaledVector(f.right, outerSign * (BARRIER_OFFSET + 0.45));
    dummy.position.y = f.position.y + 1.55;
    dummy.rotation.set(0, Math.atan2(-f.tangent.x, -f.tangent.z), 0);
    dummy.scale.set(1, 1, 1);
    dummy.updateMatrix();
    chevronMatrices.push(dummy.matrix.clone());
  }
  if (chevronMatrices.length > 0) {
    const chevronInst = new THREE.InstancedMesh(chevronGeo, chevronMat, chevronMatrices.length);
    chevronMatrices.forEach((m, idx) => chevronInst.setMatrixAt(idx, m));
    chevronInst.instanceMatrix.needsUpdate = true;
    group.add(chevronInst);
  }

  // Kilometer marker boards along the ~10 km rally stage
  const kmTextures: THREE.CanvasTexture[] = [];
  const totalKm = Math.floor(track.length / 1000);
  for (let km = 1; km <= totalKm; km++) {
    const frameIdx = Math.min(
      TRACK_FRAME_COUNT - 1,
      Math.floor(((km * 1000) / track.length) * TRACK_FRAME_COUNT)
    );
    const f = track.frames[frameIdx];
    const tex = createKmBoardTexture(`${km} KM`);
    kmTextures.push(tex);
    const board = new THREE.Mesh(
      new THREE.PlaneGeometry(2.2, 1.1),
      new THREE.MeshStandardMaterial({ map: tex, roughness: 0.55, side: THREE.DoubleSide })
    );
    board.position.copy(f.position).addScaledVector(f.right, -BARRIER_OFFSET - 0.6);
    board.position.y = f.position.y + 2.1;
    board.rotation.y = Math.atan2(-f.tangent.x, -f.tangent.z);
    group.add(board);
  }

  // Dense multi-row conifer forest walls along both embankments (3,000 trees, 2 draw calls)
  const treeCount = 3000;
  const trunkGeo = new THREE.CylinderGeometry(0.32, 0.48, 4.5, 6);
  const trunkMat = new THREE.MeshStandardMaterial({ color: '#473326', roughness: 0.94 });
  const canopyGeo = new THREE.ConeGeometry(3.2, 13.5, 6);
  const canopyMat = new THREE.MeshStandardMaterial({ color: '#213d25', roughness: 0.9 });
  const trunks = new THREE.InstancedMesh(trunkGeo, trunkMat, treeCount);
  const canopies = new THREE.InstancedMesh(canopyGeo, canopyMat, treeCount);

  for (let i = 0; i < treeCount; i++) {
    let placed = false;
    let px = 0;
    let pz = 0;
    let baseY = 0;
    let scale = 0;
    let yaw = 0;

    for (let attempt = 0; attempt < 6; attempt++) {
      const f = track.frames[Math.floor(rng() * TRACK_FRAME_COUNT)];
      const sideSign = (i + attempt) % 2 === 0 ? -1 : 1;
      const latDist =
        BARRIER_OFFSET + 2.5 + rng() * (EMBANKMENT_OUTER_OFFSET - BARRIER_OFFSET - 2.9);
      const bermH = sideSign < 0 ? f.bermLeftHeight : f.bermRightHeight;

      const cx = f.position.x + f.right.x * sideSign * latDist;
      const cz = f.position.z + f.right.z * sideSign * latDist;
      const check = track.sampleProximity(cx, cz);
      if (check.absLateral < BARRIER_OFFSET + 2.4) {
        continue;
      }

      // Terrain elevation matching [TRACK_HALF_WIDTH+0.3 -> 11.4 -> 13.8 -> EMBANKMENT_OUTER_OFFSET]
      baseY = f.position.y + bermH;
      if (latDist < 11.4) {
        const frac = (latDist - (TRACK_HALF_WIDTH + 0.3)) / (11.4 - (TRACK_HALF_WIDTH + 0.3));
        baseY = f.position.y + Math.max(0, frac) * bermH;
      } else if (latDist <= 13.8) {
        const frac = (latDist - 11.4) / (13.8 - 11.4);
        baseY = f.position.y + bermH * (1 - frac * 0.28);
      } else {
        baseY = f.position.y + bermH * 0.5;
      }

      px = cx;
      pz = cz;
      scale = 0.78 + rng() * 0.85;
      yaw = rng() * Math.PI * 2;
      placed = true;
      break;
    }

    if (placed) {
      dummy.position.set(px, baseY + 1.8 * scale, pz);
      dummy.rotation.set(0, yaw, 0);
      dummy.scale.set(scale, scale, scale);
      dummy.updateMatrix();
      trunks.setMatrixAt(i, dummy.matrix);

      dummy.position.set(px, baseY + 8.6 * scale, pz);
      dummy.updateMatrix();
      canopies.setMatrixAt(i, dummy.matrix);
    } else {
      dummy.position.set(0, -1000, 0);
      dummy.scale.set(0, 0, 0);
      dummy.updateMatrix();
      trunks.setMatrixAt(i, dummy.matrix);
      canopies.setMatrixAt(i, dummy.matrix);
    }
  }
  trunks.instanceMatrix.needsUpdate = true;
  canopies.instanceMatrix.needsUpdate = true;
  group.add(trunks, canopies);

  // Jagged rock outcrops embedded along the inner ditch/embankment faces (1 draw call)
  const rockCount = 460;
  const rockGeo = new THREE.DodecahedronGeometry(1.7, 0);
  const rockMat = new THREE.MeshStandardMaterial({ color: '#5c5852', roughness: 0.96 });
  const rocks = new THREE.InstancedMesh(rockGeo, rockMat, rockCount);
  for (let i = 0; i < rockCount; i++) {
    let placed = false;
    for (let attempt = 0; attempt < 6; attempt++) {
      const f = track.frames[Math.floor(rng() * TRACK_FRAME_COUNT)];
      const sideSign = rng() > 0.5 ? 1 : -1;
      const latDist = BARRIER_OFFSET + 1.4 + rng() * 2.4;
      const cx = f.position.x + f.right.x * sideSign * latDist;
      const cz = f.position.z + f.right.z * sideSign * latDist;
      const check = track.sampleProximity(cx, cz);
      if (check.absLateral < BARRIER_OFFSET + 1.3) {
        continue;
      }

      const bermH = sideSign < 0 ? f.bermLeftHeight : f.bermRightHeight;
      const frac = THREE.MathUtils.clamp(
        (latDist - (TRACK_HALF_WIDTH + 0.3)) / (11.4 - (TRACK_HALF_WIDTH + 0.3)),
        0,
        1
      );
      dummy.position.set(cx, f.position.y + frac * bermH * 0.85, cz);
      dummy.rotation.set(rng() * Math.PI, rng() * Math.PI, rng() * Math.PI);
      dummy.scale.set(0.8 + rng() * 1.4, 0.7 + rng() * 1.6, 0.8 + rng() * 1.5);
      dummy.updateMatrix();
      rocks.setMatrixAt(i, dummy.matrix);
      placed = true;
      break;
    }
    if (!placed) {
      dummy.position.set(0, -1000, 0);
      dummy.scale.set(0, 0, 0);
      dummy.updateMatrix();
      rocks.setMatrixAt(i, dummy.matrix);
    }
  }
  rocks.instanceMatrix.needsUpdate = true;
  group.add(rocks);

  // Distant mountain ring around the horizon (clearly visible without fog)
  const mountainMat = new THREE.MeshStandardMaterial({ color: '#4c5f6e', roughness: 0.98 });
  for (let i = 0; i < 24; i++) {
    const angle = (i / 24) * Math.PI * 2;
    const dist = 2150 + (i % 3) * 180;
    const radius = 280 + (i % 4) * 90;
    const peak = new THREE.Mesh(
      new THREE.ConeGeometry(radius, 340 + (i % 3) * 110, 7),
      mountainMat
    );
    peak.position.set(Math.cos(angle) * dist, 110, Math.sin(angle) * dist);
    group.add(peak);
  }

  return {
    updateSunTarget: (x: number, y: number, z: number) => {
      sun.target.position.set(x, y, z);
      sun.target.updateMatrixWorld();
      sun.position.set(x + sunOffset.x, y + sunOffset.y, z + sunOffset.z);
    },
    dispose: () => {
      scene.remove(group);
      gravelTex.dispose();
      checkerTex.dispose();
      chevronTex.dispose();
      stageBannerTex.dispose();
      kmTextures.forEach((t) => t.dispose());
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

function createRallyWheel(
  tireMat: THREE.Material,
  rimMat: THREE.Material,
  hubMat: THREE.Material
): THREE.Group {
  const wheel = new THREE.Group();
  const tire = new THREE.Mesh(new THREE.CylinderGeometry(0.34, 0.34, 0.24, 18), tireMat);
  tire.rotation.z = Math.PI * 0.5;
  const rim = new THREE.Mesh(new THREE.CylinderGeometry(0.22, 0.22, 0.255, 14), rimMat);
  rim.rotation.z = Math.PI * 0.5;
  const hub = new THREE.Mesh(new THREE.CylinderGeometry(0.06, 0.06, 0.27, 8), hubMat);
  hub.rotation.z = Math.PI * 0.5;
  // Visible spoke bars so wheel spin is unmistakable
  const spoke1 = new THREE.Mesh(new THREE.BoxGeometry(0.265, 0.38, 0.045), rimMat);
  const spoke2 = new THREE.Mesh(new THREE.BoxGeometry(0.265, 0.045, 0.38), rimMat);
  wheel.add(tire, rim, hub, spoke1, spoke2);
  return wheel;
}

export interface RallyLivery {
  name: string;
  body: string;
  accent: string;
  stripe: string;
}

export const RALLY_LIVERIES: ReadonlyArray<RallyLivery> = [
  { name: 'Cobalt Gold', body: '#1d4ed8', accent: '#facc15', stripe: '#f8fafc' },
  { name: 'Crimson Works', body: '#dc2626', accent: '#f8fafc', stripe: '#1e293b' },
  { name: 'Emerald Spec', body: '#059669', accent: '#a3e635', stripe: '#f8fafc' },
  { name: 'Tangelo Rally', body: '#ea580c', accent: '#fde047', stripe: '#111827' },
];

export interface CrewAvatarHandle {
  group: THREE.Group;
  dispose: () => void;
}

/** Stylized 3D rally crew avatar for the pre-race 3D car-lineup paddock lobby. */
export function buildCrewAvatarMesh(
  liveryIndex: number,
  role: 'driver' | 'support' | null
): CrewAvatarHandle {
  const livery = RALLY_LIVERIES[Math.abs(liveryIndex) % RALLY_LIVERIES.length];
  const group = new THREE.Group();

  const suitMat = new THREE.MeshStandardMaterial({
    color: role === null ? '#475569' : livery.body,
    roughness: 0.72,
    metalness: 0.12,
  });
  const accentMat = new THREE.MeshStandardMaterial({
    color: role === null ? '#94a3b8' : livery.accent,
    roughness: 0.55,
  });
  const helmetMat = new THREE.MeshStandardMaterial({
    color: '#f8fafc',
    roughness: 0.25,
    metalness: 0.35,
  });
  const visorMat = new THREE.MeshStandardMaterial({
    color: '#0f172a',
    roughness: 0.15,
    metalness: 0.85,
  });

  // Boots & legs
  const legGeo = new THREE.CylinderGeometry(0.085, 0.075, 0.78, 8);
  const legL = new THREE.Mesh(legGeo, suitMat);
  legL.position.set(0.11, 0.39, 0);
  const legR = new THREE.Mesh(legGeo, suitMat);
  legR.position.set(-0.11, 0.39, 0);
  // Torso + chest stripe
  const torso = new THREE.Mesh(new THREE.BoxGeometry(0.42, 0.58, 0.24), suitMat);
  torso.position.set(0, 1.07, 0);
  const stripe = new THREE.Mesh(new THREE.BoxGeometry(0.43, 0.09, 0.25), accentMat);
  stripe.position.set(0, 1.12, 0);
  // Arms
  const armGeo = new THREE.CylinderGeometry(0.06, 0.055, 0.54, 8);
  const armL = new THREE.Mesh(armGeo, suitMat);
  armL.position.set(0.28, 1.05, 0.04);
  armL.rotation.z = -0.15;
  const armR = new THREE.Mesh(armGeo, suitMat);
  armR.position.set(-0.28, 1.05, role === 'support' ? 0.16 : 0.02);
  armR.rotation.x = role === 'support' ? -0.75 : 0;
  armR.rotation.z = 0.15;
  // Helmet + dark visor
  const head = new THREE.Mesh(new THREE.SphereGeometry(0.16, 14, 10), helmetMat);
  head.position.set(0, 1.54, 0);
  const visor = new THREE.Mesh(new THREE.BoxGeometry(0.22, 0.09, 0.12), visorMat);
  visor.position.set(0, 1.55, 0.12);

  group.add(legL, legR, torso, stripe, armL, armR, head, visor);

  // Support/Co-Driver holds a glowing cyan map tablet
  if (role === 'support') {
    const tablet = new THREE.Mesh(
      new THREE.BoxGeometry(0.26, 0.19, 0.025),
      new THREE.MeshBasicMaterial({ color: '#38bdf8' })
    );
    tablet.position.set(-0.24, 1.04, 0.34);
    tablet.rotation.x = -0.55;
    group.add(tablet);
  }

  return {
    group,
    dispose: () => {
      group.traverse((obj) => {
        if (obj instanceof THREE.Mesh) {
          obj.geometry.dispose();
          if (Array.isArray(obj.material)) obj.material.forEach((m) => m.dispose());
          else obj.material.dispose();
        }
      });
    },
  };
}

/**
 * Full 3D WRC Rally Car (complete exterior shell, livery, hood light-pod + headlight beam,
 * roof scoop, rear wing, mudflaps, 4 spinning/steering wheels, brake lights, full tubular
 * roll cage, driver & co-driver bucket seats, hydraulic handbrake, shift LEDs, steering wheel).
 * In local car coordinates: +Z is forward, +Y is up, +X is LEFT (LHD driver seat at x = +0.30).
 */
export function buildPovCarRig(
  liveryIndex = 0,
  options: { enableSpotLight?: boolean; showDriverAvatar?: boolean } = {}
): PovCarRig {
  const livery = RALLY_LIVERIES[Math.abs(liveryIndex) % RALLY_LIVERIES.length];
  const enableSpotLight = options.enableSpotLight ?? true;
  const showDriverAvatar = options.showDriverAvatar ?? false;
  const root = new THREE.Group();
  const chassis = new THREE.Group();
  root.add(chassis);

  // Driver head mount inside left-hand drive cockpit facing +Z
  const DRIVER_X = 0.3;
  const headMount = new THREE.Group();
  headMount.position.set(DRIVER_X, 0.66, -0.06);
  chassis.add(headMount);

  // Co-Driver head mount inside right-hand passenger seat facing +Z
  const codriverHeadMount = new THREE.Group();
  codriverHeadMount.position.set(-0.34, 0.66, -0.06);
  chassis.add(codriverHeadMount);

  const paintBlueMat = new THREE.MeshStandardMaterial({
    color: livery.body,
    metalness: 0.52,
    roughness: 0.26,
  });
  const liveryGoldMat = new THREE.MeshStandardMaterial({
    color: livery.accent,
    metalness: 0.35,
    roughness: 0.3,
  });
  const liveryWhiteMat = new THREE.MeshStandardMaterial({
    color: livery.stripe,
    metalness: 0.2,
    roughness: 0.32,
  });
  const carbonMat = new THREE.MeshStandardMaterial({
    color: '#111827',
    roughness: 0.82,
    metalness: 0.14,
  });
  const cageMat = new THREE.MeshStandardMaterial({
    color: '#e2e8f0',
    metalness: 0.6,
    roughness: 0.35,
  });
  const trimMat = new THREE.MeshStandardMaterial({
    color: '#334155',
    roughness: 0.45,
    metalness: 0.55,
  });
  const seatFabricMat = new THREE.MeshStandardMaterial({
    color: '#1e293b',
    roughness: 0.92,
  });
  const seatAccentMat = new THREE.MeshStandardMaterial({
    color: '#dc2626',
    roughness: 0.72,
  });
  const headlightMat = new THREE.MeshBasicMaterial({ color: '#fef9c3' });
  const tailLightMat = new THREE.MeshStandardMaterial({
    color: '#b91c1c',
    emissive: '#991b1b',
    emissiveIntensity: 0.6,
    roughness: 0.3,
  });
  const mudflapMat = new THREE.MeshStandardMaterial({
    color: '#dc2626',
    roughness: 0.75,
    side: THREE.DoubleSide,
  });
  const tireMat = new THREE.MeshStandardMaterial({ color: '#171717', roughness: 0.92 });
  const wheelRimMat = new THREE.MeshStandardMaterial({
    color: '#f1f5f9',
    metalness: 0.35,
    roughness: 0.35,
  });

  // ===== EXTERIOR RALLY BODY SHELL =====
  // Floor pan / chassis tub
  const floorPan = new THREE.Mesh(new THREE.BoxGeometry(1.76, 0.12, 3.92), carbonMat);
  floorPan.position.set(0, -0.14, 0.04);
  chassis.add(floorPan);

  // Hood + WRC livery stripes + central hood vent scoop
  const hood = new THREE.Mesh(new THREE.BoxGeometry(1.56, 0.22, 1.54), paintBlueMat);
  hood.position.set(0, 0.2, 1.32);
  hood.rotation.x = 0.085;
  chassis.add(hood);

  const hoodStripeC = new THREE.Mesh(new THREE.BoxGeometry(0.24, 0.015, 1.56), liveryGoldMat);
  hoodStripeC.position.set(0, 0.315, 1.32);
  hoodStripeC.rotation.x = 0.085;
  const hoodStripeL = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.015, 1.54), liveryWhiteMat);
  hoodStripeL.position.set(0.45, 0.315, 1.32);
  hoodStripeL.rotation.x = 0.085;
  const hoodStripeR = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.015, 1.54), liveryWhiteMat);
  hoodStripeR.position.set(-0.45, 0.315, 1.32);
  hoodStripeR.rotation.x = 0.085;
  const hoodVent = new THREE.Mesh(new THREE.BoxGeometry(0.54, 0.05, 0.36), carbonMat);
  hoodVent.position.set(0, 0.33, 1.18);
  hoodVent.rotation.x = 0.08;
  chassis.add(hoodStripeC, hoodStripeL, hoodStripeR, hoodVent);

  // Front bumper, chin splitter & 4-lamp rally hood light pod
  const frontBumper = new THREE.Mesh(new THREE.BoxGeometry(1.88, 0.38, 0.32), paintBlueMat);
  frontBumper.position.set(0, 0.02, 2.02);
  const splitter = new THREE.Mesh(new THREE.BoxGeometry(1.94, 0.04, 0.26), carbonMat);
  splitter.position.set(0, -0.16, 2.1);
  const podBar = new THREE.Mesh(new THREE.BoxGeometry(1.12, 0.14, 0.18), carbonMat);
  podBar.position.set(0, 0.34, 1.72);
  chassis.add(frontBumper, splitter, podBar);

  for (let i = 0; i < 4; i++) {
    const lx = (i - 1.5) * 0.28;
    const lamp = new THREE.Mesh(new THREE.CylinderGeometry(0.075, 0.075, 0.08, 12), headlightMat);
    lamp.rotation.x = Math.PI * 0.5;
    lamp.position.set(lx, 0.34, 1.82);
    chassis.add(lamp);
  }
  for (const sx of [-0.66, 0.66]) {
    const hl = new THREE.Mesh(new THREE.BoxGeometry(0.32, 0.12, 0.06), headlightMat);
    hl.position.set(sx, 0.17, 2.17);
    chassis.add(hl);
  }

  // Forward rally headlight beam illuminating rock embankments & trees (player car only)
  if (enableSpotLight) {
    const rallySpot = new THREE.SpotLight('#fff7dc', 28, 72, Math.PI * 0.22, 0.55, 1.2);
    rallySpot.position.set(0, 0.42, 2.1);
    rallySpot.target.position.set(0, 0.0, 26);
    chassis.add(rallySpot, rallySpot.target);
  }

  // Flared widebody front & rear arches + side doors & skirts
  const archGeo = new THREE.BoxGeometry(0.28, 0.32, 1.12);
  for (const sx of [-0.88, 0.88]) {
    const fArch = new THREE.Mesh(archGeo, paintBlueMat);
    fArch.position.set(sx, 0.24, 1.32);
    const rArch = new THREE.Mesh(archGeo, paintBlueMat);
    rArch.position.set(sx, 0.26, -1.26);
    const doorLower = new THREE.Mesh(new THREE.BoxGeometry(0.12, 0.5, 1.65), paintBlueMat);
    doorLower.position.set(sx, 0.18, 0.02);
    const doorStripe = new THREE.Mesh(new THREE.BoxGeometry(0.135, 0.1, 1.65), liveryGoldMat);
    doorStripe.position.set(sx, 0.22, 0.02);
    const skirt = new THREE.Mesh(new THREE.BoxGeometry(0.22, 0.08, 1.72), carbonMat);
    skirt.position.set(sx * 1.02, -0.1, 0.02);
    // Exterior wing mirror
    const mirror = new THREE.Mesh(new THREE.BoxGeometry(0.2, 0.11, 0.12), paintBlueMat);
    mirror.position.set(sx * 1.14, 0.56, 0.44);
    // Red rally mudflaps behind each wheel
    const flapF = new THREE.Mesh(new THREE.PlaneGeometry(0.28, 0.28), mudflapMat);
    flapF.position.set(sx * 0.98, -0.05, 0.92);
    const flapR = new THREE.Mesh(new THREE.PlaneGeometry(0.28, 0.3), mudflapMat);
    flapR.position.set(sx * 0.98, -0.06, -1.66);
    chassis.add(fArch, rArch, doorLower, doorStripe, skirt, mirror, flapF, flapR);
  }

  // Rear deck, bumper, tail/brake lights & high dual-element WRC rear wing
  const rearDeck = new THREE.Mesh(new THREE.BoxGeometry(1.78, 0.46, 0.92), paintBlueMat);
  rearDeck.position.set(0, 0.22, -1.48);
  const rearBumper = new THREE.Mesh(new THREE.BoxGeometry(1.88, 0.32, 0.24), paintBlueMat);
  rearBumper.position.set(0, -0.02, -1.94);
  const wingEndGeo = new THREE.BoxGeometry(0.06, 0.42, 0.48);
  const wingEndL = new THREE.Mesh(wingEndGeo, paintBlueMat);
  wingEndL.position.set(0.76, 0.98, -1.78);
  const wingEndR = new THREE.Mesh(wingEndGeo, paintBlueMat);
  wingEndR.position.set(-0.76, 0.98, -1.78);
  const wingMain = new THREE.Mesh(new THREE.BoxGeometry(1.58, 0.055, 0.34), liveryGoldMat);
  wingMain.position.set(0, 1.1, -1.8);
  wingMain.rotation.x = 0.14;
  const wingLower = new THREE.Mesh(new THREE.BoxGeometry(1.52, 0.045, 0.24), carbonMat);
  wingLower.position.set(0, 0.88, -1.74);
  chassis.add(rearDeck, rearBumper, wingEndL, wingEndR, wingMain, wingLower);

  for (const sx of [-0.66, 0.66]) {
    const tail = new THREE.Mesh(new THREE.BoxGeometry(0.38, 0.14, 0.06), tailLightMat);
    tail.position.set(sx, 0.24, -1.96);
    chassis.add(tail);
  }

  // Pillars, roof panel & external roof air scoop
  const pillarGeo = new THREE.BoxGeometry(0.085, 0.92, 0.09);
  for (const sx of [-0.82, 0.82]) {
    const aPillar = new THREE.Mesh(pillarGeo, paintBlueMat);
    aPillar.position.set(sx, 0.68, 0.5);
    aPillar.rotation.set(-0.56, 0, sx > 0 ? -0.14 : 0.14);
    const bPillar = new THREE.Mesh(new THREE.BoxGeometry(0.09, 0.82, 0.12), carbonMat);
    bPillar.position.set(sx, 0.68, -0.35);
    const cPillar = new THREE.Mesh(new THREE.BoxGeometry(0.12, 0.88, 0.24), paintBlueMat);
    cPillar.position.set(sx, 0.68, -1.22);
    cPillar.rotation.x = 0.52;
    chassis.add(aPillar, bPillar, cPillar);
  }
  const roof = new THREE.Mesh(new THREE.BoxGeometry(1.66, 0.075, 1.56), paintBlueMat);
  roof.position.set(0, 1.07, -0.52);
  const roofScoop = new THREE.Mesh(new THREE.BoxGeometry(0.42, 0.14, 0.56), liveryWhiteMat);
  roofScoop.position.set(0, 1.16, -0.12);
  const sunStrip = new THREE.Mesh(new THREE.BoxGeometry(1.62, 0.065, 0.04), liveryGoldMat);
  sunStrip.position.set(0, 1.03, 0.35);
  chassis.add(roof, roofScoop, sunStrip);

  // ===== 4 ANIMATED 3D RALLY WHEELS =====
  const flKnuckle = new THREE.Group();
  flKnuckle.position.set(0.88, -0.12, 1.32);
  const frKnuckle = new THREE.Group();
  frKnuckle.position.set(-0.88, -0.12, 1.32);
  const flWheel = createRallyWheel(tireMat, wheelRimMat, liveryGoldMat);
  const frWheel = createRallyWheel(tireMat, wheelRimMat, liveryGoldMat);
  const rlWheel = createRallyWheel(tireMat, wheelRimMat, liveryGoldMat);
  rlWheel.position.set(0.88, -0.12, -1.26);
  const rrWheel = createRallyWheel(tireMat, wheelRimMat, liveryGoldMat);
  rrWheel.position.set(-0.88, -0.12, -1.26);
  flKnuckle.add(flWheel);
  frKnuckle.add(frWheel);
  chassis.add(flKnuckle, frKnuckle, rlWheel, rrWheel);

  // ===== FULL 360° RALLY COCKPIT INTERIOR =====
  // Tubular steel roll cage (A-pillar bars, main hoop, roof cross, rear X-brace)
  const makeTube = (a: THREE.Vector3, b: THREE.Vector3, radius = 0.026) => {
    const dir = new THREE.Vector3().subVectors(b, a);
    const len = dir.length();
    const tube = new THREE.Mesh(new THREE.CylinderGeometry(radius, radius, len, 8), cageMat);
    tube.position.copy(a).add(b).multiplyScalar(0.5);
    tube.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir.normalize());
    return tube;
  };
  const cagePairs: Array<[THREE.Vector3, THREE.Vector3]> = [
    // Front A-pillar cage bars
    [new THREE.Vector3(0.76, 0.25, 0.62), new THREE.Vector3(0.72, 1.0, 0.14)],
    [new THREE.Vector3(-0.76, 0.25, 0.62), new THREE.Vector3(-0.72, 1.0, 0.14)],
    // Roof side rails
    [new THREE.Vector3(0.72, 1.0, 0.14), new THREE.Vector3(0.72, 1.0, -0.6)],
    [new THREE.Vector3(-0.72, 1.0, 0.14), new THREE.Vector3(-0.72, 1.0, -0.6)],
    // Front & main hoop crossbars + roof diagonal
    [new THREE.Vector3(0.72, 1.0, 0.14), new THREE.Vector3(-0.72, 1.0, 0.14)],
    [new THREE.Vector3(0.72, 1.0, -0.6), new THREE.Vector3(-0.72, 1.0, -0.6)],
    [new THREE.Vector3(0.72, 1.0, 0.14), new THREE.Vector3(-0.72, 1.0, -0.6)],
    // Main hoop uprights
    [new THREE.Vector3(0.72, 1.0, -0.6), new THREE.Vector3(0.76, -0.05, -0.6)],
    [new THREE.Vector3(-0.72, 1.0, -0.6), new THREE.Vector3(-0.76, -0.05, -0.6)],
    // Rear X-brace behind seats
    [new THREE.Vector3(0.72, 0.96, -0.6), new THREE.Vector3(-0.68, 0.18, -1.32)],
    [new THREE.Vector3(-0.72, 0.96, -0.6), new THREE.Vector3(0.68, 0.18, -1.32)],
    // Door side bars
    [new THREE.Vector3(0.76, 0.25, 0.56), new THREE.Vector3(0.76, 0.42, -0.58)],
    [new THREE.Vector3(-0.76, 0.25, 0.56), new THREE.Vector3(-0.76, 0.42, -0.58)],
  ];
  for (const [a, b] of cagePairs) {
    chassis.add(makeTube(a, b));
  }

  // Driver (LHD +0.30) & Co-Driver (-0.34) bucket seats
  const addSeat = (sx: number) => {
    const seat = new THREE.Group();
    seat.position.set(sx, 0.1, -0.22);
    const cushion = new THREE.Mesh(new THREE.BoxGeometry(0.46, 0.1, 0.48), seatFabricMat);
    const back = new THREE.Mesh(new THREE.BoxGeometry(0.46, 0.72, 0.1), seatFabricMat);
    back.position.set(0, 0.38, -0.24);
    back.rotation.x = -0.18;
    const headRest = new THREE.Mesh(new THREE.BoxGeometry(0.28, 0.2, 0.1), seatAccentMat);
    headRest.position.set(0, 0.78, -0.3);
    const bolsterL = new THREE.Mesh(new THREE.BoxGeometry(0.07, 0.56, 0.2), seatAccentMat);
    bolsterL.position.set(0.22, 0.34, -0.16);
    const bolsterR = new THREE.Mesh(new THREE.BoxGeometry(0.07, 0.56, 0.2), seatAccentMat);
    bolsterR.position.set(-0.22, 0.34, -0.16);
    seat.add(cushion, back, headRest, bolsterL, bolsterR);
    chassis.add(seat);
  };
  addSeat(DRIVER_X);
  addSeat(-0.34);

  // Dashboard cowl, driver binnacle, and co-driver pacenote/trip-computer pod
  const dashBody = new THREE.Mesh(new THREE.BoxGeometry(1.66, 0.32, 0.56), carbonMat);
  dashBody.position.set(0, 0.24, 0.58);
  const dashBrow = new THREE.Mesh(new THREE.BoxGeometry(0.52, 0.08, 0.26), carbonMat);
  dashBrow.position.set(DRIVER_X, 0.43, 0.5);
  const codriverPod = new THREE.Mesh(new THREE.BoxGeometry(0.32, 0.14, 0.14), trimMat);
  codriverPod.position.set(-0.34, 0.44, 0.52);
  const codriverScreen = new THREE.Mesh(
    new THREE.PlaneGeometry(0.24, 0.09),
    new THREE.MeshBasicMaterial({ color: '#0ea5e9' })
  );
  codriverScreen.position.set(-0.34, 0.44, 0.448);
  codriverScreen.rotation.y = Math.PI;
  chassis.add(dashBody, dashBrow, codriverPod, codriverScreen);

  // Center tunnel with tall hydraulic handbrake & sequential shifter
  const tunnel = new THREE.Mesh(new THREE.BoxGeometry(0.22, 0.22, 1.15), carbonMat);
  tunnel.position.set(-0.02, 0.04, 0.12);
  const shifterStick = new THREE.Mesh(new THREE.CylinderGeometry(0.012, 0.012, 0.32, 8), cageMat);
  shifterStick.position.set(0.02, 0.28, 0.26);
  const shifterKnob = new THREE.Mesh(new THREE.SphereGeometry(0.028, 10, 8), seatAccentMat);
  shifterKnob.position.set(0.02, 0.45, 0.26);
  const handbrakeStick = new THREE.Mesh(new THREE.CylinderGeometry(0.012, 0.014, 0.42, 8), trimMat);
  handbrakeStick.position.set(-0.08, 0.34, 0.14);
  handbrakeStick.rotation.x = -0.25;
  const handbrakeGrip = new THREE.Mesh(new THREE.CylinderGeometry(0.02, 0.02, 0.13, 8), liveryGoldMat);
  handbrakeGrip.position.set(-0.08, 0.52, 0.09);
  handbrakeGrip.rotation.x = -0.25;
  chassis.add(tunnel, shifterStick, shifterKnob, handbrakeStick, handbrakeGrip);

  // Interior rear-view mirror
  const mirrorStem = new THREE.Mesh(new THREE.BoxGeometry(0.025, 0.09, 0.025), trimMat);
  mirrorStem.position.set(0, 0.96, 0.34);
  const mirrorCase = new THREE.Mesh(new THREE.BoxGeometry(0.3, 0.07, 0.04), carbonMat);
  mirrorCase.position.set(0, 0.9, 0.35);
  chassis.add(mirrorStem, mirrorCase);

  // Integrated 8-LED shift light strip aligned in front of driver
  const shiftLeds: THREE.Mesh[] = [];
  const ledGeo = new THREE.BoxGeometry(0.032, 0.016, 0.014);
  for (let i = 0; i < 8; i++) {
    const ledMat = new THREE.MeshBasicMaterial({ color: '#1e293b' });
    const led = new THREE.Mesh(ledGeo, ledMat);
    led.position.set(DRIVER_X + (i - 3.5) * 0.044, 0.42, 0.37);
    chassis.add(led);
    shiftLeds.push(led);
  }

  // Tilted rally steering wheel aligned with LHD driver
  const wheelTilt = new THREE.Group();
  wheelTilt.position.set(DRIVER_X, 0.33, 0.31);
  wheelTilt.rotation.x = -0.3;
  chassis.add(wheelTilt);

  const steeringWheel = new THREE.Group();
  wheelTilt.add(steeringWheel);

  const rim = new THREE.Mesh(new THREE.TorusGeometry(0.165, 0.02, 12, 36), carbonMat);
  const marker = new THREE.Mesh(
    new THREE.TorusGeometry(0.165, 0.023, 10, 8, 0.24),
    liveryGoldMat
  );
  marker.rotation.z = Math.PI * 0.5 - 0.12;
  const hub = new THREE.Mesh(new THREE.CylinderGeometry(0.052, 0.056, 0.04, 16), carbonMat);
  hub.rotation.x = Math.PI * 0.5;
  const spokeGeoL = new THREE.BoxGeometry(0.115, 0.032, 0.02);
  const spokeL = new THREE.Mesh(spokeGeoL, trimMat);
  spokeL.position.set(-0.088, 0, 0);
  const spokeR = new THREE.Mesh(spokeGeoL, trimMat);
  spokeR.position.set(0.088, 0, 0);
  const spokeB = new THREE.Mesh(new THREE.BoxGeometry(0.034, 0.12, 0.02), trimMat);
  spokeB.position.set(0, -0.09, 0);
  steeringWheel.add(rim, marker, hub, spokeL, spokeR, spokeB);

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

  let wheelSpinRad = 0;
  const updateWheels = (steerAngle: number, forwardSpeedMs: number, dt: number) => {
    // Positive steer (+right) rotates front knuckles negatively around +Y
    const knuckleYaw = -steerAngle * 0.46;
    flKnuckle.rotation.y = knuckleYaw;
    frKnuckle.rotation.y = knuckleYaw;
    wheelSpinRad += (forwardSpeedMs / 0.34) * dt;
    flWheel.rotation.x = wheelSpinRad;
    frWheel.rotation.x = wheelSpinRad;
    rlWheel.rotation.x = wheelSpinRad;
    rrWheel.rotation.x = wheelSpinRad;
  };

  const updateBrakeLights = (braking: boolean) => {
    tailLightMat.emissive.set(braking ? '#ff1f1f' : '#991b1b');
    tailLightMat.emissiveIntensity = braking ? 2.1 : 0.6;
  };

  // Optional seated 3D Driver teammate visible when playing as Co-Driver in passenger seat
  if (showDriverAvatar) {
    const drv = new THREE.Group();
    drv.position.set(DRIVER_X, 0.14, -0.2);

    const torso = new THREE.Mesh(new THREE.BoxGeometry(0.36, 0.44, 0.2), paintBlueMat);
    torso.position.set(0, 0.31, -0.04);
    torso.rotation.x = 0.16;

    const chestStripe = new THREE.Mesh(new THREE.BoxGeometry(0.37, 0.08, 0.21), liveryGoldMat);
    chestStripe.position.set(0, 0.36, -0.03);
    chestStripe.rotation.x = 0.16;

    const thighGeo = new THREE.BoxGeometry(0.13, 0.11, 0.42);
    const thighL = new THREE.Mesh(thighGeo, paintBlueMat);
    thighL.position.set(0.09, 0.06, 0.2);
    const thighR = new THREE.Mesh(thighGeo, paintBlueMat);
    thighR.position.set(-0.09, 0.06, 0.2);

    const armGeo = new THREE.CylinderGeometry(0.048, 0.042, 0.46, 8);
    const armL = new THREE.Mesh(armGeo, paintBlueMat);
    armL.position.set(0.19, 0.32, 0.24);
    armL.rotation.set(Math.PI * 0.44, 0, -0.22);
    const armR = new THREE.Mesh(armGeo, paintBlueMat);
    armR.position.set(-0.19, 0.32, 0.24);
    armR.rotation.set(Math.PI * 0.44, 0, 0.22);

    const gloveGeo = new THREE.SphereGeometry(0.045, 8, 8);
    const gloveL = new THREE.Mesh(gloveGeo, carbonMat);
    gloveL.position.set(0.14, 0.22, 0.46);
    const gloveR = new THREE.Mesh(gloveGeo, carbonMat);
    gloveR.position.set(-0.14, 0.22, 0.46);

    const helmetMat = new THREE.MeshStandardMaterial({
      color: '#f8fafc',
      roughness: 0.24,
      metalness: 0.3,
    });
    const visorMat = new THREE.MeshStandardMaterial({
      color: '#0f172a',
      roughness: 0.12,
      metalness: 0.9,
    });
    const helmet = new THREE.Mesh(new THREE.SphereGeometry(0.135, 14, 10), helmetMat);
    helmet.position.set(0, 0.63, -0.02);
    const visor = new THREE.Mesh(new THREE.BoxGeometry(0.19, 0.075, 0.1), visorMat);
    visor.position.set(0, 0.64, 0.085);

    drv.add(torso, chestStripe, thighL, thighR, armL, armR, gloveL, gloveR, helmet, visor);
    chassis.add(drv);
  }

  return {
    root,
    chassis,
    headMount,
    codriverHeadMount,
    steeringWheel,
    shiftLeds,
    updateShiftLights,
    updateWheels,
    updateBrakeLights,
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
