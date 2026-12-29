import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import QRCode from 'qrcode';
import * as THREE from 'three';
import { PeerSession, type PeerSessionStatus } from '../lib/webrtc.ts';
import { SpatialSensorManager } from '../lib/spatialSensors.ts';
import {
  DEFAULT_SMOOTHING,
  MAX_SMOOTHING,
  MIN_SMOOTHING,
  SMOOTHING_PRESETS,
  clampSmoothing,
  computeSmoothingAlpha,
  type MpChatMessage,
  type MpLobbyState,
  type MpMapPin,
  type NetworkInfoResponse,
} from '../shared/protocol.ts';
import {
  EMBANKMENT_OUTER_OFFSET,
  TRACK_FRAME_COUNT,
  TRACK_HALF_WIDTH,
  buildRaceTrack,
} from './raceTrack.ts';

interface SupportMapViewProps {
  lobby: MpLobbyState;
  selfPlayerId: string | null;
  pins: MpMapPin[];
  onAddPin: (position: [number, number, number]) => void;
  onRemovePin: (pinId: string) => void;
  onClearPins: () => void;
  onSendChat: (text: string) => void;
  onLeaveLobby: () => void;
  onReturnToLobby: () => void;
}

function generatePairRoom(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let out = '';
  for (let i = 0; i < 6; i++) out += chars[Math.floor(Math.random() * chars.length)];
  return out;
}

function makeTextSprite(label: string, bg: string, fg: string, scale = 1): THREE.Sprite {
  const canvas = document.createElement('canvas');
  canvas.width = 160;
  canvas.height = 64;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.fillStyle = bg;
    ctx.beginPath();
    ctx.roundRect(6, 6, 148, 52, 16);
    ctx.fill();
    ctx.strokeStyle = 'rgba(255,255,255,0.45)';
    ctx.lineWidth = 4;
    ctx.stroke();
    ctx.fillStyle = fg;
    ctx.font = 'bold 28px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(label, 80, 34);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  const mat = new THREE.SpriteMaterial({ map: tex, depthTest: false });
  const sprite = new THREE.Sprite(mat);
  sprite.scale.set(2.1 * scale, 0.84 * scale, 1);
  return sprite;
}

/**
 * Hardcore Orienteering Co-Driver / Support 3D Topographic Map (3.B):
 * - Strictly NO live car position and NO progress percentage!
 * - Rotatable in 3D via direct phone gyro, desktop QR phone-gyro remote, or touch/mouse drag.
 * - Tap/click anywhere on the stage miniature to pin numbered breadcrumb markers (#1, #2, ...)
 *   so the co-driver tracks where the car has been manually.
 */
export function SupportMapView({
  lobby,
  selfPlayerId,
  pins,
  onAddPin,
  onRemovePin,
  onClearPins,
  onSendChat,
  onLeaveLobby,
  onReturnToLobby,
}: SupportMapViewProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const pinsRef = useRef(pins);
  pinsRef.current = pins;
  const onAddPinRef = useRef(onAddPin);
  onAddPinRef.current = onAddPin;
  const onRemovePinRef = useRef(onRemovePin);
  onRemovePinRef.current = onRemovePin;

  const sensorRef = useRef<SpatialSensorManager | null>(null);
  const sessionRef = useRef<PeerSession | null>(null);
  const [pairRoomId] = useState(generatePairRoom);
  const [networkInfo, setNetworkInfo] = useState<NetworkInfoResponse | null>(null);
  const [hostAddress, setHostAddress] = useState(() => window.location.hostname);
  const [qrDataUrl, setQrDataUrl] = useState('');
  const [qrOpen, setQrOpen] = useState(false);

  const [gyroEnabled, setGyroEnabled] = useState(false);
  const [smoothOpen, setSmoothOpen] = useState(false);
  const [smoothing, setSmoothing] = useState<number>(DEFAULT_SMOOTHING);
  const smoothingRef = useRef<number>(DEFAULT_SMOOTHING);
  const [chatOpen, setChatOpen] = useState(false);
  const [chatDraft, setChatDraft] = useState('');
  const [rtcStatus, setRtcStatus] = useState<PeerSessionStatus | null>(null);

  // Orientation & camera orbit refs (mutated inside animation loop)
  const targetOrbitRef = useRef({ yaw: 0.4, pitch: 0.72, zoom: 1.0 });
  const currentOrbitRef = useRef({ yaw: 0.4, pitch: 0.72, zoom: 1.0 });
  const calibQuatRef = useRef<THREE.Quaternion | null>(null);
  const latestGyroQuatRef = useRef<THREE.Quaternion | null>(null);
  const remoteGyroActiveRef = useRef(false);
  const localGyroActiveRef = useRef(false);

  const selfPlayer = lobby.players.find((p) => p.id === selfPlayerId) ?? null;
  const isHost = lobby.hostPlayerId === selfPlayerId;
  const myCarIndex = selfPlayer?.carIndex ?? null;
  const driverMate =
    myCarIndex !== null
      ? lobby.players.find((p) => p.carIndex === myCarIndex && p.role === 'driver') ?? null
      : null;

  useEffect(() => {
    let active = true;
    fetch('/api/network-info')
      .then((res) => (res.ok ? (res.json() as Promise<NetworkInfoResponse>) : null))
      .then((data) => {
        if (!active || !data) return;
        setNetworkInfo(data);
        const cur = window.location.hostname;
        if ((cur === 'localhost' || cur === '127.0.0.1') && data.interfaces.length > 0) {
          setHostAddress(data.interfaces[0].address);
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  const pairUrl = useMemo(() => {
    const protocol = window.location.protocol === 'http:' ? 'http:' : 'https:';
    const cleanHost = hostAddress.trim() || window.location.hostname;
    const portSuffix = window.location.port ? `:${window.location.port}` : '';
    return `${protocol}//${cleanHost}${portSuffix}/race?role=map-gyro&room=${pairRoomId}`;
  }, [hostAddress, pairRoomId]);

  useEffect(() => {
    let cancelled = false;
    QRCode.toDataURL(pairUrl, {
      width: 210,
      margin: 1,
      color: { dark: '#0b1120', light: '#ffffff' },
    })
      .then((url) => {
        if (!cancelled) setQrDataUrl(url);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [pairUrl]);

  // PeerSession for optional desktop QR phone-gyro pairing
  useEffect(() => {
    const session = new PeerSession(pairRoomId, 'host', {
      onStatus: (s) => setRtcStatus(s),
      onPose: (packet) => {
        if (!packet.quaternion) return;
        const q = new THREE.Quaternion(
          packet.quaternion[0],
          packet.quaternion[1],
          packet.quaternion[2],
          packet.quaternion[3]
        );
        if (!calibQuatRef.current) calibQuatRef.current = q.clone();
        latestGyroQuatRef.current = q;
        remoteGyroActiveRef.current = true;
      },
      onControl: (packet) => {
        if (packet.type === 'set-smoothing') {
          const clamped = clampSmoothing(packet.smoothing);
          smoothingRef.current = clamped;
          setSmoothing(clamped);
        } else if (packet.type === 'recenter') {
          if (latestGyroQuatRef.current) {
            calibQuatRef.current = latestGyroQuatRef.current.clone();
          }
          targetOrbitRef.current = { yaw: 0, pitch: 0.72, zoom: targetOrbitRef.current.zoom };
        }
      },
    });
    sessionRef.current = session;
    return () => {
      session.dispose();
      sessionRef.current = null;
    };
  }, [pairRoomId]);

  // Local mobile gyroscope sensor
  useEffect(() => {
    const mgr = new SpatialSensorManager();
    sensorRef.current = mgr;
    void mgr.probeCapabilities();
    return () => {
      mgr.stop();
      sensorRef.current = null;
    };
  }, []);

  const toggleLocalGyro = useCallback(async () => {
    const mgr = sensorRef.current;
    if (!mgr) return;
    if (gyroEnabled) {
      mgr.stop();
      localGyroActiveRef.current = false;
      setGyroEnabled(false);
      return;
    }
    const ok = await mgr.start3DoF();
    if (!ok) return;
    calibQuatRef.current = null;
    localGyroActiveRef.current = true;
    setGyroEnabled(true);
  }, [gyroEnabled]);

  const handleRecenter = useCallback(() => {
    if (latestGyroQuatRef.current) {
      calibQuatRef.current = latestGyroQuatRef.current.clone();
    }
    targetOrbitRef.current = { yaw: 0, pitch: 0.72, zoom: 1.0 };
  }, []);

  const handleSmoothingChange = useCallback((val: number) => {
    const clamped = clampSmoothing(val);
    smoothingRef.current = clamped;
    setSmoothing(clamped);
    sessionRef.current?.sendControl({ type: 'set-smoothing', smoothing: clamped });
  }, []);

  // Build 3D Topographic Miniature Stage Map
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const track = buildRaceTrack(lobby.seed);
    const scene = new THREE.Scene();
    scene.background = new THREE.Color('#09111f');

    const w = Math.max(1, container.clientWidth);
    const h = Math.max(1, container.clientHeight);
    const camera = new THREE.PerspectiveCamera(45, w / h, 0.2, 160);

    const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setSize(w, h, false);
    renderer.domElement.className = 'support-map-canvas';
    container.innerHTML = '';
    container.appendChild(renderer.domElement);

    scene.add(new THREE.HemisphereLight('#e2e8f0', '#1e293b', 1.1));
    const sun = new THREE.DirectionalLight('#fff5e0', 1.6);
    sun.position.set(16, 28, 18);
    scene.add(sun);

    // Map scale: fit ~3 km stage cleanly onto a 22-unit tabletop tactical baseplate
    const MAP_SCALE = 0.0068;
    const ELEV_EXAG = 3.2;

    const mapPivot = new THREE.Group();
    scene.add(mapPivot);

    // Tactical compass baseplate
    const basePlate = new THREE.Mesh(
      new THREE.CylinderGeometry(12.2, 12.6, 0.45, 48),
      new THREE.MeshStandardMaterial({ color: '#111c30', roughness: 0.72, metalness: 0.3 })
    );
    basePlate.position.y = -0.75;
    mapPivot.add(basePlate);

    const grid = new THREE.GridHelper(22, 22, '#1e3a5f', '#172840');
    grid.position.y = -0.51;
    mapPivot.add(grid);

    const compassSpecs: Array<[string, number, number]> = [
      ['N', 0, -11.2],
      ['S', 0, 11.2],
      ['E', 11.2, 0],
      ['W', -11.2, 0],
    ];
    for (const [txt, x, z] of compassSpecs) {
      const sp = makeTextSprite(txt, 'rgba(15,23,42,0.85)', '#38bdf8', 0.55);
      sp.position.set(x, -0.1, z);
      mapPivot.add(sp);
    }

    // 3D Scaled Stage Ribbon (raycast target for tap-to-pin!)
    const n = TRACK_FRAME_COUNT;
    const roadVerts = new Float32Array((n + 1) * 2 * 3);
    const roadColors = new Float32Array((n + 1) * 2 * 3);
    const roadIndices: number[] = [];
    const lowColor = new THREE.Color('#38bdf8');
    const midColor = new THREE.Color('#fbbf24');
    const highColor = new THREE.Color('#f43f5e');
    const tmpCol = new THREE.Color();
    const elevSpan = Math.max(1, track.maxElevation - track.minElevation);

    const visualHalfW = Math.max(TRACK_HALF_WIDTH, EMBANKMENT_OUTER_OFFSET * 0.55) * MAP_SCALE * 3.8;
    for (let i = 0; i <= n; i++) {
      const f = track.frames[i % n];
      const yScaled = (f.position.y - track.minElevation) * MAP_SCALE * ELEV_EXAG - 0.15;
      const elevNorm = THREE.MathUtils.clamp((f.position.y - track.minElevation) / elevSpan, 0, 1);
      if (elevNorm < 0.5) tmpCol.copy(lowColor).lerp(midColor, elevNorm * 2);
      else tmpCol.copy(midColor).lerp(highColor, (elevNorm - 0.5) * 2);

      const lx = (f.position.x - f.right.x * 45) * MAP_SCALE;
      const lz = (f.position.z - f.right.z * 45) * MAP_SCALE;
      const rx = (f.position.x + f.right.x * 45) * MAP_SCALE;
      const rz = (f.position.z + f.right.z * 45) * MAP_SCALE;

      const bi = i * 6;
      roadVerts[bi] = lx;
      roadVerts[bi + 1] = yScaled;
      roadVerts[bi + 2] = lz;
      roadVerts[bi + 3] = rx;
      roadVerts[bi + 4] = yScaled;
      roadVerts[bi + 5] = rz;
      // Keep visualHalfW used cleanly
      void visualHalfW;

      roadColors[bi] = tmpCol.r;
      roadColors[bi + 1] = tmpCol.g;
      roadColors[bi + 2] = tmpCol.b;
      roadColors[bi + 3] = tmpCol.r;
      roadColors[bi + 4] = tmpCol.g;
      roadColors[bi + 5] = tmpCol.b;

      if (i < n) {
        const a = i * 2;
        const b = a + 1;
        const c = a + 2;
        const d = a + 3;
        roadIndices.push(a, c, b, b, c, d);
      }
    }

    const roadGeo = new THREE.BufferGeometry();
    roadGeo.setAttribute('position', new THREE.BufferAttribute(roadVerts, 3));
    roadGeo.setAttribute('color', new THREE.BufferAttribute(roadColors, 3));
    roadGeo.setIndex(roadIndices);
    roadGeo.computeVertexNormals();
    const roadMesh = new THREE.Mesh(
      roadGeo,
      new THREE.MeshStandardMaterial({
        vertexColors: true,
        roughness: 0.55,
        side: THREE.DoubleSide,
      })
    );
    mapPivot.add(roadMesh);

    // Elevation ridge walls connecting road down to the baseplate for crisp 3D relief reading
    const skirtVerts = new Float32Array((n + 1) * 2 * 3);
    const skirtIdx: number[] = [];
    for (let i = 0; i <= n; i++) {
      const f = track.frames[i % n];
      const px = f.position.x * MAP_SCALE;
      const pz = f.position.z * MAP_SCALE;
      const py = (f.position.y - track.minElevation) * MAP_SCALE * ELEV_EXAG - 0.16;
      const bi = i * 6;
      skirtVerts[bi] = px;
      skirtVerts[bi + 1] = py;
      skirtVerts[bi + 2] = pz;
      skirtVerts[bi + 3] = px;
      skirtVerts[bi + 4] = -0.5;
      skirtVerts[bi + 5] = pz;
      if (i < n) {
        const a = i * 2;
        skirtIdx.push(a, a + 2, a + 1, a + 1, a + 2, a + 3);
      }
    }
    const skirtGeo = new THREE.BufferGeometry();
    skirtGeo.setAttribute('position', new THREE.BufferAttribute(skirtVerts, 3));
    skirtGeo.setIndex(skirtIdx);
    mapPivot.add(
      new THREE.Mesh(
        skirtGeo,
        new THREE.MeshBasicMaterial({
          color: '#1e3a5f',
          transparent: true,
          opacity: 0.52,
          side: THREE.DoubleSide,
        })
      )
    );

    // Static START beacon & launch direction arrow (matches real world; NO live car!)
    const f0 = track.frames[0];
    const startY = (f0.position.y - track.minElevation) * MAP_SCALE * ELEV_EXAG - 0.15;
    const startPin = makeTextSprite('START', '#10b981', '#052e16', 0.72);
    startPin.position.set(f0.position.x * MAP_SCALE, startY + 0.9, f0.position.z * MAP_SCALE);
    mapPivot.add(startPin);

    const arrow = new THREE.ArrowHelper(
      new THREE.Vector3(f0.tangent.x, 0, f0.tangent.z).normalize(),
      new THREE.Vector3(f0.position.x * MAP_SCALE, startY + 0.25, f0.position.z * MAP_SCALE),
      1.6,
      0x10b981,
      0.55,
      0.35
    );
    mapPivot.add(arrow);

    // Static kilometer marker sprites matching driver's physical roadside KM signs
    const totalKm = Math.floor(track.length / 1000);
    for (let km = 1; km <= totalKm; km++) {
      const idx = Math.min(
        TRACK_FRAME_COUNT - 1,
        Math.floor(((km * 1000) / track.length) * TRACK_FRAME_COUNT)
      );
      const fk = track.frames[idx];
      const ky = (fk.position.y - track.minElevation) * MAP_SCALE * ELEV_EXAG - 0.15;
      const sp = makeTextSprite(`${km}KM`, 'rgba(15,23,42,0.88)', '#fef08a', 0.5);
      sp.position.set(fk.position.x * MAP_SCALE, ky + 0.65, fk.position.z * MAP_SCALE);
      mapPivot.add(sp);
    }

    // Dynamic pin group (re-synced when pins prop updates)
    const pinGroup = new THREE.Group();
    mapPivot.add(pinGroup);
    const pinMeshes = new Map<string, { group: THREE.Group; sphere: THREE.Mesh }>();
    let trailLine: THREE.Line | null = null;
    let lastPinSig = '';

    const rebuildPins = () => {
      const list = pinsRef.current;
      const sig = list.map((p) => p.id).join('|');
      if (sig === lastPinSig) return;
      lastPinSig = sig;

      for (const item of pinMeshes.values()) {
        pinGroup.remove(item.group);
        item.group.traverse((obj) => {
          if (obj instanceof THREE.Mesh) {
            obj.geometry.dispose();
            (obj.material as THREE.Material).dispose();
          } else if (obj instanceof THREE.Sprite) {
            obj.material.map?.dispose();
            obj.material.dispose();
          }
        });
      }
      pinMeshes.clear();

      if (trailLine) {
        pinGroup.remove(trailLine);
        trailLine.geometry.dispose();
        (trailLine.material as THREE.Material).dispose();
        trailLine = null;
      }

      const trailPts: THREE.Vector3[] = [];
      for (const p of list) {
        const grp = new THREE.Group();
        const px = p.position[0];
        const py = p.position[1];
        const pz = p.position[2];
        grp.position.set(px, py, pz);

        const stem = new THREE.Mesh(
          new THREE.CylinderGeometry(0.05, 0.05, 0.9, 6),
          new THREE.MeshBasicMaterial({ color: '#f43f5e' })
        );
        stem.position.y = 0.45;
        const sphere = new THREE.Mesh(
          new THREE.SphereGeometry(0.24, 12, 10),
          new THREE.MeshBasicMaterial({ color: '#fb7185' })
        );
        sphere.position.y = 0.95;
        sphere.userData = { pinId: p.id };
        const label = makeTextSprite(p.label, '#be123c', '#ffffff', 0.48);
        label.position.y = 1.5;

        grp.add(stem, sphere, label);
        pinGroup.add(grp);
        pinMeshes.set(p.id, { group: grp, sphere });
        trailPts.push(new THREE.Vector3(px, py + 0.35, pz));
      }

      if (trailPts.length >= 2) {
        const tGeo = new THREE.BufferGeometry().setFromPoints(trailPts);
        trailLine = new THREE.Line(
          tGeo,
          new THREE.LineBasicMaterial({ color: '#fb7185' })
        );
        pinGroup.add(trailLine);
      }
    };

    // Pointer orbit + short-tap raycast to add/remove breadcrumb pins
    const raycaster = new THREE.Raycaster();
    const ndc = new THREE.Vector2();
    let dragging = false;
    let movedPx = 0;
    let lastX = 0;
    let lastY = 0;

    const onPointerDown = (e: PointerEvent) => {
      dragging = true;
      movedPx = 0;
      lastX = e.clientX;
      lastY = e.clientY;
    };
    const onPointerMove = (e: PointerEvent) => {
      if (!dragging) return;
      const dx = e.clientX - lastX;
      const dy = e.clientY - lastY;
      lastX = e.clientX;
      lastY = e.clientY;
      movedPx += Math.hypot(dx, dy);
      targetOrbitRef.current.yaw += dx * 0.008;
      targetOrbitRef.current.pitch = THREE.MathUtils.clamp(
        targetOrbitRef.current.pitch + dy * 0.007,
        0.18,
        1.48
      );
    };
    const onPointerUp = (e: PointerEvent) => {
      if (!dragging) return;
      dragging = false;
      if (movedPx >= 7) return;

      const rect = renderer.domElement.getBoundingClientRect();
      ndc.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
      ndc.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
      raycaster.setFromCamera(ndc, camera);

      // First check if user tapped an existing pin to remove it
      const pinSpheres = Array.from(pinMeshes.values()).map((v) => v.sphere);
      const pinHits = raycaster.intersectObjects(pinSpheres, false);
      if (pinHits.length > 0) {
        const pinId = pinHits[0].object.userData?.pinId as string | undefined;
        if (pinId) {
          onRemovePinRef.current(pinId);
          return;
        }
      }

      // Otherwise raycast road/baseplate to drop a new numbered marker
      const hits = raycaster.intersectObjects([roadMesh, basePlate], false);
      if (hits.length > 0) {
        const localPt = mapPivot.worldToLocal(hits[0].point.clone());
        onAddPinRef.current([localPt.x, localPt.y, localPt.z]);
      }
    };
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      targetOrbitRef.current.zoom = THREE.MathUtils.clamp(
        targetOrbitRef.current.zoom * (e.deltaY > 0 ? 1.09 : 0.92),
        0.45,
        1.8
      );
    };

    renderer.domElement.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    renderer.domElement.addEventListener('wheel', onWheel, { passive: false });

    const onResize = () => {
      const cw = Math.max(1, container.clientWidth);
      const ch = Math.max(1, container.clientHeight);
      camera.aspect = cw / ch;
      camera.updateProjectionMatrix();
      renderer.setSize(cw, ch, false);
    };
    const ro = new ResizeObserver(onResize);
    ro.observe(container);

    let rafId = 0;
    let prevTime = performance.now();
    const relQuat = new THREE.Quaternion();
    const relEuler = new THREE.Euler(0, 0, 0, 'YXZ');

    const animate = (now: number) => {
      rafId = window.requestAnimationFrame(animate);
      const dt = Math.min((now - prevTime) / 1000, 0.08);
      prevTime = now;

      // Feed local mobile gyro when enabled
      if (localGyroActiveRef.current && sensorRef.current) {
        const sample = sensorRef.current.getLatestSample();
        if (sample.quaternion) {
          const q = new THREE.Quaternion(
            sample.quaternion[0],
            sample.quaternion[1],
            sample.quaternion[2],
            sample.quaternion[3]
          );
          if (!calibQuatRef.current) calibQuatRef.current = q.clone();
          latestGyroQuatRef.current = q;
        }
      }

      // Compute target rotation from gyro if active
      if (
        (localGyroActiveRef.current || remoteGyroActiveRef.current) &&
        latestGyroQuatRef.current &&
        calibQuatRef.current
      ) {
        relQuat.copy(calibQuatRef.current).invert().multiply(latestGyroQuatRef.current);
        relEuler.setFromQuaternion(relQuat, 'YXZ');
        targetOrbitRef.current.yaw = relEuler.y * 1.35;
        targetOrbitRef.current.pitch = THREE.MathUtils.clamp(0.72 - relEuler.x * 1.15, 0.16, 1.48);
      }

      const alpha =
        smoothingRef.current <= 0 ? 1 : computeSmoothingAlpha(smoothingRef.current, dt);
      currentOrbitRef.current.yaw += (targetOrbitRef.current.yaw - currentOrbitRef.current.yaw) * alpha;
      currentOrbitRef.current.pitch += (targetOrbitRef.current.pitch - currentOrbitRef.current.pitch) * alpha;
      currentOrbitRef.current.zoom += (targetOrbitRef.current.zoom - currentOrbitRef.current.zoom) * alpha;

      const dist = 25.5 * currentOrbitRef.current.zoom;
      const pitch = currentOrbitRef.current.pitch;
      const yaw = currentOrbitRef.current.yaw;
      camera.position.set(
        Math.sin(yaw) * Math.cos(pitch) * dist,
        Math.sin(pitch) * dist,
        Math.cos(yaw) * Math.cos(pitch) * dist
      );
      camera.lookAt(0, 0, 0);

      rebuildPins();
      renderer.render(scene, camera);
    };

    rafId = window.requestAnimationFrame(animate);

    return () => {
      window.cancelAnimationFrame(rafId);
      ro.disconnect();
      renderer.domElement.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      renderer.domElement.removeEventListener('wheel', onWheel);
      scene.traverse((obj) => {
        if (obj instanceof THREE.Mesh) {
          obj.geometry.dispose();
          if (Array.isArray(obj.material)) obj.material.forEach((m) => m.dispose());
          else obj.material.dispose();
        } else if (obj instanceof THREE.Sprite) {
          obj.material.map?.dispose();
          obj.material.dispose();
        }
      });
      renderer.dispose();
    };
  }, [lobby.seed]);

  const handleChatSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const text = chatDraft.trim();
    if (!text) return;
    onSendChat(text);
    setChatDraft('');
  };

  return (
    <div className="support-map-root">
      <div ref={containerRef} className="support-map-viewport" />

      <header className="race-topbar">
        <div className="race-top-left">
          <button type="button" className="race-chip-btn" onClick={onLeaveLobby}>
            ← Lobbies
          </button>
          <div className="race-lap-pill">
            <span>
              {myCarIndex !== null ? `CAR #${myCarIndex + 1} · CO-DRIVER` : 'SPECTATOR MAP'}
            </span>
            <strong>SEED: {lobby.seed}</strong>
            {driverMate && <span className="race-best-lap">DRV: {driverMate.nickname}</span>}
          </div>
        </div>

        <div className="race-top-right">
          <button
            type="button"
            className={`race-chip-btn ${gyroEnabled ? 'active-gyro' : ''}`}
            onClick={() => void toggleLocalGyro()}
          >
            {gyroEnabled ? 'Gyro Map ON' : 'Gyro Map'}
          </button>
          <button type="button" className="race-chip-btn" onClick={handleRecenter}>
            Recenter
          </button>
          <button
            type="button"
            className={`race-chip-btn ${smoothOpen ? 'open' : ''}`}
            onClick={() => {
              setSmoothOpen((v) => !v);
              setQrOpen(false);
            }}
          >
            {smoothing === 0 ? 'Smooth Off ▾' : `Smooth ${smoothing}% ▾`}
          </button>
          <button
            type="button"
            className={`race-chip-btn ${rtcStatus?.dataReady ? 'active-peer' : ''}`}
            onClick={() => {
              setQrOpen((v) => !v);
              setSmoothOpen(false);
            }}
          >
            {rtcStatus?.dataReady ? 'Gyro Paired ●' : 'Pair Phone Gyro'}
          </button>
          <button
            type="button"
            className={`race-chip-btn ${chatOpen ? 'open' : ''}`}
            onClick={() => setChatOpen((v) => !v)}
          >
            Chat ({lobby.chat.length})
          </button>
          {isHost && (
            <button type="button" className="race-chip-btn" onClick={onReturnToLobby}>
              Back to Lobby
            </button>
          )}
        </div>
      </header>

      {/* Smooth Popover */}
      {smoothOpen && (
        <>
          <div className="nav-popover-backdrop" onClick={() => setSmoothOpen(false)} />
          <div className="nav-popover-card race-smooth-popover">
            <div className="nav-popover-header">
              <span>Map Gyro Smoother · {smoothing === 0 ? 'Off' : `${smoothing}%`}</span>
              <button type="button" className="nav-pop-close" onClick={() => setSmoothOpen(false)}>
                ✕
              </button>
            </div>
            <div className="smoother-presets">
              {SMOOTHING_PRESETS.map((p) => (
                <button
                  key={p}
                  type="button"
                  className={`preset-btn ${smoothing === p ? 'active' : ''}`}
                  onClick={() => handleSmoothingChange(p)}
                >
                  {p === 0 ? 'Off' : `${p}%`}
                </button>
              ))}
            </div>
            <input
              type="range"
              className="lens-range"
              min={MIN_SMOOTHING}
              max={MAX_SMOOTHING}
              step={1}
              value={smoothing}
              onChange={(e) => handleSmoothingChange(Number(e.target.value))}
            />
          </div>
        </>
      )}

      {/* QR Phone Gyro Drawer */}
      {qrOpen && (
        <>
          <div className="host-sheet-backdrop" onClick={() => setQrOpen(false)} />
          <aside className="pairing-panel race-qr-drawer">
            <div className="panel-title-row">
              <h3>Pair Map Gyro Phone</h3>
              <button type="button" className="nav-pop-close" onClick={() => setQrOpen(false)}>
                ✕
              </button>
            </div>
            {qrDataUrl && (
              <div className="qr-box">
                <img src={qrDataUrl} alt="QR code to pair phone gyro to 3D map" />
              </div>
            )}
            {(networkInfo?.interfaces?.length ?? 0) > 0 && (
              <label className="field-label">
                Network Interface
                <select
                  className="ui-input"
                  value={hostAddress}
                  onChange={(e) => setHostAddress(e.target.value)}
                >
                  {networkInfo?.interfaces.map((iface) => (
                    <option key={iface.address} value={iface.address}>
                      [{iface.category.toUpperCase()}] {iface.address} ({iface.name})
                    </option>
                  ))}
                </select>
              </label>
            )}
            <a className="ui-btn full" href={pairUrl} target="_blank" rel="noreferrer">
              Open Local Gyro Remote
            </a>
            <p className="hint-text">
              Scan to rotate this 3D rally map with your phone&apos;s gyroscope. No live car marker
              is shown — drop pins manually as your driver calls out landmarks!
            </p>
          </aside>
        </>
      )}

      {/* Bottom Pin Controls */}
      <footer className="support-bottom-bar">
        <div className="support-legend">
          <span className="pill info">NO LIVE GPS</span>
          <span>Tap map to drop pin · Tap pin to delete · Drag to orbit</span>
        </div>
        <div className="support-pin-actions">
          <span className="support-pin-count">Pins: {pins.length}</span>
          <button
            type="button"
            className="race-chip-btn"
            disabled={pins.length === 0}
            onClick={() => {
              const last = pins[pins.length - 1];
              if (last) onRemovePin(last.id);
            }}
          >
            Undo Pin
          </button>
          <button
            type="button"
            className="race-chip-btn"
            disabled={pins.length === 0}
            onClick={onClearPins}
          >
            Clear Pins
          </button>
          <button
            type="button"
            className="race-chip-btn"
            onClick={() => {
              targetOrbitRef.current.zoom = Math.max(0.45, targetOrbitRef.current.zoom * 0.82);
            }}
          >
            +
          </button>
          <button
            type="button"
            className="race-chip-btn"
            onClick={() => {
              targetOrbitRef.current.zoom = Math.min(1.8, targetOrbitRef.current.zoom * 1.2);
            }}
          >
            −
          </button>
        </div>
      </footer>

      {/* Crew Chat Drawer */}
      {chatOpen && (
        <aside className="mp-floating-chat">
          <div className="nav-popover-header">
            <span>Lobby Chat</span>
            <button type="button" className="nav-pop-close" onClick={() => setChatOpen(false)}>
              ✕
            </button>
          </div>
          <div className="mp-chat-log">
            {lobby.chat.map((m: MpChatMessage) => (
              <div key={m.id} className={`mp-chat-line ${m.system ? 'system' : ''}`}>
                <strong>{m.nickname}:</strong> <span>{m.text}</span>
              </div>
            ))}
          </div>
          <form className="mp-chat-form" onSubmit={handleChatSubmit}>
            <input
              type="text"
              className="ui-input"
              value={chatDraft}
              maxLength={200}
              placeholder="Send message…"
              onChange={(e) => setChatDraft(e.target.value)}
            />
            <button type="submit" className="ui-btn primary">
              Send
            </button>
          </form>
        </aside>
      )}
    </div>
  );
}
