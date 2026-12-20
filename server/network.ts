import os from 'node:os';
import type { NetworkInterfaceInfo } from '../src/shared/protocol.ts';

const VPN_NAME_PATTERN = /tailscale|wg|wireguard|tun|tap|vpn|zerotier/i;

function isLinkLocalIpv4(addr: string): boolean {
  return addr.startsWith('169.254.');
}

function isCgnatIpv4(addr: string): boolean {
  const parts = addr.split('.').map(Number);
  if (parts.length !== 4 || parts.some(Number.isNaN)) return false;
  return parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127;
}

function isRfc1918Ipv4(addr: string): boolean {
  const parts = addr.split('.').map(Number);
  if (parts.length !== 4 || parts.some(Number.isNaN)) return false;
  if (parts[0] === 10) return true;
  if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
  if (parts[0] === 192 && parts[1] === 168) return true;
  return false;
}

function classifyInterface(name: string, address: string): NetworkInterfaceInfo['category'] {
  if (isCgnatIpv4(address) || VPN_NAME_PATTERN.test(name)) {
    return 'vpn';
  }
  if (isRfc1918Ipv4(address)) {
    return 'lan';
  }
  return 'other';
}

function rankInterface(info: NetworkInterfaceInfo): number {
  if (info.category === 'vpn') return 0;
  // De-prioritize common VirtualBox host-only subnet
  if (info.category === 'lan' && !info.address.startsWith('192.168.56.')) return 1;
  if (info.category === 'other') return 2;
  return 3;
}

export function getLocalInterfaces(): NetworkInterfaceInfo[] {
  const raw = os.networkInterfaces();
  const seen = new Set<string>();
  const results: NetworkInterfaceInfo[] = [];

  for (const [name, entries] of Object.entries(raw)) {
    if (!entries) continue;
    for (const entry of entries) {
      if (entry.internal) continue;
      if (entry.family !== 'IPv4') continue;
      if (isLinkLocalIpv4(entry.address)) continue;
      if (seen.has(entry.address)) continue;
      seen.add(entry.address);

      results.push({
        name,
        address: entry.address,
        category: classifyInterface(name, entry.address),
      });
    }
  }

  results.sort((a, b) => {
    const rankDiff = rankInterface(a) - rankInterface(b);
    if (rankDiff !== 0) return rankDiff;
    return a.name.localeCompare(b.name) || a.address.localeCompare(b.address);
  });

  return results;
}
