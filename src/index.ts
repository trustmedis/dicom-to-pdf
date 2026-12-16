import { DicomError, dumpTags, extractEncapsulatedPdf } from './dicom';

export interface Env {
  PDF_BUCKET: R2Bucket;
  /** Public base URL for file_url. Defaults to worker origin (the /pdf/... route). */
  PUBLIC_BASE_URL?: string;
  /** Comma-separated hostname whitelist for the `url` param. Empty = allow all. */
  ALLOWED_HOSTS?: string;
}

class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'HttpError';
  }
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json',
      'access-control-allow-origin': '*',
    },
  });
}

function pdfUrl(oid: string, env: Env, origin: string): string {
  if (env.PUBLIC_BASE_URL) {
    const base = env.PUBLIC_BASE_URL.replace(/\/+$/, '');
    return `${base}/converted/${oid}.pdf`;
  }
  return `${origin}/pdf/${oid}.pdf`;
}

function createdBody(oid: string, env: Env, origin: string) {
  return {
    status: 'Created',
    file_name: `${oid}.pdf`,
    file_url: pdfUrl(oid, env, origin),
  };
}

async function fetchDicom(urlParam: string, env: Env): Promise<Uint8Array> {
  let target: URL;
  try {
    target = new URL(urlParam);
  } catch {
    throw new HttpError(400, 'Invalid url parameter');
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') {
    throw new HttpError(400, 'Invalid url parameter');
  }

  const allowed = env.ALLOWED_HOSTS?.split(',')
    .map((h) => h.trim())
    .filter(Boolean);
  if (allowed?.length && !allowed.includes(target.hostname)) {
    throw new HttpError(403, 'Host not allowed');
  }

  let resp: Response;
  try {
    resp = await fetch(target, { redirect: 'follow' });
  } catch (e) {
    throw new HttpError(502, 'Failed to fetch DICOM file', { cause: e });
  }
  if (!resp.ok) {
    throw new HttpError(502, 'Failed to fetch DICOM file');
  }
  return new Uint8Array(await resp.arrayBuffer());
}

async function handleConvert(url: URL, env: Env): Promise<Response> {
  const urlParam = url.searchParams.get('url');
  const oid = url.searchParams.get('objectUID');
  const force = url.searchParams.get('force') === 'true';
  const mode = url.searchParams.get('mode');

  if (!urlParam || !oid) throw new HttpError(400, 'Invalid requests');
  if (!/^[\w.-]+$/.test(oid)) throw new HttpError(400, 'Invalid objectUID');

  const key = `converted/${oid}.pdf`;

  // mode=parser: dump all DICOM tags, without storing to R2
  if (mode === 'parser') {
    const dicom = await fetchDicom(urlParam, env);
    return json(dumpTags(dicom));
  }

  // cache hit (unless force=true): return early without re-fetching
  if (!force) {
    const existing = await env.PDF_BUCKET.head(key);
    if (existing) return json(createdBody(oid, env, url.origin));
  }

  const dicom = await fetchDicom(urlParam, env);
  let pdf: Uint8Array;
  try {
    pdf = extractEncapsulatedPdf(dicom);
  } catch (e) {
    if (e instanceof DicomError) throw new HttpError(400, e.message);
    throw e;
  }

  await env.PDF_BUCKET.put(key, pdf, {
    httpMetadata: {
      contentType: 'application/pdf',
      contentDisposition: 'inline',
    },
  });

  return json(createdBody(oid, env, url.origin));
}

async function servePdf(oid: string, env: Env, headOnly = false): Promise<Response> {
  const obj = await env.PDF_BUCKET.get(`converted/${oid}.pdf`);
  if (!obj) return json({ message: 'Not found' }, 404);

  const headers = new Headers();
  headers.set('content-type', obj.httpMetadata?.contentType ?? 'application/pdf');
  headers.set('content-disposition', obj.httpMetadata?.contentDisposition ?? 'inline');
  headers.set('etag', obj.httpEtag);
  headers.set('access-control-allow-origin', '*');
  return new Response(headOnly ? null : obj.body, { headers });
}

async function route(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);

  if (request.method === 'OPTIONS') {
    return new Response(null, {
      headers: {
        'access-control-allow-origin': '*',
        'access-control-allow-methods': 'GET, OPTIONS',
        'access-control-allow-headers': 'content-type',
      },
    });
  }

  if (url.pathname === '/health') return json({ status: 'ok' });

  if (url.pathname === '/convert' && request.method === 'GET') {
    return handleConvert(url, env);
  }

  const pdfMatch = url.pathname.match(/^\/pdf\/([\w.-]+)\.pdf$/);
  if (pdfMatch && (request.method === 'GET' || request.method === 'HEAD')) {
    return servePdf(pdfMatch[1], env, request.method === 'HEAD');
  }

  return json({ message: 'Not found' }, 404);
}

export default {
  async fetch(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
    try {
      return await route(request, env);
    } catch (err) {
      if (err instanceof HttpError) return json({ message: err.message }, err.status);
      console.error(err);
      return json({ message: 'Invalid requests' }, 400);
    }
  },
} satisfies ExportedHandler<Env>;
