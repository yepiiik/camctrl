import assert from 'node:assert/strict';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import WebSocket from 'ws';
import * as THREE from 'three';
import { getOrCreateCerts } from '../server/certs.ts';
import { getLocalInterfaces } from '../server/network.ts';
import { attachSignalingServer } from '../server/signaling.ts';
import { base64ToUint8Array, uint8ToBase64 } from '../src/lib/sceneUtils.ts';
import {
  calibrateGyroQuaternion,
  extractWheelAndHeadFromQuaternion,
} from '../src/race/raceGyro.ts';
import { ensureRapierInit, RacePhysicsWorld } from '../src/race/racePhysics.ts';
import {
  EMBANKMENT_OUTER_OFFSET,
  TRACK_HALF_WIDTH,
  buildRaceTrack,
} from '../src/race/raceTrack.ts';
import {
  DEFAULT_FOCAL_LENGTH_MM,
  DEFAULT_SMOOTHING,
  MAX_FOCAL_LENGTH_MM,
  MAX_SMOOTHING,
  MIN_FOCAL_LENGTH_MM,
  MIN_SMOOTHING,
  SCENE_CHUNK_BYTES,
  clampFocalLengthMm,
  clampSmoothing,
  computeSmoothingAlpha,
  focalLengthToHorizontalFovDeg,
  type HostCameraPacket,
  type NetworkInfoResponse,
  type RaceInputPacket,
  type RaceTelemetryPacket,
  type ServerSignalMessage,
} from '../src/shared/protocol.ts';

function fetchNetworkInfo(port: number): Promise<NetworkInfoResponse> {
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        host: '127.0.0.1',
        port,
        path: '/api/network-info',
        method: 'GET',
        rejectUnauthorized: false,
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          body += chunk;
        });
        res.on('end', () => {
          try {
            assert.equal(res.statusCode, 200, `Expected 200, got ${res.statusCode}`);
            resolve(JSON.parse(body) as NetworkInfoResponse);
          } catch (err) {
            reject(err);
          }
        });
      }
    );
    req.on('error', reject);
    req.end();
  });
}

function createWsClient(port: number): Promise<{
  ws: WebSocket;
  nextMessage: (predicate: (m: ServerSignalMessage) => boolean) => Promise<ServerSignalMessage>;
}> {
  const ws = new WebSocket(`wss://127.0.0.1:${port}/ws`, { rejectUnauthorized: false });
  const queue: ServerSignalMessage[] = [];
  const waiters: Array<{
    predicate: (m: ServerSignalMessage) => boolean;
    resolve: (m: ServerSignalMessage) => void;
  }> = [];

  ws.on('message', (raw) => {
    const msg = JSON.parse(raw.toString('utf8')) as ServerSignalMessage;
    const idx = waiters.findIndex((w) => w.predicate(msg));
    if (idx !== -1) {
      const [waiter] = waiters.splice(idx, 1);
      waiter.resolve(msg);
    } else {
      queue.push(msg);
    }
  });

  const nextMessage = (predicate: (m: ServerSignalMessage) => boolean) => {
    const idx = queue.findIndex(predicate);
    if (idx !== -1) {
      const [msg] = queue.splice(idx, 1);
      return Promise.resolve(msg);
    }
    return new Promise<ServerSignalMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error('Timed out waiting for signaling message'));
      }, 4000);
      waiters.push({
        predicate,
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        },
      });
    });
  };

  return new Promise((resolve, reject) => {
    ws.once('open', () => resolve({ ws, nextMessage }));
    ws.once('error', reject);
  });
}

async function main(): Promise<void> {
  const certs = getOrCreateCerts();
  assert.ok(certs.cert.includes('BEGIN CERTIFICATE'), 'Certificate PEM missing');
  assert.ok(certs.key.includes('PRIVATE KEY'), 'Private key PEM missing');

  const server = https.createServer({ key: certs.key, cert: certs.cert }, (req, res) => {
    if (req.url === '/api/network-info') {
      const port = (server.address() as AddressInfo).port;
      const payload: NetworkInfoResponse = {
        port,
        protocol: 'https',
        publicMode: false,
        interfaces: getLocalInterfaces(),
      };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(payload));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  attachSignalingServer(server);

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;

  let hostClient: Awaited<ReturnType<typeof createWsClient>> | null = null;
  let navClient: Awaited<ReturnType<typeof createWsClient>> | null = null;

  try {
    // 1. Verify /api/network-info over HTTPS
    const netInfo = await fetchNetworkInfo(port);
    assert.equal(netInfo.protocol, 'https');
    assert.equal(netInfo.port, port);
    assert.ok(Array.isArray(netInfo.interfaces), 'interfaces should be an array');
    console.log(
      `[PASS] /api/network-info returned ${netInfo.interfaces.length} interface(s):`,
      netInfo.interfaces.map((i) => `${i.category}:${i.address}`).join(', ') || '(none)'
    );

    // 2. Connect Host & Navigator
    hostClient = await createWsClient(port);
    hostClient.ws.send(JSON.stringify({ type: 'join-room', roomId: 'TEST01', role: 'host' }));
    const hostJoined = await hostClient.nextMessage((m) => m.type === 'room-joined');
    assert.equal(hostJoined.type, 'room-joined');
    assert.equal(hostJoined.peerConnected, false);

    navClient = await createWsClient(port);
    navClient.ws.send(JSON.stringify({ type: 'join-room', roomId: 'TEST01', role: 'navigator' }));
    const navJoined = await navClient.nextMessage((m) => m.type === 'room-joined');
    assert.equal(navJoined.type, 'room-joined');
    assert.equal(navJoined.peerConnected, true);

    const hostSawPeer = await hostClient.nextMessage((m) => m.type === 'peer-joined');
    assert.equal(hostSawPeer.type, 'peer-joined');
    assert.equal(hostSawPeer.role, 'navigator');
    console.log('[PASS] Room join & peer-joined events');

    // 3. Verify SDP offer / answer relay
    const fakeOffer = { type: 'offer' as const, sdp: 'v=0\r\nfake-offer\r\n' };
    hostClient.ws.send(
      JSON.stringify({ type: 'webrtc-offer', roomId: 'TEST01', sdp: fakeOffer })
    );
    const relayedOffer = await navClient.nextMessage((m) => m.type === 'webrtc-offer');
    assert.equal(relayedOffer.type, 'webrtc-offer');
    assert.equal(relayedOffer.sdp.sdp, fakeOffer.sdp);

    const fakeAnswer = { type: 'answer' as const, sdp: 'v=0\r\nfake-answer\r\n' };
    navClient.ws.send(
      JSON.stringify({ type: 'webrtc-answer', roomId: 'TEST01', sdp: fakeAnswer })
    );
    const relayedAnswer = await hostClient.nextMessage((m) => m.type === 'webrtc-answer');
    assert.equal(relayedAnswer.type, 'webrtc-answer');
    assert.equal(relayedAnswer.sdp.sdp, fakeAnswer.sdp);
    console.log('[PASS] WebRTC offer/answer relay');

    // 4. Verify ICE relay + mDNS (.local) VPN candidate synthesis
    const mdnsCandidate = {
      candidate:
        'candidate:123456789 1 udp 2122260223 abcdef01-2345-6789-abcd-ef0123456789.local 54321 typ host generation 0',
      sdpMid: '0',
      sdpMLineIndex: 0,
    };
    hostClient.ws.send(
      JSON.stringify({ type: 'webrtc-ice', roomId: 'TEST01', candidate: mdnsCandidate })
    );
    const firstIce = await navClient.nextMessage((m) => m.type === 'webrtc-ice');
    assert.equal(firstIce.type, 'webrtc-ice');
    assert.equal(firstIce.candidate.candidate, mdnsCandidate.candidate);

    if (netInfo.interfaces.length > 0) {
      const synthIce = await navClient.nextMessage((m) => m.type === 'webrtc-ice');
      assert.equal(synthIce.type, 'webrtc-ice');
      assert.ok(
        synthIce.candidate.candidate?.includes(netInfo.interfaces[0].address),
        `Expected synthesized direct-IP candidate containing ${netInfo.interfaces[0].address}, got: ${synthIce.candidate.candidate}`
      );
      assert.ok(!synthIce.candidate.candidate?.includes('.local'), 'Synthesized candidate should not contain .local');
      console.log('[PASS] ICE relay + mDNS direct-IP candidate synthesis');
    } else {
      console.log('[PASS] ICE relay (no non-internal IPv4 interface available for mDNS synthesis check)');
    }

    // 5. Verify WSS relay for pose & control over :443/ws
    const samplePose = {
      type: 'pose' as const,
      seq: 1,
      ts: Date.now(),
      mode: 'touch-only' as const,
      quaternion: [0, 0, 0, 1] as [number, number, number, number],
      position: [1, 2, 3] as [number, number, number],
      moveInput: [0, 0, 1] as [number, number, number],
    };
    navClient.ws.send(
      JSON.stringify({ type: 'relay-pose', roomId: 'TEST01', packet: samplePose })
    );
    const relayedPose = await hostClient.nextMessage((m) => m.type === 'relay-pose');
    assert.equal(relayedPose.type, 'relay-pose');
    assert.equal(relayedPose.packet.seq, 1);
    assert.deepEqual(relayedPose.packet.position, [1, 2, 3]);

    const sampleCtrl = { type: 'set-focal-length' as const, focalLengthMm: 85 };
    hostClient.ws.send(
      JSON.stringify({ type: 'relay-control', roomId: 'TEST01', packet: sampleCtrl })
    );
    const relayedCtrl = await navClient.nextMessage((m) => m.type === 'relay-control');
    assert.equal(relayedCtrl.type, 'relay-control');
    assert.equal(relayedCtrl.packet.type, 'set-focal-length');
    assert.equal(relayedCtrl.packet.focalLengthMm, 85);

    const sampleHostCam: HostCameraPacket = {
      type: 'host-camera',
      ts: Date.now(),
      position: [0.5, 2.2, 7.5],
      quaternion: [0, 0, 0, 1],
      near: 0.05,
      far: 400,
      focalLengthMm: 35,
      snap: true,
    };
    hostClient.ws.send(
      JSON.stringify({ type: 'relay-host-camera', roomId: 'TEST01', packet: sampleHostCam })
    );
    const relayedCam = await navClient.nextMessage((m) => m.type === 'relay-host-camera');
    assert.equal(relayedCam.type, 'relay-host-camera');
    assert.equal(relayedCam.packet.focalLengthMm, 35);
    assert.equal(relayedCam.packet.snap, true);
    assert.deepEqual(relayedCam.packet.position, [0.5, 2.2, 7.5]);

    const sampleRaceInput: RaceInputPacket = {
      type: 'race-input',
      seq: 7,
      ts: Date.now(),
      gyroActive: true,
      steer: 0.42,
      headYaw: -0.25,
      headPitch: 0.18,
      gas: 0.9,
      brake: 0,
      clutch: 0,
    };
    navClient.ws.send(
      JSON.stringify({ type: 'relay-race-input', roomId: 'TEST01', packet: sampleRaceInput })
    );
    const relayedRaceInput = await hostClient.nextMessage((m) => m.type === 'relay-race-input');
    assert.equal(relayedRaceInput.type, 'relay-race-input');
    assert.equal(relayedRaceInput.packet.seq, 7);
    assert.equal(relayedRaceInput.packet.steer, 0.42);
    assert.equal(relayedRaceInput.packet.headYaw, -0.25);
    assert.equal(relayedRaceInput.packet.headPitch, 0.18);

    const sampleRaceTel: RaceTelemetryPacket = {
      type: 'race-telemetry',
      ts: Date.now(),
      speedKmh: 112,
      rpm: 6200,
      gear: 3,
      clutch: 0,
      grinding: false,
      offTrack: false,
      lap: 2,
      totalLaps: 3,
      lapTimeMs: 42150,
      bestLapMs: 39800,
    };
    hostClient.ws.send(
      JSON.stringify({ type: 'relay-race-telemetry', roomId: 'TEST01', packet: sampleRaceTel })
    );
    const relayedRaceTel = await navClient.nextMessage((m) => m.type === 'relay-race-telemetry');
    assert.equal(relayedRaceTel.type, 'relay-race-telemetry');
    assert.equal(relayedRaceTel.packet.speedKmh, 112);
    assert.equal(relayedRaceTel.packet.gear, 3);
    console.log(
      '[PASS] WSS relay-pose, relay-control, relay-host-camera & race input/telemetry forwarding'
    );

    // 5b. Verify base64 scene chunking round-trip on 100,000-byte payload
    const source = new Uint8Array(100_000);
    for (let i = 0; i < source.length; i++) source[i] = i % 251;
    const chunks: Uint8Array[] = [];
    for (let offset = 0; offset < source.length; offset += SCENE_CHUNK_BYTES) {
      const slice = source.subarray(offset, Math.min(offset + SCENE_CHUNK_BYTES, source.length));
      chunks.push(base64ToUint8Array(uint8ToBase64(slice)));
    }
    const rebuilt = new Uint8Array(source.length);
    let cursor = 0;
    for (const c of chunks) {
      rebuilt.set(c, cursor);
      cursor += c.length;
    }
    assert.deepEqual(rebuilt, source);
    console.log(`[PASS] Scene base64 chunking round-trip (${chunks.length} chunks, ${source.length} bytes)`);

    // 6. Verify peer-left notification
    navClient.ws.close();
    const leftMsg = await hostClient.nextMessage((m) => m.type === 'peer-left');
    assert.equal(leftMsg.type, 'peer-left');
    assert.equal(leftMsg.role, 'navigator');
    console.log('[PASS] peer-left notification');

    // 6. Verify focal length helper clamping & HFOV math
    assert.equal(clampFocalLengthMm(5), MIN_FOCAL_LENGTH_MM);
    assert.equal(clampFocalLengthMm(500), MAX_FOCAL_LENGTH_MM);
    assert.equal(clampFocalLengthMm(Number.NaN), DEFAULT_FOCAL_LENGTH_MM);
    assert.equal(clampFocalLengthMm(49.6), 50);
    const hfov24 = focalLengthToHorizontalFovDeg(24);
    assert.ok(hfov24 > 72 && hfov24 < 74, `Expected 24mm HFOV around 72.2 deg, got ${hfov24}`);
    console.log(`[PASS] Focal length helpers (24mm => ${hfov24.toFixed(1)}° HFOV)`);

    // 7. Verify movement smoother helpers & frame-rate independence
    assert.equal(clampSmoothing(-10), MIN_SMOOTHING);
    assert.equal(clampSmoothing(150), MAX_SMOOTHING);
    assert.equal(clampSmoothing(Number.NaN), DEFAULT_SMOOTHING);
    assert.equal(computeSmoothingAlpha(0, 0.016), 1);
    const a20 = computeSmoothingAlpha(20, 0.016);
    const a50 = computeSmoothingAlpha(50, 0.016);
    const a90 = computeSmoothingAlpha(90, 0.016);
    assert.ok(a20 > a50 && a50 > a90, `Expected monotonic damping: ${a20}, ${a50}, ${a90}`);
    const twoSmallSteps = Math.pow(1 - computeSmoothingAlpha(50, 0.01), 2);
    const oneBigStep = 1 - computeSmoothingAlpha(50, 0.02);
    assert.ok(
      Math.abs(twoSmallSteps - oneBigStep) < 1e-9,
      `Expected frame-rate independence: ${twoSmallSteps} vs ${oneBigStep}`
    );
    console.log('[PASS] Movement smoother helpers & frame-rate independence');

    // 8. Verify race gyro quaternion decoupling (wheel roll vs. head-look yaw)
    const neutralEuler = new THREE.Euler(-0.52, 0, 0, 'YXZ'); // phone held ~30 deg tilted back
    const neutralQuat = new THREE.Quaternion().setFromEuler(neutralEuler);
    const calib = calibrateGyroQuaternion([
      neutralQuat.x,
      neutralQuat.y,
      neutralQuat.z,
      neutralQuat.w,
    ]);
    const neutralSample = extractWheelAndHeadFromQuaternion(
      [neutralQuat.x, neutralQuat.y, neutralQuat.z, neutralQuat.w],
      calib
    );
    assert.equal(neutralSample.steer, 0);
    assert.equal(neutralSample.headYaw, 0);
    assert.equal(neutralSample.headPitch, 0);

    // Pure head-look left by 30 deg around world +Y
    const yawLeftQ = new THREE.Quaternion()
      .setFromAxisAngle(new THREE.Vector3(0, 1, 0), THREE.MathUtils.degToRad(30))
      .multiply(neutralQuat);
    const yawLeftSample = extractWheelAndHeadFromQuaternion(
      [yawLeftQ.x, yawLeftQ.y, yawLeftQ.z, yawLeftQ.w],
      calib
    );
    assert.ok(yawLeftSample.headYaw > 0.4, `Expected positive headYaw (left), got ${yawLeftSample.headYaw}`);
    assert.ok(Math.abs(yawLeftSample.steer) < 0.01, `Expected zero steer bleed on head turn, got ${yawLeftSample.steer}`);
    assert.ok(Math.abs(yawLeftSample.headPitch) < 0.01, `Expected zero headPitch bleed on head turn, got ${yawLeftSample.headPitch}`);

    // Pure steering wheel turn RIGHT (clockwise around phone's screen normal by 25 deg)
    const screenFwd = new THREE.Vector3(0, 0, -1).applyQuaternion(neutralQuat);
    const steerRightQ = new THREE.Quaternion()
      .setFromAxisAngle(screenFwd, THREE.MathUtils.degToRad(25))
      .multiply(neutralQuat);
    const steerRightSample = extractWheelAndHeadFromQuaternion(
      [steerRightQ.x, steerRightQ.y, steerRightQ.z, steerRightQ.w],
      calib
    );
    assert.ok(steerRightSample.steer > 0.35, `Expected positive steer (right), got ${steerRightSample.steer}`);
    assert.ok(Math.abs(steerRightSample.headYaw) < 0.01, `Expected zero headYaw bleed on wheel roll, got ${steerRightSample.headYaw}`);
    assert.ok(Math.abs(steerRightSample.headPitch) < 0.01, `Expected zero headPitch bleed on wheel roll, got ${steerRightSample.headPitch}`);

    // Pure head-pitch UP (+25 deg around camera local right axis)
    const screenRight = new THREE.Vector3(1, 0, 0).applyQuaternion(neutralQuat);
    const pitchUpQ = new THREE.Quaternion()
      .setFromAxisAngle(screenRight, THREE.MathUtils.degToRad(25))
      .multiply(neutralQuat);
    const pitchUpSample = extractWheelAndHeadFromQuaternion(
      [pitchUpQ.x, pitchUpQ.y, pitchUpQ.z, pitchUpQ.w],
      calib
    );
    assert.ok(pitchUpSample.headPitch > 0.35, `Expected positive headPitch (up), got ${pitchUpSample.headPitch}`);
    assert.ok(Math.abs(pitchUpSample.steer) < 0.01, `Expected zero steer bleed on pitch up, got ${pitchUpSample.steer}`);
    assert.ok(Math.abs(pitchUpSample.headYaw) < 0.01, `Expected zero headYaw bleed on pitch up, got ${pitchUpSample.headYaw}`);

    // Pure head-pitch DOWN (-25 deg around camera local right axis)
    const pitchDownQ = new THREE.Quaternion()
      .setFromAxisAngle(screenRight, THREE.MathUtils.degToRad(-25))
      .multiply(neutralQuat);
    const pitchDownSample = extractWheelAndHeadFromQuaternion(
      [pitchDownQ.x, pitchDownQ.y, pitchDownQ.z, pitchDownQ.w],
      calib
    );
    assert.ok(pitchDownSample.headPitch < -0.35, `Expected negative headPitch (down), got ${pitchDownSample.headPitch}`);
    assert.ok(Math.abs(pitchDownSample.steer) < 0.01, `Expected zero steer bleed on pitch down, got ${pitchDownSample.steer}`);
    assert.ok(Math.abs(pitchDownSample.headYaw) < 0.01, `Expected zero headYaw bleed on pitch down, got ${pitchDownSample.headYaw}`);

    console.log(
      `[PASS] Race gyro decoupling (yawLeft headYaw=${yawLeftSample.headYaw.toFixed(2)}; wheelRight steer=${steerRightSample.steer.toFixed(2)}; pitchUp=${pitchUpSample.headPitch.toFixed(2)}; pitchDown=${pitchDownSample.headPitch.toFixed(2)})`
    );

    // 9. Verify seeded procedural 3D rally generator determinism, scale & non-intersection
    const rallyA1 = buildRaceTrack('MONTE-42');
    const rallyA2 = buildRaceTrack('MONTE-42');
    const rallyB = buildRaceTrack('WALES-99');
    assert.equal(rallyA1.length, rallyA2.length, 'Same seed must produce identical track length');
    assert.deepEqual(
      rallyA1.frames[500].position.toArray(),
      rallyA2.frames[500].position.toArray(),
      'Same seed must produce identical 3D spline positions'
    );
    assert.notEqual(
      Math.round(rallyA1.length * 100),
      Math.round(rallyB.length * 100),
      'Different seeds must generate distinct rally stages'
    );
    assert.ok(
      rallyA1.length >= 9600,
      `Expected >= 9.6 km encircled rally stage (5+ min race), got ${(rallyA1.length / 1000).toFixed(2)} km`
    );
    const elevSpan = rallyA1.maxElevation - rallyA1.minElevation;
    assert.ok(elevSpan >= 18, `Expected >= 18 m 3D elevation relief, got ${elevSpan.toFixed(1)} m`);
    const closeDist = rallyA1.frames[0].position.distanceTo(
      rallyA1.frames[rallyA1.frames.length - 1].position
    );
    assert.ok(closeDist < 20, `Expected closed rally loop (< 20 m gap), got ${closeDist.toFixed(1)} m`);

    // Check non-adjacent corridor clearance so the loop never self-intersects
    let minNonAdjDist = Number.POSITIVE_INFINITY;
    for (let i = 0; i < rallyA1.frames.length; i += 8) {
      const pi = rallyA1.frames[i].position;
      for (let j = i + 40; j < rallyA1.frames.length; j += 8) {
        if (rallyA1.frames.length - (j - i) < 40) continue;
        const pj = rallyA1.frames[j].position;
        const d = Math.hypot(pi.x - pj.x, pi.z - pj.z);
        if (d < minNonAdjDist) minNonAdjDist = d;
      }
    }
    assert.ok(
      minNonAdjDist > 20,
      `Expected non-intersecting rally corridor (> 20 m clearance), got ${minNonAdjDist.toFixed(1)} m`
    );
    assert.ok(
      TRACK_HALF_WIDTH >= 7.0,
      `Expected road width >= 14 m (3 rally cars abreast), got ${(TRACK_HALF_WIDTH * 2).toFixed(1)} m`
    );

    // Verify non-folding embankment Jacobian & zero road intrusion across multiple seeds
    for (const s of ['RALLY-01', 'MONTE-42', 'WALES-99']) {
      const trk = buildRaceTrack(s);
      let maxCurvProd = 0;
      for (let i = 0; i < trk.frames.length; i++) {
        const f = trk.frames[i];
        const prod = Math.abs(f.curvature) * EMBANKMENT_OUTER_OFFSET;
        if (prod > maxCurvProd) maxCurvProd = prod;
        if (i % 4 === 0) {
          for (const side of [-1, 1]) {
            const cx = f.position.x + f.right.x * side * 11.4;
            const cz = f.position.z + f.right.z * side * 11.4;
            const check = trk.sampleProximity(cx, cz);
            assert.ok(
              check.absLateral > TRACK_HALF_WIDTH + 1.5,
              `Seed ${s} frame ${i} berm crest intruded on road (absLateral=${check.absLateral.toFixed(2)})`
            );
          }
        }
      }
      assert.ok(
        maxCurvProd < 0.92,
        `Seed ${s} curvature too sharp for non-folding embankment (max |k|*W=${maxCurvProd.toFixed(3)})`
      );
    }

    console.log(
      `[PASS] Seeded 3D rally generator ('${rallyA1.seed}': ${(rallyA1.length / 1000).toFixed(2)} km, ${(TRACK_HALF_WIDTH * 2).toFixed(0)} m wide, ${elevSpan.toFixed(1)} m relief, min clearance ${minNonAdjDist.toFixed(1)} m, non-folding verified)`
    );

    // 10. Verify headless Rapier 3D RacePhysicsWorld gearbox + clutch + forward acceleration
    await ensureRapierInit();
    const track = buildRaceTrack('RALLY-01');
    const physics = new RacePhysicsWorld(track);
    try {
      assert.equal(physics.getGear(), 1);
      // Launch from standstill in 1st gear with clutch released for 1.0s
      let snap = physics.getSnapshot();
      for (let i = 0; i < 60; i++) {
        snap = physics.step(1 / 60, { steer: 0, gas: 1, brake: 0, clutch: 0 });
      }
      assert.ok(
        snap.speedKmh > 20 && snap.forwardSpeedMs > 5.5,
        `Expected car to accelerate forward in 1st gear, got speedKmh=${snap.speedKmh.toFixed(1)}`
      );

      // Attempting 1 -> 2 without clutch must fail and trigger grind
      const shiftNoClutch = physics.shiftGear(1);
      assert.equal(shiftNoClutch, false);
      assert.equal(physics.getGear(), 1);
      const afterGrind = physics.getSnapshot();
      assert.equal(afterGrind.grinding, true);

      // Step with clutch pressed, then shift 1 -> 2
      physics.step(1 / 60, { steer: 0, gas: 0, brake: 0, clutch: 1 });
      const shiftWithClutch = physics.shiftGear(1);
      assert.equal(shiftWithClutch, true);
      assert.equal(physics.getGear(), 2);

      // Verify instant clutch override shifts cleanly 2 -> 3 without a prior step
      physics.step(1 / 60, { steer: 0, gas: 0, brake: 0, clutch: 0 });
      const shiftInstantClutch = physics.shiftGear(1, 1);
      assert.equal(shiftInstantClutch, true);
      assert.equal(physics.getGear(), 3);

      // Test realistic 1st -> 2nd (~90 km/h) -> 3rd upshift climbs continuously (no 75 km/h wall)
      const autoSteer = (s: ReturnType<typeof physics.getSnapshot>): number => {
        const prox = track.sampleProximity(s.position.x, s.position.z);
        const headingRight = Math.sin(s.yaw) * prox.right.x + Math.cos(s.yaw) * prox.right.z;
        return Math.max(-1, Math.min(1, -headingRight * 2.2 - prox.lateralOffset * 0.12));
      };
      physics.restartRace();
      let runSnap = physics.getSnapshot();
      for (let i = 0; i < 600 && runSnap.speedKmh < 53; i++) {
        runSnap = physics.step(1 / 60, {
          steer: autoSteer(runSnap),
          gas: 1,
          brake: 0,
          clutch: 0,
        });
      }
      assert.equal(physics.shiftGear(1, 1), true);
      assert.equal(physics.getGear(), 2);
      for (let i = 0; i < 600 && runSnap.speedKmh < 90; i++) {
        runSnap = physics.step(1 / 60, {
          steer: autoSteer(runSnap),
          gas: 1,
          brake: 0,
          clutch: 0,
        });
      }
      assert.ok(runSnap.speedKmh >= 89, `Expected to reach ~90 km/h in 2nd, got ${runSnap.speedKmh.toFixed(1)}`);
      assert.equal(physics.shiftGear(1, 1), true);
      assert.equal(physics.getGear(), 3);
      // Settle for 0.5s (30 steps) in 3rd gear
      for (let i = 0; i < 30; i++) {
        runSnap = physics.step(1 / 60, {
          steer: autoSteer(runSnap),
          gas: 1,
          brake: 0,
          clutch: 0,
        });
      }
      const afterSettle = runSnap;
      // Hold full throttle for another 1.5s (90 steps) to complete 2.0s in 3rd gear
      for (let i = 0; i < 90; i++) {
        runSnap = physics.step(1 / 60, {
          steer: autoSteer(runSnap),
          gas: 1,
          brake: 0,
          clutch: 0,
        });
      }
      assert.equal(runSnap.offTrack, false, 'Expected auto-steered car to stay on asphalt');
      assert.ok(
        runSnap.speedKmh > 115 && runSnap.speedKmh > afterSettle.speedKmh && runSnap.rpm > afterSettle.rpm,
        `Expected 3rd gear to accelerate past 115 km/h with rising RPM (settle: ${afterSettle.speedKmh.toFixed(1)} km/h / ${Math.round(afterSettle.rpm)} rpm -> end: ${runSnap.speedKmh.toFixed(1)} km/h / ${Math.round(runSnap.rpm)} rpm)`
      );

      console.log(
        `[PASS] Rapier 3D RacePhysicsWorld (1st => ${snap.speedKmh.toFixed(1)} km/h; 2nd->3rd: ${afterSettle.speedKmh.toFixed(1)} => ${runSnap.speedKmh.toFixed(1)} km/h, ${Math.round(afterSettle.rpm)} => ${Math.round(runSnap.rpm)} RPM)`
      );

      // Verify directSteer bypasses internal steering ramp for unified gyro smoother
      physics.restartRace();
      const ramped = physics.step(1 / 60, { steer: 0.5, gas: 0, brake: 0, clutch: 0 });
      assert.ok(
        ramped.steerAngle > 0 && ramped.steerAngle < 0.5,
        `Expected ramped steering without directSteer, got ${ramped.steerAngle}`
      );
      const direct = physics.step(1 / 60, {
        steer: 0.5,
        gas: 0,
        brake: 0,
        clutch: 0,
        directSteer: true,
      });
      assert.equal(direct.steerAngle, 0.5);
      console.log(
        `[PASS] Race steering directSteer bypass (ramped=${ramped.steerAngle.toFixed(3)}, direct=${direct.steerAngle.toFixed(3)})`
      );

      // 11. Verify staggered 2x2 starting grid & physical Rapier car-to-car collision (4.B)
      const car0 = new RacePhysicsWorld(track, 0);
      const car1 = new RacePhysicsWorld(track, 1);
      try {
        const s0 = car0.getSnapshot();
        const s1 = car1.getSnapshot();
        const gridSep = Math.hypot(s0.position.x - s1.position.x, s0.position.z - s1.position.z);
        assert.ok(gridSep > 6, `Expected staggered grid separation > 6 m, got ${gridSep.toFixed(2)} m`);

        // Place rival car collider 6.5 m directly ahead of car0 along its forward vector
        const fx = Math.sin(s0.yaw);
        const fz = Math.cos(s0.yaw);
        car0.syncRivalCars(
          [
            {
              carIndex: 1,
              position: [s0.position.x + fx * 6.5, s0.position.y, s0.position.z + fz * 6.5],
              velocity: [0, 0, 0],
              yaw: s0.yaw,
            },
          ],
          0
        );
        let sawImpact = false;
        let hitSnap = car0.getSnapshot();
        for (let i = 0; i < 90; i++) {
          hitSnap = car0.step(1 / 60, { steer: 0, gas: 1, brake: 0, clutch: 0 });
          if (hitSnap.impactTrauma > 0) {
            sawImpact = true;
            break;
          }
        }
        assert.ok(sawImpact, 'Expected physical car-to-car Rapier collision trauma > 0');
        console.log(
          `[PASS] Staggered 2x2 grid & physical car-to-car collision (sep=${gridSep.toFixed(1)} m, trauma=${hitSnap.impactTrauma.toFixed(2)})`
        );
      } finally {
        car0.dispose();
        car1.dispose();
      }
    } finally {
      physics.dispose();
    }

    // 12. Verify Multiplayer WSS Hub (1.B multi-room, 2.A crew-pairing random, 3.B pose privacy & pins, chat)
    const alice = await createWsClient(port);
    const bob = await createWsClient(port);
    const charlie = await createWsClient(port);
    try {
      alice.ws.send(JSON.stringify({ type: 'mp-hello', nickname: 'Alice' }));
      await alice.nextMessage((m) => m.type === 'mp-welcome');
      bob.ws.send(JSON.stringify({ type: 'mp-hello', nickname: 'Bob' }));
      await bob.nextMessage((m) => m.type === 'mp-welcome');
      charlie.ws.send(JSON.stringify({ type: 'mp-hello', nickname: 'Charlie' }));
      await charlie.nextMessage((m) => m.type === 'mp-welcome');

      alice.ws.send(JSON.stringify({ type: 'mp-create-lobby', name: 'Test Stage', seed: 'MP-SEED-7' }));
      const aliceState1 = await alice.nextMessage((m) => m.type === 'mp-lobby-state');
      assert.equal(aliceState1.type, 'mp-lobby-state');
      assert.ok(aliceState1.lobby);
      const lobbyId = aliceState1.lobby.lobbyId;

      bob.ws.send(JSON.stringify({ type: 'mp-list-lobbies' }));
      const listMsg = await bob.nextMessage(
        (m) => m.type === 'mp-lobbies-list' && m.lobbies.some((l) => l.lobbyId === lobbyId && l.seed === 'MP-SEED-7')
      );
      assert.equal(listMsg.type, 'mp-lobbies-list');

      bob.ws.send(JSON.stringify({ type: 'mp-join-lobby', lobbyId }));
      await bob.nextMessage((m) => m.type === 'mp-lobby-state');
      charlie.ws.send(JSON.stringify({ type: 'mp-join-lobby', lobbyId }));
      await charlie.nextMessage((m) => m.type === 'mp-lobby-state');

      // Alice takes Car 0 Driver
      alice.ws.send(JSON.stringify({ type: 'mp-select-slot', carIndex: 0, role: 'driver' }));
      await alice.nextMessage((m) => m.type === 'mp-lobby-state' && Boolean(m.lobby?.players.some((p) => p.nickname === 'Alice' && p.carIndex === 0 && p.role === 'driver')));

      // Bob clicks Random -> crew-pairing (2.A) must pair Bob into Car 0 Support!
      bob.ws.send(JSON.stringify({ type: 'mp-random-slot' }));
      const bobPaired = await bob.nextMessage(
        (m) => m.type === 'mp-lobby-state' && Boolean(m.lobby?.players.some((p) => p.nickname === 'Bob' && p.carIndex !== null))
      );
      assert.equal(bobPaired.type, 'mp-lobby-state');
      const bobInfo = bobPaired.lobby?.players.find((p) => p.nickname === 'Bob');
      assert.equal(bobInfo?.carIndex, 0, 'Expected crew-pairing Random to fill Car 0');
      assert.equal(bobInfo?.role, 'support', 'Expected crew-pairing Random to assign Support role');

      // Charlie takes Car 1 Driver
      charlie.ws.send(JSON.stringify({ type: 'mp-select-slot', carIndex: 1, role: 'driver' }));
      await charlie.nextMessage((m) => m.type === 'mp-lobby-state' && Boolean(m.lobby?.players.some((p) => p.nickname === 'Charlie' && p.carIndex === 1 && p.role === 'driver')));

      // Chat broadcast check
      alice.ws.send(JSON.stringify({ type: 'mp-chat', text: 'Glhf crews!' }));
      const bobChat = await bob.nextMessage((m) => m.type === 'mp-chat-message' && m.message.text === 'Glhf crews!');
      assert.equal(bobChat.type, 'mp-chat-message');

      // Host force-starts race
      alice.ws.send(JSON.stringify({ type: 'mp-force-start' }));
      await alice.nextMessage((m) => m.type === 'mp-lobby-state' && m.lobby?.phase === 'racing');
      await bob.nextMessage((m) => m.type === 'mp-lobby-state' && m.lobby?.phase === 'racing');
      await charlie.nextMessage((m) => m.type === 'mp-lobby-state' && m.lobby?.phase === 'racing');

      // Alice sends car pose -> Charlie (driver) receives it; Bob (support) must NOT receive it!
      let bobReceivedPose = false;
      bob.ws.on('message', (raw) => {
        const parsed = JSON.parse(raw.toString('utf8')) as ServerSignalMessage;
        if (parsed.type === 'mp-car-poses') bobReceivedPose = true;
      });
      alice.ws.send(
        JSON.stringify({
          type: 'mp-car-pose',
          pose: {
            carIndex: 0,
            ts: Date.now(),
            position: [12, 3, 45],
            velocity: [0, 0, 10],
            yaw: 0.2,
            roadPitchRad: 0,
            chassisRollRad: 0,
            chassisPitchRad: 0,
            steerAngle: 0,
            forwardSpeedMs: 10,
            speedKmh: 36,
            gear: 2,
            rpm: 4100,
            braking: false,
            progressPct: 1,
            finished: false,
            finishTimeMs: null,
          },
        })
      );
      const charliePoses = await charlie.nextMessage((m) => m.type === 'mp-car-poses');
      assert.equal(charliePoses.type, 'mp-car-poses');
      assert.equal(charliePoses.poses[0].carIndex, 0);
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(bobReceivedPose, false, 'Support client must NEVER receive live mp-car-poses');

      // Bob pins a breadcrumb marker -> Alice (same Car 0) & Bob receive mp-pins-state
      bob.ws.send(JSON.stringify({ type: 'mp-pin-add', position: [1.5, 0.2, -3.4] }));
      const bobPins = await bob.nextMessage((m) => m.type === 'mp-pins-state' && m.pins.length === 1);
      assert.equal(bobPins.type, 'mp-pins-state');
      assert.equal(bobPins.pins[0].label, '#1');

      console.log('[PASS] Multiplayer WSS hub (lobbies, 2.A crew-pair random, chat, 3.B pose privacy & pins)');
    } finally {
      alice.ws.close();
      bob.ws.close();
      charlie.ws.close();
    }

    console.log('\nAll signaling verification checks passed.');
  } finally {
    hostClient?.ws.close();
    navClient?.ws.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

main().catch((err) => {
  console.error('Verification failed:', err);
  process.exit(1);
});
