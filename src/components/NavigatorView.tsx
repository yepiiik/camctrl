import { useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { PeerSession, type PeerSessionStatus } from '../lib/webrtc.ts';
import { SpatialSensorManager, type CapabilityReport } from '../lib/spatialSensors.ts';
import { base64ToUint8Array } from '../lib/sceneUtils.ts';
import {
  NavigatorViewport,
  type NavigatorViewportHandle,
} from './NavigatorViewport.tsx';
import {
  DEFAULT_FOCAL_LENGTH_MM,
  DEFAULT_SMOOTHING,
  LENS_PRESETS_MM,
  MAX_FOCAL_LENGTH_MM,
  MAX_SMOOTHING,
  MIN_FOCAL_LENGTH_MM,
  MIN_SMOOTHING,
  SMOOTHING_PRESETS,
  clampFocalLengthMm,
  clampSmoothing,
  focalLengthToHorizontalFovDeg,
  type PosePacket,
  type SceneFileMeta,
} from '../shared/protocol.ts';

interface NavigatorViewProps {
  roomId: string;
}

interface HoldPadButtonProps {
  label: string;
  ariaLabel: string;
  onStart: () => void;
  onEnd: () => void;
  className?: string;
}

function HoldPadButton({ label, ariaLabel, onStart, onEnd, className }: HoldPadButtonProps) {
  return (
    <button
      type="button"
      aria-label={ariaLabel}
      className={`touch-btn ${className ?? ''}`}
      onPointerDown={(e) => {
        e.preventDefault();
        e.currentTarget.setPointerCapture(e.pointerId);
        onStart();
      }}
      onPointerUp={(e) => {
        e.preventDefault();
        onEnd();
      }}
      onPointerCancel={onEnd}
      onLostPointerCapture={onEnd}
    >
      {label}
    </button>
  );
}

type PopoverKind = 'mode' | 'lens' | 'smooth' | null;

type FullscreenDocument = Document & {
  webkitFullscreenElement?: Element | null;
  webkitExitFullscreen?: () => Promise<void> | void;
};

type FullscreenElement = HTMLElement & {
  webkitRequestFullscreen?: () => Promise<void> | void;
};

function getFullscreenEl(): Element | null {
  const doc = document as FullscreenDocument;
  return doc.fullscreenElement ?? doc.webkitFullscreenElement ?? null;
}

function isFullscreenSupported(): boolean {
  const el = document.documentElement as FullscreenElement;
  return Boolean(el.requestFullscreen || el.webkitRequestFullscreen);
}

async function requestElementFullscreen(el: HTMLElement): Promise<boolean> {
  const target = el as FullscreenElement;
  try {
    if (target.requestFullscreen) {
      await target.requestFullscreen({ navigationUI: 'hide' });
      return true;
    }
    if (target.webkitRequestFullscreen) {
      await target.webkitRequestFullscreen();
      return true;
    }
  } catch {
    // Ignore if rejected by browser policy (e.g. iOS Safari non-video element)
  }
  return false;
}

async function exitDocumentFullscreen(): Promise<void> {
  const doc = document as FullscreenDocument;
  try {
    if (doc.exitFullscreen && doc.fullscreenElement) {
      await doc.exitFullscreen();
    } else if (doc.webkitExitFullscreen && doc.webkitFullscreenElement) {
      await doc.webkitExitFullscreen();
    }
  } catch {
    // ignore
  }
}

export function NavigatorView({ roomId }: NavigatorViewProps) {
  const overlayRef = useRef<HTMLDivElement | null>(null);
  const navViewportRef = useRef<NavigatorViewportHandle | null>(null);
  const sensorRef = useRef<SpatialSensorManager | null>(null);
  const sessionRef = useRef<PeerSession | null>(null);
  const moveInputRef = useRef<[number, number, number]>([0, 0, 0]);
  const touchLookRef = useRef<{ yaw: number; pitch: number }>({ yaw: 0, pitch: 0 });
  const lookPointerRef = useRef<{ id: number; x: number; y: number } | null>(null);
  const autoFsDoneRef = useRef(false);
  const seqRef = useRef(0);
  const focalLengthRef = useRef<number>(DEFAULT_FOCAL_LENGTH_MM);
  const smoothingRef = useRef<number>(DEFAULT_SMOOTHING);
  const syncedSceneIdRef = useRef<string | null>(null);
  const incomingTransferRef = useRef<{
    sceneId: string;
    transferId: string;
    sceneName: string;
    files: SceneFileMeta[];
    totalChunks: number;
    receivedChunks: number;
    chunksByFile: Array<Array<Uint8Array<ArrayBuffer> | undefined>>;
  } | null>(null);

  const [menuOpen, setMenuOpen] = useState(false);
  const [hudExpanded, setHudExpanded] = useState(true);
  const [activePopover, setActivePopover] = useState<PopoverKind>(null);
  const [sceneSyncStatus, setSceneSyncStatus] = useState<string | null>(null);
  const [isFullscreen, setIsFullscreen] = useState<boolean>(() => Boolean(getFullscreenEl()));
  const [fsSupported] = useState<boolean>(isFullscreenSupported);

  useEffect(() => {
    const syncFs = () => {
      const active = Boolean(getFullscreenEl());
      setIsFullscreen(active);
      if (active) autoFsDoneRef.current = true;
    };
    document.addEventListener('fullscreenchange', syncFs);
    document.addEventListener('webkitfullscreenchange', syncFs);
    return () => {
      document.removeEventListener('fullscreenchange', syncFs);
      document.removeEventListener('webkitfullscreenchange', syncFs);
    };
  }, []);

  const [rtcStatus, setRtcStatus] = useState<PeerSessionStatus>({
    signalingState: 'connecting',
    peerInRoom: false,
    rtcState: 'new',
    iceState: 'new',
    poseChannelOpen: false,
    controlChannelOpen: false,
    transportMode: 'offline',
    dataReady: false,
    controlReady: false,
    lastError: null,
  });

  const [report, setReport] = useState<CapabilityReport>({
    activeMode: 'touch-only',
    summary: 'Probing smartphone built-in spatial APIs...',
    entries: [],
    userAgent: navigator.userAgent,
  });

  const [focalLengthMm, setFocalLengthMm] = useState<number>(DEFAULT_FOCAL_LENGTH_MM);
  const [smoothing, setSmoothing] = useState<number>(DEFAULT_SMOOTHING);

  const [telemetry, setTelemetry] = useState<{
    yaw: number;
    pitch: number;
    roll: number;
    position: [number, number, number] | null;
    quaternion: [number, number, number, number] | null;
  }>({
    yaw: 0,
    pitch: 0,
    roll: 0,
    position: null,
    quaternion: null,
  });

  useEffect(() => {
    if (!menuOpen && !activePopover) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setMenuOpen(false);
        setActivePopover(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [menuOpen, activePopover]);

  useEffect(() => {
    const pushCapabilities = (nextReport: CapabilityReport) => {
      sessionRef.current?.sendControl({
        type: 'capabilities',
        activeMode: nextReport.activeMode,
        summary: nextReport.summary,
        entries: nextReport.entries,
        userAgent: nextReport.userAgent,
      });
    };

    const sensors = new SpatialSensorManager((nextReport) => {
      setReport(nextReport);
      pushCapabilities(nextReport);
    });
    sensorRef.current = sensors;

    let wasControlReady = false;
    let wasControlChannelOpen = false;

    const session = new PeerSession(roomId, 'navigator', {
      onStatus: (status) => {
        setRtcStatus(status);
        if (
          (!wasControlReady && status.controlReady) ||
          (!wasControlChannelOpen && status.controlChannelOpen)
        ) {
          pushCapabilities(sensors.getReport());
          session.sendControl({
            type: 'request-scene',
            currentSceneId: syncedSceneIdRef.current,
          });
        }
        wasControlReady = status.controlReady;
        wasControlChannelOpen = status.controlChannelOpen;
      },
      onHostCamera: (pkt) => {
        navViewportRef.current?.applyHostCamera(pkt);
      },
      onControl: (packet) => {
        if (packet.type === 'set-focal-length') {
          const clamped = clampFocalLengthMm(packet.focalLengthMm);
          focalLengthRef.current = clamped;
          setFocalLengthMm(clamped);
        } else if (packet.type === 'set-smoothing') {
          const clamped = clampSmoothing(packet.smoothing);
          smoothingRef.current = clamped;
          setSmoothing(clamped);
        } else if (packet.type === 'scene-demo') {
          syncedSceneIdRef.current = packet.sceneId;
          incomingTransferRef.current = null;
          setSceneSyncStatus(null);
          navViewportRef.current?.loadDemoScene();
        } else if (packet.type === 'scene-start') {
          incomingTransferRef.current = {
            sceneId: packet.sceneId,
            transferId: packet.transferId,
            sceneName: packet.sceneName,
            files: packet.files,
            totalChunks: Math.max(1, packet.totalChunks),
            receivedChunks: 0,
            chunksByFile: packet.files.map(() => []),
          };
          setSceneSyncStatus(`Syncing ${packet.sceneName} · 0%`);
        } else if (packet.type === 'scene-chunk') {
          const tx = incomingTransferRef.current;
          if (!tx || tx.transferId !== packet.transferId) return;
          const fileBucket = tx.chunksByFile[packet.fileIndex];
          if (!fileBucket) return;
          fileBucket[packet.chunkIndex] = base64ToUint8Array(packet.dataBase64);
          tx.receivedChunks += 1;
          const pct = Math.min(99, Math.round((tx.receivedChunks / tx.totalChunks) * 100));
          setSceneSyncStatus(`Syncing ${tx.sceneName} · ${pct}%`);
        } else if (packet.type === 'scene-complete') {
          const tx = incomingTransferRef.current;
          if (!tx || tx.transferId !== packet.transferId) return;
          incomingTransferRef.current = null;
          setSceneSyncStatus(`Loading ${tx.sceneName}...`);
          const files = tx.files.map((meta, idx) => {
            const parts = tx.chunksByFile[idx].filter(
              (c): c is Uint8Array<ArrayBuffer> => c !== undefined
            );
            return new File(parts as BlobPart[], meta.name, {
              type: meta.mime || 'application/octet-stream',
            });
          });
          void navViewportRef.current
            ?.loadGltfFiles(files)
            .then(() => {
              syncedSceneIdRef.current = tx.sceneId;
              setSceneSyncStatus(null);
            })
            .catch(() => {
              setSceneSyncStatus(`Failed to load ${tx.sceneName}`);
            });
        } else if (packet.type === 'ping') {
          session.sendControl({ type: 'pong', ts: packet.ts });
        }
      },
    });
    sessionRef.current = session;

    void sensors.probeCapabilities();

    const euler = new THREE.Euler();
    const quat = new THREE.Quaternion();
    let uiCounter = 0;

    // 60Hz pose streamer over unreliable WebRTC DataChannel (or WSS :443 fallback)
    const timer = window.setInterval(() => {
      const sample = sensors.getLatestSample();
      const move = moveInputRef.current;
      const packet: PosePacket = {
        type: 'pose',
        seq: ++seqRef.current,
        ts: Date.now(),
        mode: sample.mode,
        quaternion: sample.quaternion,
        position: sample.position,
        moveInput: [move[0], move[1], move[2]],
        touchLook: [touchLookRef.current.yaw, touchLookRef.current.pitch],
      };
      session.sendPose(packet);
      navViewportRef.current?.setLocalPreviewInput(
        sample,
        move,
        [touchLookRef.current.yaw, touchLookRef.current.pitch],
        focalLengthRef.current,
        smoothingRef.current
      );

      uiCounter += 1;
      if (uiCounter >= 6) {
        uiCounter = 0;
        if (sample.quaternion) {
          quat.set(
            sample.quaternion[0],
            sample.quaternion[1],
            sample.quaternion[2],
            sample.quaternion[3]
          );
          euler.setFromQuaternion(quat, 'YXZ');
          setTelemetry({
            yaw: THREE.MathUtils.radToDeg(euler.y),
            pitch: THREE.MathUtils.radToDeg(euler.x),
            roll: THREE.MathUtils.radToDeg(euler.z),
            position: sample.position,
            quaternion: sample.quaternion,
          });
        } else {
          setTelemetry({
            yaw: 0,
            pitch: 0,
            roll: 0,
            position: sample.position,
            quaternion: null,
          });
        }
      }
    }, 16);

    return () => {
      window.clearInterval(timer);
      sensors.stop();
      session.dispose();
      sensorRef.current = null;
      sessionRef.current = null;
    };
  }, [roomId]);

  const setMove = (index: 0 | 1 | 2, value: number) => {
    moveInputRef.current[index] = value;
  };

  const handleFocalLengthChange = (nextMm: number) => {
    const clamped = clampFocalLengthMm(nextMm);
    focalLengthRef.current = clamped;
    setFocalLengthMm(clamped);
    sessionRef.current?.sendControl({
      type: 'set-focal-length',
      focalLengthMm: clamped,
    });
  };

  const handleSmoothingChange = (nextVal: number) => {
    const clamped = clampSmoothing(nextVal);
    smoothingRef.current = clamped;
    setSmoothing(clamped);
    sessionRef.current?.sendControl({
      type: 'set-smoothing',
      smoothing: clamped,
    });
  };

  const togglePopover = (kind: Exclude<PopoverKind, null>) => {
    setActivePopover((prev) => (prev === kind ? null : kind));
  };

  const tryAutoFullscreen = () => {
    if (autoFsDoneRef.current || !fsSupported || !overlayRef.current) return;
    if (getFullscreenEl()) {
      autoFsDoneRef.current = true;
      return;
    }
    void requestElementFullscreen(overlayRef.current).then((ok) => {
      if (ok) autoFsDoneRef.current = true;
    });
  };

  const handleToggleFullscreen = () => {
    autoFsDoneRef.current = true;
    if (getFullscreenEl()) {
      void exitDocumentFullscreen();
    } else if (overlayRef.current) {
      void requestElementFullscreen(overlayRef.current);
    }
  };

  const handleStagePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (lookPointerRef.current !== null) return;
    lookPointerRef.current = { id: e.pointerId, x: e.clientX, y: e.clientY };
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // ignore
    }
  };

  const handleStagePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const active = lookPointerRef.current;
    if (!active || active.id !== e.pointerId) return;
    const dx = e.clientX - active.x;
    const dy = e.clientY - active.y;
    active.x = e.clientX;
    active.y = e.clientY;
    const fovScale = THREE.MathUtils.clamp(
      focalLengthToHorizontalFovDeg(focalLengthRef.current) / 65,
      0.15,
      1.35
    );
    touchLookRef.current.yaw -= dx * 0.0048 * fovScale;
    touchLookRef.current.pitch = THREE.MathUtils.clamp(
      touchLookRef.current.pitch - dy * 0.0048 * fovScale,
      -1.45,
      1.45
    );
  };

  const handleStagePointerEnd = (e: React.PointerEvent<HTMLDivElement>) => {
    const active = lookPointerRef.current;
    if (!active || active.id !== e.pointerId) return;
    lookPointerRef.current = null;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    if (e.type === 'pointerup') {
      tryAutoFullscreen();
    }
  };

  const webxrEntry = report.entries.find((e) => e.id === 'webxr-ar');
  const canStartWebXR = webxrEntry?.status === 'available' || webxrEntry?.status === 'active';
  const isWebXR = report.activeMode === 'webxr-6dof';
  const is3DoF =
    report.activeMode === 'device-orientation-3dof' ||
    report.activeMode === 'sensor-quaternion-3dof';
  const trackingActive = isWebXR || is3DoF;
  const rtcConnected = rtcStatus.dataReady;

  const hfovDeg = Math.round(focalLengthToHorizontalFovDeg(focalLengthMm));
  const activeModeLabel = isWebXR
    ? 'AR control'
    : is3DoF
      ? 'Gyroscope control'
      : 'Touch control';

  const connShort =
    rtcStatus.transportMode === 'webrtc-p2p'
      ? 'P2P'
      : rtcConnected
        ? '443'
        : 'SYNC';

  return (
    <div
      ref={overlayRef}
      className="nav-camera-root"
      onClickCapture={(e) => {
        const target = e.target as HTMLElement | null;
        if (!target?.closest('[data-skip-autofs="true"]')) {
          tryAutoFullscreen();
        }
      }}
    >
      {/* Opaque full-screen 3D scene synced with Host — drag anywhere to rotate camera */}
      <div
        className="nav-3d-stage"
        aria-label="Drag to rotate camera"
        onPointerDown={handleStagePointerDown}
        onPointerMove={handleStagePointerMove}
        onPointerUp={handleStagePointerEnd}
        onPointerCancel={handleStagePointerEnd}
        onLostPointerCapture={handleStagePointerEnd}
      >
        <NavigatorViewport ref={navViewportRef} />
      </div>

      {/* Subtle center aim reticle */}
      <div className="nav-aim-reticle" aria-hidden="true" />

      {sceneSyncStatus && (
        <div className="scene-sync-pill" role="status">
          {sceneSyncStatus}
        </div>
      )}

      {activePopover && (
        <div
          className="nav-popover-backdrop"
          onClick={() => setActivePopover(null)}
        />
      )}

      {/* Clean single-line Top Bar */}
      <header className="nav-topbar">
        <div className="nav-conn-chip">
          <span className={`nav-conn-dot ${rtcConnected ? 'live' : 'sync'}`} />
          <span className="nav-conn-label">{connShort}</span>
          <span className="nav-conn-room">#{roomId}</span>
        </div>

        <div className="nav-top-actions">
          {fsSupported && (
            <button
              type="button"
              className="nav-icon-btn"
              data-skip-autofs="true"
              onClick={handleToggleFullscreen}
              aria-label={isFullscreen ? 'Exit fullscreen' : 'Enter fullscreen'}
            >
              {isFullscreen ? 'Exit ⛶' : '⛶'}
            </button>
          )}
          <button
            type="button"
            className={`nav-icon-btn ${hudExpanded ? '' : 'dim'}`}
            onClick={() => {
              setHudExpanded((v) => !v);
              setActivePopover(null);
            }}
          >
            {hudExpanded ? 'Hide HUD' : 'Show HUD'}
          </button>
          <button
            type="button"
            className="nav-icon-btn"
            onClick={() => {
              setActivePopover(null);
              setMenuOpen(true);
            }}
            aria-expanded={menuOpen}
            aria-label="Open APIs and diagnostics menu"
          >
            APIs ☰
          </button>
        </div>
      </header>

      {/* Pro-Camera Popover Capsule (bottom in Portrait, top-center in Landscape) */}
      {hudExpanded && (
        <div className="nav-param-anchor">
          <div className="nav-param-strip" role="toolbar" aria-label="Camera parameters">
            <button
              type="button"
              className={`nav-param-pill ${trackingActive ? 'mode-on' : ''} ${
                activePopover === 'mode' ? 'open' : ''
              }`}
              onClick={() => togglePopover('mode')}
            >
              {activeModeLabel} ▾
            </button>
            <button
              type="button"
              className={`nav-param-pill ${activePopover === 'lens' ? 'open' : ''}`}
              onClick={() => togglePopover('lens')}
            >
              {focalLengthMm}mm ▾
            </button>
            <button
              type="button"
              className={`nav-param-pill ${activePopover === 'smooth' ? 'open' : ''}`}
              onClick={() => togglePopover('smooth')}
            >
              {smoothing === 0 ? 'Smooth Off' : `Smooth ${smoothing}%`} ▾
            </button>
          </div>

          {activePopover === 'mode' && (
            <div className="nav-popover-card" role="dialog" aria-label="Control mode">
              <div className="nav-popover-header">
                <span>Control Mode</span>
                <button
                  type="button"
                  className="nav-pop-close"
                  onClick={() => setActivePopover(null)}
                >
                  ✕
                </button>
              </div>
              <div className="nav-mode-options">
                <button
                  type="button"
                  data-skip-autofs="true"
                  className={`nav-mode-opt ${isWebXR ? 'active' : ''}`}
                  disabled={!canStartWebXR}
                  onClick={() => {
                    if (overlayRef.current) {
                      void sensorRef.current?.startWebXR(overlayRef.current);
                    }
                    setActivePopover(null);
                  }}
                >
                  <strong>AR control</strong>
                  <span>
                    {canStartWebXR
                      ? '6DoF position + rotation (opaque 3D view)'
                      : 'WebXR unsupported on this browser'}
                  </span>
                </button>
                <button
                  type="button"
                  data-skip-autofs="true"
                  className={`nav-mode-opt ${is3DoF ? 'active' : ''}`}
                  onClick={() => {
                    void sensorRef.current?.start3DoF();
                    setActivePopover(null);
                  }}
                >
                  <strong>Gyroscope control</strong>
                  <span>Tilt &amp; rotate phone (3DoF)</span>
                </button>
                <button
                  type="button"
                  className={`nav-mode-opt ${!trackingActive ? 'active' : ''}`}
                  onClick={() => {
                    sensorRef.current?.stop();
                    setActivePopover(null);
                  }}
                >
                  <strong>Touch control</strong>
                  <span>On-screen buttons only</span>
                </button>
              </div>
            </div>
          )}

          {activePopover === 'lens' && (
            <div className="nav-popover-card" role="dialog" aria-label="Camera lens">
              <div className="nav-popover-header">
                <span>
                  Camera Lens · {focalLengthMm}mm ({hfovDeg}° HFOV)
                </span>
                <button
                  type="button"
                  className="nav-pop-close"
                  onClick={() => setActivePopover(null)}
                >
                  ✕
                </button>
              </div>
              <div className="lens-presets">
                {LENS_PRESETS_MM.map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    className={`preset-btn ${focalLengthMm === preset ? 'active' : ''}`}
                    onClick={() => handleFocalLengthChange(preset)}
                  >
                    {preset}mm
                  </button>
                ))}
              </div>
              <input
                type="range"
                className="lens-range"
                min={MIN_FOCAL_LENGTH_MM}
                max={MAX_FOCAL_LENGTH_MM}
                step={1}
                value={focalLengthMm}
                aria-label="Focal length in millimeters"
                onChange={(e) => handleFocalLengthChange(Number(e.target.value))}
              />
            </div>
          )}

          {activePopover === 'smooth' && (
            <div className="nav-popover-card" role="dialog" aria-label="Movement smoother">
              <div className="nav-popover-header">
                <span>
                  Movement Smoother · {smoothing === 0 ? 'Off' : `${smoothing}%`}
                </span>
                <button
                  type="button"
                  className="nav-pop-close"
                  onClick={() => setActivePopover(null)}
                >
                  ✕
                </button>
              </div>
              <div className="smoother-presets">
                {SMOOTHING_PRESETS.map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    className={`preset-btn ${smoothing === preset ? 'active' : ''}`}
                    onClick={() => handleSmoothingChange(preset)}
                  >
                    {preset === 0 ? 'Off' : `${preset}%`}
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
                aria-label="Movement smoothing percentage"
                onChange={(e) => handleSmoothingChange(Number(e.target.value))}
              />
            </div>
          )}
        </div>
      )}

      {/* Floating Corner Thumb Controls (No heavy background deck) */}
      {hudExpanded && (
        <footer className="nav-thumb-row">
          <div className="nav-move-pad">
            <span />
            <HoldPadButton
              label="↑"
              ariaLabel="Move forward"
              onStart={() => setMove(2, 1)}
              onEnd={() => setMove(2, 0)}
            />
            <span />
            <HoldPadButton
              label="←"
              ariaLabel="Move left"
              onStart={() => setMove(0, -1)}
              onEnd={() => setMove(0, 0)}
            />
            <HoldPadButton
              label="↓"
              ariaLabel="Move backward"
              onStart={() => setMove(2, -1)}
              onEnd={() => setMove(2, 0)}
            />
            <HoldPadButton
              label="→"
              ariaLabel="Move right"
              onStart={() => setMove(0, 1)}
              onEnd={() => setMove(0, 0)}
            />
          </div>

          <div className="nav-right-controls">
            <div className="nav-shutter-wrap">
              <button
                type="button"
                className="cam-shutter-btn"
                title="Recenter Camera"
                aria-label="Recenter camera"
                onClick={() => {
                  touchLookRef.current = { yaw: 0, pitch: 0 };
                  navViewportRef.current?.recenterLocalPreview();
                  sessionRef.current?.sendControl({ type: 'recenter' });
                }}
              >
                <span className="cam-shutter-inner" />
              </button>
              <span className="cam-shutter-label">Recenter</span>
            </div>

            <div className="nav-vert-pad">
              <HoldPadButton
                label="▲"
                ariaLabel="Move up"
                onStart={() => setMove(1, 1)}
                onEnd={() => setMove(1, 0)}
              />
              <HoldPadButton
                label="▼"
                ariaLabel="Move down"
                onStart={() => setMove(1, -1)}
                onEnd={() => setMove(1, 0)}
              />
            </div>
          </div>
        </footer>
      )}

      {/* Scrollable APIs & Diagnostics Sheet */}
      {menuOpen && (
        <div className="cam-sheet-backdrop" onClick={() => setMenuOpen(false)}>
          <div
            className="cam-sheet"
            role="dialog"
            aria-modal="true"
            aria-label="Built-in APIs and diagnostics menu"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="cam-sheet-header">
              <h2>Built-in APIs &amp; Diagnostics</h2>
              <button
                type="button"
                className="ui-btn"
                onClick={() => setMenuOpen(false)}
              >
                Close ✕
              </button>
            </div>

            <div className="cam-sheet-body">
              <section className="nav-card">
                <div className="nav-card-title">Built-in API Access Report</div>
                <div className={`summary-banner ${trackingActive ? 'active' : ''}`}>
                  {report.summary}
                </div>
                <ul className="cap-list">
                  {report.entries.map((entry) => (
                    <li key={entry.id} className="cap-item">
                      <div className="cap-row">
                        <strong>{entry.name}</strong>
                        <span className={`pill cap-${entry.status}`}>{entry.status}</span>
                      </div>
                      <div className="cap-sub">
                        <span className="cap-dof">{entry.dof}</span> · {entry.detail}
                      </div>
                    </li>
                  ))}
                </ul>
              </section>

              <section className="nav-card">
                <div className="nav-card-title">Control Mode</div>
                <div className="nav-actions">
                  <button
                    type="button"
                    data-skip-autofs="true"
                    className="ui-btn primary big-btn"
                    disabled={!canStartWebXR}
                    onClick={() => {
                      if (overlayRef.current) {
                        void sensorRef.current?.startWebXR(overlayRef.current);
                      }
                    }}
                  >
                    Start AR control (WebXR)
                  </button>
                  <button
                    type="button"
                    data-skip-autofs="true"
                    className="ui-btn accent big-btn"
                    onClick={() => void sensorRef.current?.start3DoF()}
                  >
                    Start Gyroscope control
                  </button>
                  <div className="nav-action-row">
                    <button
                      type="button"
                      className="ui-btn full"
                      onClick={() => sensorRef.current?.stop()}
                    >
                      Switch to Touch control
                    </button>
                    <button
                      type="button"
                      className="ui-btn full"
                      onClick={() => void sensorRef.current?.probeCapabilities()}
                    >
                      Re-probe APIs
                    </button>
                  </div>
                </div>
              </section>

              <section className="nav-card">
                <div className="nav-card-title">Connection &amp; Telemetry</div>
                <div className="status-grid">
                  <span className="status-label">Room ID</span>
                  <span className="room-badge">{roomId}</span>

                  <span className="status-label">Signaling</span>
                  <span
                    className={`pill ${rtcStatus.signalingState === 'connected' ? 'ok' : 'warn'}`}
                  >
                    {rtcStatus.signalingState}
                  </span>

                  <span className="status-label">Peer in Room</span>
                  <span className={`pill ${rtcStatus.peerInRoom ? 'ok' : 'muted'}`}>
                    {rtcStatus.peerInRoom ? 'yes' : 'no'}
                  </span>

                  <span className="status-label">Transport</span>
                  <span className={`pill ${rtcConnected ? 'ok' : 'warn'}`}>
                    {rtcStatus.transportMode}
                  </span>

                  <span className="status-label">RTC / ICE State</span>
                  <span className={`pill ${rtcConnected ? 'ok' : 'warn'}`}>
                    {rtcStatus.rtcState} / {rtcStatus.iceState}
                  </span>

                  <span className="status-label">DataChannels</span>
                  <span
                    className={`pill ${
                      rtcStatus.poseChannelOpen && rtcStatus.controlChannelOpen ? 'ok' : 'muted'
                    }`}
                  >
                    pose:{rtcStatus.poseChannelOpen ? 'on' : 'off'} · ctrl:
                    {rtcStatus.controlChannelOpen ? 'on' : 'off'}
                  </span>
                </div>

                {rtcStatus.lastError && (
                  <div className="diag-error">{rtcStatus.lastError}</div>
                )}

                <div className="telemetry-grid">
                  <div>
                    <span className="tel-label">Yaw / Pitch / Roll</span>
                    <div className="tel-value">
                      {telemetry.quaternion
                        ? `${telemetry.yaw.toFixed(1)}° / ${telemetry.pitch.toFixed(1)}° / ${telemetry.roll.toFixed(1)}°`
                        : '—'}
                    </div>
                  </div>
                  <div>
                    <span className="tel-label">6DoF Position (m)</span>
                    <div className="tel-value">
                      {telemetry.position
                        ? telemetry.position.map((v) => v.toFixed(2)).join(', ')
                        : 'Gyro / Touch only'}
                    </div>
                  </div>
                  <div>
                    <span className="tel-label">Quaternion (x, y, z, w)</span>
                    <div className="tel-value">
                      {telemetry.quaternion
                        ? telemetry.quaternion.map((v) => v.toFixed(3)).join(', ')
                        : '—'}
                    </div>
                  </div>
                </div>
              </section>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
