import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { getOrCreateCerts } from './certs.ts';
import { getLocalInterfaces } from './network.ts';
import { attachSignalingServer } from './signaling.ts';
import type { NetworkInfoResponse } from '../src/shared/protocol.ts';

const HTTP_MODE = process.env.HTTP_MODE === 'true';
const PORT = Number(process.env.PORT) || (HTTP_MODE ? 3000 : 8443);
const DIST_DIR = path.resolve(process.cwd(), 'dist');

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.wasm': 'application/wasm',
};

function requestHandler(req: http.IncomingMessage, res: http.ServerResponse): void {
  const reqUrl = new URL(req.url ?? '/', 'http://localhost');
  const pathname = decodeURIComponent(reqUrl.pathname);

  if (pathname === '/healthz') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ status: 'ok' }));
    return;
  }

  if (pathname === '/api/network-info') {
    const payload: NetworkInfoResponse = {
      port: PORT,
      protocol: HTTP_MODE ? 'http' : 'https',
      publicMode: HTTP_MODE,
      interfaces: HTTP_MODE ? [] : getLocalInterfaces(),
    };
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(payload));
    return;
  }

  if (!fs.existsSync(DIST_DIR)) {
    res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('dist/ not found. Run "pnpm run build" first.');
    return;
  }

  const safeRel = path.normalize(pathname).replace(/^(\.\.(\/|\\|$))+/, '');
  let filePath = path.join(DIST_DIR, safeRel === '/' ? 'index.html' : safeRel);

  if (!filePath.startsWith(DIST_DIR)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return;
  }

  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    filePath = path.join(DIST_DIR, 'index.html');
  }

  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] ?? 'application/octet-stream';

  res.writeHead(200, { 'Content-Type': contentType });
  fs.createReadStream(filePath).pipe(res);
}

const server = HTTP_MODE
  ? http.createServer(requestHandler)
  : (() => {
      const certs = getOrCreateCerts();
      return https.createServer({ key: certs.key, cert: certs.cert }, requestHandler);
    })();

attachSignalingServer(server);

server.listen(PORT, '0.0.0.0', () => {
  if (HTTP_MODE) {
    console.log(`\nCameraControl HTTP server listening on http://0.0.0.0:${PORT} (TLS terminated by proxy/Ingress)\n`);
    return;
  }
  const interfaces = getLocalInterfaces();
  console.log('\nCameraControl HTTPS server running:');
  console.log(`  Local:   https://localhost:${PORT}`);
  for (const iface of interfaces) {
    const tag = iface.category.toUpperCase().padEnd(5);
    console.log(`  ${tag}   https://${iface.address}:${PORT}  (${iface.name})`);
  }
  console.log('\nAccept the self-signed certificate warning once on each device.\n');
});
