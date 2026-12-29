import { useCallback, useEffect, useRef, useState } from 'react';
import { PeerSession, type PeerSessionStatus } from '../lib/webrtc.ts';
import { SpatialSensorManager } from '../lib/spatialSensors.ts';
import {
  DEFAULT_SMOOTHING,
  MAX_SMOOTHING,
  MIN_SMOOTHING,
  SMOOTHING_PRESETS,
  clampSmoothing,
  computeSmoothingAlpha,
  type RaceTelemetryPacket,
} from '../shared/protocol.ts';
import {
  calibrateGyroQuaternion,
  extractWheelAndHeadFromQuaternion,
  type GyroCalibration,
} from './raceGyro.ts';
import { LIMITER_RPM, REDLINE_RPM, TOTAL_LAPS } from './raceConstants.ts';

interface RaceControllerViewProps {
  roomId: string;
}

function formatGear(gear: number): string {
  if (gear === -1) return 'R';
  if (gear === 0) return 'N';
  return String(gear);
}

function formatLapTime(ms: number): string {
  const totalSec = Math.max(0, ms / 1000);
  const mins = Math.floor(totalSec / 60);
  const secs = Math.floor(totalSec % 60);
  const hundredths = Math.floor((totalSec % 1) * 100);
  return `${mins}:${String(secs).padStart(2, '0')}.${String(hundredths).padStart(2, '0')}`;
}

interface PedalBtnProps {
  label: string;
  className?: string;
  onChange: (pressed: boolean) => void;
}

function ControllerPedal({ label, className, onChange }: PedalBtnProps) {
  const [pressed, setPressed] = useState(false);
  const activePointersRef = useRef<Set<number>>(new Set());

  const releasePointer = (pointerId: number) => {
    const active = activePointersRef.current;
    if (!active.delete(pointerId)) return;
    if (active.size === 0) {
      setPressed(false);
      onChange(false);
    }
  };

  return (
    <button
      type="button"
      className={`ctrl-pedal-btn ${className ?? ''} ${pressed ? 'pressed' : ''}`}
      data-skip-autofs="true"
      onPointerDown={(e) => {
        e.preventDefault();
        try {
          e.currentTarget.setPointerCapture(e.pointerId);
        } catch {
          // ignore if capture is unavailable
        }
        const active = activePointersRef.current;
        const wasEmpty = active.size === 0;
        active.add(e.pointerId);
        if (wasEmpty) {
          setPressed(true);
          onChange(true);
        }
      }}
      onPointerUp={(e) => {
        e.preventDefault();
        releasePointer(e.pointerId);
      }}
      onPointerCancel={(e) => {
        releasePointer(e.pointerId);
      }}
      onLostPointerCapture={(e) => {
        releasePointer(e.pointerId);
      }}
    >
      {label}
    </button>
  );
}

const DEFAULT_TEL: RaceTelemetryPacket = {
  type: 'race-telemetry',
  ts: 0,
  speedKmh: 0,
  rpm: 950,
  gear: 1,
  clutch: 0,
  grinding: false,
  offTrack: false,
  lap: 1,
  totalLaps: TOTAL_LAPS,
  lapTimeMs: 0,
  bestLapMs: null,
};

export function RaceControllerView({ roomId }: RaceControllerViewProps) {
  const sessionRef = useRef<PeerSession | null>(null);
  const sensorRef = useRef<SpatialSensorManager | null>(null);
  const calibRef = useRef<GyroCalibration | null>(null);
  const seqRef = useRef(0);
  const autoFsTriedRef = useRef(false);

  const pedalsRef = useRef({ gas: 0, brake: 0, clutch: 0 });
  const autoGasRef = useRef(false);
  const touchSteerRef = useRef(0);
  const gyroEnabledRef = useRef(false);
  const smoothingRef = useRef<number>(DEFAULT_SMOOTHING);
  const snapPreviewRef = useRef<boolean>(true);
  const previewRef = useRef({ steer: 0, yaw: 0, pitch: 0 });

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

  const [gyroEnabled, setGyroEnabled] = useState(false);
  const [gyroStatusText, setGyroStatusText] = useState<string>('Tap Gyro Wheel to steer with phone');
  const [autoGas, setAutoGas] = useState(false);
  const [wheelSteer, setWheelSteer] = useState(0);
  const [headYaw, setHeadYaw] = useState(0);
  const [headPitch, setHeadPitch] = useState(0);
  const [smoothing, setSmoothing] = useState<number>(DEFAULT_SMOOTHING);
  const [smoothPopoverOpen, setSmoothPopoverOpen] = useState(false);
  const [touchSteer, setTouchSteer] = useState(0);
  const [telemetry, setTelemetry] = useState<RaceTelemetryPacket>(DEFAULT_TEL);
  const [stageSeed, setStageSeed] = useState<string>(() => {
    const s = new URLSearchParams(window.location.search).get('seed');
    return s && s.trim() ? s.trim().toUpperCase() : 'RALLY-01';
  });
  const [isFullscreen, setIsFullscreen] = useState(false);

  // Sync WebRTC / WSS :443 connection
  useEffect(() => {
    const session = new PeerSession(roomId, 'navigator', {
      onStatus: (status) => {
        setRtcStatus(status);
      },
      onRaceTelemetry: (packet) => {
        setTelemetry(packet);
        if (packet.seed) {
          setStageSeed(packet.seed);
        }
      },
      onControl: (packet) => {
        if (packet.type === 'set-smoothing') {
          const clamped = clampSmoothing(packet.smoothing);
          smoothingRef.current = clamped;
          setSmoothing(clamped);
        } else if (packet.type === 'set-race-seed') {
          setStageSeed(packet.seed);
        } else if (packet.type === 'ping') {
          session.sendControl({ type: 'pong', ts: packet.ts });
        }
      },
    });
    sessionRef.current = session;
    return () => {
      session.dispose();
      sessionRef.current = null;
    };
  }, [roomId]);

  // Sensor manager setup
  useEffect(() => {
    const mgr = new SpatialSensorManager();
    sensorRef.current = mgr;
    void mgr.probeCapabilities();
    return () => {
      mgr.stop();
      sensorRef.current = null;
    };
  }, []);

  // Stream raw RaceInputPacket at ~50 Hz to Host; smooth local visual preview
  useEffect(() => {
    let lastUiUpdate = 0;
    let prevTickTime = performance.now();
    const timer = window.setInterval(() => {
      const now = performance.now();
      const dtSec = Math.min(0.1, Math.max(0.001, (now - prevTickTime) / 1000));
      prevTickTime = now;
      let steer = touchSteerRef.current;
      let yaw = 0;
      let pitch = 0;
      let gyroActive = false;

      if (gyroEnabledRef.current && sensorRef.current) {
        const sample = sensorRef.current.getLatestSample();
        if (sample.quaternion) {
          if (!calibRef.current) {
            calibRef.current = calibrateGyroQuaternion(sample.quaternion);
            snapPreviewRef.current = true;
          }
          const extracted = extractWheelAndHeadFromQuaternion(
            sample.quaternion,
            calibRef.current
          );
          steer = extracted.steer;
          yaw = extracted.headYaw;
          pitch = extracted.headPitch;
          gyroActive = true;
        }
      }

      sessionRef.current?.sendRaceInput({
        type: 'race-input',
        seq: ++seqRef.current,
        ts: Date.now(),
        gyroActive,
        steer,
        headYaw: yaw,
        headPitch: pitch,
        gas: Math.max(pedalsRef.current.gas, autoGasRef.current ? 1 : 0),
        brake: pedalsRef.current.brake,
        clutch: pedalsRef.current.clutch,
      });

      if (gyroActive) {
        const alpha =
          snapPreviewRef.current || smoothingRef.current <= 0
            ? 1
            : computeSmoothingAlpha(smoothingRef.current, dtSec);
        snapPreviewRef.current = false;
        previewRef.current.steer += (steer - previewRef.current.steer) * alpha;
        previewRef.current.yaw += (yaw - previewRef.current.yaw) * alpha;
        previewRef.current.pitch += (pitch - previewRef.current.pitch) * alpha;
      } else {
        previewRef.current.steer = steer;
        previewRef.current.yaw = 0;
        previewRef.current.pitch = 0;
        snapPreviewRef.current = true;
      }

      if (now - lastUiUpdate >= 32) {
        lastUiUpdate = now;
        setWheelSteer(previewRef.current.steer);
        setHeadYaw(previewRef.current.yaw);
        setHeadPitch(previewRef.current.pitch);
      }
    }, 20);
    return () => window.clearInterval(timer);
  }, []);

  // Fullscreen listener & auto-fullscreen on first normal tap
  useEffect(() => {
    const onFsChange = () => {
      setIsFullscreen(Boolean(document.fullscreenElement));
    };
    document.addEventListener('fullscreenchange', onFsChange);
    return () => document.removeEventListener('fullscreenchange', onFsChange);
  }, []);

  const tryAutoFullscreen = useCallback((target: EventTarget | null) => {
    if (autoFsTriedRef.current || document.fullscreenElement) return;
    if (target instanceof HTMLElement && target.closest('[data-skip-autofs="true"]')) return;
    autoFsTriedRef.current = true;
    void document.documentElement.requestFullscreen?.().catch(() => {});
  }, []);

  const toggleFullscreen = useCallback(() => {
    if (document.fullscreenElement) {
      void document.exitFullscreen().catch(() => {});
    } else {
      void document.documentElement.requestFullscreen?.().catch(() => {});
    }
  }, []);

  const toggleGyro = useCallback(async () => {
    const mgr = sensorRef.current;
    if (!mgr) return;
    if (gyroEnabledRef.current) {
      mgr.stop();
      gyroEnabledRef.current = false;
      calibRef.current = null;
      setGyroEnabled(false);
      setGyroStatusText('Touch steering slider active');
      return;
    }
    const ok = await mgr.start3DoF();
    if (!ok) {
      setGyroStatusText('Gyro unavailable — use slider below');
      return;
    }
    calibRef.current = null;
    snapPreviewRef.current = true;
    gyroEnabledRef.current = true;
    setGyroEnabled(true);
    setGyroStatusText('Tilt wheel to steer · Turn phone to look');
  }, []);

  const handleRecenter = useCallback(() => {
    const sample = sensorRef.current?.getLatestSample();
    if (sample?.quaternion) {
      calibRef.current = calibrateGyroQuaternion(sample.quaternion);
    } else {
      calibRef.current = null;
    }
    snapPreviewRef.current = true;
    sessionRef.current?.sendControl({ type: 'recenter' });
  }, []);

  const handleSmoothingChange = useCallback((nextVal: number) => {
    const clamped = clampSmoothing(nextVal);
    smoothingRef.current = clamped;
    setSmoothing(clamped);
    sessionRef.current?.sendControl({
      type: 'set-smoothing',
      smoothing: clamped,
    });
  }, []);

  const sendShift = useCallback((delta: 1 | -1) => {
    sessionRef.current?.sendControl({
      type: 'race-shift',
      delta,
      clutch: pedalsRef.current.clutch,
    });
  }, []);

  const toggleAutoGas = useCallback(() => {
    setAutoGas((prev) => {
      const next = !prev;
      autoGasRef.current = next;
      return next;
    });
  }, []);

  const rpmRatio = Math.max(0, Math.min(1, telemetry.rpm / LIMITER_RPM));
  const isRedline = telemetry.rpm >= REDLINE_RPM - 350;
  const headLookXPct = 50 - (headYaw / 1.25) * 42;
  const headLookYPct = 50 - (headPitch / 0.85) * 38;
  const wheelDeg = wheelSteer * 135;

  return (
    <div
      className={`race-ctrl-root ${isRedline ? 'redline-border' : ''}`}
      onPointerUp={(e) => tryAutoFullscreen(e.target)}
    >
      {/* Top Status & Control Bar */}
      <header className="ctrl-topbar">
        <div className="nav-conn-chip">
          <span className={`nav-conn-dot ${rtcStatus.dataReady ? 'live' : 'sync'}`} />
          <span className="nav-conn-label">
            {rtcStatus.transportMode === 'webrtc-p2p'
              ? 'P2P'
              : rtcStatus.transportMode === 'wss-relay'
                ? '443'
                : 'SYNC'}
          </span>
          <span className="nav-conn-room">#{roomId}</span>
        </div>

        <div className="ctrl-top-actions">
          <button
            type="button"
            className={`nav-icon-btn ${gyroEnabled ? 'ctrl-gyro-on' : ''}`}
            data-skip-autofs="true"
            onClick={() => void toggleGyro()}
          >
            {gyroEnabled ? 'Gyro ON' : 'Gyro Wheel'}
          </button>
          <button
            type="button"
            className={`nav-icon-btn ${smoothPopoverOpen ? 'open' : ''}`}
            data-skip-autofs="true"
            onClick={() => setSmoothPopoverOpen((v) => !v)}
          >
            {smoothing === 0 ? 'Smooth Off ▾' : `Smooth ${smoothing}% ▾`}
          </button>
          <button
            type="button"
            className="nav-icon-btn"
            data-skip-autofs="true"
            onClick={handleRecenter}
          >
            Recenter
          </button>
          <button
            type="button"
            className="nav-icon-btn"
            data-skip-autofs="true"
            onClick={() => sessionRef.current?.sendControl({ type: 'race-reset-car' })}
          >
            Reset
          </button>
          <button
            type="button"
            className="nav-icon-btn"
            data-skip-autofs="true"
            onClick={toggleFullscreen}
          >
            {isFullscreen ? 'Exit' : '⛶'}
          </button>
        </div>
      </header>

      {/* Gyro Smoother Popover */}
      {smoothPopoverOpen && (
        <>
          <div
            className="nav-popover-backdrop"
            onClick={() => setSmoothPopoverOpen(false)}
          />
          <div
            className="nav-popover-card race-smooth-popover"
            role="dialog"
            aria-label="Gyro smoother"
          >
            <div className="nav-popover-header">
              <span>Gyro Smoother · {smoothing === 0 ? 'Off' : `${smoothing}%`}</span>
              <button
                type="button"
                className="nav-pop-close"
                data-skip-autofs="true"
                onClick={() => setSmoothPopoverOpen(false)}
              >
                ✕
              </button>
            </div>
            <div className="smoother-presets">
              {SMOOTHING_PRESETS.map((preset) => (
                <button
                  key={preset}
                  type="button"
                  data-skip-autofs="true"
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
              data-skip-autofs="true"
              min={MIN_SMOOTHING}
              max={MAX_SMOOTHING}
              step={1}
              value={smoothing}
              aria-label="Gyroscope smoothing percentage"
              onChange={(e) => handleSmoothingChange(Number(e.target.value))}
            />
          </div>
        </>
      )}

      {/* Main Zero-Scroll Steering & Telemetry Deck */}
      <main className="ctrl-deck">
        {/* Left Thumb Zone */}
        <div className="ctrl-thumb-col left">
          <div className="ctrl-shift-row">
            <button
              type="button"
              className={`ctrl-auto-btn ${autoGas ? 'active' : ''}`}
              data-skip-autofs="true"
              onPointerDown={(e) => {
                e.preventDefault();
                toggleAutoGas();
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  toggleAutoGas();
                }
              }}
            >
              AUTO
            </button>
          </div>
          <ControllerPedal
            label="CLUTCH"
            className="clutch"
            onChange={(p) => {
              pedalsRef.current.clutch = p ? 1 : 0;
            }}
          />
        </div>

        {/* Center Virtual Wheel & Live Telemetry */}
        <section className="ctrl-center-stage">
          {telemetry.grinding && (
            <div className="ctrl-grind-banner">PRESS CLUTCH TO SHIFT!</div>
          )}

          <div className="ctrl-tel-strip">
            <div className="ctrl-gear-badge">{formatGear(telemetry.gear)}</div>
            <div className="ctrl-speed-block">
              <div className="ctrl-speed-line">
                <strong>{telemetry.speedKmh}</strong>
                <span>KM/H</span>
              </div>
              <div className="ctrl-lap-line">
                S{telemetry.progressPct ?? 0}% · {formatLapTime(telemetry.lapTimeMs)} · {stageSeed}
              </div>
            </div>
          </div>

          <div className="ctrl-rpm-track">
            <div
              className={`ctrl-rpm-fill ${isRedline ? 'hot' : ''}`}
              style={{ width: `${(rpmRatio * 100).toFixed(1)}%` }}
            />
          </div>

          {/* Rotating SVG Steering Wheel */}
          <div className="ctrl-wheel-wrap">
            <svg
              viewBox="0 0 200 200"
              className="ctrl-wheel-svg"
              style={{ transform: `rotate(${wheelDeg.toFixed(1)}deg)` }}
            >
              <circle
                cx="100"
                cy="100"
                r="82"
                fill="none"
                stroke="#1e293b"
                strokeWidth="18"
              />
              <circle
                cx="100"
                cy="100"
                r="82"
                fill="none"
                stroke="#334155"
                strokeWidth="14"
              />
              {/* Red 12 o'clock center stripe */}
              <path
                d="M 88 18 A 82 82 0 0 1 112 18"
                fill="none"
                stroke="#ef4444"
                strokeWidth="18"
              />
              {/* Spokes */}
              <rect x="26" y="92" width="148" height="16" rx="6" fill="#475569" />
              <rect x="91" y="100" width="18" height="78" rx="6" fill="#475569" />
              {/* Center hub */}
              <circle cx="100" cy="100" r="24" fill="#0f172a" stroke="#64748b" strokeWidth="3" />
              <circle cx="100" cy="100" r="6" fill="#38bdf8" />
            </svg>
          </div>

          {/* Driver 2D Head-Look Pad (Yaw + Pitch) */}
          <div className="ctrl-head-bar" title="Driver Head Look (Left/Right & Up/Down)">
            <span className="ctrl-head-label">HEAD LOOK</span>
            <div className="ctrl-head-track">
              <div
                className="ctrl-head-dot"
                style={{
                  left: `${headLookXPct.toFixed(1)}%`,
                  top: `${Math.max(12, Math.min(88, headLookYPct)).toFixed(1)}%`,
                }}
              />
            </div>
          </div>

          {/* Fallback Touch Steering Slider */}
          {!gyroEnabled && (
            <label className="ctrl-steer-slider-wrap" data-skip-autofs="true">
              <input
                type="range"
                min={-1}
                max={1}
                step={0.01}
                value={touchSteer}
                aria-label="Touch steering slider"
                onChange={(e) => {
                  const val = Number(e.target.value);
                  setTouchSteer(val);
                  touchSteerRef.current = val;
                }}
                onPointerUp={() => {
                  setTouchSteer(0);
                  touchSteerRef.current = 0;
                }}
                onPointerCancel={() => {
                  setTouchSteer(0);
                  touchSteerRef.current = 0;
                }}
              />
            </label>
          )}
          <span className="ctrl-status-hint">{gyroStatusText}</span>
        </section>

        {/* Right Thumb Zone */}
        <div className="ctrl-thumb-col right">
          <div className="ctrl-shift-row">
            <button
              type="button"
              className="ctrl-gear-btn"
              data-skip-autofs="true"
              onPointerDown={(e) => {
                e.preventDefault();
                sendShift(-1);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  sendShift(-1);
                }
              }}
            >
              GEAR −
            </button>
            <button
              type="button"
              className="ctrl-gear-btn"
              data-skip-autofs="true"
              onPointerDown={(e) => {
                e.preventDefault();
                sendShift(1);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  sendShift(1);
                }
              }}
            >
              GEAR +
            </button>
          </div>
          <div className="ctrl-right-pedals">
            <ControllerPedal
              label="BRAKE"
              className="brake"
              onChange={(p) => {
                pedalsRef.current.brake = p ? 1 : 0;
              }}
            />
            <ControllerPedal
              label="GAS"
              className="gas"
              onChange={(p) => {
                pedalsRef.current.gas = p ? 1 : 0;
              }}
            />
          </div>
        </div>
      </main>
    </div>
  );
}
