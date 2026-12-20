import fs from 'node:fs';
import path from 'node:path';
import selfsigned from 'selfsigned';
import { getLocalInterfaces } from './network.ts';

export interface CertBundle {
  cert: string;
  key: string;
  ips: string[];
}

interface CertMeta {
  ipsSignature: string;
  createdAt: string;
}

const CERTS_DIR = path.resolve(process.cwd(), '.certs');
const CERT_PATH = path.join(CERTS_DIR, 'cert.pem');
const KEY_PATH = path.join(CERTS_DIR, 'key.pem');
const META_PATH = path.join(CERTS_DIR, 'meta.json');

export function getOrCreateCerts(): CertBundle {
  const interfaces = getLocalInterfaces();
  const ips = interfaces.map((i) => i.address);
  const ipsSignature = [...ips].sort().join(',');

  if (fs.existsSync(CERT_PATH) && fs.existsSync(KEY_PATH) && fs.existsSync(META_PATH)) {
    try {
      const meta = JSON.parse(fs.readFileSync(META_PATH, 'utf8')) as CertMeta;
      if (meta.ipsSignature === ipsSignature) {
        return {
          cert: fs.readFileSync(CERT_PATH, 'utf8'),
          key: fs.readFileSync(KEY_PATH, 'utf8'),
          ips,
        };
      }
    } catch {
      // Regenerate if metadata is corrupt
    }
  }

  const altNames: Array<{ type: number; value?: string; ip?: string }> = [
    { type: 2, value: 'localhost' },
    { type: 7, ip: '127.0.0.1' },
    ...ips.map((ip) => ({ type: 7, ip })),
  ];

  const pems = selfsigned.generate([{ name: 'commonName', value: 'CameraControl Local Dev' }], {
    keySize: 2048,
    days: 365,
    algorithm: 'sha256',
    extensions: [
      {
        name: 'subjectAltName',
        altNames,
      },
    ],
  });

  fs.mkdirSync(CERTS_DIR, { recursive: true });
  fs.writeFileSync(CERT_PATH, pems.cert, 'utf8');
  fs.writeFileSync(KEY_PATH, pems.private, 'utf8');
  const meta: CertMeta = {
    ipsSignature,
    createdAt: new Date().toISOString(),
  };
  fs.writeFileSync(META_PATH, JSON.stringify(meta, null, 2), 'utf8');

  return {
    cert: pems.cert,
    key: pems.private,
    ips,
  };
}
