import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import QRCode from 'qrcode';
import { PeerSession, type PeerSessionStatus } from '../lib/webrtc.ts';
import { SpatialSensorManager } from '../lib/spatialSensors.ts';
import {
  DEFAULT_SMOOTHING,
  MAX_SMOOTHING,
  MIN_SMOOTHING,
  SMOOTHING_PRESETS,
  clampSmoothing,
  type MpCarPose,
  type MpChatMessage,
  type MpLobbyState,
  type NetworkInfoResponse,
  type NetworkInterfaceInfo,
} from '../shared/protocol.ts';
import {
  IDLE_RPM,
  LIMITER_RPM,
  REDLINE_RPM,
  TOTAL_LAPS,
} from './raceConstants.ts';
import type { RacePhysicsSnapshot } from './racePhysics.ts';
import {
  generateRandomRaceSeed,
  normalizeRaceSeed,
} from './raceTrack.ts';
import { RaceViewport, type RaceViewportHandle } from './RaceViewport.tsx';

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
  subLabel?: string;
  className?: string;
  onChange: (pressed: boolean) => void;
}

function PedalButton({ label, subLabel, className, onChange }: PedalBtnProps) {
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
      className={`race-pedal-btn ${className ?? ''} ${pressed ? 'pressed' : ''}`}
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
      <span className="race-pedal-label">{label}</span>
      {subLabel && <span className="race-pedal-sub">{subLabel}</span>}
    </button>
  );
}

export interface RaceHostMultiplayerProps {
  lobby: MpLobbyState;
  selfPlayerId: string | null;
  carIndex: number;
  rivalPoses: MpCarPose[];
  onLocalPose: (pose: MpCarPose) => void;
  onSendChat: (text: string) => void;
  onLeaveLobby: () => void;
  onReturnToLobby: () => void;
}

interface RaceHostViewProps {
  onNavigate: (path: string) => void;
  multiplayer?: RaceHostMultiplayerProps;
}

const INITIAL_SNAP: RacePhysicsSnapshot = {
  position: { x: 0, y: 0.5, z: 0 },
  yaw: 0,
  roadPitchRad: 0,
  speedMs: 0,
  speedKmh: 0,
  forwardSpeedMs: 0,
  lateralSpeedMs: 0,
  rpm: IDLE_RPM,
  gear: 1,
  clutch: 0,
  grinding: false,
  grindMessage: null,
  offTrack: false,
  onCurb: false,
  curbIntensity: 0,
  impactTrauma: 0,
  chassisRollRad: 0,
  chassisPitchRad: 0,
  steerAngle: 0,
  lap: 1,
  totalLaps: TOTAL_LAPS,
  lapTimeMs: 0,
  bestLapMs: null,
  progressPct: 0,
  raceFinished: false,
  nextCheckpoint: 1,
};

function getInitialSeed(): string {
  return normalizeRaceSeed(new URLSearchParams(window.location.search).get('seed'));
}

export function RaceHostView({ onNavigate, multiplayer }: RaceHostViewProps) {
  const viewportRef = useRef<RaceViewportHandle | null>(null);
  const sessionRef = useRef<PeerSession | null>(null);
  const sensorRef = useRef<SpatialSensorManager | null>(null);
  const gyroPollRef = useRef<number | null>(null);
  const smoothingRef = useRef<number>(DEFAULT_SMOOTHING);
  const initialSeed = multiplayer ? multiplayer.lobby.seed : getInitialSeed();
  const seedRef = useRef<string>(initialSeed);

  const [roomId] = useState<string>(getInitialRoomId);
  const [seed, setSeed] = useState<string>(() => initialSeed);
  const [seedDraft, setSeedDraft] = useState<string>(() => initialSeed);
  const [seedPopoverOpen, setSeedPopoverOpen] = useState(false);
  const [chatOpen, setChatOpen] = useState(false);
  const [chatDraft, setChatDraft] = useState('');
  const [stageInfo, setStageInfo] = useState<{ lengthKm: number; elevSpanM: number }>({
    lengthKm: 10.2,
    elevSpanM: 40,
  });

  // Sync multiplayer seed & rival car poses into the 3D viewport + Rapier physics
  useEffect(() => {
    if (!multiplayer) return;
    const mpSeed = multiplayer.lobby.seed;
    if (mpSeed !== seedRef.current) {
      seedRef.current = mpSeed;
      setSeed(mpSeed);
      setSeedDraft(mpSeed);
    }
  }, [multiplayer?.lobby.seed]);

  useEffect(() => {
    if (!multiplayer) return;
    viewportRef.current?.setRivalPoses(multiplayer.rivalPoses);
  }, [multiplayer?.rivalPoses]);
  const [engineReady, setEngineReady] = useState(false);
  const [engineError, setEngineError] = useState<string | null>(null);
  const [snap, setSnap] = useState<RacePhysicsSnapshot>(INITIAL_SNAP);
  const [remoteActive, setRemoteActive] = useState(false);
  const [autoGas, setAutoGas] = useState(false);
  const [gyroEnabled, setGyroEnabled] = useState(false);
  const [gyroHint, setGyroHint] = useState<string | null>(null);
  const [smoothing, setSmoothing] = useState<number>(DEFAULT_SMOOTHING);
  const [smoothPopoverOpen, setSmoothPopoverOpen] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [qrDrawerOpen, setQrDrawerOpen] = useState(false);
  const [copied, setCopied] = useState(false);

  const [networkInfo, setNetworkInfo] = useState<NetworkInfoResponse | null>(null);
  const [hostAddress, setHostAddress] = useState<string>(() => window.location.hostname);
  const [qrDataUrl, setQrDataUrl] = useState('');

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

  // Track touch steer arrows so both left/right work cleanly
  const steerKeysRef = useRef({ left: false, right: false });
  const syncTouchSteer = useCallback(() => {
    const steer =
      (steerKeysRef.current.right ? 1 : 0) - (steerKeysRef.current.left ? 1 : 0);
    viewportRef.current?.setTouchInput({ steer });
  }, []);

  // Fetch local LAN/VPN interfaces for QR code pairing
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
        // Fallback to window.location.hostname
      });
    return () => {
      active = false;
    };
  }, []);

  const pairingUrl = useMemo(() => {
    const protocol = window.location.protocol === 'http:' ? 'http:' : 'https:';
    const cleanHost = hostAddress.trim() || window.location.hostname;
    const portSuffix = window.location.port ? `:${window.location.port}` : '';
    return `${protocol}//${cleanHost}${portSuffix}/race?role=navigator&room=${roomId}&seed=${encodeURIComponent(seed)}`;
  }, [hostAddress, roomId, seed]);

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

  // Connect WebRTC PeerSession as host for optional paired phone controller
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
            type: 'set-smoothing',
            smoothing: smoothingRef.current,
          });
          session.sendControl({
            type: 'set-race-seed',
            seed: seedRef.current,
          });
        }
        wasControlReady = status.controlReady;
        wasControlChannelOpen = status.controlChannelOpen;
      },
      onRaceInput: (packet) => {
        viewportRef.current?.applyRemoteInput(packet);
      },
      onControl: (packet) => {
        if (packet.type === 'race-shift') {
          viewportRef.current?.shiftGear(packet.delta, packet.clutch);
        } else if (packet.type === 'race-reset-car') {
          viewportRef.current?.resetCar();
        } else if (packet.type === 'set-smoothing') {
          const clamped = clampSmoothing(packet.smoothing);
          smoothingRef.current = clamped;
          setSmoothing(clamped);
          viewportRef.current?.setSmoothing(clamped);
        } else if (packet.type === 'set-race-seed') {
          const nextSeed = normalizeRaceSeed(packet.seed);
          seedRef.current = nextSeed;
          setSeed(nextSeed);
          setSeedDraft(nextSeed);
          const url = new URL(window.location.href);
          url.searchParams.set('seed', nextSeed);
          window.history.replaceState({}, '', `${url.pathname}${url.search}`);
        } else if (packet.type === 'recenter') {
          viewportRef.current?.recenterHeadAndWheel();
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

  // Local phone gyroscope manager (for single-phone mobile Host play)
  useEffect(() => {
    const mgr = new SpatialSensorManager();
    sensorRef.current = mgr;
    void mgr.probeCapabilities();
    return () => {
      if (gyroPollRef.current !== null) {
        window.clearInterval(gyroPollRef.current);
        gyroPollRef.current = null;
      }
      mgr.stop();
      sensorRef.current = null;
    };
  }, []);

  const toggleLocalGyro = useCallback(async () => {
    const mgr = sensorRef.current;
    if (!mgr) return;
    if (gyroEnabled) {
      if (gyroPollRef.current !== null) {
        window.clearInterval(gyroPollRef.current);
        gyroPollRef.current = null;
      }
      mgr.stop();
      viewportRef.current?.setLocalGyroSample(null);
      setGyroEnabled(false);
      setGyroHint(null);
      return;
    }
    const ok = await mgr.start3DoF();
    if (!ok) {
      setGyroHint('Gyroscope unavailable or permission denied (requires HTTPS).');
      return;
    }
    setGyroEnabled(true);
    setGyroHint('Hold phone like a wheel — tilt to steer, turn to look.');
    gyroPollRef.current = window.setInterval(() => {
      const sample = mgr.getLatestSample();
      if (sample.quaternion) {
        viewportRef.current?.setLocalGyroSample(sample.quaternion);
      }
    }, 16);
  }, [gyroEnabled]);

  // Fullscreen listener
  useEffect(() => {
    const onFsChange = () => {
      setIsFullscreen(Boolean(document.fullscreenElement));
    };
    document.addEventListener('fullscreenchange', onFsChange);
    return () => document.removeEventListener('fullscreenchange', onFsChange);
  }, []);

  const toggleFullscreen = useCallback(() => {
    if (document.fullscreenElement) {
      void document.exitFullscreen().catch(() => {});
    } else {
      void document.documentElement.requestFullscreen?.().catch(() => {});
    }
  }, []);

  const handleAutoGasToggle = useCallback(() => {
    setAutoGas((prev) => {
      const next = !prev;
      viewportRef.current?.setAutoGas(next);
      return next;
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

  const applySeed = useCallback((raw: string) => {
    const nextSeed = normalizeRaceSeed(raw);
    seedRef.current = nextSeed;
    setSeed(nextSeed);
    setSeedDraft(nextSeed);
    setSeedPopoverOpen(false);
    const url = new URL(window.location.href);
    url.searchParams.set('seed', nextSeed);
    window.history.replaceState({}, '', `${url.pathname}${url.search}`);
    sessionRef.current?.sendControl({
      type: 'set-race-seed',
      seed: nextSeed,
    });
  }, []);

  const handleCopyUrl = useCallback(() => {
    void navigator.clipboard.writeText(pairingUrl).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    });
  }, [pairingUrl]);

  const interfaces: NetworkInterfaceInfo[] = networkInfo?.interfaces ?? [];
  const canNativeShare = typeof navigator.share === 'function';
  const handleShareUrl = useCallback(() => {
    if (typeof navigator.share !== 'function') return;
    void navigator
      .share({
        title: `POV Gyro Racing Wheel (#${roomId})`,
        url: pairingUrl,
      })
      .catch(() => {});
  }, [pairingUrl, roomId]);

  const rpmRatio = Math.max(0, Math.min(1, snap.rpm / LIMITER_RPM));
  const isRedline = snap.rpm >= REDLINE_RPM - 350;

  return (
    <div className="race-host-root">
      <RaceViewport
        ref={viewportRef}
        seed={seed}
        carIndex={multiplayer?.carIndex ?? 0}
        onReady={() => setEngineReady(true)}
        onStageBuilt={(info) => {
          setStageInfo({ lengthKm: info.lengthKm, elevSpanM: info.elevSpanM });
        }}
        onError={(msg) => setEngineError(msg)}
        onLocalPose={multiplayer?.onLocalPose}
        onTelemetry={(nextSnap, isRemote) => {
          setSnap(nextSnap);
          setRemoteActive(isRemote);
        }}
        onNetworkTelemetry={(pkt) => {
          sessionRef.current?.sendRaceTelemetry(pkt);
        }}
      />

      {!engineReady && !engineError && (
        <div className="race-loading-overlay">
          <div className="race-loading-card">Loading Rapier 3D Physics &amp; Circuit…</div>
        </div>
      )}

      {engineError && (
        <div className="race-loading-overlay">
          <div className="race-loading-card error">
            <p>{engineError}</p>
            <button type="button" className="ui-btn primary" onClick={() => onNavigate('/')}>
              ← Back to Menu
            </button>
          </div>
        </div>
      )}

      {/* Top HUD Bar */}
      <header className="race-topbar">
        <div className="race-top-left">
          <button
            type="button"
            className="race-chip-btn"
            onClick={() => (multiplayer ? multiplayer.onLeaveLobby() : onNavigate('/'))}
          >
            {multiplayer ? '← Lobbies' : '← Menu'}
          </button>
          <div className="race-lap-pill">
            <span>
              {multiplayer ? `CAR #${multiplayer.carIndex + 1} · ` : ''}STAGE{' '}
              {Math.round(snap.progressPct)}%
            </span>
            <strong>{formatLapTime(snap.lapTimeMs)}</strong>
            {snap.bestLapMs !== null && (
              <span className="race-best-lap">BEST {formatLapTime(snap.bestLapMs)}</span>
            )}
          </div>
          {!multiplayer && (
            <button
              type="button"
              className={`race-chip-btn ${seedPopoverOpen ? 'open' : ''}`}
              data-skip-autofs="true"
              onClick={() => {
                setSeedDraft(seed);
                setSeedPopoverOpen((v) => !v);
                setSmoothPopoverOpen(false);
              }}
            >
              Seed: {seed} ▾
            </button>
          )}
          {multiplayer && (
            <>
              <button
                type="button"
                className={`race-chip-btn ${chatOpen ? 'open' : ''}`}
                data-skip-autofs="true"
                onClick={() => setChatOpen((v) => !v)}
              >
                Chat ({multiplayer.lobby.chat.length})
              </button>
              {multiplayer.lobby.hostPlayerId === multiplayer.selfPlayerId && (
                <button
                  type="button"
                  className="race-chip-btn"
                  data-skip-autofs="true"
                  onClick={multiplayer.onReturnToLobby}
                >
                  Back to Lobby
                </button>
              )}
            </>
          )}
        </div>

        <div className="race-top-right">
          <button
            type="button"
            className={`race-chip-btn ${gyroEnabled ? 'active-gyro' : ''}`}
            onClick={() => void toggleLocalGyro()}
          >
            {gyroEnabled ? 'Gyro Wheel ON' : 'Gyro Wheel'}
          </button>
          <button
            type="button"
            className={`race-chip-btn ${smoothPopoverOpen ? 'open' : ''}`}
            data-skip-autofs="true"
            onClick={() => setSmoothPopoverOpen((v) => !v)}
          >
            {smoothing === 0 ? 'Smooth Off ▾' : `Smooth ${smoothing}% ▾`}
          </button>
          {gyroEnabled && (
            <button
              type="button"
              className="race-chip-btn"
              onClick={() => viewportRef.current?.recenterHeadAndWheel()}
            >
              Recenter
            </button>
          )}
          <button
            type="button"
            className="race-chip-btn"
            onClick={() => viewportRef.current?.resetCar()}
            title="Reset Car to Track (R)"
          >
            Reset
          </button>
          <button
            type="button"
            className={`race-chip-btn ${remoteActive ? 'active-peer' : ''}`}
            onClick={() => setQrDrawerOpen((v) => !v)}
          >
            {remoteActive ? 'Wheel Paired ●' : 'Pair Phone Wheel'}
          </button>
          <button
            type="button"
            className="race-chip-btn"
            onClick={toggleFullscreen}
            title="Toggle Fullscreen"
          >
            {isFullscreen ? 'Exit ⛶' : '⛶'}
          </button>
        </div>
      </header>

      {/* Stage Seed Popover */}
      {!multiplayer && seedPopoverOpen && (
        <>
          <div
            className="nav-popover-backdrop"
            onClick={() => setSeedPopoverOpen(false)}
          />
          <div
            className="nav-popover-card race-seed-popover"
            role="dialog"
            aria-label="Rally stage seed"
          >
            <div className="nav-popover-header">
              <span>
                Rally Stage · {stageInfo.lengthKm.toFixed(1)} km · ±
                {Math.round(stageInfo.elevSpanM * 0.5)} m
              </span>
              <button
                type="button"
                className="nav-pop-close"
                onClick={() => setSeedPopoverOpen(false)}
              >
                ✕
              </button>
            </div>
            <div className="race-seed-row">
              <input
                type="text"
                className="ui-input"
                data-skip-autofs="true"
                value={seedDraft}
                maxLength={24}
                placeholder="RALLY-01"
                onChange={(e) => setSeedDraft(e.target.value.toUpperCase())}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') applySeed(seedDraft);
                }}
              />
              <button
                type="button"
                className="ui-btn primary"
                data-skip-autofs="true"
                onClick={() => applySeed(seedDraft)}
              >
                Apply
              </button>
            </div>
            <button
              type="button"
              className="ui-btn"
              data-skip-autofs="true"
              onClick={() => applySeed(generateRandomRaceSeed())}
            >
              Random Stage
            </button>
          </div>
        </>
      )}

      {/* Multiplayer Floating In-Race Chat */}
      {multiplayer && chatOpen && (
        <aside className="mp-floating-chat">
          <div className="nav-popover-header">
            <span>Crew Chat</span>
            <button
              type="button"
              className="nav-pop-close"
              onClick={() => setChatOpen(false)}
            >
              ✕
            </button>
          </div>
          <div className="mp-chat-log">
            {multiplayer.lobby.chat.map((m: MpChatMessage) => (
              <div key={m.id} className={`mp-chat-line ${m.system ? 'system' : ''}`}>
                <strong>{m.nickname}:</strong> <span>{m.text}</span>
              </div>
            ))}
          </div>
          <form
            className="mp-chat-form"
            onSubmit={(e) => {
              e.preventDefault();
              const text = chatDraft.trim();
              if (!text) return;
              multiplayer.onSendChat(text);
              setChatDraft('');
            }}
          >
            <input
              type="text"
              className="ui-input"
              data-skip-autofs="true"
              value={chatDraft}
              maxLength={200}
              placeholder="Send message…"
              onChange={(e) => setChatDraft(e.target.value)}
            />
            <button type="submit" className="ui-btn primary" data-skip-autofs="true">
              Send
            </button>
          </form>
        </aside>
      )}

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

      {/* Alerts (Grind / Off-track / Gyro hint / Race finished) */}
      <div className="race-alert-stack">
        {snap.grinding && (
          <div className="race-alert danger">{snap.grindMessage ?? 'PRESS CLUTCH TO SHIFT!'}</div>
        )}
        {!snap.grinding && snap.offTrack && (
          <div className="race-alert warn">OFF TRACK — LOW GRIP</div>
        )}
        {!snap.grinding && !snap.offTrack && gyroHint && (
          <div className="race-alert info">{gyroHint}</div>
        )}
        {snap.raceFinished && (
          <div className="race-finish-card">
            <h2>Race Complete!</h2>
            <p>
              Best Lap:{' '}
              <strong>{snap.bestLapMs !== null ? formatLapTime(snap.bestLapMs) : '—'}</strong>
            </p>
            <div className="race-finish-actions">
              <button
                type="button"
                className="ui-btn primary"
                onClick={() => viewportRef.current?.restartRace()}
              >
                Race Again
              </button>
              <button type="button" className="ui-btn" onClick={() => onNavigate('/')}>
                Menu
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Bottom Telemetry + Controls */}
      <div className="race-bottom-layer">
        {/* Left Pedal Cluster */}
        <div className="race-pedal-cluster left">
          <div className="race-cluster-row">
            <button
              type="button"
              className={`race-auto-gas-btn ${autoGas ? 'active' : ''}`}
              data-skip-autofs="true"
              onPointerDown={(e) => {
                e.preventDefault();
                handleAutoGasToggle();
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  handleAutoGasToggle();
                }
              }}
            >
              AUTO-GAS
            </button>
          </div>
          <div className="race-cluster-row">
            <PedalButton
              label="CLUTCH"
              subLabel="SHIFT"
              className="clutch"
              onChange={(p) => viewportRef.current?.setTouchInput({ clutch: p ? 1 : 0 })}
            />
            {!gyroEnabled && !remoteActive && (
              <div className="race-steer-pad">
                <PedalButton
                  label="◄"
                  className="steer-btn"
                  onChange={(p) => {
                    steerKeysRef.current.left = p;
                    syncTouchSteer();
                  }}
                />
                <PedalButton
                  label="►"
                  className="steer-btn"
                  onChange={(p) => {
                    steerKeysRef.current.right = p;
                    syncTouchSteer();
                  }}
                />
              </div>
            )}
          </div>
        </div>

        {/* Center Cockpit Telemetry Cluster */}
        <div className={`race-telemetry-hud ${isRedline ? 'redline' : ''}`}>
          <div className="race-tel-gear">{formatGear(snap.gear)}</div>
          <div className="race-tel-main">
            <div className="race-speed-row">
              <span className="race-speed-val">{Math.round(snap.speedKmh)}</span>
              <span className="race-speed-unit">KM/H</span>
              <span className="race-rpm-val">{Math.round(snap.rpm)} RPM</span>
            </div>
            <div className="race-rpm-track">
              <div
                className={`race-rpm-fill ${isRedline ? 'hot' : ''}`}
                style={{ width: `${(rpmRatio * 100).toFixed(1)}%` }}
              />
            </div>
            <div className="race-clutch-row">
              <span>CLUTCH</span>
              <div className="race-clutch-track">
                <div
                  className="race-clutch-fill"
                  style={{ width: `${Math.round(snap.clutch * 100)}%` }}
                />
              </div>
            </div>
            <div className="race-kbd-hint">
              WASD drive · Shift/Space clutch · E/Q gear · Drag look · R reset
            </div>
          </div>
        </div>

        {/* Right Pedal Cluster */}
        <div className="race-pedal-cluster right">
          <div className="race-cluster-row right-align">
            <button
              type="button"
              className="race-gear-btn"
              data-skip-autofs="true"
              onPointerDown={(e) => {
                e.preventDefault();
                viewportRef.current?.shiftGear(-1);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  viewportRef.current?.shiftGear(-1);
                }
              }}
            >
              GEAR −
            </button>
            <button
              type="button"
              className="race-gear-btn"
              data-skip-autofs="true"
              onPointerDown={(e) => {
                e.preventDefault();
                viewportRef.current?.shiftGear(1);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  viewportRef.current?.shiftGear(1);
                }
              }}
            >
              GEAR +
            </button>
          </div>
          <div className="race-cluster-row">
            <PedalButton
              label="BRAKE"
              subLabel="S"
              className="brake"
              onChange={(p) => viewportRef.current?.setTouchInput({ brake: p ? 1 : 0 })}
            />
            <PedalButton
              label="GAS"
              subLabel="W"
              className="gas"
              onChange={(p) => viewportRef.current?.setTouchInput({ gas: p ? 1 : 0 })}
            />
          </div>
        </div>
      </div>

      {/* QR Pairing Drawer */}
      {qrDrawerOpen && (
        <>
          <div className="host-sheet-backdrop" onClick={() => setQrDrawerOpen(false)} />
          <aside className="pairing-panel race-qr-drawer">
            <div className="panel-title-row">
              <h3>Pair Phone Wheel</h3>
              <button
                type="button"
                className="nav-pop-close"
                onClick={() => setQrDrawerOpen(false)}
              >
                ✕
              </button>
            </div>
            <span className="room-badge">Room #{roomId}</span>

            {qrDataUrl && (
              <div className="qr-box">
                <img src={qrDataUrl} alt={`QR code to pair racing wheel for room ${roomId}`} />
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

            <div className="pairing-actions">
              <button type="button" className="ui-btn full" onClick={handleCopyUrl}>
                {copied ? 'Copied!' : 'Copy Link'}
              </button>
              {canNativeShare && (
                <button type="button" className="ui-btn" onClick={handleShareUrl}>
                  Share
                </button>
              )}
              <a
                className="ui-btn link-btn"
                href={`/race?role=navigator&room=${roomId}&seed=${encodeURIComponent(seed)}`}
                target="_blank"
                rel="noreferrer"
              >
                Open Local
              </a>
            </div>

            <div className="panel-section">
              <div className="lens-header-row">
                <h3>Gyro Smoother</h3>
                <span className="pill info">{smoothing === 0 ? 'Off (Raw)' : `${smoothing}%`}</span>
              </div>
              <input
                type="range"
                className="lens-range"
                min={MIN_SMOOTHING}
                max={MAX_SMOOTHING}
                step={1}
                value={smoothing}
                aria-label="Gyroscope smoothing percentage"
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

            <div className="status-grid">
              <span className="status-label">Transport</span>
              <span className={`pill ${rtcStatus.dataReady ? 'ok' : 'muted'}`}>
                {rtcStatus.transportMode === 'webrtc-p2p'
                  ? 'WebRTC P2P'
                  : rtcStatus.transportMode === 'wss-relay'
                    ? 'WSS :443'
                    : rtcStatus.signalingState}
              </span>
              <span className="status-label">Controller</span>
              <span className={`pill ${remoteActive ? 'ok' : 'warn'}`}>
                {remoteActive ? 'Streaming' : 'Waiting'}
              </span>
            </div>
            <p className="hint-text">
              Scan on your phone to turn it into a wireless gyroscope steering wheel with
              manual clutch, brake, gas, and gear shifters.
            </p>
          </aside>
        </>
      )}
    </div>
  );
}
