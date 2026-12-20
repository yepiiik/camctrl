import assert from 'node:assert/strict';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import WebSocket from 'ws';
import { getOrCreateCerts } from '../server/certs.ts';
import { getLocalInterfaces } from '../server/network.ts';
import { attachSignalingServer } from '../server/signaling.ts';
import { base64ToUint8Array, uint8ToBase64 } from '../src/lib/sceneUtils.ts';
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
    console.log('[PASS] WSS relay-pose, relay-control & relay-host-camera forwarding');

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
