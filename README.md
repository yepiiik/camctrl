# Three.js website that allows to load 3D scene and navigate through it by connecting smartphone as navigator that uses its built-in API to read the device position in the space

# Specification

## Tech-stack

- React
- Three.js
- WebRTC connection
- (Backend server language Node.js/Rust/Go/etc. TBD)

## Host version

The place where user loads the 3d scene and shows it. Has some navigation functionality with on-screen buttons and wasd, mouse navigation.
Should generate qr code for pairing with the navigator version.

## Navigator version

The place where user connects to the host version and uses the built-in API of the device.
Should state what navigation funcitonality it managed to access from the built-in API.

## Backend

Initially will be tested on LAN within VPN.

## Running the Beta MVP

### Prerequisites

- Node.js 20+ (v24 verified)
- `pnpm`

### Install & Start (Dev HTTPS Server)

```bash
pnpm install
pnpm dev
```

`pnpm dev` starts a single-origin HTTPS Vite server on port `5173` with:
- Auto-generated self-signed TLS certificate in `.certs/` covering `localhost`, `127.0.0.1`, and detected VPN/LAN IPv4 addresses (required by mobile browsers for WebXR and motion sensors).
- WebSocket WebRTC signaling on `/ws` (including mDNS `.local` -> direct IPv4 ICE candidate synthesis for Tailscale/VPN tunnels).
- Network interface discovery on `/api/network-info`.

### Build & Run Production Server

```bash
pnpm run build
pnpm start
```

`pnpm start` serves the built `dist/` bundle and `/ws` signaling on `https://0.0.0.0:8443` (override with `PORT`).

### Verify Signaling

```bash
pnpm run verify
```

### Pairing a Smartphone (LAN / VPN)

1. Open the Host page on your desktop (e.g. `https://localhost:5173` or the printed VPN/LAN URL).
2. Accept the one-time self-signed certificate warning.
3. In the **Pair Smartphone** panel, select the VPN (e.g. Tailscale) or LAN interface matching your phone's network and scan the QR code.
4. Accept the self-signed certificate warning once on the phone.
5. Check the **Built-in API Access Report** on the phone to see which spatial APIs are accessible:
   - **Start 6DoF Spatial (WebXR)**: true 3D position + orientation (Android Chrome w/ ARCore).
   - **Start 3DoF Orientation (Gyro)**: `DeviceOrientationEvent` / `AbsoluteOrientationSensor` fallback (iOS Safari & Android).
   - **Touch Movement**: always available to fly/strafe through the scene.
6. Use **Load .glb / .gltf** (or drag-and-drop) on the Host to load custom 3D scenes.

