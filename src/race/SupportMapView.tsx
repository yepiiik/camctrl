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
  type MpCarPose,
  type MpChatMessage,
  type MpLobbyState,
  type MpMapPin,
  type NetworkInfoResponse,
} from '../shared/protocol.ts';
import { buildPovCarRig, buildRaceEnvironment } from './raceScene.ts';
import {
  TRACK_FRAME_COUNT,
  buildRaceTrack,
  type RaceTrackData,
} from './raceTrack.ts';

interface SupportMapViewProps {
  lobby: MpLobbyState;
  selfPlayerId: string | null;
  carPoses: MpCarPose[];
  pins: MpMapPin[];
  onAddPin: (position: [number, number, number]) => void;
  onRemovePin: (pinId: string) => void;
  onClearPins: () => void;
  onSendChat: (text: string) => void;
  onLeaveLobby: () => void;
  onReturnToLobby: () => void;
}

const PAPER_SIZE = 0.3;
const PAPER_HALF = PAPER_SIZE * 0.5;
const PIN_CLAMP = PAPER_HALF - 0.008;

function generatePairRoom(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let out = '';
  for (let i = 0; i < 6; i++) out += chars[Math.floor(Math.random() * chars.length)];
  return out;
}

function makePinLabelSprite(label: string): THREE.Sprite {
  const canvas = document.createElement('canvas');
  canvas.width = 96;
  canvas.height = 48;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.fillStyle = '#be123c';
    ctx.beginPath();
    ctx.roundRect(6, 4, 84, 40, 12);
    ctx.fill();
    ctx.strokeStyle = 'rgba(255,255,255,0.75)';
    ctx.lineWidth = 3;
    ctx.stroke();
    ctx.fillStyle = '#ffffff';
    ctx.font = 'bold 26px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(label, 48, 25);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  const mat = new THREE.SpriteMaterial({ map: tex, depthTest: false });
  const sprite = new THREE.Sprite(mat);
  sprite.scale.set(0.036, 0.018, 1);
  return sprite;
}

/**
 * Generates a crisp 1024x1024 flat topographic rally stage sheet for the physical clipboard.
 * Strictly NO live car position dot!
 */
function createClipboardPaperTexture(track: RaceTrackData): THREE.CanvasTexture {
  const size = 1024;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    const empty = new THREE.CanvasTexture(canvas);
    empty.colorSpace = THREE.SRGBColorSpace;
    return empty;
  }

  // Cream rally route-book paper background
  ctx.fillStyle = '#f2ebd9';
  ctx.fillRect(0, 0, size, size);

  // Subtle paper vignette
  const vig = ctx.createRadialGradient(512, 512, 260, 512, 512, 680);
  vig.addColorStop(0, 'rgba(255,255,255,0.18)');
  vig.addColorStop(1, 'rgba(120,98,66,0.18)');
  ctx.fillStyle = vig;
  ctx.fillRect(0, 0, size, size);

  // Compute bounding box to center the stage cleanly inside margins
  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (const f of track.frames) {
    if (f.position.x < minX) minX = f.position.x;
    if (f.position.x > maxX) maxX = f.position.x;
    if (f.position.z < minZ) minZ = f.position.z;
    if (f.position.z > maxZ) maxZ = f.position.z;
  }
  const spanX = Math.max(1, maxX - minX);
  const spanZ = Math.max(1, maxZ - minZ);
  const pad = 116;
  const scale = (size - pad * 2) / Math.max(spanX, spanZ);
  const cx = (minX + maxX) * 0.5;
  const cz = (minZ + maxZ) * 0.5;
  const toCanvas = (x: number, z: number): [number, number] => [
    size * 0.5 + (x - cx) * scale,
    size * 0.5 + (z - cz) * scale,
  ];

  // Faint topographic grid lines
  ctx.strokeStyle = 'rgba(71, 85, 105, 0.16)';
  ctx.lineWidth = 2;
  for (let g = 96; g < size; g += 96) {
    ctx.beginPath();
    ctx.moveTo(g, 76);
    ctx.lineTo(g, size - 48);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(40, g);
    ctx.lineTo(size - 40, g);
    ctx.stroke();
  }

  // Stylized terrain contour rings under the road
  ctx.strokeStyle = 'rgba(138, 114, 78, 0.22)';
  ctx.lineWidth = 2;
  for (let r = 120; r <= 390; r += 65) {
    ctx.beginPath();
    ctx.ellipse(512, 512, r * 1.05, r * 0.92, 0.2, 0, Math.PI * 2);
    ctx.stroke();
  }

  // Outer frame border
  ctx.strokeStyle = '#334155';
  ctx.lineWidth = 5;
  ctx.strokeRect(22, 22, size - 44, size - 44);

  // Header band: Seed, total distance, elevation legend
  ctx.fillStyle = '#0f172a';
  ctx.fillRect(22, 22, size - 44, 66);
  ctx.fillStyle = '#facc15';
  ctx.font = 'bold 30px system-ui, sans-serif';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillText(`STAGE · ${track.seed}`, 44, 56);
  ctx.fillStyle = '#f8fafc';
  ctx.textAlign = 'right';
  ctx.font = 'bold 26px ui-monospace, monospace';
  ctx.fillText(`${(track.length / 1000).toFixed(1)} KM`, size - 44, 56);

  // Compass rose (top-right inside frame)
  ctx.save();
  ctx.translate(size - 78, 146);
  ctx.fillStyle = 'rgba(15, 23, 42, 0.85)';
  ctx.beginPath();
  ctx.arc(0, 0, 32, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = '#f43f5e';
  ctx.beginPath();
  ctx.moveTo(0, -24);
  ctx.lineTo(9, 4);
  ctx.lineTo(-9, 4);
  ctx.closePath();
  ctx.fill();
  ctx.fillStyle = '#f8fafc';
  ctx.font = 'bold 18px system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText('N', 0, 21);
  ctx.restore();

  // Dark outline of the closed stage road
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.strokeStyle = '#1e293b';
  ctx.lineWidth = 22;
  ctx.beginPath();
  for (let i = 0; i <= TRACK_FRAME_COUNT; i += 2) {
    const f = track.frames[i % TRACK_FRAME_COUNT];
    const [px, py] = toCanvas(f.position.x, f.position.z);
    if (i === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  }
  ctx.closePath();
  ctx.stroke();

  // Elevation-colored road segments (teal low -> amber mid -> crimson high)
  const elevSpan = Math.max(1, track.maxElevation - track.minElevation);
  const cLow = new THREE.Color('#0d9488');
  const cMid = new THREE.Color('#eab308');
  const cHigh = new THREE.Color('#dc2626');
  const tmp = new THREE.Color();
  ctx.lineWidth = 13;
  for (let i = 0; i < TRACK_FRAME_COUNT; i += 2) {
    const f0 = track.frames[i];
    const f1 = track.frames[(i + 2) % TRACK_FRAME_COUNT];
    const norm = THREE.MathUtils.clamp((f0.position.y - track.minElevation) / elevSpan, 0, 1);
    if (norm < 0.5) tmp.copy(cLow).lerp(cMid, norm * 2);
    else tmp.copy(cMid).lerp(cHigh, (norm - 0.5) * 2);
    const [x0, y0] = toCanvas(f0.position.x, f0.position.z);
    const [x1, y1] = toCanvas(f1.position.x, f1.position.z);
    ctx.strokeStyle = `#${tmp.getHexString()}`;
    ctx.beginPath();
    ctx.moveTo(x0, y0);
    ctx.lineTo(x1, y1);
    ctx.stroke();
  }

  // Subtle sharp-bend caution ticks
  ctx.strokeStyle = '#7f1d1d';
  ctx.lineWidth = 4;
  for (let i = 0; i < TRACK_FRAME_COUNT; i += 10) {
    const f = track.frames[i];
    if (Math.abs(f.curvature) < 0.025) continue;
    const outerSign = f.curvature > 0 ? -1 : 1;
    const [bx, by] = toCanvas(f.position.x, f.position.z);
    const [tx, ty] = toCanvas(
      f.position.x + f.right.x * outerSign * 70,
      f.position.z + f.right.z * outerSign * 70
    );
    ctx.beginPath();
    ctx.moveTo(bx, by);
    ctx.lineTo(tx, ty);
    ctx.stroke();
  }

  // Static KM markers matching roadside signs
  const totalKm = Math.floor(track.length / 1000);
  for (let km = 1; km <= totalKm; km++) {
    const idx = Math.min(
      TRACK_FRAME_COUNT - 1,
      Math.floor(((km * 1000) / track.length) * TRACK_FRAME_COUNT)
    );
    const fk = track.frames[idx];
    const [kx, ky] = toCanvas(fk.position.x, fk.position.z);
    ctx.fillStyle = '#0f172a';
    ctx.beginPath();
    ctx.roundRect(kx - 28, ky - 14, 56, 28, 7);
    ctx.fill();
    ctx.strokeStyle = '#facc15';
    ctx.lineWidth = 2.5;
    ctx.stroke();
    ctx.fillStyle = '#fef08a';
    ctx.font = 'bold 17px ui-monospace, monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(`${km}K`, kx, ky + 1);
  }

  // Static START badge + launch arrow
  const fStart = track.frames[0];
  const [sx, sy] = toCanvas(fStart.position.x, fStart.position.z);
  const [ax, ay] = toCanvas(
    fStart.position.x + fStart.tangent.x * 180,
    fStart.position.z + fStart.tangent.z * 180
  );
  ctx.strokeStyle = '#10b981';
  ctx.lineWidth = 8;
  ctx.beginPath();
  ctx.moveTo(sx, sy);
  ctx.lineTo(ax, ay);
  ctx.stroke();

  ctx.fillStyle = '#059669';
  ctx.beginPath();
  ctx.roundRect(sx - 44, sy - 18, 88, 36, 9);
  ctx.fill();
  ctx.strokeStyle = '#ecfdf5';
  ctx.lineWidth = 3;
  ctx.stroke();
  ctx.fillStyle = '#ffffff';
  ctx.font = 'bold 20px system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('START', sx, sy + 1);

  // Elevation legend footer
  ctx.fillStyle = 'rgba(15, 23, 42, 0.85)';
  ctx.font = 'bold 20px system-ui, sans-serif';
  ctx.textAlign = 'left';
  ctx.fillText('ELEV:', 42, size - 48);
  const legGrad = ctx.createLinearGradient(115, 0, 295, 0);
  legGrad.addColorStop(0, '#0d9488');
  legGrad.addColorStop(0.5, '#eab308');
  legGrad.addColorStop(1, '#dc2626');
  ctx.fillStyle = legGrad;
  ctx.fillRect(115, size - 57, 180, 18);
  ctx.fillStyle = '#334155';
  ctx.textAlign = 'right';
  ctx.font = 'bold 18px system-ui, sans-serif';
  ctx.fillText('NO LIVE GPS · TAP PAPER TO PIN', size - 42, size - 48);

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 8;
  return tex;
}

function computeStartGridPose(track: RaceTrackData, slotIndex: number) {
  const f0 = track.frames[0];
  if (slotIndex === 0) {
    return {
      x: f0.position.x,
      y: f0.position.y + 0.53,
      z: f0.position.z,
      yaw: Math.atan2(f0.tangent.x, f0.tangent.z),
      pitch: -Math.atan(f0.grade),
    };
  }
  const backMeters = slotIndex * 7.5;
  const frameSpacing = track.length / track.frames.length;
  const backFrames = Math.round(backMeters / Math.max(frameSpacing, 0.5));
  const idx =
    (track.frames.length - (backFrames % track.frames.length)) % track.frames.length;
  const f = track.frames[idx];
  const latOffset = slotIndex % 2 === 0 ? -2.4 : 2.4;
  return {
    x: f.position.x + f.right.x * latOffset,
    y: f.position.y + 0.53,
    z: f.position.z + f.right.z * latOffset,
    yaw: Math.atan2(f.tangent.x, f.tangent.z),
    pitch: -Math.atan(f.grade),
  };
}

/**
 * In-Cockpit Co-Driver Passenger View (1.A + 2.B):
 * - Seated in the right-hand passenger bucket seat of the live moving WRC rally car next to
 *   the Driver teammate (seeing the live 3D rally stage rush by through the windshield!).
 * - Holds a physical flat rally clipboard with gloved hands & 3D numbered push-pins (NO live GPS!).
 * - Gyroscope tilts/rotates the clipboard; Raise/Lower Map lifts it close for reading/pinning;
 *   dragging the windshield glances around the cockpit (at the Driver, road, side window).
 */
export function SupportMapView({
  lobby,
  selfPlayerId,
  carPoses,
  pins,
  onAddPin,
  onRemovePin,
  onClearPins,
  onSendChat,
  onLeaveLobby,
  onReturnToLobby,
}: SupportMapViewProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const carPosesRef = useRef(carPoses);
  carPosesRef.current = carPoses;
  const posesUpdatedAtRef = useRef(performance.now());
  useEffect(() => {
    posesUpdatedAtRef.current = performance.now();
  }, [carPoses]);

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

  const [mapRaised, setMapRaised] = useState(false);
  const mapRaisedRef = useRef(false);
  mapRaisedRef.current = mapRaised;
  const paperSpinRef = useRef(0);

  const [gyroEnabled, setGyroEnabled] = useState(false);
  const [smoothOpen, setSmoothOpen] = useState(false);
  const [smoothing, setSmoothing] = useState<number>(DEFAULT_SMOOTHING);
  const smoothingRef = useRef<number>(DEFAULT_SMOOTHING);
  const [chatOpen, setChatOpen] = useState(false);
  const [chatDraft, setChatDraft] = useState('');
  const [rtcStatus, setRtcStatus] = useState<PeerSessionStatus | null>(null);

  // Co-driver head-look & clipboard manual orientation refs
  const headLookTargetRef = useRef({ yaw: 0, pitch: -0.1 });
  const headLookCurRef = useRef({ yaw: 0, pitch: -0.1 });
  const boardManualRef = useRef({ yaw: 0, pitch: 0 });
  const calibQuatRef = useRef<THREE.Quaternion | null>(null);
  const latestGyroQuatRef = useRef<THREE.Quaternion | null>(null);
  const remoteGyroActiveRef = useRef(false);
  const localGyroActiveRef = useRef(false);
  const boardZoomRef = useRef(1.0);

  const selfPlayer = lobby.players.find((p) => p.id === selfPlayerId) ?? null;
  const isHost = lobby.hostPlayerId === selfPlayerId;
  const myCarIndex = selfPlayer?.carIndex ?? 0;
  const driverMate =
    lobby.players.find((p) => p.carIndex === myCarIndex && p.role === 'driver') ?? null;

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
      if (e.code === 'KeyM') setMapRaised((v) => !v);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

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
          boardManualRef.current = { yaw: 0, pitch: 0 };
          headLookTargetRef.current = { yaw: 0, pitch: mapRaisedRef.current ? 0 : -0.1 };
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
    boardManualRef.current = { yaw: 0, pitch: 0 };
    headLookTargetRef.current = { yaw: 0, pitch: mapRaisedRef.current ? 0 : -0.1 };
  }, []);

  const handleSmoothingChange = useCallback((val: number) => {
    const clamped = clampSmoothing(val);
    smoothingRef.current = clamped;
    setSmoothing(clamped);
    sessionRef.current?.sendControl({ type: 'set-smoothing', smoothing: clamped });
  }, []);

  // Build live 3D rally world + passenger cockpit + physical handheld clipboard
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const track = buildRaceTrack(lobby.seed);
    const scene = new THREE.Scene();
    const env = buildRaceEnvironment(scene, track);

    const w = Math.max(1, container.clientWidth);
    const h = Math.max(1, container.clientHeight);
    const camera = new THREE.PerspectiveCamera(64, w / h, 0.05, 2600);
    // Car local forward is +Z; Three.js camera looks down -Z
    camera.rotation.y = Math.PI;

    const renderer = new THREE.WebGLRenderer({
      antialias: true,
      powerPreference: 'high-performance',
      alpha: false,
    });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setSize(w, h, false);
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.05;
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    renderer.domElement.className = 'support-map-canvas';
    container.innerHTML = '';
    container.appendChild(renderer.domElement);

    // Crew rally car with seated 3D Driver teammate visible in left seat!
    const myCarRig = buildPovCarRig(myCarIndex, {
      enableSpotLight: true,
      showDriverAvatar: true,
    });
    const gridSpawn = computeStartGridPose(track, myCarIndex);
    myCarRig.root.position.set(gridSpawn.x, gridSpawn.y - 0.14, gridSpawn.z);
    myCarRig.root.rotation.order = 'YXZ';
    myCarRig.root.rotation.set(gridSpawn.pitch, gridSpawn.yaw, 0);
    scene.add(myCarRig.root);
    myCarRig.codriverHeadMount.add(camera);

    // Soft cabin dome light so the clipboard stays legible inside shaded cuttings
    const cabinLight = new THREE.PointLight('#fff6e5', 0.65, 1.8);
    cabinLight.position.set(-0.26, 0.92, 0.18);
    myCarRig.chassis.add(cabinLight);

    // Handheld clipboard anchor inside Co-Driver seat (faces +Z forward out windshield)
    const handsAnchor = new THREE.Group();
    handsAnchor.position.set(-0.34, 0.66, -0.06);
    handsAnchor.rotation.y = Math.PI;
    myCarRig.chassis.add(handsAnchor);

    const clipboardCarry = new THREE.Group();
    clipboardCarry.position.set(0, -0.145, -0.41);
    handsAnchor.add(clipboardCarry);

    const clipboardPivot = new THREE.Group();
    clipboardCarry.add(clipboardPivot);

    // Physical rally clipboard backing board, brushed-metal clip & gloved hands
    const boardMat = new THREE.MeshStandardMaterial({
      color: '#1e293b',
      roughness: 0.72,
      metalness: 0.18,
    });
    const clipMat = new THREE.MeshStandardMaterial({
      color: '#cbd5e1',
      roughness: 0.32,
      metalness: 0.8,
    });
    const gloveMat = new THREE.MeshStandardMaterial({
      color: '#0f172a',
      roughness: 0.85,
    });

    const boardMesh = new THREE.Mesh(
      new THREE.BoxGeometry(0.33, 0.35, 0.008),
      boardMat
    );
    const clipMesh = new THREE.Mesh(
      new THREE.BoxGeometry(0.11, 0.026, 0.016),
      clipMat
    );
    clipMesh.position.set(0, 0.165, 0.006);

    const handL = new THREE.Mesh(new THREE.BoxGeometry(0.055, 0.095, 0.042), gloveMat);
    handL.position.set(-0.172, -0.105, 0.004);
    handL.rotation.z = -0.16;
    const handR = new THREE.Mesh(new THREE.BoxGeometry(0.055, 0.095, 0.042), gloveMat);
    handR.position.set(0.172, -0.105, 0.004);
    handR.rotation.z = 0.16;

    const paperTex = createClipboardPaperTexture(track);
    const paperMat = new THREE.MeshStandardMaterial({
      map: paperTex,
      roughness: 0.86,
      metalness: 0.0,
    });
    const paperMesh = new THREE.Mesh(
      new THREE.PlaneGeometry(PAPER_SIZE, PAPER_SIZE),
      paperMat
    );
    paperMesh.position.set(0, -0.006, 0.0052);

    const pinsGroup = new THREE.Group();
    paperMesh.add(pinsGroup);

    clipboardPivot.add(boardMesh, clipMesh, handL, handR, paperMesh);

    // Dynamic rival cars map
    const rivalRigs = new Map<number, ReturnType<typeof buildPovCarRig>>();

    // Dynamic 3D push-pins & red breadcrumb line on clipboard paper
    const pinMeshes = new Map<string, { group: THREE.Group; head: THREE.Mesh }>();
    let trailLine: THREE.Line | null = null;
    let lastPinSig = '';

    const rebuildPins = () => {
      const list = pinsRef.current;
      const sig = list.map((p) => p.id).join('|');
      if (sig === lastPinSig) return;
      lastPinSig = sig;

      for (const item of pinMeshes.values()) {
        pinsGroup.remove(item.group);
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
        pinsGroup.remove(trailLine);
        trailLine.geometry.dispose();
        (trailLine.material as THREE.Material).dispose();
        trailLine = null;
      }

      const trailPts: THREE.Vector3[] = [];
      for (const p of list) {
        const px = THREE.MathUtils.clamp(p.position[0], -PIN_CLAMP, PIN_CLAMP);
        const py = THREE.MathUtils.clamp(p.position[1], -PIN_CLAMP, PIN_CLAMP);
        const grp = new THREE.Group();
        grp.position.set(px, py, 0);

        const needle = new THREE.Mesh(
          new THREE.CylinderGeometry(0.0016, 0.0008, 0.014, 6),
          new THREE.MeshStandardMaterial({ color: '#e2e8f0', metalness: 0.9, roughness: 0.2 })
        );
        needle.rotation.x = Math.PI * 0.5;
        needle.position.z = 0.007;

        const head = new THREE.Mesh(
          new THREE.SphereGeometry(0.0085, 10, 8),
          new THREE.MeshStandardMaterial({ color: '#f43f5e', roughness: 0.28, metalness: 0.15 })
        );
        head.position.z = 0.0145;
        head.userData = { pinId: p.id };

        const label = makePinLabelSprite(p.label);
        label.position.set(0, 0.018, 0.022);

        grp.add(needle, head, label);
        pinsGroup.add(grp);
        pinMeshes.set(p.id, { group: grp, head });
        trailPts.push(new THREE.Vector3(px, py, 0.002));
      }

      if (trailPts.length >= 2) {
        const tGeo = new THREE.BufferGeometry().setFromPoints(trailPts);
        trailLine = new THREE.Line(
          tGeo,
          new THREE.LineBasicMaterial({ color: '#be123c' })
        );
        pinsGroup.add(trailLine);
      }
    };

    // Pointer interaction: dragging on clipboard rotates clipboard; dragging windshield looks around;
    // short tap on paper adds a push-pin, short tap on push-pin head removes it.
    const raycaster = new THREE.Raycaster();
    const ndc = new THREE.Vector2();
    let dragMode: 'none' | 'board' | 'head' = 'none';
    let movedPx = 0;
    let lastX = 0;
    let lastY = 0;

    const toNdc = (clientX: number, clientY: number) => {
      const rect = renderer.domElement.getBoundingClientRect();
      ndc.x = ((clientX - rect.left) / rect.width) * 2 - 1;
      ndc.y = -((clientY - rect.top) / rect.height) * 2 + 1;
    };

    const onPointerDown = (e: PointerEvent) => {
      lastX = e.clientX;
      lastY = e.clientY;
      movedPx = 0;
      toNdc(e.clientX, e.clientY);
      raycaster.setFromCamera(ndc, camera);
      const hitBoard = raycaster.intersectObjects([boardMesh, paperMesh], false);
      dragMode = hitBoard.length > 0 ? 'board' : 'head';
    };

    const onPointerMove = (e: PointerEvent) => {
      if (dragMode === 'none') return;
      const dx = e.clientX - lastX;
      const dy = e.clientY - lastY;
      lastX = e.clientX;
      lastY = e.clientY;
      movedPx += Math.hypot(dx, dy);

      if (dragMode === 'board') {
        boardManualRef.current.yaw = THREE.MathUtils.clamp(
          boardManualRef.current.yaw + dx * 0.008,
          -1.2,
          1.2
        );
        boardManualRef.current.pitch = THREE.MathUtils.clamp(
          boardManualRef.current.pitch + dy * 0.008,
          -0.9,
          0.9
        );
      } else {
        headLookTargetRef.current.yaw = THREE.MathUtils.clamp(
          headLookTargetRef.current.yaw - dx * 0.0055,
          -1.35,
          1.35
        );
        headLookTargetRef.current.pitch = THREE.MathUtils.clamp(
          headLookTargetRef.current.pitch - dy * 0.0045,
          -0.75,
          0.65
        );
      }
    };

    const onPointerUp = (e: PointerEvent) => {
      if (dragMode === 'none') return;
      const wasBoard = dragMode === 'board';
      dragMode = 'none';
      if (movedPx >= 7 || !wasBoard) return;

      toNdc(e.clientX, e.clientY);
      raycaster.setFromCamera(ndc, camera);

      const pinHeads = Array.from(pinMeshes.values()).map((v) => v.head);
      const pinHits = raycaster.intersectObjects(pinHeads, false);
      if (pinHits.length > 0) {
        const pinId = pinHits[0].object.userData?.pinId as string | undefined;
        if (pinId) {
          onRemovePinRef.current(pinId);
          return;
        }
      }

      const paperHits = raycaster.intersectObject(paperMesh, false);
      if (paperHits.length > 0) {
        const localPt = paperMesh.worldToLocal(paperHits[0].point.clone());
        onAddPinRef.current([
          THREE.MathUtils.clamp(localPt.x, -PIN_CLAMP, PIN_CLAMP),
          THREE.MathUtils.clamp(localPt.y, -PIN_CLAMP, PIN_CLAMP),
          0,
        ]);
      }
    };

    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      boardZoomRef.current = THREE.MathUtils.clamp(
        boardZoomRef.current * (e.deltaY > 0 ? 1.08 : 0.92),
        0.72,
        1.25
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

    // Pre-allocated math objects for render loop
    const baseTiltQuat = new THREE.Quaternion().setFromEuler(new THREE.Euler(-0.38, 0, 0));
    const manualQuat = new THREE.Quaternion();
    const spinQuat = new THREE.Quaternion();
    const gyroRelQuat = new THREE.Quaternion();
    const targetBoardQuat = new THREE.Quaternion();
    const zAxis = new THREE.Vector3(0, 0, 1);

    let rafId = 0;
    let prevTime = performance.now();

    const animate = (now: number) => {
      rafId = window.requestAnimationFrame(animate);
      const dt = Math.min((now - prevTime) / 1000, 0.08);
      prevTime = now;

      // Update live crew car & rival cars from streamed Driver poses
      const poses = carPosesRef.current;
      const age = Math.min(0.25, Math.max(0, (now - posesUpdatedAtRef.current) / 1000));
      const seenRivals = new Set<number>();

      for (const pose of poses) {
        const px = pose.position[0] + pose.velocity[0] * age;
        const py = pose.position[1] - 0.14;
        const pz = pose.position[2] + pose.velocity[2] * age;

        if (pose.carIndex === myCarIndex) {
          const lerpCar = Math.min(1, dt * 16);
          myCarRig.root.position.x += (px - myCarRig.root.position.x) * lerpCar;
          myCarRig.root.position.y += (py - myCarRig.root.position.y) * lerpCar;
          myCarRig.root.position.z += (pz - myCarRig.root.position.z) * lerpCar;
          myCarRig.root.rotation.order = 'YXZ';
          myCarRig.root.rotation.set(pose.roadPitchRad, pose.yaw, 0);
          myCarRig.chassis.rotation.set(pose.chassisPitchRad, 0, pose.chassisRollRad);
          myCarRig.steeringWheel.rotation.z = pose.steerAngle * 2.35;
          myCarRig.updateShiftLights(pose.rpm / 8000, false);
          myCarRig.updateWheels(pose.steerAngle, pose.forwardSpeedMs, dt);
          myCarRig.updateBrakeLights(pose.braking);
          env.updateSunTarget(myCarRig.root.position.x, myCarRig.root.position.y, myCarRig.root.position.z);
        } else {
          seenRivals.add(pose.carIndex);
          let rig = rivalRigs.get(pose.carIndex);
          if (!rig) {
            rig = buildPovCarRig(pose.carIndex, {
              enableSpotLight: false,
              showDriverAvatar: true,
            });
            rig.root.position.set(px, py, pz);
            scene.add(rig.root);
            rivalRigs.set(pose.carIndex, rig);
          }
          const lerpR = Math.min(1, dt * 16);
          rig.root.position.x += (px - rig.root.position.x) * lerpR;
          rig.root.position.y += (py - rig.root.position.y) * lerpR;
          rig.root.position.z += (pz - rig.root.position.z) * lerpR;
          rig.root.rotation.order = 'YXZ';
          rig.root.rotation.set(pose.roadPitchRad, pose.yaw, 0);
          rig.chassis.rotation.set(pose.chassisPitchRad, 0, pose.chassisRollRad);
          rig.updateWheels(pose.steerAngle, pose.forwardSpeedMs, dt);
          rig.updateBrakeLights(pose.braking);
        }
      }

      for (const [id, rig] of rivalRigs.entries()) {
        if (!seenRivals.has(id)) {
          scene.remove(rig.root);
          rig.dispose();
          rivalRigs.delete(id);
        }
      }

      // Smooth Co-Driver head look (auto-centers gently when Raise Map is active)
      const headGoalYaw = mapRaisedRef.current ? 0 : headLookTargetRef.current.yaw;
      const headGoalPitch = mapRaisedRef.current ? -0.04 : headLookTargetRef.current.pitch;
      const headLerp = Math.min(1, dt * 10);
      headLookCurRef.current.yaw += (headGoalYaw - headLookCurRef.current.yaw) * headLerp;
      headLookCurRef.current.pitch += (headGoalPitch - headLookCurRef.current.pitch) * headLerp;
      myCarRig.codriverHeadMount.rotation.order = 'YXZ';
      // negative X rotation lifts gaze UP since camera faces +Z
      myCarRig.codriverHeadMount.rotation.set(
        -headLookCurRef.current.pitch,
        headLookCurRef.current.yaw,
        0
      );

      // Interpolate handheld clipboard carry position between Lowered & Raised
      const carryGoalY = mapRaisedRef.current ? -0.01 : -0.15;
      const carryGoalZ = mapRaisedRef.current ? -0.29 * boardZoomRef.current : -0.43;
      const swayX = Math.sin(now * 0.004) * 0.0025;
      const swayY = Math.cos(now * 0.005) * 0.002;
      clipboardCarry.position.x += (swayX - clipboardCarry.position.x) * Math.min(1, dt * 10);
      clipboardCarry.position.y += (carryGoalY + swayY - clipboardCarry.position.y) * Math.min(1, dt * 9);
      clipboardCarry.position.z += (carryGoalZ - clipboardCarry.position.z) * Math.min(1, dt * 9);

      // Feed local mobile gyro into handheld clipboard rotation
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

      manualQuat.setFromEuler(
        new THREE.Euler(boardManualRef.current.pitch, boardManualRef.current.yaw, 0, 'YXZ')
      );
      spinQuat.setFromAxisAngle(zAxis, paperSpinRef.current);
      targetBoardQuat.copy(baseTiltQuat).multiply(manualQuat);

      if (
        (localGyroActiveRef.current || remoteGyroActiveRef.current) &&
        latestGyroQuatRef.current &&
        calibQuatRef.current
      ) {
        gyroRelQuat.copy(calibQuatRef.current).invert().multiply(latestGyroQuatRef.current);
        targetBoardQuat.multiply(gyroRelQuat);
      }
      targetBoardQuat.multiply(spinQuat);

      const alpha =
        smoothingRef.current <= 0 ? 1 : computeSmoothingAlpha(smoothingRef.current, dt);
      clipboardPivot.quaternion.slerp(targetBoardQuat, alpha);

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
      for (const rig of rivalRigs.values()) rig.dispose();
      myCarRig.dispose();
      paperTex.dispose();
      boardMat.dispose();
      clipMat.dispose();
      gloveMat.dispose();
      paperMat.dispose();
      boardMesh.geometry.dispose();
      clipMesh.geometry.dispose();
      handL.geometry.dispose();
      handR.geometry.dispose();
      paperMesh.geometry.dispose();
      env.dispose();
      renderer.dispose();
    };
  }, [lobby.seed, myCarIndex]);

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
              CAR #{myCarIndex + 1} · CO-DRIVER
            </span>
            <strong>SEED: {lobby.seed}</strong>
            {driverMate && <span className="race-best-lap">DRV: {driverMate.nickname}</span>}
          </div>
        </div>

        <div className="race-top-right">
          <button
            type="button"
            className={`race-chip-btn ${mapRaised ? 'active-peer' : ''}`}
            onClick={() => setMapRaised((v) => !v)}
            title="Toggle Raise / Lower Clipboard (M)"
          >
            {mapRaised ? 'Lower Map' : 'Raise Map'}
          </button>
          <button
            type="button"
            className="race-chip-btn"
            onClick={() => {
              paperSpinRef.current += Math.PI * 0.5;
            }}
            title="Rotate map sheet 90 degrees"
          >
            ↺ 90°
          </button>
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
                <img src={qrDataUrl} alt="QR code to pair phone gyro to clipboard map" />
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
              Scan to tilt and spin the rally clipboard in your hands using your phone&apos;s
              gyroscope while watching the live road beside your driver.
            </p>
          </aside>
        </>
      )}

      {/* Bottom Pin Controls */}
      <footer className="support-bottom-bar">
        <div className="support-legend">
          <span className="pill info">NO LIVE GPS</span>
          <span>Tap clipboard to pin · Drag windshield to look · M raise/lower</span>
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
