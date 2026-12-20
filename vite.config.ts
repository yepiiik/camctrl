import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import type { AddressInfo } from 'node:net';
import { getOrCreateCerts } from './server/certs.ts';
import { getLocalInterfaces } from './server/network.ts';
import { attachSignalingServer } from './server/signaling.ts';
import type { NetworkInfoResponse } from './src/shared/protocol.ts';

function cameraControlBackendPlugin(): Plugin {
  return {
    name: 'cameracontrol-backend',
    configureServer(server) {
      server.middlewares.use('/api/network-info', (_req, res) => {
        const address = server.httpServer?.address();
        const port =
          address && typeof address === 'object' ? (address as AddressInfo).port : 5173;
        const payload: NetworkInfoResponse = {
          port,
          protocol: 'https',
          publicMode: false,
          interfaces: getLocalInterfaces(),
        };
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(payload));
      });

      if (server.httpServer) {
        attachSignalingServer(server.httpServer);
      }
    },
  };
}

const certs = getOrCreateCerts();

export default defineConfig({
  plugins: [react(), cameraControlBackendPlugin()],
  server: {
    host: true,
    port: 5173,
    https: {
      key: certs.key,
      cert: certs.cert,
    },
  },
});
