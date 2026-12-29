import { useCallback, useEffect, useRef, useState } from 'react';
import { PeerSession, type PeerSessionStatus } from '../lib/webrtc.ts';
import { SpatialSensorManager } from '../lib/spatialSensors.ts';
import {
  DEFAULT_SMOOTHING,
  MAX_SMOOTHING,
  MIN_SMOOTHING,
  SMOOTHING_PRESETS,
  clampSmoothing,
} from '../shared/protocol.ts';

interface MapGyroRemoteViewProps {
  roomId: string;
}

export function MapGyroRemoteView({ roomId }: MapGyroRemoteViewProps) {
  const sessionRef = useRef<PeerSession | null>(null);
  const sensorRef = useRef<SpatialSensorManager | null>(null);
  const seqRef = useRef(0);
  const gyroActiveRef = useRef(false);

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
  const [statusText, setStatusText] = useState('Tap Start Gyro to rotate the 3D rally map');
  const [smoothing, setSmoothing] = useState<number>(DEFAULT_SMOOTHING);

  useEffect(() => {
    const session = new PeerSession(roomId, 'navigator', {
      onStatus: (s) => setRtcStatus(s),
      onControl: (packet) => {
        if (packet.type === 'set-smoothing') {
          setSmoothing(clampSmoothing(packet.smoothing));
        }
      },
    });
    sessionRef.current = session;
    return () => {
      session.dispose();
      sessionRef.current = null;
    };
  }, [roomId]);

  useEffect(() => {
    const mgr = new SpatialSensorManager();
    sensorRef.current = mgr;
    void mgr.probeCapabilities();
    return () => {
      mgr.stop();
      sensorRef.current = null;
    };
  }, []);

  useEffect(() => {
    const timer = window.setInterval(() => {
      if (!gyroActiveRef.current || !sensorRef.current) return;
      const sample = sensorRef.current.getLatestSample();
      if (!sample.quaternion) return;
      sessionRef.current?.sendPose({
        type: 'pose',
        seq: ++seqRef.current,
        ts: Date.now(),
        mode: sample.mode,
        quaternion: sample.quaternion,
        position: null,
        moveInput: [0, 0, 0],
      });
    }, 24);
    return () => window.clearInterval(timer);
  }, []);

  const toggleGyro = useCallback(async () => {
    const mgr = sensorRef.current;
    if (!mgr) return;
    if (gyroActiveRef.current) {
      mgr.stop();
      gyroActiveRef.current = false;
      setGyroEnabled(false);
      setStatusText('Gyro paused');
      return;
    }
    const ok = await mgr.start3DoF();
    if (!ok) {
      setStatusText('Gyroscope unavailable or permission denied (requires HTTPS).');
      return;
    }
    gyroActiveRef.current = true;
    setGyroEnabled(true);
    setStatusText('Rotate & tilt phone to inspect the 3D stage map.');
  }, []);

  const handleSmoothing = useCallback((val: number) => {
    const clamped = clampSmoothing(val);
    setSmoothing(clamped);
    sessionRef.current?.sendControl({ type: 'set-smoothing', smoothing: clamped });
  }, []);

  return (
    <div className="map-gyro-remote-root">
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
        <span className="map-gyro-badge">CO-DRIVER MAP GYRO</span>
      </header>

      <main className="map-gyro-card">
        <h2>3D Map Gyro Remote</h2>
        <p className="hint-text">{statusText}</p>
        <div className="map-gyro-actions">
          <button
            type="button"
            className={`ui-btn big-btn ${gyroEnabled ? 'accent' : 'primary'}`}
            onClick={() => void toggleGyro()}
          >
            {gyroEnabled ? 'Stop Gyro' : 'Start Gyro'}
          </button>
          <button
            type="button"
            className="ui-btn big-btn"
            onClick={() => sessionRef.current?.sendControl({ type: 'recenter' })}
          >
            Recenter Map
          </button>
        </div>

        <div className="panel-section">
          <div className="lens-header-row">
            <h3>Gyro Smoother</h3>
            <span className="pill info">{smoothing === 0 ? 'Off' : `${smoothing}%`}</span>
          </div>
          <input
            type="range"
            className="lens-range"
            min={MIN_SMOOTHING}
            max={MAX_SMOOTHING}
            step={1}
            value={smoothing}
            onChange={(e) => handleSmoothing(Number(e.target.value))}
          />
          <div className="smoother-presets">
            {SMOOTHING_PRESETS.map((p) => (
              <button
                key={p}
                type="button"
                className={`preset-btn ${smoothing === p ? 'active' : ''}`}
                onClick={() => handleSmoothing(p)}
              >
                {p === 0 ? 'Off' : `${p}%`}
              </button>
            ))}
          </div>
        </div>
      </main>
    </div>
  );
}
