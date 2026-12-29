interface LandingPageProps {
  onNavigate: (path: string) => void;
}

export function LandingPage({ onNavigate }: LandingPageProps) {
  return (
    <main className="landing-root">
      <div className="landing-inner">
        <header className="landing-header">
          <span className="landing-eyebrow">CameraControl Lab</span>
          <h1 className="landing-title">Choose Experience</h1>
          <p className="landing-subtitle">
            Use your phone&apos;s gyroscope and spatial sensors directly on mobile or paired
            over WebRTC / WSS :443 to your laptop.
          </p>
        </header>

        <div className="landing-grid">
          <a
            href="/race"
            className="mode-card race-card"
            onClick={(e) => {
              e.preventDefault();
              onNavigate('/race');
            }}
          >
            <div className="mode-card-top">
              <span className="mode-badge race">NEW · /race</span>
              <span className="mode-arrow" aria-hidden="true">
                →
              </span>
            </div>
            <h2>POV Gyro Racing</h2>
            <p>
              First-person cockpit racing on a procedurally generated circuit powered by
              Rapier 3D physics. Tilt to steer, turn to look, and shift manually with clutch,
              brake, and gears R–6.
            </p>
            <div className="mode-tags">
              <span>Single-Phone Host</span>
              <span>QR Phone Wheel</span>
              <span>Manual Gearbox</span>
            </div>
          </a>

          <a
            href="/simulation"
            className="mode-card sim-card"
            onClick={(e) => {
              e.preventDefault();
              onNavigate('/simulation');
            }}
          >
            <div className="mode-card-top">
              <span className="mode-badge sim">BETA · /simulation</span>
              <span className="mode-arrow" aria-hidden="true">
                →
              </span>
            </div>
            <h2>3D Scene Spatial Simulation</h2>
            <p>
              Load custom .glb/.gltf models and fly a virtual cinema camera with 6DoF AR,
              3DoF Gyroscope, Touch control, 35mm focal length presets, and smoothing.
            </p>
            <div className="mode-tags">
              <span>GLB / GLTF</span>
              <span>AR &amp; Gyro</span>
              <span>Lens &amp; Smoother</span>
            </div>
          </a>
        </div>
      </div>
    </main>
  );
}
