import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import QRCode from 'qrcode';
import {
  ThreeViewport,
  type SceneInfo,
  type ThreeViewportHandle,
} from './ThreeViewport.tsx';
import { PeerSession, type PeerSessionStatus } from '../lib/webrtc.ts';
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
  type ApiCapabilityEntry,
  type NetworkInfoResponse,
  type NetworkInterfaceInfo,
  type TrackingMode,
} from '../shared/protocol.ts';

function generateRoomCode(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let out = '';
  for (let i = 0; i < 6; i++) {
    out += chars[Math.floor(Math.random() * chars.length)];
  }
  return out;
}

function getInitialRoomId(): string {
  const param = new URLSearchParams(window.location.search).get('room');
  return param && param.trim() ? param.trim().toUpperCase() : generateRoomCode();
}

function formatModeLabel(mode: TrackingMode): string {
  switch (mode) {
    case 'webxr-6dof':
      return '6DoF WebXR';
    case 'device-orientation-3dof':
      return '3DoF Gyro';
    case 'sensor-quaternion-3dof':
      return '3DoF Sensor';
    case 'touch-only':
      return 'Touch Controls';
    default:
      return 'Waiting';
  }
}

interface HoldButtonProps {
  label: string;
  title?: string;
  onStart: () => void;
  onEnd: () => void;
  className?: string;
}

function HoldButton({ label, title, onStart, onEnd, className }: HoldButtonProps) {
  return (
    <button
      type="button"
      title={title}
      className={`hold-btn ${className ?? ''}`}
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

export function HostView() {
  const viewportRef = useRef<ThreeViewportHandle | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const packetCountRef = useRef(0);
  const sessionRef = useRef<PeerSession | null>(null);
  const focalLengthRef = useRef<number>(DEFAULT_FOCAL_LENGTH_MM);
  const smoothingRef = useRef<number>(DEFAULT_SMOOTHING);

  const [roomId] = useState<string>(getInitialRoomId);
  const [sceneInfo, setSceneInfo] = useState<SceneInfo>({
    name: 'Spatial Demo Studio',
    dimensions: '—',
    meshCount: 0,
    isDemo: true,
  });
  const [loadError, setLoadError] = useState<string | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [positionScale, setPositionScale] = useState(2.5);
  const [focalLengthMm, setFocalLengthMm] = useState<number>(DEFAULT_FOCAL_LENGTH_MM);
  const [smoothing, setSmoothing] = useState<number>(DEFAULT_SMOOTHING);
  const [panelOpen, setPanelOpen] = useState(true);

  const [networkInfo, setNetworkInfo] = useState<NetworkInfoResponse | null>(null);
  const [hostAddress, setHostAddress] = useState<string>(() => window.location.hostname);
  const [qrDataUrl, setQrDataUrl] = useState<string>('');
  const [copied, setCopied] = useState(false);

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

  const [poseHz, setPoseHz] = useState(0);
  const [activeMode, setActiveMode] = useState<TrackingMode>('idle');
  const [navSummary, setNavSummary] = useState<string>('Waiting for smartphone to connect...');
  const [navEntries, setNavEntries] = useState<ApiCapabilityEntry[]>([]);

  // Fetch local LAN/VPN interfaces so QR code works even when Host is opened via localhost
  useEffect(() => {
    let active = true;
    fetch('/api/network-info')
      .then((res) => (res.ok ? (res.json() as Promise<NetworkInfoResponse>) : null))
      .then((data) => {
        if (!active || !data) return;
        setNetworkInfo(data);
        const curHost = window.location.hostname;
        if (
          (curHost === 'localhost' || curHost === '127.0.0.1') &&
          data.interfaces.length > 0
        ) {
          setHostAddress(data.interfaces[0].address);
        }
      })
      .catch(() => {
        // Fallback to current window.location.hostname
      });
    return () => {
      active = false;
    };
  }, []);

  const pairingUrl = useMemo(() => {
    const protocol = window.location.protocol === 'http:' ? 'http:' : 'https:';
    const cleanHost = hostAddress.trim() || window.location.hostname;
    const portSuffix = window.location.port ? `:${window.location.port}` : '';
    return `${protocol}//${cleanHost}${portSuffix}/?role=navigator&room=${roomId}`;
  }, [hostAddress, roomId]);

  useEffect(() => {
    let cancelled = false;
    QRCode.toDataURL(pairingUrl, {
      width: 220,
      margin: 1,
      color: { dark: '#0b1120', light: '#ffffff' },
    })
      .then((url) => {
        if (!cancelled) setQrDataUrl(url);
      })
      .catch(() => {
        if (!cancelled) setQrDataUrl('');
      });
    return () => {
      cancelled = true;
    };
  }, [pairingUrl]);

  // Connect WebRTC PeerSession as host
  useEffect(() => {
    let wasControlReady = false;
    let wasControlChannelOpen = false;

    const session = new PeerSession(roomId, 'host', {
      onStatus: (status) => {
        setRtcStatus(status);
        if (
          (!wasControlReady && status.controlReady) ||
          (!wasControlChannelOpen && status.controlChannelOpen)
        ) {
          session.sendControl({
            type: 'set-focal-length',
            focalLengthMm: focalLengthRef.current,
          });
          session.sendControl({
            type: 'set-smoothing',
            smoothing: smoothingRef.current,
          });
        }
        wasControlReady = status.controlReady;
        wasControlChannelOpen = status.controlChannelOpen;
        if (!status.peerInRoom) {
          setActiveMode('idle');
          setNavSummary('Waiting for smartphone to connect...');
          setNavEntries([]);
        }
      },
      onPose: (packet) => {
        packetCountRef.current += 1;
        setActiveMode((prev) => (prev === packet.mode ? prev : packet.mode));
        viewportRef.current?.applyRemotePose(packet);
      },
      onControl: (packet) => {
        if (packet.type === 'capabilities') {
          setActiveMode(packet.activeMode);
          setNavSummary(packet.summary);
          setNavEntries(packet.entries);
        } else if (packet.type === 'set-focal-length') {
          const clamped = clampFocalLengthMm(packet.focalLengthMm);
          focalLengthRef.current = clamped;
          setFocalLengthMm(clamped);
          viewportRef.current?.setFocalLength(clamped);
        } else if (packet.type === 'set-smoothing') {
          const clamped = clampSmoothing(packet.smoothing);
          smoothingRef.current = clamped;
          setSmoothing(clamped);
          viewportRef.current?.setSmoothing(clamped);
        } else if (packet.type === 'recenter') {
          viewportRef.current?.recenterRemote();
        } else if (packet.type === 'ping') {
          session.sendControl({ type: 'pong', ts: packet.ts });
        }
      },
    });
    sessionRef.current = session;

    const hzTimer = window.setInterval(() => {
      setPoseHz(packetCountRef.current);
      packetCountRef.current = 0;
    }, 1000);

    return () => {
      window.clearInterval(hzTimer);
      session.dispose();
      sessionRef.current = null;
    };
  }, [roomId]);

  const handleFocalLengthChange = useCallback((nextMm: number) => {
    const clamped = clampFocalLengthMm(nextMm);
    focalLengthRef.current = clamped;
    setFocalLengthMm(clamped);
    viewportRef.current?.setFocalLength(clamped);
    sessionRef.current?.sendControl({
      type: 'set-focal-length',
      focalLengthMm: clamped,
    });
  }, []);

  const handleSmoothingChange = useCallback((nextVal: number) => {
    const clamped = clampSmoothing(nextVal);
    smoothingRef.current = clamped;
    setSmoothing(clamped);
    viewportRef.current?.setSmoothing(clamped);
    sessionRef.current?.sendControl({
      type: 'set-smoothing',
      smoothing: clamped,
    });
  }, []);

  const handleLoadFiles = useCallback(async (files: FileList | File[]) => {
    if (!files || files.length === 0) return;
    setLoadError(null);
    try {
      await viewportRef.current?.loadGltfFiles(files);
    } catch {
      // Error surfaced via onError callback
    }
  }, []);

  const handleCopyUrl = useCallback(() => {
    void navigator.clipboard.writeText(pairingUrl).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    });
  }, [pairingUrl]);

  // Track held on-screen movement / look state
  const moveRef = useRef({ right: 0, up: 0, forward: 0 });
  const lookRef = useRef({ yaw: 0, pitch: 0 });

  const setMoveAxis = (axis: 'right' | 'up' | 'forward', value: number) => {
    moveRef.current[axis] = value;
    viewportRef.current?.setLocalMove(
      moveRef.current.right,
      moveRef.current.up,
      moveRef.current.forward
    );
  };

  const setLookAxis = (axis: 'yaw' | 'pitch', value: number) => {
    lookRef.current[axis] = value;
    viewportRef.current?.setLocalLook(lookRef.current.yaw, lookRef.current.pitch);
  };

  const interfaces: NetworkInterfaceInfo[] = networkInfo?.interfaces ?? [];
  const rtcConnected = rtcStatus.dataReady;

  return (
    <div
      className="host-root"
      onDragOver={(e) => {
        e.preventDefault();
        setIsDragging(true);
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setIsDragging(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        setIsDragging(false);
        if (e.dataTransfer.files.length > 0) {
          void handleLoadFiles(e.dataTransfer.files);
        }
      }}
    >
      <ThreeViewport
        ref={viewportRef}
        onSceneReady={(info) => {
          setSceneInfo(info);
          setLoadError(null);
        }}
        onError={(msg) => setLoadError(msg)}
      />

      {isDragging && (
        <div className="drop-overlay">
          <div className="drop-card">Drop .glb or .gltf (+ .bin / textures) to load scene</div>
        </div>
      )}

      {/* Top Left Scene Toolbar */}
      <header className="hud-topbar">
        <div className="brand-block">
          <span className="brand-title">CameraControl Host</span>
          <span className="scene-meta">
            {sceneInfo.name} · {sceneInfo.dimensions} · {sceneInfo.meshCount} meshes
          </span>
        </div>

        <div className="topbar-actions">
          <input
            ref={fileInputRef}
            type="file"
            accept=".glb,.gltf,.bin,image/*"
            multiple
            hidden
            onChange={(e) => {
              if (e.target.files) {
                void handleLoadFiles(e.target.files);
                e.target.value = '';
              }
            }}
          />
          <button
            type="button"
            className="ui-btn primary"
            onClick={() => fileInputRef.current?.click()}
          >
            Load .glb / .gltf
          </button>
          {!sceneInfo.isDemo && (
            <button
              type="button"
              className="ui-btn"
              onClick={() => viewportRef.current?.loadDemoScene()}
            >
              Demo Scene
            </button>
          )}
          <button
            type="button"
            className="ui-btn"
            onClick={() => setPanelOpen((v) => !v)}
          >
            {panelOpen ? 'Hide Pairing' : 'Pair Phone'}
          </button>
        </div>
      </header>

      {loadError && (
        <div className="error-toast" role="alert">
          <span>{loadError}</span>
          <button type="button" onClick={() => setLoadError(null)}>
            Dismiss
          </button>
        </div>
      )}

      {/* Right Collapsible Pairing & Telemetry Panel */}
      {panelOpen && (
        <aside className="pairing-panel">
          <div className="panel-section">
            <div className="panel-title-row">
              <h3>Pair Smartphone</h3>
              <span className="room-badge">{roomId}</span>
            </div>

            {qrDataUrl && (
              <div className="qr-box">
                <img src={qrDataUrl} alt={`QR code to join room ${roomId}`} />
              </div>
            )}

            {interfaces.length > 0 && (
              <label className="field-label">
                Network Interface (VPN / LAN)
                <select
                  className="ui-input"
                  value={hostAddress}
                  onChange={(e) => setHostAddress(e.target.value)}
                >
                  {interfaces.map((iface) => (
                    <option key={iface.address} value={iface.address}>
                      [{iface.category.toUpperCase()}] {iface.address} ({iface.name})
                    </option>
                  ))}
                  {!interfaces.some((i) => i.address === hostAddress) && (
                    <option value={hostAddress}>{hostAddress} (Custom)</option>
                  )}
                </select>
              </label>
            )}

            <label className="field-label">
              Host IP / Hostname
              <input
                type="text"
                className="ui-input"
                value={hostAddress}
                onChange={(e) => setHostAddress(e.target.value)}
                placeholder="100.x.y.z or 192.168.x.y"
              />
            </label>

            <div className="pairing-actions">
              <button type="button" className="ui-btn full" onClick={handleCopyUrl}>
                {copied ? 'Copied Link!' : 'Copy Pairing Link'}
              </button>
              <a
                className="ui-btn link-btn"
                href={`/?role=navigator&room=${roomId}`}
                target="_blank"
                rel="noreferrer"
              >
                Open Local
              </a>
            </div>

            {!networkInfo?.publicMode && (
              <p className="hint-text">
                Accept the self-signed HTTPS warning once on the phone so spatial sensors and WSS
                signaling work over LAN/VPN.
              </p>
            )}
          </div>

          <div className="panel-section">
            <div className="lens-header-row">
              <h3>Camera Lens (35mm)</h3>
              <span className="pill info">
                {focalLengthMm} mm · {Math.round(focalLengthToHorizontalFovDeg(focalLengthMm))}° HFOV
              </span>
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
          </div>

          <div className="panel-section">
            <div className="lens-header-row">
              <h3>Movement Smoother</h3>
              <span className="pill info">{smoothing === 0 ? 'Off (Raw)' : `${smoothing}%`}</span>
            </div>
            <input
              type="range"
              className="lens-range"
              min={MIN_SMOOTHING}
              max={MAX_SMOOTHING}
              step={1}
              value={smoothing}
              aria-label="Camera movement smoothing percentage"
              onChange={(e) => handleSmoothingChange(Number(e.target.value))}
            />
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
          </div>

          <div className="panel-section">
            <h3>Connection Status</h3>
            <div className="status-grid">
              <span className="status-label">Signaling</span>
              <span className={`pill ${rtcStatus.signalingState === 'connected' ? 'ok' : 'warn'}`}>
                {rtcStatus.signalingState}
              </span>

              <span className="status-label">Transport</span>
              <span className={`pill ${rtcConnected ? 'ok' : rtcStatus.peerInRoom ? 'warn' : 'muted'}`}>
                {rtcStatus.transportMode === 'webrtc-p2p'
                  ? `WebRTC P2P (${poseHz} Hz)`
                  : rtcStatus.transportMode === 'wss-relay'
                    ? `WSS :443 (${poseHz} Hz)`
                    : rtcStatus.rtcState}
              </span>

              <span className="status-label">Navigator Mode</span>
              <span className={`pill ${activeMode !== 'idle' ? 'info' : 'muted'}`}>
                {formatModeLabel(activeMode)}
              </span>
            </div>

            <label className="field-label slider-label">
              <span>6DoF Movement Scale: {positionScale.toFixed(1)}×</span>
              <input
                type="range"
                min={1}
                max={10}
                step={0.5}
                value={positionScale}
                onChange={(e) => {
                  const val = Number(e.target.value);
                  setPositionScale(val);
                  viewportRef.current?.setPositionScale(val);
                }}
              />
            </label>
          </div>

          <div className="panel-section">
            <h3>Navigator Sensor APIs</h3>
            <p className="nav-summary">{navSummary}</p>
            {navEntries.length > 0 && (
              <ul className="cap-mini-list">
                {navEntries.map((entry) => (
                  <li key={entry.id}>
                    <span className="cap-name">{entry.name}</span>
                    <span className={`pill cap-${entry.status}`}>{entry.status}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </aside>
      )}

      {/* Bottom On-Screen Navigation Controls */}
      <footer className="hud-bottom">
        <div className="control-cluster">
          <span className="cluster-title">Move (WASD / Q·E)</span>
          <div className="dpad-row">
            <div className="dpad-grid">
              <span />
              <HoldButton
                label="↑"
                title="Move Forward (W)"
                onStart={() => setMoveAxis('forward', 1)}
                onEnd={() => setMoveAxis('forward', 0)}
              />
              <span />
              <HoldButton
                label="←"
                title="Strafe Left (A)"
                onStart={() => setMoveAxis('right', -1)}
                onEnd={() => setMoveAxis('right', 0)}
              />
              <HoldButton
                label="↓"
                title="Move Backward (S)"
                onStart={() => setMoveAxis('forward', -1)}
                onEnd={() => setMoveAxis('forward', 0)}
              />
              <HoldButton
                label="→"
                title="Strafe Right (D)"
                onStart={() => setMoveAxis('right', 1)}
                onEnd={() => setMoveAxis('right', 0)}
              />
            </div>
            <div className="vert-pad">
              <HoldButton
                label="+Y"
                title="Move Up (E / Space)"
                onStart={() => setMoveAxis('up', 1)}
                onEnd={() => setMoveAxis('up', 0)}
              />
              <HoldButton
                label="-Y"
                title="Move Down (Q / C)"
                onStart={() => setMoveAxis('up', -1)}
                onEnd={() => setMoveAxis('up', 0)}
              />
            </div>
          </div>
        </div>

        <div className="hud-center-actions">
          <button
            type="button"
            className="ui-btn"
            onClick={() => viewportRef.current?.recenterRemote()}
          >
            Recenter Phone
          </button>
          <button
            type="button"
            className="ui-btn"
            onClick={() => viewportRef.current?.resetCamera()}
          >
            Reset Camera
          </button>
          <span className="desktop-hint">WASD move · Drag look · Scroll zoom</span>
        </div>

        <div className="control-cluster">
          <span className="cluster-title">Look (Mouse Drag)</span>
          <div className="dpad-grid">
            <span />
            <HoldButton
              label="▲"
              title="Look Up"
              onStart={() => setLookAxis('pitch', 1)}
              onEnd={() => setLookAxis('pitch', 0)}
            />
            <span />
            <HoldButton
              label="◀"
              title="Turn Left"
              onStart={() => setLookAxis('yaw', -1)}
              onEnd={() => setLookAxis('yaw', 0)}
            />
            <HoldButton
              label="▼"
              title="Look Down"
              onStart={() => setLookAxis('pitch', -1)}
              onEnd={() => setLookAxis('pitch', 0)}
            />
            <HoldButton
              label="▶"
              title="Turn Right"
              onStart={() => setLookAxis('yaw', 1)}
              onEnd={() => setLookAxis('yaw', 0)}
            />
          </div>
        </div>
      </footer>
    </div>
  );
}
