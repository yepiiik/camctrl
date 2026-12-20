import { useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { PeerSession, type PeerSessionStatus } from '../lib/webrtc.ts';
import { SpatialSensorManager, type CapabilityReport } from '../lib/spatialSensors.ts';
import {
  DEFAULT_FOCAL_LENGTH_MM,
  DEFAULT_SMOOTHING,
  LENS_PRESETS_MM,
  MAX_FOCAL_LENGTH_MM,
  MAX_SMOOTHING,
  MIN_FOCAL_LENGTH_MM,
  MIN_SMOOTHING,
  clampFocalLengthMm,
  clampSmoothing,
  focalLengthToHorizontalFovDeg,
  type PosePacket,
} from '../shared/protocol.ts';

interface NavigatorViewProps {
  roomId: string;
}

interface HoldPadButtonProps {
  label: string;
  onStart: () => void;
  onEnd: () => void;
  className?: string;
}

function HoldPadButton({ label, onStart, onEnd, className }: HoldPadButtonProps) {
  return (
    <button
      type="button"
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

export function NavigatorView({ roomId }: NavigatorViewProps) {
  const overlayRef = useRef<HTMLDivElement | null>(null);
  const sensorRef = useRef<SpatialSensorManager | null>(null);
  const sessionRef = useRef<PeerSession | null>(null);
  const moveInputRef = useRef<[number, number, number]>([0, 0, 0]);
  const seqRef = useRef(0);

  const [menuOpen, setMenuOpen] = useState(false);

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
    if (!menuOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setMenuOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [menuOpen]);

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
        }
        wasControlReady = status.controlReady;
        wasControlChannelOpen = status.controlChannelOpen;
      },
      onControl: (packet) => {
        if (packet.type === 'set-focal-length') {
          setFocalLengthMm(clampFocalLengthMm(packet.focalLengthMm));
        } else if (packet.type === 'set-smoothing') {
          setSmoothing(clampSmoothing(packet.smoothing));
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

    // 60Hz pose streamer over unreliable WebRTC DataChannel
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
      };
      session.sendPose(packet);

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
    setFocalLengthMm(clamped);
    sessionRef.current?.sendControl({
      type: 'set-focal-length',
      focalLengthMm: clamped,
    });
  };

  const handleSmoothingChange = (nextVal: number) => {
    const clamped = clampSmoothing(nextVal);
    setSmoothing(clamped);
    sessionRef.current?.sendControl({
      type: 'set-smoothing',
      smoothing: clamped,
    });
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
  const accessibleApiCount = report.entries.filter(
    (e) =>
      e.status === 'active' ||
      e.status === 'available' ||
      e.status === 'permission-required'
  ).length;

  const activeModeLabel =
    report.activeMode === 'webxr-6dof'
      ? '6DoF AR'
      : report.activeMode === 'device-orientation-3dof'
        ? '3DoF GYRO'
        : report.activeMode === 'sensor-quaternion-3dof'
          ? '3DoF SENSOR'
          : 'TOUCH';

  const shortCapabilityChip = isWebXR
    ? '6DoF POS+ROT'
    : report.activeMode === 'device-orientation-3dof'
      ? '3DoF GYRO'
      : report.activeMode === 'sensor-quaternion-3dof'
        ? '3DoF QUAT'
        : 'TOUCH ONLY · TAP FOR APIs';

  const horizonRoll = telemetry.quaternion ? THREE.MathUtils.clamp(-telemetry.roll, -45, 45) : 0;
  const horizonPitchPx = telemetry.quaternion
    ? THREE.MathUtils.clamp(telemetry.pitch * 0.55, -24, 24)
    : 0;

  return (
    <div ref={overlayRef} className={`nav-camera-root ${isWebXR ? 'is-webxr' : ''}`}>
      {/* Top Camera Status Bar */}
      <header className="cam-topbar">
        <div className="cam-live-group">
          <span className={`cam-live-badge ${rtcConnected ? 'live' : 'sync'}`}>
            <span className="cam-live-dot" />
            {rtcStatus.transportMode === 'webrtc-p2p'
              ? 'LIVE · P2P'
              : rtcConnected
                ? 'LIVE · 443'
                : 'SYNC'}
          </span>
          <span className="cam-room-code">#{roomId}</span>
        </div>

        <span className={`cam-mode-pill ${trackingActive ? 'active' : ''}`}>{activeModeLabel}</span>

        <button
          type="button"
          className="cam-menu-btn"
          onClick={() => setMenuOpen(true)}
          aria-expanded={menuOpen}
          aria-label="Open built-in APIs and diagnostics menu"
        >
          APIs ({accessibleApiCount}/{report.entries.length || 5}) ☰
        </button>
      </header>

      {/* Center Technical Camera HUD Viewfinder */}
      <main className="cam-viewfinder">
        <div className="vf-grid" aria-hidden="true" />
        <span className="vf-corner tl" aria-hidden="true" />
        <span className="vf-corner tr" aria-hidden="true" />
        <span className="vf-corner bl" aria-hidden="true" />
        <span className="vf-corner br" aria-hidden="true" />

        <div className="vf-top-hud">
          <span className="vf-tag">
            35MM · {focalLengthMm}MM · {hfovDeg}° · STAB {smoothing}%
          </span>
          <button
            type="button"
            className="vf-tag vf-tag-btn"
            onClick={() => setMenuOpen(true)}
          >
            {shortCapabilityChip}
          </button>
        </div>

        <div className="vf-reticle-wrap" aria-hidden="true">
          <div
            className="vf-horizon"
            style={{
              transform: `translateY(${horizonPitchPx.toFixed(1)}px) rotate(${horizonRoll.toFixed(1)}deg)`,
            }}
          />
          <div className="vf-center-ring" />
        </div>

        <div className="vf-telemetry-bar">
          <span className="vf-tel-item">
            Y/P/R{' '}
            <strong>
              {telemetry.quaternion
                ? `${telemetry.yaw.toFixed(0)}° / ${telemetry.pitch.toFixed(0)}° / ${telemetry.roll.toFixed(0)}°`
                : '— / — / —'}
            </strong>
          </span>
          <span className="vf-tel-item">
            XYZ{' '}
            <strong>
              {telemetry.position
                ? `${telemetry.position[0].toFixed(2)}, ${telemetry.position[1].toFixed(2)}, ${telemetry.position[2].toFixed(2)} m`
                : '3DoF'}
            </strong>
          </span>
        </div>
      </main>

      {/* Bottom Camera Deck */}
      <footer className="cam-deck">
        <div className="cam-mode-strip" role="tablist" aria-label="Tracking mode">
          <button
            type="button"
            role="tab"
            aria-selected={isWebXR}
            className={`cam-mode-tab ${isWebXR ? 'active' : ''}`}
            disabled={!canStartWebXR}
            onClick={() => {
              if (overlayRef.current) {
                void sensorRef.current?.startWebXR(overlayRef.current);
              }
            }}
          >
            6DoF AR
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={is3DoF}
            className={`cam-mode-tab ${is3DoF ? 'active' : ''}`}
            onClick={() => void sensorRef.current?.start3DoF()}
          >
            3DoF GYRO
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={!trackingActive}
            className={`cam-mode-tab ${!trackingActive ? 'active' : ''}`}
            onClick={() => sensorRef.current?.stop()}
          >
            TOUCH
          </button>
        </div>

        <div className="cam-lens-bar">
          <div className="cam-zoom-pills">
            {LENS_PRESETS_MM.map((preset) => {
              const isActive = focalLengthMm === preset;
              return (
                <button
                  key={preset}
                  type="button"
                  className={`cam-zoom-pill ${isActive ? 'active' : ''}`}
                  onClick={() => handleFocalLengthChange(preset)}
                >
                  {isActive ? `${preset}mm` : preset}
                </button>
              );
            })}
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

        <div className="cam-smooth-row">
          <span className="cam-smooth-label">SMOOTH</span>
          <input
            type="range"
            className="lens-range cam-smooth-range"
            min={MIN_SMOOTHING}
            max={MAX_SMOOTHING}
            step={1}
            value={smoothing}
            aria-label="Movement smoothing percentage"
            onChange={(e) => handleSmoothingChange(Number(e.target.value))}
          />
          <button
            type="button"
            className={`cam-smooth-badge ${smoothing > 0 ? 'active' : ''}`}
            onClick={() => handleSmoothingChange(smoothing > 0 ? 0 : DEFAULT_SMOOTHING)}
            title="Toggle smoother"
          >
            {smoothing === 0 ? 'OFF' : `${smoothing}%`}
          </button>
        </div>

        <div className="cam-controls-row">
          <div className="cam-dpad">
            <span />
            <HoldPadButton
              label="FWD"
              onStart={() => setMove(2, 1)}
              onEnd={() => setMove(2, 0)}
            />
            <span />
            <HoldPadButton
              label="LEFT"
              onStart={() => setMove(0, -1)}
              onEnd={() => setMove(0, 0)}
            />
            <HoldPadButton
              label="BACK"
              onStart={() => setMove(2, -1)}
              onEnd={() => setMove(2, 0)}
            />
            <HoldPadButton
              label="RIGHT"
              onStart={() => setMove(0, 1)}
              onEnd={() => setMove(0, 0)}
            />
          </div>

          <div className="cam-shutter-wrap">
            <button
              type="button"
              className="cam-shutter-btn"
              title="Recenter Camera"
              aria-label="Recenter camera"
              onClick={() => sessionRef.current?.sendControl({ type: 'recenter' })}
            >
              <span className="cam-shutter-inner" />
            </button>
            <span className="cam-shutter-label">RECENTER</span>
          </div>

          <div className="cam-vert-pad">
            <HoldPadButton
              label="UP"
              onStart={() => setMove(1, 1)}
              onEnd={() => setMove(1, 0)}
            />
            <HoldPadButton
              label="DOWN"
              onStart={() => setMove(1, -1)}
              onEnd={() => setMove(1, 0)}
            />
          </div>
        </div>
      </footer>

      {/* Scrollable APIs & Diagnostics Sheet */}
      {menuOpen && (
        <div className="cam-sheet-backdrop" onClick={() => setMenuOpen(false)}>
          <div
            className="cam-sheet"
            role="dialog"
            aria-modal="true"
            aria-label="Built-in APIs and camera menu"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="cam-sheet-header">
              <h2>Built-in APIs &amp; Camera Menu</h2>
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
                <div className="nav-card-title">Sensor Controls</div>
                <div className="nav-actions">
                  <button
                    type="button"
                    className="ui-btn primary big-btn"
                    disabled={!canStartWebXR}
                    onClick={() => {
                      if (overlayRef.current) {
                        void sensorRef.current?.startWebXR(overlayRef.current);
                      }
                    }}
                  >
                    Start 6DoF Spatial (WebXR)
                  </button>
                  <button
                    type="button"
                    className="ui-btn accent big-btn"
                    onClick={() => void sensorRef.current?.start3DoF()}
                  >
                    Start 3DoF Orientation (Gyro)
                  </button>
                  <div className="nav-action-row">
                    <button
                      type="button"
                      className="ui-btn full"
                      onClick={() => sensorRef.current?.stop()}
                    >
                      Stop Sensors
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
                <div className="nav-card-title">Connection &amp; Stream Diagnostics</div>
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
                    className={`pill ${rtcStatus.poseChannelOpen && rtcStatus.controlChannelOpen ? 'ok' : 'muted'}`}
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
                    <span className="tel-label">Quaternion (x, y, z, w)</span>
                    <div className="tel-value">
                      {telemetry.quaternion
                        ? telemetry.quaternion.map((v) => v.toFixed(3)).join(', ')
                        : '—'}
                    </div>
                  </div>
                  <div>
                    <span className="tel-label">6DoF Position (m)</span>
                    <div className="tel-value">
                      {telemetry.position
                        ? telemetry.position.map((v) => v.toFixed(3)).join(', ')
                        : '3DoF / Touch only'}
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
