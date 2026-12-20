import * as THREE from 'three';
import type {
  ApiCapabilityEntry,
  CapabilityId,
  CapabilityStatus,
  TrackingMode,
} from '../shared/protocol.ts';

type PermissionEventCtor = {
  requestPermission?: () => Promise<'granted' | 'denied'>;
};

export interface CapabilityReport {
  activeMode: TrackingMode;
  summary: string;
  entries: ApiCapabilityEntry[];
  userAgent: string;
}

export interface SpatialSample {
  mode: TrackingMode;
  quaternion: [number, number, number, number] | null;
  position: [number, number, number] | null;
}

const Q1 = new THREE.Quaternion(-Math.sqrt(0.5), 0, 0, Math.sqrt(0.5));
const ZEE = new THREE.Vector3(0, 0, 1);

function getScreenOrientationDeg(): number {
  const angle = window.screen?.orientation?.angle;
  if (typeof angle === 'number' && Number.isFinite(angle)) {
    return angle;
  }
  const legacy = (window as unknown as { orientation?: number }).orientation;
  return typeof legacy === 'number' && Number.isFinite(legacy) ? legacy : 0;
}

function getOrientationCtor(): PermissionEventCtor | undefined {
  return (window as unknown as { DeviceOrientationEvent?: PermissionEventCtor })
    .DeviceOrientationEvent;
}

function getMotionCtor(): PermissionEventCtor | undefined {
  return (window as unknown as { DeviceMotionEvent?: PermissionEventCtor }).DeviceMotionEvent;
}

export class SpatialSensorManager {
  private entries: ApiCapabilityEntry[] = [];
  private activeMode: TrackingMode = 'touch-only';
  private latestSample: SpatialSample = {
    mode: 'touch-only',
    quaternion: null,
    position: null,
  };

  private onReport: ((report: CapabilityReport) => void) | null = null;

  // WebXR state
  private xrSession: XRSession | null = null;
  private xrRefSpace: XRReferenceSpace | null = null;

  // 3DoF DeviceOrientation / DeviceMotion state
  private orientationListener: ((ev: DeviceOrientationEvent) => void) | null = null;
  private motionListener: ((ev: DeviceMotionEvent) => void) | null = null;
  private absSensor: AbsoluteOrientationSensorInstance | null = null;
  private orientationDataSeen = false;
  private motionDataSeen = false;
  private noDataTimer: number | null = null;

  // Reusable math objects
  private readonly euler = new THREE.Euler();
  private readonly quat = new THREE.Quaternion();
  private readonly q0 = new THREE.Quaternion();

  constructor(onReport?: (report: CapabilityReport) => void) {
    this.onReport = onReport ?? null;
    this.entries = this.createInitialEntries();
  }

  public getLatestSample(): SpatialSample {
    return this.latestSample;
  }

  public getReport(): CapabilityReport {
    return {
      activeMode: this.activeMode,
      summary: this.buildSummary(),
      entries: this.entries.map((e) => ({ ...e })),
      userAgent: navigator.userAgent,
    };
  }

  public async probeCapabilities(): Promise<CapabilityReport> {
    const secure = window.isSecureContext;
    this.setEntry(
      'secure-context',
      secure ? 'active' : 'insecure-context',
      secure
        ? 'HTTPS / localhost secure context active — sensor APIs unlocked.'
        : 'Insecure HTTP origin. Mobile browsers block WebXR and motion sensors outside HTTPS.'
    );

    // WebXR immersive-ar
    if (!secure) {
      this.setEntry('webxr-ar', 'insecure-context', 'Requires HTTPS secure context.');
    } else if (!('xr' in navigator) || !navigator.xr) {
      this.setEntry(
        'webxr-ar',
        'unsupported',
        'navigator.xr is not available in this browser.'
      );
    } else {
      try {
        const supported = await navigator.xr.isSessionSupported('immersive-ar');
        this.setEntry(
          'webxr-ar',
          supported ? 'available' : 'unsupported',
          supported
            ? '6DoF AR tracking supported (local reference space).'
            : 'WebXR present, but immersive-ar is not supported on this device/browser.'
        );
      } catch (err) {
        this.setEntry(
          'webxr-ar',
          'error',
          `isSessionSupported failed: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }

    // DeviceOrientationEvent
    const orientCtor = getOrientationCtor();
    if (!secure) {
      this.setEntry('device-orientation', 'insecure-context', 'Requires HTTPS secure context.');
    } else if (!('DeviceOrientationEvent' in window)) {
      this.setEntry(
        'device-orientation',
        'unsupported',
        'DeviceOrientationEvent API not exposed by this browser.'
      );
    } else if (typeof orientCtor?.requestPermission === 'function') {
      this.setEntry(
        'device-orientation',
        'permission-required',
        'Available (iOS permission prompt required on user tap).'
      );
    } else {
      this.setEntry(
        'device-orientation',
        'available',
        'Available for 3DoF gyroscope orientation.'
      );
    }

    // DeviceMotionEvent
    const motionCtor = getMotionCtor();
    if (!secure) {
      this.setEntry('device-motion', 'insecure-context', 'Requires HTTPS secure context.');
    } else if (!('DeviceMotionEvent' in window)) {
      this.setEntry(
        'device-motion',
        'unsupported',
        'DeviceMotionEvent API not exposed by this browser.'
      );
    } else if (typeof motionCtor?.requestPermission === 'function') {
      this.setEntry(
        'device-motion',
        'permission-required',
        'Available (iOS permission prompt required on user tap).'
      );
    } else {
      this.setEntry(
        'device-motion',
        'available',
        'Available for accelerometer & rotation-rate telemetry.'
      );
    }

    // AbsoluteOrientationSensor (Generic Sensor API)
    if (!secure) {
      this.setEntry(
        'absolute-orientation-sensor',
        'insecure-context',
        'Requires HTTPS secure context.'
      );
    } else if (!window.AbsoluteOrientationSensor) {
      this.setEntry(
        'absolute-orientation-sensor',
        'unsupported',
        'Generic Sensor API AbsoluteOrientationSensor not available.'
      );
    } else {
      this.setEntry(
        'absolute-orientation-sensor',
        'available',
        'Generic Sensor API quaternion stream available as fallback.'
      );
    }

    return this.emitReport();
  }

  public async startWebXR(domOverlayRoot: HTMLElement): Promise<boolean> {
    this.stop();

    if (!window.isSecureContext || !navigator.xr) {
      this.setEntry(
        'webxr-ar',
        window.isSecureContext ? 'unsupported' : 'insecure-context',
        'WebXR cannot start on this browser or origin.'
      );
      this.emitReport();
      return false;
    }

    try {
      const canvas = document.createElement('canvas');
      const gl = canvas.getContext('webgl', { xrCompatible: true });
      if (!gl) {
        this.setEntry('webxr-ar', 'error', 'Failed to create xrCompatible WebGL context.');
        this.emitReport();
        return false;
      }

      const sessionInit: XRSessionInit = {
        requiredFeatures: ['local'],
        optionalFeatures: ['dom-overlay'],
        domOverlay: { root: domOverlayRoot },
      };

      const session = await navigator.xr.requestSession('immersive-ar', sessionInit);
      this.xrSession = session;

      await session.updateRenderState({
        baseLayer: new XRWebGLLayer(session, gl),
      });

      const refSpace = await session.requestReferenceSpace('local');
      this.xrRefSpace = refSpace;

      session.addEventListener('end', () => {
        if (this.xrSession === session) {
          this.xrSession = null;
          this.xrRefSpace = null;
          this.activeMode = 'touch-only';
          this.latestSample = {
            mode: 'touch-only',
            quaternion: null,
            position: null,
          };
          this.setEntry('webxr-ar', 'available', 'WebXR session ended.');
          this.emitReport();
        }
      });

      this.activeMode = 'webxr-6dof';
      this.setEntry(
        'webxr-ar',
        'active',
        'Streaming 6DoF position + orientation via local reference space.'
      );
      this.emitReport();

      const onFrame = (_time: DOMHighResTimeStamp, frame: XRFrame) => {
        if (this.xrSession !== session || !this.xrRefSpace) return;
        const pose = frame.getViewerPose(this.xrRefSpace);
        if (pose) {
          const p = pose.transform.position;
          const q = pose.transform.orientation;
          this.latestSample = {
            mode: 'webxr-6dof',
            position: [p.x, p.y, p.z],
            quaternion: [q.x, q.y, q.z, q.w],
          };
        }
        session.requestAnimationFrame(onFrame);
      };

      session.requestAnimationFrame(onFrame);
      return true;
    } catch (err) {
      this.setEntry(
        'webxr-ar',
        'error',
        `WebXR start failed: ${err instanceof Error ? err.message : String(err)}`
      );
      this.activeMode = 'touch-only';
      this.emitReport();
      return false;
    }
  }

  public async start3DoF(): Promise<boolean> {
    this.stop();

    if (!window.isSecureContext) {
      this.setEntry('device-orientation', 'insecure-context', 'Requires HTTPS secure context.');
      this.emitReport();
      return false;
    }

    let orientAllowed = 'DeviceOrientationEvent' in window;
    let motionAllowed = 'DeviceMotionEvent' in window;

    const orientCtor = getOrientationCtor();
    if (orientAllowed && typeof orientCtor?.requestPermission === 'function') {
      try {
        const res = await orientCtor.requestPermission();
        if (res === 'granted') {
          this.setEntry('device-orientation', 'available', 'iOS orientation permission granted.');
        } else {
          orientAllowed = false;
          this.setEntry('device-orientation', 'denied', 'User denied DeviceOrientation permission.');
        }
      } catch (err) {
        orientAllowed = false;
        this.setEntry(
          'device-orientation',
          'error',
          `Permission request failed: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }

    const motionCtor = getMotionCtor();
    if (motionAllowed && typeof motionCtor?.requestPermission === 'function') {
      try {
        const res = await motionCtor.requestPermission();
        if (res === 'granted') {
          this.setEntry('device-motion', 'available', 'iOS motion permission granted.');
        } else {
          motionAllowed = false;
          this.setEntry('device-motion', 'denied', 'User denied DeviceMotion permission.');
        }
      } catch (err) {
        motionAllowed = false;
        this.setEntry(
          'device-motion',
          'error',
          `Permission request failed: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }

    this.orientationDataSeen = false;
    this.motionDataSeen = false;

    if (orientAllowed) {
      this.orientationListener = (ev: DeviceOrientationEvent) => {
        if (ev.alpha === null && ev.beta === null && ev.gamma === null) {
          return;
        }
        const alpha = THREE.MathUtils.degToRad(ev.alpha ?? 0);
        const beta = THREE.MathUtils.degToRad(ev.beta ?? 0);
        const gamma = THREE.MathUtils.degToRad(ev.gamma ?? 0);
        const orientRad = THREE.MathUtils.degToRad(getScreenOrientationDeg());

        this.euler.set(beta, alpha, -gamma, 'YXZ');
        this.quat.setFromEuler(this.euler);
        this.quat.multiply(Q1);
        this.quat.multiply(this.q0.setFromAxisAngle(ZEE, -orientRad));

        if (!this.orientationDataSeen) {
          this.orientationDataSeen = true;
          this.activeMode = 'device-orientation-3dof';
          this.setEntry(
            'device-orientation',
            'active',
            'Receiving live 3DoF gyroscope orientation samples.'
          );
          this.emitReport();
        }

        this.latestSample = {
          mode: 'device-orientation-3dof',
          quaternion: [this.quat.x, this.quat.y, this.quat.z, this.quat.w],
          position: null,
        };
      };

      window.addEventListener('deviceorientation', this.orientationListener, true);
      this.activeMode = 'device-orientation-3dof';
      this.setEntry('device-orientation', 'available', 'Listening for gyroscope samples...');
    }

    if (motionAllowed) {
      this.motionListener = (ev: DeviceMotionEvent) => {
        const hasAccel =
          ev.acceleration?.x !== null ||
          ev.accelerationIncludingGravity?.x !== null ||
          ev.rotationRate?.alpha !== null;
        if (!hasAccel) return;
        if (!this.motionDataSeen) {
          this.motionDataSeen = true;
          this.setEntry(
            'device-motion',
            'active',
            'Receiving accelerometer & rotation-rate samples.'
          );
          this.emitReport();
        }
      };
      window.addEventListener('devicemotion', this.motionListener, true);
    }

    this.noDataTimer = window.setTimeout(() => {
      if (!this.orientationDataSeen && this.activeMode !== 'webxr-6dof') {
        if (orientAllowed) {
          this.setEntry(
            'device-orientation',
            'no-hardware-data',
            'Event listener attached, but device emitted no gyroscope samples.'
          );
        }
        if (motionAllowed && !this.motionDataSeen) {
          this.setEntry(
            'device-motion',
            'no-hardware-data',
            'Event listener attached, but device emitted no motion samples.'
          );
        }

        const startedFallback = this.tryStartAbsoluteOrientationSensor();
        if (!startedFallback) {
          this.activeMode = 'touch-only';
          this.latestSample = {
            mode: 'touch-only',
            quaternion: null,
            position: null,
          };
        }
        this.emitReport();
      }
    }, 1500);

    this.emitReport();
    return orientAllowed || motionAllowed;
  }

  public stop(): void {
    if (this.noDataTimer !== null) {
      window.clearTimeout(this.noDataTimer);
      this.noDataTimer = null;
    }

    if (this.xrSession) {
      const session = this.xrSession;
      this.xrSession = null;
      this.xrRefSpace = null;
      void session.end().catch(() => {
        // ignore if already ended
      });
    }

    if (this.orientationListener) {
      window.removeEventListener('deviceorientation', this.orientationListener, true);
      this.orientationListener = null;
    }

    if (this.motionListener) {
      window.removeEventListener('devicemotion', this.motionListener, true);
      this.motionListener = null;
    }

    if (this.absSensor) {
      try {
        this.absSensor.stop();
      } catch {
        // ignore
      }
      this.absSensor = null;
    }

    this.activeMode = 'touch-only';
    this.latestSample = {
      mode: 'touch-only',
      quaternion: null,
      position: null,
    };

    for (const entry of this.entries) {
      if (entry.id !== 'secure-context' && entry.status === 'active') {
        entry.status = 'available';
        entry.detail = 'Stopped — ready to restart.';
      }
    }

    this.emitReport();
  }

  private tryStartAbsoluteOrientationSensor(): boolean {
    if (!window.AbsoluteOrientationSensor) return false;
    try {
      const sensor = new window.AbsoluteOrientationSensor({
        frequency: 60,
        referenceFrame: 'screen',
      });
      this.absSensor = sensor;

      sensor.addEventListener('reading', () => {
        if (!sensor.quaternion || sensor.quaternion.length < 4) return;
        const [x, y, z, w] = sensor.quaternion;
        if (this.activeMode !== 'sensor-quaternion-3dof') {
          this.activeMode = 'sensor-quaternion-3dof';
          this.setEntry(
            'absolute-orientation-sensor',
            'active',
            'Streaming 3DoF quaternion via Generic Sensor API.'
          );
          this.emitReport();
        }
        this.latestSample = {
          mode: 'sensor-quaternion-3dof',
          quaternion: [x, y, z, w],
          position: null,
        };
      });

      sensor.addEventListener('error', (ev) => {
        this.setEntry(
          'absolute-orientation-sensor',
          'error',
          `Sensor error: ${ev.error.name} — ${ev.error.message}`
        );
        this.emitReport();
      });

      sensor.start();
      return true;
    } catch (err) {
      this.setEntry(
        'absolute-orientation-sensor',
        'error',
        `Could not start sensor: ${err instanceof Error ? err.message : String(err)}`
      );
      return false;
    }
  }

  private createInitialEntries(): ApiCapabilityEntry[] {
    return [
      {
        id: 'secure-context',
        name: 'Secure Context (HTTPS)',
        dof: 'Prerequisite',
        status: 'available',
        detail: 'Not probed yet.',
      },
      {
        id: 'webxr-ar',
        name: 'WebXR Device API (immersive-ar)',
        dof: '6DoF (Pos + Rot)',
        status: 'available',
        detail: 'Not probed yet.',
      },
      {
        id: 'device-orientation',
        name: 'DeviceOrientationEvent',
        dof: '3DoF (Rot)',
        status: 'available',
        detail: 'Not probed yet.',
      },
      {
        id: 'device-motion',
        name: 'DeviceMotionEvent',
        dof: 'Accel + Gyro',
        status: 'available',
        detail: 'Not probed yet.',
      },
      {
        id: 'absolute-orientation-sensor',
        name: 'AbsoluteOrientationSensor',
        dof: '3DoF (Quat)',
        status: 'available',
        detail: 'Not probed yet.',
      },
    ];
  }

  private setEntry(id: CapabilityId, status: CapabilityStatus, detail: string): void {
    const entry = this.entries.find((item) => item.id === id);
    if (!entry) return;
    entry.status = status;
    entry.detail = detail;
  }

  private buildSummary(): string {
    const webxr = this.entries.find((e) => e.id === 'webxr-ar');
    const orient = this.entries.find((e) => e.id === 'device-orientation');
    const motion = this.entries.find((e) => e.id === 'device-motion');
    const abs = this.entries.find((e) => e.id === 'absolute-orientation-sensor');

    if (this.activeMode === 'webxr-6dof') {
      return 'AR control active: 6DoF Position + Orientation via WebXR (immersive-ar, local space).';
    }
    if (this.activeMode === 'device-orientation-3dof') {
      if (this.orientationDataSeen) {
        const motionNote = motion?.status === 'active' ? ' + DeviceMotion telemetry' : '';
        return `Gyroscope control active: 3DoF Orientation via DeviceOrientation API${motionNote} + touch movement.`;
      }
      return 'Gyroscope control: listening for DeviceOrientation samples...';
    }
    if (this.activeMode === 'sensor-quaternion-3dof') {
      return 'Gyroscope control active: 3DoF Orientation via AbsoluteOrientationSensor + touch movement.';
    }

    if (!window.isSecureContext) {
      return 'Touch control only — HTTPS required to unlock AR & gyroscope APIs.';
    }
    if (webxr?.status === 'available') {
      return 'Ready: AR control (WebXR 6DoF) and Gyroscope control available.';
    }
    if (orient?.status === 'permission-required' || orient?.status === 'available') {
      return 'Ready: Gyroscope control available (AR control unsupported on this browser).';
    }
    if (abs?.status === 'available') {
      return 'Ready: Gyroscope control available via AbsoluteOrientationSensor.';
    }
    return 'Touch control only — no built-in AR or gyroscope hardware sensors accessible.';
  }

  private emitReport(): CapabilityReport {
    const report = this.getReport();
    this.onReport?.(report);
    return report;
  }
}
