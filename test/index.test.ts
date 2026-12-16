import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker, { type Env } from '../src/index';
import {
  ctx,
  dicomResponse,
  makeEnv,
  minimalEncapsulatedDicom,
  MockR2Bucket,
  tryFixture,
} from './helpers';

const BASE = 'http://worker.test';
const DICOM_URL = 'https://pacs.example.com/wado?object=1.2.3';
const REAL_URL = 'https://pacs.example.com/real.dcm';
const OID = '1.2.840.123';

// Real-world sample is gitignored — fixture-dependent tests skip when absent.
const fixture = tryFixture('encapsulated-pdf.dcm');

let bucket: MockR2Bucket;
let fetchMock: ReturnType<typeof vi.fn>;

function convertUrl(params: Record<string, string>): string {
  const q = new URLSearchParams(params);
  return `${BASE}/convert?${q.toString()}`;
}

function callWorker(url: string, env: Env) {
  return worker.fetch(new Request(url), env, ctx);
}

beforeEach(() => {
  bucket = new MockR2Bucket();
  fetchMock = vi.fn(async (input: unknown) => {
    const u = String(input instanceof Request ? input.url : input);
    if (u === DICOM_URL) return dicomResponse(minimalEncapsulatedDicom());
    if (u === REAL_URL && fixture) return dicomResponse(fixture);
    return new Response('not found', { status: 404 });
  });
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('routing', () => {
  it('GET /health returns ok', async () => {
    const res = await callWorker(`${BASE}/health`, makeEnv(bucket));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok' });
  });

  it('unknown path returns 404', async () => {
    const res = await callWorker(`${BASE}/nope`, makeEnv(bucket));
    expect(res.status).toBe(404);
  });
});

describe('GET /convert', () => {
  it('extracts PDF, stores in R2, returns Created body', async () => {
    const res = await callWorker(
      convertUrl({ url: DICOM_URL, objectUID: OID }),
      makeEnv(bucket),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toEqual({
      status: 'Created',
      file_name: `${OID}.pdf`,
      file_url: `${BASE}/pdf/${OID}.pdf`,
    });

    const stored = bucket.objects.get(`converted/${OID}.pdf`);
    expect(stored).toBeDefined();
    expect(String.fromCharCode(...stored!.body.subarray(0, 5))).toBe('%PDF-');
    expect(stored!.meta['contentType']).toBe('application/pdf');
  });

  it('returns cache hit without fetching again', async () => {
    const env = makeEnv(bucket);
    await callWorker(convertUrl({ url: DICOM_URL, objectUID: OID }), env);
    const firstFetchCount = fetchMock.mock.calls.length;

    const res = await callWorker(convertUrl({ url: DICOM_URL, objectUID: OID }), env);
    expect(res.status).toBe(200);
    expect(fetchMock.mock.calls.length).toBe(firstFetchCount);
    expect(bucket.putCalls).toBe(1);
  });

  it('force=true regenerates even when cached', async () => {
    const env = makeEnv(bucket);
    await callWorker(convertUrl({ url: DICOM_URL, objectUID: OID }), env);
    const res = await callWorker(
      convertUrl({ url: DICOM_URL, objectUID: OID, force: 'true' }),
      env,
    );
    expect(res.status).toBe(200);
    expect(bucket.putCalls).toBe(2);
    expect(fetchMock.mock.calls.length).toBe(2);
  });

  it('mode=parser returns tag dump without storing', async () => {
    const res = await callWorker(
      convertUrl({ url: DICOM_URL, objectUID: OID, mode: 'parser' }),
      makeEnv(bucket),
    );
    expect(res.status).toBe(200);
    const tags = (await res.json()) as Array<{ tag: string }>;
    expect(Array.isArray(tags)).toBe(true);
    expect(tags.some((t) => t.tag === '(0042,0011)')).toBe(true);
    expect(bucket.putCalls).toBe(0);
  });

  it('works on a DICOM without preamble', async () => {
    fetchMock.mockResolvedValueOnce(dicomResponse(minimalEncapsulatedDicom(false)));
    const res = await callWorker(
      convertUrl({ url: 'https://pacs.example.com/nopreamble.dcm', objectUID: OID }),
      makeEnv(bucket),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string };
    expect(body.status).toBe('Created');
  });

  it('returns 400 when params are missing', async () => {
    const res = await callWorker(`${BASE}/convert`, makeEnv(bucket));
    expect(res.status).toBe(400);
    expect(((await res.json()) as { message?: string }).message).toBeDefined();
  });

  it('returns 400 for invalid objectUID', async () => {
    const res = await callWorker(
      convertUrl({ url: DICOM_URL, objectUID: '../evil' }),
      makeEnv(bucket),
    );
    expect(res.status).toBe(400);
  });

  it('returns 502 when upstream fetch fails', async () => {
    const res = await callWorker(
      convertUrl({ url: 'https://pacs.example.com/missing.dcm', objectUID: OID }),
      makeEnv(bucket),
    );
    expect(res.status).toBe(502);
  });

  it('returns 400 when DICOM has no EncapsulatedDocument', async () => {
    fetchMock.mockResolvedValueOnce(dicomResponse(new Uint8Array([1, 2, 3, 4, 5])));
    const res = await callWorker(
      convertUrl({ url: DICOM_URL, objectUID: OID }),
      makeEnv(bucket),
    );
    expect(res.status).toBe(400);
  });

  it('uses PUBLIC_BASE_URL for file_url when set', async () => {
    const res = await callWorker(
      convertUrl({ url: DICOM_URL, objectUID: OID }),
      makeEnv(bucket, { PUBLIC_BASE_URL: 'https://files.example.com' }),
    );
    const body = (await res.json()) as { file_url: string };
    expect(body.file_url).toBe(`https://files.example.com/converted/${OID}.pdf`);
  });

  it('blocks non-whitelisted hosts when ALLOWED_HOSTS set', async () => {
    const res = await callWorker(
      convertUrl({ url: 'https://evil.example.com/x.dcm', objectUID: OID }),
      makeEnv(bucket, { ALLOWED_HOSTS: 'pacs.example.com' }),
    );
    expect(res.status).toBe(403);
  });

  it.runIf(fixture !== null)('extracts a real-world encapsulated DICOM', async () => {
    const res = await callWorker(
      convertUrl({ url: REAL_URL, objectUID: OID }),
      makeEnv(bucket),
    );
    expect(res.status).toBe(200);
    const stored = bucket.objects.get(`converted/${OID}.pdf`);
    expect(stored).toBeDefined();
    expect(String.fromCharCode(...stored!.body.subarray(0, 5))).toBe('%PDF-');
  });
});

describe('GET /pdf/{oid}.pdf', () => {
  it('serves stored PDF with inline disposition', async () => {
    const env = makeEnv(bucket);
    await callWorker(convertUrl({ url: DICOM_URL, objectUID: OID }), env);

    const res = await callWorker(`${BASE}/pdf/${OID}.pdf`, env);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/pdf');
    expect(res.headers.get('content-disposition')).toBe('inline');
    const bytes = new Uint8Array(await res.arrayBuffer());
    expect(String.fromCharCode(...bytes.subarray(0, 5))).toBe('%PDF-');
  });

  it('returns 404 for missing object', async () => {
    const res = await callWorker(`${BASE}/pdf/nonexistent.pdf`, makeEnv(bucket));
    expect(res.status).toBe(404);
  });
});
