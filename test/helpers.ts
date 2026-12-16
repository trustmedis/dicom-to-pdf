import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Env } from '../src/index';

export function fixtureBytes(name: string): Uint8Array {
  const path = fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url).href);
  return new Uint8Array(readFileSync(path));
}

/** Like fixtureBytes but returns null when the file doesn't exist (gitignored). */
export function tryFixture(name: string): Uint8Array | null {
  try {
    return fixtureBytes(name);
  } catch {
    return null;
  }
}

export const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
  props: {},
} as unknown as ExecutionContext;

type Stored = { body: Uint8Array; meta: Record<string, string> };

/** In-memory R2Bucket mock — hanya implementasi method yang dipakai worker. */
export class MockR2Bucket {
  objects = new Map<string, Stored>();
  headCalls = 0;
  getCalls = 0;
  putCalls = 0;

  async head(key: string) {
    this.headCalls++;
    const o = this.objects.get(key);
    return o ? { key, size: o.body.length } : null;
  }

  async get(key: string) {
    this.getCalls++;
    const o = this.objects.get(key);
    if (!o) return null;
    return {
      key,
      size: o.body.length,
      httpEtag: '"mock-etag"',
      httpMetadata: o.meta,
      body: new Response(o.body.slice()).body,
    };
  }

  async put(key: string, value: Uint8Array | ArrayBuffer, opts?: { httpMetadata?: Record<string, string> }) {
    this.putCalls++;
    const body = value instanceof Uint8Array ? value : new Uint8Array(value);
    this.objects.set(key, { body, meta: { ...opts?.httpMetadata } });
    return { key, size: body.length };
  }
}

export function makeEnv(bucket: MockR2Bucket, extra: Partial<Env> = {}): Env {
  return {
    PDF_BUCKET: bucket as unknown as R2Bucket,
    ...extra,
  };
}

export function dicomResponse(bytes: Uint8Array, status = 200): Response {
  return new Response(bytes.slice().buffer as ArrayBuffer, {
    status,
    headers: { 'content-type': 'application/dicom' },
  });
}

// ---------- minimal explicit-VR-LE DICOM builders ----------

const LONG_VRS = new Set(['OB', 'OW', 'OF', 'OD', 'OL', 'OV', 'SQ', 'UC', 'UN', 'UR', 'UT']);

export function explicitElement(group: number, elem: number, vr: string, value: Uint8Array | string): Uint8Array {
  const enc = new TextEncoder();
  const raw = typeof value === 'string' ? enc.encode(value) : value;
  const pad = vr === 'UI' || LONG_VRS.has(vr) ? 0x00 : 0x20;
  const padded = raw.length % 2 === 1 ? new Uint8Array([...raw, pad]) : raw;
  const long = LONG_VRS.has(vr);
  const headerLen = long ? 12 : 8;
  const out = new Uint8Array(headerLen + padded.length);
  const dv = new DataView(out.buffer);
  dv.setUint16(0, group, true);
  dv.setUint16(2, elem, true);
  out.set(enc.encode(vr), 4);
  if (long) dv.setUint32(8, padded.length, true);
  else dv.setUint16(6, padded.length, true);
  out.set(padded, headerLen);
  return out;
}

export function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

export function buildDicom(elements: Uint8Array[], withPreamble = true): Uint8Array {
  const body = concatBytes(...elements);
  if (!withPreamble) return body;
  const preamble = new Uint8Array(132);
  preamble.set([0x44, 0x49, 0x43, 0x4d], 128); // "DICM"
  return concatBytes(preamble, body);
}

export const PDF_BYTES = new TextEncoder().encode('%PDF-1.4\nfake-pdf\n%%EOF'); // 23 bytes, odd → triggers padding

export function minimalEncapsulatedDicom(withPreamble = true): Uint8Array {
  return buildDicom(
    [
      explicitElement(0x0008, 0x0016, 'UI', '1.2.840.10008.5.1.4.1.1.104.1'),
      explicitElement(0x0010, 0x0010, 'PN', 'TEST^PATIENT'),
      explicitElement(0x0042, 0x0011, 'OB', PDF_BYTES),
    ],
    withPreamble,
  );
}
