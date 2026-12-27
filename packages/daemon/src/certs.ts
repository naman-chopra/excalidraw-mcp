// Self-signed certificate generation (OpenSSL CLI) and inspection helpers.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface CertOptions {
  certPath: string;
  keyPath: string;
  days?: number;
  /** Extra DNS SANs (localhost and the hostname are always included). */
  dnsNames?: string[];
  /** Extra IP SANs (127.0.0.1, ::1 and local interface addresses are always included). */
  ipAddresses?: string[];
  force?: boolean;
  /** Overwrite an existing pair even when it is still valid. */
  includeLan?: boolean;
}

export interface CertResult {
  certPath: string;
  keyPath: string;
  created: boolean;
  sans: string[];
  days: number;
}

export function opensslAvailable(): boolean {
  try {
    const r = spawnSync('openssl', ['version'], { encoding: 'utf8' });
    return r.status === 0;
  } catch {
    return false;
  }
}

function lanAddresses(): string[] {
  const out = new Set<string>();
  try {
    for (const list of Object.values(os.networkInterfaces())) {
      for (const a of list ?? []) {
        if (!a.internal && (a.family === 'IPv4' || a.family === 'IPv6')) out.add(a.address);
      }
    }
  } catch {
    /* ignore */
  }
  return [...out];
}

export function generateSelfSignedCert(opts: CertOptions): CertResult {
  if (!opensslAvailable()) throw new Error('openssl was not found on PATH; install OpenSSL or provide tls.cert/tls.key from mkcert/step-ca.');
  const days = opts.days ?? 825;
  const dns = new Set<string>(['localhost', os.hostname()]);
  for (const d of opts.dnsNames ?? []) if (d) dns.add(d);
  const ips = new Set<string>(['127.0.0.1', '::1']);
  for (const ip of opts.ipAddresses ?? []) if (ip) ips.add(ip);
  if (opts.includeLan !== false) for (const ip of lanAddresses()) ips.add(ip);
  // Filter invalid/oversized SAN entries.
  const dnsList = [...dns].filter((d) => /^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$/.test(d) && d.length <= 253);
  const ipList = [...ips].filter((ip) => /^[0-9a-fA-F:.]+$/.test(ip));
  const san = [...dnsList.map((d) => `DNS:${d}`), ...ipList.map((ip) => `IP:${ip}`)].join(',');

  const exists = fs.existsSync(opts.certPath) && fs.existsSync(opts.keyPath);
  if (exists && !opts.force) {
    return { certPath: opts.certPath, keyPath: opts.keyPath, created: false, sans: dnsList.concat(ipList), days };
  }
  fs.mkdirSync(path.dirname(opts.certPath), { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.dirname(opts.keyPath), { recursive: true, mode: 0o700 });
  const tmpKey = `${opts.keyPath}.tmp-${process.pid}`;
  const tmpCert = `${opts.certPath}.tmp-${process.pid}`;
  const args = [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-nodes', '-keyout', tmpKey, '-out', tmpCert,
    '-days', String(days), '-subj', '/CN=excalidraw-mcp', '-addext', `subjectAltName=${san}`,
  ];
  const r = spawnSync('openssl', args, { encoding: 'utf8' });
  if (r.status !== 0) {
    try {
      fs.rmSync(tmpKey, { force: true });
      fs.rmSync(tmpCert, { force: true });
    } catch {
      /* ignore */
    }
    throw new Error(`openssl failed: ${(r.stderr || r.stdout || 'unknown error').trim().slice(0, 500)}`);
  }
  fs.chmodSync(tmpKey, 0o600);
  fs.chmodSync(tmpCert, 0o644);
  fs.renameSync(tmpKey, opts.keyPath);
  fs.renameSync(tmpCert, opts.certPath);
  return { certPath: opts.certPath, keyPath: opts.keyPath, created: true, sans: dnsList.concat(ipList), days };
}

export interface CertInfo {
  ok: boolean;
  error?: string;
  subject?: string;
  notAfter?: string;
  daysLeft?: number;
  san?: string[];
}

export function inspectCert(certPath: string): CertInfo {
  if (!fs.existsSync(certPath)) return { ok: false, error: 'certificate file not found' };
  if (!opensslAvailable()) return { ok: false, error: 'openssl not available to inspect certificate' };
  const r = spawnSync('openssl', ['x509', '-in', certPath, '-noout', '-subject', '-enddate', '-checkend', '0', '-ext', 'subjectAltName'], { encoding: 'utf8' });
  if (r.status !== 0) {
    const notYet = /not yet valid/i.test(r.stderr ?? '');
    return { ok: false, error: (r.stderr || 'invalid certificate').trim().slice(0, 300), ...(notYet ? { error: 'certificate is not yet valid' } : {}) };
  }
  const text = `${r.stdout}\n${r.stderr}`;
  const subject = /subject=(.+)/.exec(text)?.[1]?.trim();
  const end = /notAfter=(.+)/.exec(text)?.[1]?.trim();
  const notAfterDate = end ? new Date(end) : undefined;
  const daysLeft = notAfterDate && !Number.isNaN(notAfterDate.getTime()) ? Math.floor((notAfterDate.getTime() - Date.now()) / 86_400_000) : undefined;
  const sanLine = /DNS:[^\n]+|IP Address:[^\n]+/.exec(text)?.[0]?.trim();
  const san = sanLine ? sanLine.split(/,\s*/).map((s) => s.trim()) : [];
  const expired = /Certificate will expire/i.test(r.stderr ?? '') && !/will not expire/i.test(r.stderr ?? '');
  return {
    ok: !expired,
    ...(expired ? { error: 'certificate has expired or expires within the check window' } : {}),
    ...(subject ? { subject } : {}),
    ...(end ? { notAfter: end } : {}),
    ...(daysLeft !== undefined ? { daysLeft } : {}),
    ...(san.length ? { san } : {}),
  };
}
